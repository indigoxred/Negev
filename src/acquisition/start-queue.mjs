import { activeRequestOwnerSql } from './request-owner.mjs';
import { DatabaseSync } from 'node:sqlite';
import { acquireAttemptOperation } from './attempt-operation-ownership.mjs';
import { LIVE_ATTEMPTS, START_ATTEMPTS } from './live-attempts.mjs';
import { orphanedPrestartAttemptsSql, ORPHANED_PRESTART_REASON,
  ORPHANED_PRESTART_REVIEW } from './orphaned-prestart-attempts.mjs';
import { TRANSIENT_START_HOLDS, START_SESSION_RETRY_HOLDS,
  START_METADATA_RETRY_HOLDS, actOnReviewHold, isTransientStartHold,
  ensureOperatorReviewLog, reviveTransientHolds, transientRetryDelayMs } from './stage-hold-policy.mjs';
import { heldReporter } from '../runtime/held-diagnostics.mjs';
// A parked start check an admin may act on: its attempt is still live (see
// live-attempts.mjs) and has not crossed the start boundary.
const REVIEWABLE_START = `AND attempt_id IN (SELECT id FROM ${LIVE_ATTEMPTS} l)
  AND NOT EXISTS (SELECT 1 FROM acquisition_starts x
    WHERE x.attempt_id=start_checks.attempt_id)`;

const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/start-queue');
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const validReason = (value) => typeof value === 'string' &&
  /^[a-z][a-z0-9_]{0,79}$/.test(value);
const RETRY_MS = 30 * 60_000;
const SESSION_RETRY_MS = 60_000;
const IMPORT_RETRY_MS = 5 * 60_000;
const INTERRUPTED_RETRY_MS = 5 * 60_000;

// One stopped torrent per explicit tick. Only a guarded start coordinator may
// be supplied as processAttempt. A saved start intent excludes that attempt
// forever; qBittorrent activity and completion need separate observations.
export function openStartQueue(dbPath, { acquisitions = null } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('Durable start queue path required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    for (const table of ['requests', 'acquisition_attempts', 'acquisition_starts',
      'acquisition_releases', 'acquisition_rejections', 'acquisition_retirements']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        throw new TypeError('Acquisition ledgers must be initialized first');
      }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS start_checks (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      version INTEGER NOT NULL CHECK(version>0),
      state TEXT CHECK(state IN ('held','start_unknown')),
      reason TEXT,
      checked_ms INTEGER CHECK(checked_ms>=0),
      next_due_ms INTEGER CHECK(next_due_ms>=0)
    ) STRICT`);
    if(!db.prepare('PRAGMA table_info(start_checks)').all().some(c=>c.name==='title_policy_revision')){
      db.exec('ALTER TABLE start_checks ADD COLUMN title_policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(title_policy_revision>=0)');
    }
    if(!db.prepare('PRAGMA table_info(start_checks)').all().some(c=>c.name==='storage_policy_revision')){
      db.exec('ALTER TABLE start_checks ADD COLUMN storage_policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(storage_policy_revision>=0)');
    }
    if (!db.prepare('PRAGMA table_info(start_checks)').all().some(c => c.name === 'first_time_policy_revision')) {
      db.exec('ALTER TABLE start_checks ADD COLUMN first_time_policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(first_time_policy_revision>=0)');
    }
    // Older collectors collapsed outages and positive ownership into the same
    // reason. Recheck each old parked row once through all normal start gates.
    // A fresh positive conflict must remain reviewable across future restarts.
    reviveTransientHolds(db, { stage: 'start', table: 'start_checks',
      reasons: ['public_probe_unverified', 'target_not_proven_unimported'],
      extraWhere: `${REVIEWABLE_START} AND first_time_policy_revision=0` });
    db.exec('UPDATE start_checks SET first_time_policy_revision=1 WHERE first_time_policy_revision=0');
    // v338 still collapsed a failed source-list read into the decisive-source
    // reason. Re-observe those legacy rows once, through every normal gate.
    // New checks carry revision 2 so actual source mismatches stay in review.
    reviveTransientHolds(db, { stage: 'start', table: 'start_checks',
      reasons: ['public_probe_unverified'],
      extraWhere: `${REVIEWABLE_START} AND first_time_policy_revision<2` });
    db.exec('UPDATE start_checks SET first_time_policy_revision=2 WHERE first_time_policy_revision<2');
    if (!db.prepare('PRAGMA table_info(start_checks)').all().some(c => c.name === 'selection_policy_revision')) {
      db.exec('ALTER TABLE start_checks ADD COLUMN selection_policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(selection_policy_revision>=0)');
    }
    reviveTransientHolds(db, { stage: 'start', table: 'start_checks',
      reasons: ['file_plan_mismatch', 'unexpected_selected_file', 'target_already_available', 'target_not_proven_unimported'],
      extraWhere: `${REVIEWABLE_START} AND selection_policy_revision=0` });
    db.exec('UPDATE start_checks SET selection_policy_revision=1 WHERE selection_policy_revision=0');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_group_extras'").get()) {
      reviveTransientHolds(db, { stage: 'start', table: 'start_checks', reasons: ['target_already_available'],
        extraWhere: `${REVIEWABLE_START} AND selection_policy_revision<3 AND EXISTS (
          SELECT 1 FROM request_group_extras e JOIN acquisition_bonus_files b
            ON b.attempt_id=e.pack_attempt_id AND b.anidb_id=e.anidb_id AND b.episode_id=e.episode_id
          WHERE e.pack_attempt_id=start_checks.attempt_id AND b.status='selected' AND b.active=1)` });
    }
    const releaseControl = "CASE WHEN json_valid(r.release_control) THEN r.release_control ELSE '{}' END";
    if (db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name='release_control'").get()) {
      // Earlier future-only checks parked a late date under the same reason
      // as missing consent. Give plausibly postponed work one guarded turn.
      reviveTransientHolds(db, { stage: 'start', table: 'start_checks', reasons: ['release_selection_pending'],
        extraWhere: `${REVIEWABLE_START} AND selection_policy_revision<4 AND EXISTS (
          SELECT 1 FROM acquisition_attempts a JOIN requests r ON r.id=a.request_id
          WHERE a.id=start_checks.attempt_id AND r.cancelled_ms IS NULL
            AND r.monitor_future=1 AND json_extract(${releaseControl},'$.mode')='auto'
            AND json_type(${releaseControl},'$.futureOnlyOptedInOn')='text'
            AND json_type(${releaseControl},'$.futureOnlyExcludedEpisodeIds')='array'
            AND NOT EXISTS (
              SELECT 1 FROM acquisition_target_claims c
                JOIN json_each(${releaseControl},'$.futureOnlyExcludedEpisodeIds') e ON e.value=c.episode_id
              WHERE c.attempt_id=a.id))` });
    }
    db.exec('UPDATE start_checks SET selection_policy_revision=4 WHERE selection_policy_revision<4');
    // Old properties-read failures were indistinguishable from actual storage
    // mismatches. Authorise one fresh observation, never a start or guard bypass.
    db.exec(`UPDATE start_checks SET next_due_ms=MIN(COALESCE(next_due_ms,checked_ms+60000),checked_ms+60000)
      WHERE state='held' AND reason='storage_path_unverified' AND storage_policy_revision=0
        AND checked_ms IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM acquisition_starts s WHERE s.attempt_id=start_checks.attempt_id);
      UPDATE start_checks SET storage_policy_revision=1 WHERE storage_policy_revision=0`);
    // Revisit only pre-correction title decisions once. Fresh genuine conflicts
    // retain their normal terminal review; an existing start intent still wins.
    db.exec(`UPDATE start_checks SET next_due_ms=MIN(COALESCE(next_due_ms,checked_ms+60000),checked_ms+60000)
      WHERE state='held' AND reason='related_installment_mismatch' AND title_policy_revision<2 AND checked_ms IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM acquisition_starts s WHERE s.attempt_id=start_checks.attempt_id);
      UPDATE start_checks SET title_policy_revision=2 WHERE title_policy_revision<2`);
    db.exec(`UPDATE start_checks SET next_due_ms=MIN(COALESCE(next_due_ms,checked_ms+60000),checked_ms+60000)
      WHERE state='held' AND reason='provider_unavailable' AND checked_ms IS NOT NULL`);
    // Earlier builds treated a busy metadata reader as a thirty-minute hold.
    // Bring only that transient condition forward on reopen.
    db.exec(`UPDATE start_checks SET next_due_ms=MIN(COALESCE(next_due_ms,checked_ms+60000),
      checked_ms+60000) WHERE state='held' AND reason IN ('metadata_reader_busy','availability_evidence_stale','import_activity_unverified')
      AND checked_ms IS NOT NULL AND (next_due_ms IS NULL OR next_due_ms>checked_ms+60000)`);
    // The old first-check fallback scheduled even an observed identity
    // contradiction. Keep the evidence and claims, and preserve an explicit
    // operator retry only for the exact check it authorised.
    ensureOperatorReviewLog(db);
    db.exec(`UPDATE start_checks SET next_due_ms=NULL
      WHERE version=1 AND state='held' AND reason='file_wrong_identity'
        AND next_due_ms IS NOT NULL ${REVIEWABLE_START}
        AND NOT EXISTS (SELECT 1 FROM operator_review_actions o
          WHERE o.stage='start' AND o.action='retry' AND o.attempt_id=start_checks.attempt_id
            AND o.check_version=start_checks.version AND o.reason=start_checks.reason
            AND o.checked_ms=start_checks.checked_ms AND o.acted_ms=start_checks.next_due_ms)`);
    // Earlier builds parked a transient start hold in terminal review after
    // any earlier claim of the same attempt. Give those rows one more paced
    // turn; each is logged so the change can be undone exactly.
    reviveTransientHolds(db, { stage: 'start', table: 'start_checks',
      reasons: TRANSIENT_START_HOLDS, extraWhere: REVIEWABLE_START });
  } catch (error) { db.close(); throw error; }

  const next = db.prepare(`SELECT a.id AS attemptId FROM ${START_ATTEMPTS} a
    LEFT JOIN acquisition_starts s ON s.attempt_id=a.id
    LEFT JOIN acquisition_request_suspensions hold ON hold.request_id=a.request_id
    LEFT JOIN start_checks c ON c.attempt_id=a.id
    WHERE a.status IN ('dispatch_unknown','torrent_observed') AND
      hold.request_id IS NULL AND ${activeRequestOwnerSql(db, 'a.request_id')} AND
      s.attempt_id IS NULL AND
      (c.attempt_id IS NULL OR (c.state='held' AND c.next_due_ms<=?)) AND a.id>?
    ORDER BY a.id LIMIT 1`);
  const claim = db.prepare(`INSERT INTO start_checks
    (attempt_id,version,state,reason,checked_ms,next_due_ms,title_policy_revision,storage_policy_revision,first_time_policy_revision,selection_policy_revision)
    VALUES (?,1,NULL,NULL,NULL,NULL,2,1,2,4) ON CONFLICT(attempt_id) DO UPDATE SET
    version=version+1,state=NULL,reason=NULL,checked_ms=NULL,next_due_ms=NULL,title_policy_revision=2,storage_policy_revision=1,first_time_policy_revision=2,selection_policy_revision=4`);
  const check = db.prepare(`SELECT attempt_id AS attemptId,version,state,reason,
    checked_ms AS checkedMs,next_due_ms AS nextDueMs
    FROM start_checks WHERE attempt_id=?`);
  const start = db.prepare('SELECT status FROM acquisition_starts WHERE attempt_id=?');
  const save = db.prepare(`UPDATE start_checks SET state=?,reason=?,checked_ms=?,next_due_ms=?
    WHERE attempt_id=? AND version=? AND state IS NULL`);
  const unresolved = db.prepare(`SELECT attempt_id AS attemptId,version FROM start_checks
    WHERE attempt_id>? AND state IS NULL ORDER BY attempt_id LIMIT ?`);
  // Restoring an owner ends the reason for this release. An unsent removal
  // can return to normal start, while any uncertain send keeps its journal.
  const clearRestoredOwnerIntent = db.prepare(`DELETE FROM acquisition_stall_retirement_intents
    WHERE status='requested' AND owner_unavailable=1 AND EXISTS (
      SELECT 1 FROM acquisition_attempts a
      WHERE a.id=acquisition_stall_retirement_intents.attempt_id
        AND a.status='torrent_observed' AND ${activeRequestOwnerSql(db, 'a.request_id')}
        AND NOT EXISTS (SELECT 1 FROM acquisition_starts s WHERE s.attempt_id=a.id)
    )`);
  const reviewNeeded = () => db.prepare(`SELECT c.attempt_id AS attemptId,
      c.reason,c.checked_ms AS checkedMs FROM start_checks c
      JOIN ${LIVE_ATTEMPTS} a ON a.id=c.attempt_id
      WHERE c.attempt_id>?1 AND c.state='held' AND c.next_due_ms IS NULL
        AND ${activeRequestOwnerSql(db, 'a.request_id')}
        AND NOT EXISTS (SELECT 1 FROM acquisition_starts s WHERE s.attempt_id=a.id)
    UNION ALL
    SELECT a.id,'${ORPHANED_PRESTART_REASON}',a.updated_ms
      FROM (${orphanedPrestartAttemptsSql(db)}) a WHERE a.id>?1
        AND NOT EXISTS (SELECT 1 FROM acquisition_stall_retirement_intents i
          WHERE i.attempt_id=a.id AND i.status='delete_unknown')
    ORDER BY attemptId LIMIT ?2`);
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
  const operations = new Map();
  const releaseOperation = (attemptId) => {
    operations.get(attemptId)?.(); operations.delete(attemptId);
  };
  return {
    releaseOperation,
    // Admin: give a parked start check one more guarded turn now.
    retryReview({ attemptId, actorId, nowMs = Date.now() } = {}) {
      return actOnReviewHold(db, { stage: 'start', table: 'start_checks',
        attemptId, actorId, nowMs, action: 'retry', extraWhere: `${REVIEWABLE_START}
          AND ${activeRequestOwnerSql(db, '(SELECT a.request_id FROM acquisition_attempts a WHERE a.id=start_checks.attempt_id)')}` });
    },
    // Admin: record that this parked, never-started attempt may be released.
    // The guarded prestart retirement still removes the stopped torrent and
    // proves its staging folder empty before any episode claim is freed.
    recordReleaseRequest({ attemptId, actorId, nowMs = Date.now() } = {}) {
      if (!validId(attemptId) || !validId(actorId) || !validTime(nowMs)) {
        throw new TypeError('Invalid review action');
      }
      ensureOperatorReviewLog(db);
      const orphanAction = transact(() => {
        const row = db.prepare(`SELECT a.updated_ms FROM (${orphanedPrestartAttemptsSql(db)}) a
          WHERE a.id=? AND NOT EXISTS (SELECT 1 FROM acquisition_stall_retirement_intents i
            WHERE i.attempt_id=a.id AND i.status='delete_unknown')`).get(attemptId);
        if (!row) return null;
        if (!db.prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND disabled=0").get(actorId)) {
          return held('admin_required');
        }
        if (nowMs < row.updated_ms) return held('not_in_review');
        db.prepare(`INSERT INTO operator_review_actions
          (stage,attempt_id,check_version,action,reason,checked_ms,actor_id,acted_ms)
          VALUES (?,?,1,'release',?,?,?,?)`).run(ORPHANED_PRESTART_REVIEW,
          attemptId, ORPHANED_PRESTART_REASON, row.updated_ms, actorId, nowMs);
        return { state: 'release_recorded', version: 1 };
      });
      if (orphanAction) return orphanAction;
      return actOnReviewHold(db, { stage: 'start', table: 'start_checks',
        attemptId, actorId, nowMs, action: 'release', extraWhere: `${REVIEWABLE_START}
          AND ${activeRequestOwnerSql(db, '(SELECT a.request_id FROM acquisition_attempts a WHERE a.id=start_checks.attempt_id)')}` });
    },
    claimNext({ nowMs = Date.now() } = {}) {
      if (!validTime(nowMs)) throw new TypeError('Invalid start clock');
      return transact(() => {
        clearRestoredOwnerIntent.run();
        let afterId = 0;
        while (true) {
          const row = next.get(nowMs, afterId);
          if (!row) return { state: 'idle' };
          afterId = row.attemptId;
          const release = acquisitions ?
            acquireAttemptOperation(acquisitions, row.attemptId) : () => {};
          if (!release) continue;
          try {
            claim.run(row.attemptId);
            operations.set(row.attemptId, release);
            return { state: 'claimed', attemptId: row.attemptId,
              version: check.get(row.attemptId).version };
          } catch (error) { release(); throw error; }
        }
      });
    },
    recordResult({ attemptId, version, state, reason = null, checkedMs }) {
      if (!validId(attemptId) || !validId(version) || !validTime(checkedMs) ||
          !['held', 'start_unknown'].includes(state) ||
          (state === 'held' ? !validReason(reason) : reason !== null)) {
        throw new TypeError('Invalid start result');
      }
      const sessionRetry = START_SESSION_RETRY_HOLDS.includes(reason);
      const metadataRetry = START_METADATA_RETRY_HOLDS.includes(reason);
      const due = state === 'held' && sessionRetry
        ? checkedMs + SESSION_RETRY_MS :
        state === 'held' && metadataRetry
          ? checkedMs + (version === 1 ? 60_000 :
            version === 2 ? 120_000 : 300_000) :
        state === 'held' && reason === 'import_quiet_window_unverified'
          ? checkedMs + IMPORT_RETRY_MS :
        // A failed observation never becomes terminal review; it backs off.
        state === 'held' && isTransientStartHold(reason)
          ? checkedMs + transientRetryDelayMs(version) :
        state === 'held' && version === 1 && reason !== 'file_wrong_identity' ? checkedMs + RETRY_MS : null;
      if (due !== null && !validTime(due)) throw new TypeError('Invalid start clock');
      return transact(() => {
        const intent = start.get(attemptId);
        if ((state === 'start_unknown') !== Boolean(intent)) return held('outcome_changed');
        return save.run(state, reason, checkedMs, due, attemptId, version).changes === 1
          ? { state: 'recorded' } : held('stale_claim');
      });
    },
    getResult(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid start attempt');
      return check.get(attemptId) ?? null;
    },
    listReviewNeeded({ afterAttemptId = 0, limit = 20 } = {}) {
      if (!Number.isSafeInteger(afterAttemptId) || afterAttemptId < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 21) {
        throw new TypeError('Invalid start review page');
      }
      return reviewNeeded().all(afterAttemptId, limit).map((row) => ({ ...row }));
    },
    reconcileUnresolved({ nowMs = Date.now(), limit = 20 } = {}) {
      if (!validTime(nowMs) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new TypeError('Invalid start reconciliation');
      }
      return transact(() => {
        const resolved = [];
        const remaining = [];
        let afterId = 0;
        while (true) {
          const rows = unresolved.all(afterId, limit);
          if (rows.length === 0) break;
          for (const row of rows) {
            const state = start.get(row.attemptId) ? 'start_unknown' : 'held';
            const reason = state === 'held' ? 'interrupted_before_intent' : null;
            const due = state === 'held' ? nowMs + INTERRUPTED_RETRY_MS : null;
            if (due !== null && !validTime(due)) {
              remaining.push(row.attemptId); continue;
            }
            if (save.run(state, reason, nowMs, due,
              row.attemptId, row.version).changes === 1) resolved.push(row.attemptId);
            else remaining.push(row.attemptId);
          }
          afterId = rows.at(-1).attemptId;
          if (rows.length < limit) break;
        }
        return { state: 'reviewed', resolved, held: remaining };
      });
    },
    close() {
      for (const attemptId of operations.keys()) releaseOperation(attemptId);
      db.close();
    },
  };
}

export function createStartWorker({ queue, processAttempt, now = Date.now } = {}) {
  if (typeof queue?.claimNext !== 'function' ||
      typeof queue?.recordResult !== 'function' ||
      typeof processAttempt !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid start worker');
  }
  let busy = false;
  return {
    async runOnce() {
      if (busy) return held('start_in_progress');
      busy = true;
      let claim;
      try {
        try { claim = queue.claimNext({ nowMs: now() }); }
        catch (error) { return heldAfter(error, 'queue_unavailable'); }
        if (claim.state === 'idle') return claim;
        let result;
        try { result = await processAttempt({ attemptId: claim.attemptId }); }
        catch (error) { result = heldAfter(error, 'worker_unavailable'); }
        const retired = result?.state === 'retired_prestart_mismatch';
        const state = result?.state === 'start_unknown' ? 'start_unknown' : 'held';
        const reason = state === 'held' && validReason(result?.reason)
          ? result.reason : retired ? 'selected_pack_retired' : state === 'held' ? 'worker_unavailable' : null;
        try {
          const saved = queue.recordResult({ attemptId: claim.attemptId,
            version: claim.version, state, reason, checkedMs: now() });
          if (saved.state !== 'recorded') return held('queue_unavailable');
        } catch (error) { return heldAfter(error, 'queue_unavailable'); }
        return { state: 'processed', attemptId: claim.attemptId,
          result: retired ? result : state === 'held' ? held(reason) : { state } };
      } finally {
        if (claim?.state === 'claimed') queue.releaseOperation?.(claim.attemptId);
        busy = false;
      }
    },
  };
}
