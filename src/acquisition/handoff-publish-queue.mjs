import { DatabaseSync } from 'node:sqlite';
import { PREFLIGHT_PUBLISH_HOLDS, actOnReviewHold, reviveTransientHolds, transientRetryDelayMs }
  from './stage-hold-policy.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/handoff-publish-queue');
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const validReason = (value) => typeof value === 'string' &&
  /^[a-z][a-z0-9_]{0,79}$/.test(value);
const RETRY_MS = 30 * 60_000;
const MOUNT_RETRY_MS = 5 * 60_000;
const UNCERTAIN_RETRY_MS = 5 * 60_000;
const MISSING_REGISTRATION_FAST_RETRIES = 7;
const MISSING_REGISTRATION_RECHECK_MS = 24 * 60 * 60_000;
const registrationMissing = (reason, detailReason) =>
  reason === 'extra_identity_unavailable' && detailReason === 'registry_no_matching_digest';
const holdKey = (reason, detailReason) => registrationMissing(reason, detailReason)
  ? 'registry_no_matching_digest' : reason;
// A held batch can contain many large videos. Never rehash changed evidence
// indefinitely; preflight mount checks alone may keep retrying without reads.
const RETRYABLE_HOLDS = new Set([
  'identity_unavailable', 'subtitle_unavailable', 'worker_unavailable', 'publish_permissions_unavailable',
  'interrupted_before_publish',
]);

// Durable, one-batch-at-a-time selection after a verified private handoff.
// An interrupted claim stays excluded until its saved publish state is
// reconciled. No timer or production service invokes this queue yet.
export function openHandoffPublishQueue(dbPath, { pureMode = false, advisoryRegistration = false } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('Durable handoff publish queue path required');
  }
  if (typeof pureMode !== 'boolean') throw new TypeError('Invalid handoff mode');
  const handoffTable = pureMode ? 'pure_move_intents' : 'handoff_intents';
  const checksTable = pureMode ? 'pure_move_publish_checks' : 'handoff_publish_checks';
  const preparedRegistrationHold = `reason='extra_identity_unavailable' AND
    detail_reason='registry_no_matching_digest' AND attempt_id IN (
      SELECT attempt_id FROM pure_move_intents WHERE status='prepared')`;
  const slowRegistrationRetry = pureMode ?
    `((${preparedRegistrationHold} AND reason_run>${MISSING_REGISTRATION_FAST_RETRIES}) OR reason='manifest_changed')` : '0';
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(handoffTable)) {
      throw new TypeError('Handoff ledger must be initialized first');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS ${checksTable} (
      attempt_id INTEGER PRIMARY KEY REFERENCES ${handoffTable}(attempt_id),
      version INTEGER NOT NULL CHECK(version>0),
      state TEXT CHECK(state IN ('held','publish_unknown','published_observed')),
      reason TEXT,
      checked_ms INTEGER CHECK(checked_ms>=0),
      next_due_ms INTEGER CHECK(next_due_ms>=0)
    ) STRICT`);
    // Retry caps count consecutive holds for the same reason, not every claim
    // of the attempt. Additive columns: earlier builds ignore them. Seed them
    // from the claim version so existing rows keep their previous allowance.
    if (!db.prepare(`PRAGMA table_info(${checksTable})`).all()
      .some((column) => column.name === 'reason_run')) {
      db.exec(`ALTER TABLE ${checksTable} ADD COLUMN last_reason TEXT;
        ALTER TABLE ${checksTable} ADD COLUMN reason_run INTEGER NOT NULL DEFAULT 0
          CHECK(reason_run>=0);
        UPDATE ${checksTable} SET last_reason=reason,reason_run=version
          WHERE state='held' AND reason IS NOT NULL`);
    }
    if (!db.prepare(`PRAGMA table_info(${checksTable})`).all()
      .some(column => column.name === 'detail_reason')) {
      db.exec(`ALTER TABLE ${checksTable} ADD COLUMN detail_reason TEXT`);
    }
    if (!db.prepare(`PRAGMA table_info(${checksTable})`).all().some(column=>column.name==='file_index'))
      db.exec(`ALTER TABLE ${checksTable} ADD COLUMN file_index INTEGER`);
    if (pureMode) {
      // A same-filesystem move can fail after its durable intent, for example
      // when qBittorrent's staging directory is not writable by Negev. The
      // move is inode-checked and resumable, so retry old and new moving
      // intents briefly after the filesystem setting is corrected.
      db.exec(`UPDATE pure_move_publish_checks SET next_due_ms=checked_ms+60000
        WHERE state='held' AND reason='move_outcome_unknown' AND
          next_due_ms IS NULL AND checked_ms IS NOT NULL AND reason_run<=12 AND
          attempt_id IN (SELECT attempt_id FROM pure_move_intents
            WHERE status='moving')`);
    }
    // A pure-mode staging check runs before any file is read. Earlier builds
    // parked it in terminal review on its first failure; give those rows a
    // paced turn again. Each revival is logged so it can be undone exactly.
    reviveTransientHolds(db, { stage: pureMode ? 'pure_publish' : 'publish',
      table: checksTable, reasons: ['staging_root_unverified'] });
    if (pureMode) reviveTransientHolds(db,{stage:'pure_publish',table:checksTable,reasons:['manifest_changed'],
      extraWhere:`AND attempt_id IN (SELECT attempt_id FROM pure_move_intents WHERE status='prepared' AND json_array_length(manifest_json,'$.files')=1)`,delayMs:MISSING_REGISTRATION_RECHECK_MS});
    if (pureMode) reviveTransientHolds(db, { stage: 'pure_publish', table: checksTable,
      reasons: ['extra_identity_unavailable'], extraWhere: `AND (${preparedRegistrationHold})`,
      delayMs: MISSING_REGISTRATION_RECHECK_MS });
  } catch (error) { db.close(); throw error; }

  // Old workers parked these jobs for a day solely to obtain a positive
  // registration. A prepared main file now needs the normal track check.
  // Never re-open terminal reviews, superseded attempts or legacy bonuses.
  const obsoleteWait = pureMode && advisoryRegistration ? `(
    h.status='prepared' AND c.state='held' AND c.next_due_ms IS NOT NULL
    AND c.reason='extra_identity_unavailable' AND c.detail_reason='registry_no_matching_digest'
    AND json_array_length(h.manifest_json,'$.files')=1
    AND json_extract(h.manifest_json,'$.files[0].scope') IS NOT 'bonus'
    AND EXISTS (SELECT 1 FROM acquisition_target_claims t WHERE t.attempt_id=h.attempt_id AND t.active=1)
    AND EXISTS (SELECT 1 FROM requests r WHERE r.id=a.request_id AND r.cancelled_ms IS NULL AND r.status='held')
  )` : '0';
  const next = db.prepare(`SELECT h.attempt_id AS attemptId
    FROM ${handoffTable} h
    JOIN acquisition_attempts a ON a.id=h.attempt_id
    LEFT JOIN acquisition_request_suspensions hold ON hold.request_id=a.request_id
    LEFT JOIN ${checksTable} c ON c.attempt_id=h.attempt_id
    WHERE h.status IN (${pureMode ? "'moving'," : ''}'prepared','publish_unknown') AND
      hold.request_id IS NULL AND
      (c.attempt_id IS NULL OR ${obsoleteWait} OR
        (c.state IN ('held','publish_unknown') AND c.next_due_ms<=?))
      ${pureMode ? `AND (?=0 OR (h.status='prepared' AND c.attempt_id IS NULL
        AND json_array_length(h.manifest_json,'$.files')=1
        AND json_extract(h.manifest_json,'$.files[0].size') BETWEEN 1 AND 2147483648))` : ''}
    ORDER BY h.attempt_id LIMIT 1`);
  const claim = db.prepare(`INSERT INTO ${checksTable}
    (attempt_id,version,state,reason,checked_ms,next_due_ms)
    VALUES (?,1,NULL,NULL,NULL,NULL) ON CONFLICT(attempt_id) DO UPDATE SET
    version=version+1,state=NULL,reason=NULL,checked_ms=NULL,next_due_ms=NULL,detail_reason=NULL`);
  const check = db.prepare(`SELECT attempt_id AS attemptId,version,state,reason,
    checked_ms AS checkedMs,next_due_ms AS nextDueMs,detail_reason AS detailReason
    FROM ${checksTable} WHERE attempt_id=?`);
  const handoff = db.prepare(`SELECT status FROM ${handoffTable} WHERE attempt_id=?`);
  const save = db.prepare(`UPDATE ${checksTable} SET
    state=?,reason=?,checked_ms=?,next_due_ms=?,reason_run=?,detail_reason=?,last_reason=?,file_index=?
    WHERE attempt_id=? AND version=? AND state IS NULL`);
  const prior = db.prepare(`SELECT last_reason AS lastReason,reason_run AS run,file_index AS fileIndex
    FROM ${checksTable} WHERE attempt_id=? AND version=? AND state IS NULL`);
  // How many holds in a row (this one included) share this reason.
  const reasonRun = (attemptId, version, state, reason, detailReason, fileIndex) => {
    if (state !== 'held') return { run: 0, key: null };
    const row = prior.get(attemptId, version);
    // A preflight hold read no files; it neither counts nor breaks a run.
    if (PREFLIGHT_PUBLISH_HOLDS.includes(reason)) {
      return { run: row?.run ?? 0, key: row?.lastReason ?? null };
    }
    const key = holdKey(reason, detailReason);
    // Before file numbering a prepared single-file intent could only
    // report this registration miss against its one immutable file.
    const legacySingle = pureMode && row?.lastReason === key && row.fileIndex === null &&
      fileIndex === 0 && registrationMissing(reason,detailReason) &&
      db.prepare(`SELECT 1 FROM pure_move_intents WHERE attempt_id=? AND status='prepared'
        AND json_array_length(manifest_json,'$.files')=1`).get(attemptId);
    return { run: row?.lastReason === key && (row.fileIndex===fileIndex || legacySingle) ? row.run + 1 : 1, key };
  };
  const unresolved = db.prepare(`SELECT attempt_id AS attemptId,version
    FROM ${checksTable} WHERE attempt_id>? AND state IS NULL
    ORDER BY attempt_id LIMIT ?`);
  const reviewNeeded = db.prepare(`SELECT attempt_id AS attemptId,reason,detail_reason AS detailReason,
    checked_ms AS checkedMs FROM ${checksTable}
    WHERE state='held' AND reason<>'private_replaced' AND (next_due_ms IS NULL OR ${slowRegistrationRetry}) AND attempt_id>?
    ORDER BY attempt_id LIMIT ?`);
  const transact = (action) => {
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE'); begun = true;
      const result = action();
      db.exec('COMMIT'); begun = false;
      return result;
    } catch (error) {
      if (begun) db.exec('ROLLBACK');
      throw error;
    }
  };
  return {
    // Admin: give a parked import one more guarded turn now. This may read
    // or hash its files again. Registration-only waits have their own schedule.
    retryReview({ attemptId, actorId, nowMs = Date.now() } = {}) {
      return actOnReviewHold(db, { stage: pureMode ? 'pure_publish' : 'publish',
        table: checksTable, attemptId, actorId, nowMs, action: 'retry',
        scheduledRetryWhere: slowRegistrationRetry,
        extraWhere: `AND reason<>'private_replaced' AND attempt_id IN (SELECT attempt_id FROM ${handoffTable}
          WHERE status IN (${pureMode ? "'moving'," : ''}'prepared','publish_unknown'))` });
    },
    claimNext({ nowMs = Date.now(), smallOnly = false } = {}) {
      if (!validTime(nowMs)) throw new TypeError('Invalid publish clock');
      return transact(() => {
        const row = pureMode ? next.get(nowMs, smallOnly ? 1 : 0) : next.get(nowMs);
        if (!row) return { state: 'idle' };
        claim.run(row.attemptId);
        return { state: 'claimed', attemptId: row.attemptId,
          version: check.get(row.attemptId).version };
      });
    },
    recordResult({ attemptId, version, state, reason = null, detailReason = null, fileIndex = null, checkedMs }) {
      if (!validId(attemptId) || !validId(version) || !validTime(checkedMs) ||
          !['held', 'publish_unknown', 'published_observed'].includes(state) ||
          (state === 'held' ? !validReason(reason) : reason !== null) ||
          (detailReason !== null && (state !== 'held' || !validReason(detailReason)))) {
        throw new TypeError('Invalid publish result');
      }
      if (!validTime(checkedMs + MISSING_REGISTRATION_RECHECK_MS)) throw new TypeError('Invalid publish clock');
      return transact(() => {
        if (fileIndex!==null && (!pureMode || state!=='held' || !Number.isSafeInteger(fileIndex) || fileIndex<0))
          throw new TypeError('Invalid publication file');
        const { run, key } = reasonRun(attemptId, version, state, reason, detailReason, fileIndex);
        const status = handoff.get(attemptId)?.status;
        const due = state === 'publish_unknown' ? checkedMs + 60_000 :
          pureMode && state === 'held' && reason === 'move_outcome_unknown' &&
            run <= 12 ? checkedMs + 60_000 :
          state === 'held' && reason === 'service_stopping' ? checkedMs + UNCERTAIN_RETRY_MS :
          state === 'held' && PREFLIGHT_PUBLISH_HOLDS.includes(reason)
            ? checkedMs + MOUNT_RETRY_MS :
          pureMode && status==='prepared' && reason==='manifest_changed' && db.prepare("SELECT 1 FROM pure_move_intents WHERE attempt_id=? AND json_array_length(manifest_json,'$.files')=1").get(attemptId) ?
              checkedMs+(detailReason==='replacement_scope_check_pending'?60_000:
                ['import_activity_unverified','metadata_reader_busy','availability_unavailable','availability_evidence_stale'].includes(detailReason)?
                  MOUNT_RETRY_MS:MISSING_REGISTRATION_RECHECK_MS) :
          pureMode && status === 'prepared' && registrationMissing(reason, detailReason) &&
            run > MISSING_REGISTRATION_FAST_RETRIES ? checkedMs + MISSING_REGISTRATION_RECHECK_MS :
          pureMode && state === 'held' && ['extra_identity_unavailable', 'attempt_unavailable',
            'ed2k_boundary_mode_unverified'].includes(reason)
            ? checkedMs + transientRetryDelayMs(run) :
          pureMode && state === 'held' && reason === 'publish_outcome_unknown' &&
            run <= 12 ? checkedMs + MOUNT_RETRY_MS :
          state === 'held' && RETRYABLE_HOLDS.has(reason) && run === 1
            ? checkedMs + RETRY_MS : null;
        if ((state === 'publish_unknown' && status !== 'publish_unknown') ||
            (state === 'published_observed' && status !== 'published_observed') ||
            (state === 'held' && ![...(pureMode ? ['moving'] : []),
              'prepared', 'publish_unknown'].includes(status))) {
          return held('outcome_changed');
        }
        return save.run(state, reason, checkedMs, due, run, detailReason, key,
          PREFLIGHT_PUBLISH_HOLDS.includes(reason) ? prior.get(attemptId,version)?.fileIndex ?? null : fileIndex,
          attemptId, version).changes === 1
          ? { state: 'recorded' } : held('stale_claim');
      });
    },
    getResult(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid publish attempt');
      const row = check.get(attemptId);
      if (!row) return null;
      if (row.detailReason === null) delete row.detailReason;
      return row;
    },
    listReviewNeeded({ afterAttemptId = 0, limit = 20 } = {}) {
      if (!Number.isSafeInteger(afterAttemptId) || afterAttemptId < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new TypeError('Invalid publish review page');
      }
      return reviewNeeded.all(afterAttemptId, limit).map(row => {
        if (row.detailReason === null) delete row.detailReason;
        return { ...row };
      });
    },
    reconcileUnresolved({ nowMs = Date.now(), limit = 20 } = {}) {
      if (!validTime(nowMs) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new TypeError('Invalid publish reconciliation');
      }
      return transact(() => {
        const resolved = [];
        const remaining = [];
        let afterId = 0;
        while (true) {
          const rows = unresolved.all(afterId, limit);
          if (rows.length === 0) break;
          for (const row of rows) {
            const status = handoff.get(row.attemptId)?.status;
            const state = status === 'prepared' || (pureMode && status === 'moving') ? 'held' :
              status === 'publish_unknown' ? 'publish_unknown' :
              status === 'published_observed' ? 'published_observed' : null;
            if (!state) { remaining.push(row.attemptId); continue; }
            const reason = state === 'held' ? 'interrupted_before_publish' : null;
            const due = state === 'held' ? nowMs + UNCERTAIN_RETRY_MS :
              state === 'publish_unknown' ? nowMs : null;
            const { run, key } = reasonRun(row.attemptId, row.version, state, reason, null);
            if ((due !== null && !validTime(due)) ||
                save.run(state, reason, nowMs, due, run, null, key, null,
                  row.attemptId, row.version).changes !== 1) {
              remaining.push(row.attemptId); continue;
            }
            resolved.push(row.attemptId);
          }
          afterId = rows.at(-1).attemptId;
          if (rows.length < limit) break;
        }
        return { state: 'reviewed', resolved, held: remaining };
      });
    },
    close() { db.close(); },
  };
}

export function createHandoffPublishWorker({ queue, processAttempt,
  now = Date.now } = {}) {
  if (typeof queue?.claimNext !== 'function' ||
      typeof queue?.recordResult !== 'function' ||
      typeof processAttempt !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid handoff publish worker');
  }
  let busy = false;
  return {
    async runOnce() {
      if (busy) return held('publish_in_progress');
      busy = true;
      try {
        let receipt;
        try { receipt = queue.claimNext({ nowMs: now() }); }
        catch (error) { return heldAfter(error, 'queue_unavailable'); }
        if (receipt.state === 'idle') return receipt;
        let result;
        try { result = await processAttempt({ attemptId: receipt.attemptId }); }
        catch (error) { result = heldAfter(error, 'worker_unavailable'); }
        const state = ['publish_unknown', 'published_observed'].includes(result?.state)
          ? result.state : 'held';
        const reason = state === 'held' && validReason(result?.reason)
          ? result.reason : state === 'held' ? 'worker_unavailable' : null;
        try {
          const saved = queue.recordResult({ attemptId: receipt.attemptId,
            version: receipt.version, state, reason, checkedMs: now(),
            ...(state==='held' && Number.isSafeInteger(result?.fileIndex) ? {fileIndex:result.fileIndex} : {}),
            ...(state === 'held' && validReason(result?.detailReason) ? { detailReason: result.detailReason } : {}) });
          if (saved.state !== 'recorded') return held('queue_unavailable');
        } catch (error) { return heldAfter(error, 'queue_unavailable'); }
        return { state: 'processed', attemptId: receipt.attemptId,
          result: state === 'held' ? held(reason) : { state } };
      } finally { busy = false; }
    },
  };
}
