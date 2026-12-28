import { validSplitComponents } from './split-episode-proof.mjs';
import { directAvailabilityQueries } from './direct-availability-queries.mjs';
import { currentMultipartMetadata, MULTIPART_METADATA_VERSION } from './multipart-proof-components.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createWitnessRevisions } from './witness-revisions.mjs';
import { indexedScalarPlayable } from './current-file-proof-read.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const validProof = (proof) => validId(proof?.fileId) &&
  validId(proof.libraryId) && validId(proof.ratingKey) &&
  validId(proof.partId) &&
  [undefined, 'alternate_card'].includes(proof.presentation) &&
  (proof.splitEpisode === true ? validSplitComponents(proof) && proof.parts.every(part=>part.metadataVersion===MULTIPART_METADATA_VERSION) :
    proof.parts === undefined || (Array.isArray(proof.parts) && proof.parts.length>=2 && proof.parts.length<=8 &&
    proof.parts.every((part,i)=>part?.metadataVersion===MULTIPART_METADATA_VERSION && [part?.fileId,part?.libraryId,part?.ratingKey,part?.partId,part?.mediaId].every(validId) &&
      part.libraryId===proof.libraryId && part.ratingKey===proof.ratingKey && part.mediaId===proof.mediaId &&
      part.partIndex===i && part.partCount===proof.parts.length) &&
    ['fileId','partId'].every(key=>new Set(proof.parts.map(part=>part[key])).size===proof.parts.length)));
const positiveLifetimeMs = 30 * 60_000;
const retryMs = 5 * 60_000;
const supplementalRetryMs = 24 * 60 * 60_000;
const freshEventRetryMs = 30_000;
const freshEventWindowMs = 3 * 60_000;
const recentEventRetryMs = 30 * 60_000;
const leaseMs = 10 * 60_000;

// Shoko changes invalidate cached public proof. Inventory alone never creates
// an Available status; only the exact public Plex observer can do that.
export function openDirectAvailabilityQueue(dbPath, { evidenceTrusted = () => true } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' || typeof evidenceTrusted !== 'function') {
    throw new TypeError('Durable direct availability database required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS direct_availability_fairness (
      id INTEGER PRIMARY KEY CHECK(id=1),
      prefer_new INTEGER NOT NULL CHECK(prefer_new IN (0,1))
    ) STRICT`);
    // Keep the existing fairness table compatible with older releases.
    db.exec(`CREATE TABLE IF NOT EXISTS direct_availability_retry_turn (
      id INTEGER PRIMARY KEY CHECK(id=1),
      prefer_retry INTEGER NOT NULL CHECK(prefer_retry IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS direct_availability_pending_turn (
      id INTEGER PRIMARY KEY CHECK(id=1),
      prefer_pending INTEGER NOT NULL CHECK(prefer_pending IN (0,1))
    ) STRICT;
    INSERT INTO direct_availability_pending_turn VALUES(1,1) ON CONFLICT(id) DO NOTHING;
    INSERT INTO direct_availability_fairness VALUES(1,1) ON CONFLICT(id) DO NOTHING;
    INSERT INTO direct_availability_retry_turn VALUES(1,1) ON CONFLICT(id) DO NOTHING`);
    db.exec(`CREATE TABLE IF NOT EXISTS direct_availability_targets (
      anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
      episode_id INTEGER NOT NULL CHECK(episode_id>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      due_ms INTEGER NOT NULL CHECK(due_ms>=0),
      version INTEGER NOT NULL CHECK(version>0),
      priority INTEGER NOT NULL DEFAULT 0 CHECK(priority IN (0,1)),
      state TEXT NOT NULL CHECK(state IN ('pending','checking','available','unknown')),
      verified_ms INTEGER,
      proof_file_id INTEGER,
      proof_library_id INTEGER,
      proof_rating_key INTEGER,
      proof_part_id INTEGER,
      proof_presentation TEXT CHECK(proof_presentation IN ('alternate_card')),
      PRIMARY KEY(anidb_id,episode_id)
    ) STRICT`);
    const columns = new Set(db.prepare(`PRAGMA table_info(direct_availability_targets)`)
      .all().map((column) => column.name));
    for (const [name, declaration] of [
      ['priority', 'INTEGER NOT NULL DEFAULT 0 CHECK(priority IN (0,1))'],
      ['event_observed_ms', 'INTEGER CHECK(event_observed_ms>=0)'],
      ['interactive_until_ms', 'INTEGER NOT NULL DEFAULT 0'],
      ['proof_file_id', 'INTEGER'], ['proof_library_id', 'INTEGER'],
      ['proof_rating_key', 'INTEGER'], ['proof_part_id', 'INTEGER'],
      ['proof_presentation', "TEXT CHECK(proof_presentation IN ('alternate_card'))"],
      ['proof_components_json','TEXT'],
    ]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE direct_availability_targets
        ADD COLUMN ${name} ${declaration}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS direct_proof_file
      ON direct_availability_targets(proof_file_id) WHERE proof_file_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS direct_proof_card
      ON direct_availability_targets(proof_library_id,proof_rating_key) WHERE proof_library_id IS NOT NULL`);
    db.exec("CREATE INDEX IF NOT EXISTS direct_component_proofs ON direct_availability_targets(anidb_id,episode_id) WHERE state='available' AND proof_components_json IS NOT NULL");
    // Older positive rows have no durable file/card witness. Recheck them
    // before displaying Available under the proof-aware invalidation policy.
    db.exec(`UPDATE direct_availability_targets SET state='pending',
      due_ms=observed_ms,priority=1,version=version+1,verified_ms=NULL,
      proof_file_id=NULL,proof_library_id=NULL,proof_rating_key=NULL,
      proof_part_id=NULL
      WHERE state='available' AND (
        proof_file_id IS NULL OR proof_file_id<=0 OR
        proof_library_id IS NULL OR proof_library_id<=0 OR
        proof_rating_key IS NULL OR proof_rating_key<=0 OR
        proof_part_id IS NULL OR proof_part_id<=0)`);
    db.exec(`CREATE TABLE IF NOT EXISTS plex_card_change_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_id INTEGER NOT NULL CHECK(library_id>0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE INDEX IF NOT EXISTS plex_change_card
      ON plex_card_change_events(library_id,rating_key,id)`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_file_change_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL CHECK(file_id>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE INDEX IF NOT EXISTS shoko_change_file
      ON shoko_file_change_events(file_id,id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS direct_availability_due
      ON direct_availability_targets(due_ms,priority DESC,anidb_id,episode_id,observed_ms,version);
      CREATE INDEX IF NOT EXISTS direct_availability_unproved_due
      ON direct_availability_targets(due_ms,priority DESC,anidb_id,episode_id,observed_ms,version)
      WHERE state<>'available';
      CREATE INDEX IF NOT EXISTS direct_availability_pending_due
      ON direct_availability_targets(due_ms,anidb_id,episode_id)
      WHERE state='pending' AND priority=0;
      CREATE INDEX IF NOT EXISTS direct_availability_interactive_due
      ON direct_availability_targets(due_ms,anidb_id,episode_id,interactive_until_ms,observed_ms,version,priority)
      WHERE interactive_until_ms>0;
      CREATE INDEX IF NOT EXISTS direct_availability_priority_observations
      ON direct_availability_targets(observed_ms DESC,anidb_id,episode_id,due_ms,version,priority)
      WHERE state IN ('pending','unknown') AND priority=1 AND interactive_until_ms=0;
      CREATE INDEX IF NOT EXISTS direct_event_backlog ON direct_availability_targets(due_ms,anidb_id,episode_id)
      WHERE state IN ('pending','unknown') AND priority=1 AND interactive_until_ms=0 AND event_observed_ms IS NOT NULL;
      DROP INDEX IF EXISTS direct_availability_new_arrivals;
      DROP INDEX IF EXISTS direct_availability_pending_arrivals;
      DROP INDEX IF EXISTS direct_availability_priority_due`);
  } catch (error) { db.close(); throw error; }
  const witnessRevisions=createWitnessRevisions(db);
  const scalarPlayable=indexedScalarPlayable(db,{libraryId:'proof_library_id',ratingKey:'proof_rating_key',partId:'proof_part_id'});
  const currentProof=`${currentMultipartMetadata('proof_components_json')}
    AND (proof_components_json IS NOT NULL OR (${scalarPlayable}))`;
  const find = db.prepare(`SELECT observed_ms AS observedMs,due_ms AS dueMs,
    version,state,priority,event_observed_ms AS eventObservedMs,
    interactive_until_ms AS interactiveUntilMs,verified_ms AS verifiedMs,
    (${currentProof}) AS metadataCurrent,
    proof_presentation AS proofPresentation FROM direct_availability_targets
    WHERE anidb_id=? AND episode_id=?`);
  const insert = db.prepare(`INSERT INTO direct_availability_targets
    (anidb_id,episode_id,observed_ms,due_ms,version,priority,state,verified_ms,interactive_until_ms,event_observed_ms)
    VALUES (?,?,?, ?,1,?,'pending',NULL,?,?)`);
  const replace = db.prepare(`UPDATE direct_availability_targets SET
    observed_ms=?,due_ms=?,version=version+1,priority=?,interactive_until_ms=?,event_observed_ms=?,
    state=?,verified_ms=NULL,proof_file_id=NULL,
    proof_library_id=NULL,proof_rating_key=NULL,proof_part_id=NULL
    WHERE anidb_id=? AND episode_id=? AND observed_ms<=?`);
  const due = db.prepare(directAvailabilityQueries.due);
  const pendingDue = db.prepare(directAvailabilityQueries.pendingDue);
  const unprovedDue = db.prepare(directAvailabilityQueries.unprovedDue);
  const oldestPriority = db.prepare(directAvailabilityQueries.oldestPriority);
  const newestPriority = db.prepare(directAvailabilityQueries.newestPriority);
  const interactiveDue = db.prepare(directAvailabilityQueries.interactiveDue);
  const fairness = db.prepare(`SELECT prefer_new AS preferNew,prefer_retry AS preferRetry,prefer_pending AS preferPending
    FROM direct_availability_fairness JOIN direct_availability_retry_turn USING(id)
      JOIN direct_availability_pending_turn USING(id) WHERE id=1`);
  const advanceFairness = db.prepare('UPDATE direct_availability_fairness SET prefer_new=1-prefer_new WHERE id=1');
  const advancePendingTurn = db.prepare('UPDATE direct_availability_pending_turn SET prefer_pending=1-prefer_pending WHERE id=1');
  const advanceRetryTurn = db.prepare('UPDATE direct_availability_retry_turn SET prefer_retry=1-prefer_retry WHERE id=1');
  const fromFile=Symbol('due file observation');
  const dueTarget = db.prepare(`SELECT observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority
    FROM direct_availability_targets WHERE anidb_id=? AND episode_id=?
    AND due_ms<=?`);
  const claim = db.prepare(`UPDATE direct_availability_targets SET
    state='checking',due_ms=?,version=version+1,
    priority=CASE WHEN event_observed_ms IS NULL THEN 0 ELSE priority END,verified_ms=NULL,
    proof_file_id=NULL,proof_library_id=NULL,proof_rating_key=NULL,
    proof_part_id=NULL
    WHERE anidb_id=? AND episode_id=? AND version=?`);
  const promote = db.prepare(`UPDATE direct_availability_targets SET
    priority=1,interactive_until_ms=?,due_ms=MIN(due_ms,?)
    WHERE anidb_id=? AND episode_id=? AND state='pending' AND (interactive_until_ms=0 OR interactive_until_ms<=?)`);
  const record = db.prepare(`UPDATE direct_availability_targets SET
    state=?,due_ms=?,priority=?,interactive_until_ms=0,verified_ms=?,proof_file_id=?,proof_library_id=?,
    proof_rating_key=?,proof_part_id=?,proof_presentation=?,proof_components_json=?
    WHERE anidb_id=? AND episode_id=?
    AND observed_ms=? AND version=? AND state='checking'`);
  const latestChange = db.prepare(`SELECT COALESCE(MAX(id),0) AS id
    FROM plex_card_change_events`);
  const latestShokoChange = db.prepare(`SELECT COALESCE(MAX(id),0) AS id
    FROM shoko_file_change_events`);
  const cardChanged = db.prepare(`SELECT id FROM plex_card_change_events
    WHERE library_id=? AND rating_key=? ORDER BY id DESC LIMIT 1`);
  const shokoChanged = db.prepare(`SELECT id FROM shoko_file_change_events
    WHERE file_id=? ORDER BY id DESC LIMIT 1`);
  const releaseChanged = db.prepare(`UPDATE direct_availability_targets SET
    state='pending',due_ms=?,priority=?,version=version+1
    WHERE anidb_id=? AND episode_id=? AND observed_ms=? AND version=?
      AND state='checking'`);
  const requeueClaim = (receipt, nowMs) => releaseChanged.run(nowMs, receipt.priority,
    receipt.target.anidbId, receipt.target.episodeId, receipt.observedMs, receipt.version);
  const positiveForAnime = db.prepare(`SELECT episode_id AS episodeId
    FROM direct_availability_targets WHERE anidb_id=? AND state='available'
    AND ${currentProof}
    AND verified_ms>? AND verified_ms<=? ORDER BY episode_id LIMIT 10001`);
  return {
    getWitnessVersion() { return witnessRevisions.version(); },
    isWitnessCurrent({target,proof,version} = {}) {
      const parts=proof?.parts??(proof?[proof]:[]);
      return validTime(version) && Array.isArray(parts) && parts.length>0 && parts.length<=8 &&
        parts.every(part=>validId(part?.fileId)&&validId(part.libraryId)&&validId(part.ratingKey)&&
          !witnessRevisions.changed(part,version,target)) &&
        (!proof?.parts || (validId(target?.anidbId) && validId(target.episodeId) && validId(parts[0]?.mediaId) &&
          !witnessRevisions.splitCandidatesChanged(parts,version) &&
          !parts.some(part=>witnessRevisions.multipartWithdrawn(target,part,version))));
    },
    getObservation({ anidbId, episodeId }) {
      if (!validId(anidbId) || !validId(episodeId)) {
        throw new TypeError('Invalid availability target');
      }
      const row = find.get(anidbId, episodeId);
      return row ? { observedMs: row.observedMs } : null;
    },
    enqueue({ anidbId, episodeId, observedMs, priority = 'reconcile' }) {
      if (!validId(anidbId) || !validId(episodeId) || !validTime(observedMs) ||
          !['reconcile', 'event', 'interactive'].includes(priority)) {
        throw new TypeError('Invalid Shoko availability observation');
      }
      const rank = priority === 'reconcile' ? 0 : 1;
      const interactiveUntil = priority === 'interactive' ? observedMs + 60_000 : 0;
      const event = priority === 'event';
      db.exec('BEGIN IMMEDIATE');
      try {
        const old = find.get(anidbId, episodeId);
        let changed = false;
        const eventObservedMs = event ? observedMs : old?.eventObservedMs ?? null;
        // Coalesce duplicate arrivals and clicks during an active lease.
        if (!old) {
          insert.run(anidbId, episodeId, observedMs, observedMs, rank, interactiveUntil, eventObservedMs);
          changed = true;
        } else if (priority === 'interactive' && old.state === 'pending') {
          changed = promote.run(interactiveUntil, observedMs, anidbId, episodeId, observedMs).changes === 1;
        } else if (!(priority === 'interactive' && old.state === 'checking' && old.dueMs > observedMs) &&
            !(event && old.eventObservedMs === observedMs) &&
            (observedMs > old.observedMs || rank === 1 && observedMs === old.observedMs)) {
          // Routine observations still fence stale proof. Keep an active
          // arrival's original age and retry due time across those updates.
          const keepArrival = priority === 'reconcile' && old.priority === 1 &&
            eventObservedMs !== null && observedMs - eventObservedMs < recentEventRetryMs;
          // Change events still invalidate an in-flight receipt. Keep the
          // member's original priority window for its new observation.
          const keepInteractive = priority !== 'interactive' && old.interactiveUntilMs > observedMs;
          const dueMs = keepArrival && !keepInteractive && old.state !== 'checking' ? old.dueMs : observedMs;
          const state = keepArrival && old.state === 'unknown' ? 'unknown' : 'pending';
          changed = replace.run(observedMs, dueMs, keepArrival || keepInteractive ? 1 : rank,
            keepInteractive ? old.interactiveUntilMs : interactiveUntil,
            eventObservedMs, state, anidbId, episodeId, observedMs).changes === 1;
        }
        db.exec('COMMIT');
        return { state: changed ? 'queued' : 'unchanged' };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    getStatus({ anidbId, episodeId, nowMs }) {
      if (!evidenceTrusted()) return {state:'unknown'};
      if (!validId(anidbId) || !validId(episodeId) || !validTime(nowMs)) {
        throw new TypeError('Invalid availability status query');
      }
      const row = find.get(anidbId, episodeId);
      return row?.state === 'available' && row.metadataCurrent===1 && validTime(row.verifiedMs) &&
        row.verifiedMs <= nowMs && row.verifiedMs + positiveLifetimeMs > nowMs
        ? { state: 'available', verifiedAtMs: row.verifiedMs,
          ...(row.proofPresentation === 'alternate_card'
            ? { presentation: 'alternate_card' } : {}) }
        : { state: 'unknown' };
    },
    getCoverage({ anidbId, episodeIds, nowMs }) {
      if (!evidenceTrusted()) return {verifiedTargets:0,targetCount:episodeIds?.length ?? 0};
      if (!validId(anidbId) || !validTime(nowMs) ||
          !Array.isArray(episodeIds) ||
          episodeIds.length > 10_000 || episodeIds.some((id) => !validId(id)) ||
          new Set(episodeIds).size !== episodeIds.length) {
        throw new TypeError('Invalid availability coverage query');
      }
      if (episodeIds.length === 0) return { verifiedTargets: 0, targetCount: 0 };
      const rows = positiveForAnime.all(anidbId,
        nowMs - positiveLifetimeMs, nowMs);
      const positives = rows.length > 10_000 ? new Set() :
        new Set(rows.map((row) => row.episodeId));
      return { verifiedTargets: episodeIds.filter((id) => positives.has(id)).length,
        targetCount: episodeIds.length };
    },
    getRecentAvailableIds({ anidbId, nowMs }) {
      if (!evidenceTrusted()) return [];
      if (!validId(anidbId) || !validTime(nowMs)) {
        throw new TypeError('Invalid availability coverage query');
      }
      const rows = positiveForAnime.all(anidbId,
        nowMs - positiveLifetimeMs, nowMs);
      return rows.length > 10_000 ? [] : rows.map((row) => row.episodeId);
    },
    claimNext({ nowMs }) {
      if (!validTime(nowMs)) throw new TypeError('Invalid availability clock');
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        // An arrival's short Plex retry shares its priority with new arrivals.
        // Interactive work keeps precedence. Give unproved work every other
        // ordinary turn in due order, so renewals cannot dominate it.
        const { preferNew, preferRetry, preferPending } = fairness.get();
        const interactive = interactiveDue.get(nowMs, nowMs);
        const latest = preferNew && !interactive ? newestPriority.get(nowMs) : null;
        // While arrivals keep coming, alternate fast turns with overdue
        // events. Use due time so a retry cannot jump its own backoff or
        // repeatedly take the slot from an earlier outstanding episode.
        const overdue = latest && !preferRetry && nowMs-latest.observedMs<recentEventRetryMs
          ? oldestPriority.get(nowMs-60_000) : null;
        const fast = interactive ?? overdue ?? latest;
        // Split retry turns between overdue pending work and oldest unproved
        // work. Don't accelerate repeated busy responses in their first minute.
        const row = fast ?? (preferRetry && preferPending ? pendingDue.get(nowMs - 60_000) : null) ??
          (preferRetry ? unprovedDue.get(nowMs) : null) ?? due.get(nowMs);
        if (!row) { db.exec('COMMIT'); begun = false; return { state: 'idle' }; }
        const changeId = latestChange.get().id;
        const shokoChangeId = latestShokoChange.get().id;
        const updated = claim.run(nowMs + leaseMs, row.anidbId,
          row.episodeId, row.version);
        if (updated.changes === 1) {
          advanceFairness.run();
          if (!fast && preferRetry) advancePendingTurn.run();
          if (!fast) advanceRetryTurn.run();
        }
        db.exec('COMMIT'); begun = false;
        if (updated.changes !== 1) return { state: 'idle' };
        return { state: 'claimed', target: { anidbId: row.anidbId,
          episodeId: row.episodeId }, observedMs: row.observedMs,
          eventObservedMs: row.eventObservedMs,
          version: row.version + 1, priority: row.priority,
          startedMs: nowMs, changeId,
          shokoChangeId,witnessVersion:witnessRevisions.version() };
      } catch (error) { if (begun) db.exec('ROLLBACK'); throw error; }
    },
    // A file-centric worker may reserve a few other episodes from the same
    // Shoko file before reading it. Each episode keeps its own version and
    // change-event fence; unrelated queue work is not claimed here.
    // Snapshot before the existing public read. A failed or partial file
    // observation must never take a lease or delay the normal direct check.
    beginFileObservation({anidbId,episodeId}, startedMs) {
      const row=dueTarget.get(anidbId,episodeId,startedMs);
      if(row?.priority!==1)return;
      const changeId=latestChange.get().id, shokoChangeId=latestShokoChange.get().id;
      const witnessVersion=witnessRevisions.version();
      return (proof,checkedMs)=>{
        if(!validProof(proof)||proof.parts||checkedMs<startedMs||checkedMs-startedMs>=leaseMs)return;
        return this.recordResult({claim:{...row,state:'claimed',target:{anidbId,episodeId},
          version:row.version+1,startedMs,changeId,shokoChangeId,witnessVersion,[fromFile]:true},
          state:'available',checkedMs,proof});
      };
    },
    claimAssociated({ targets, nowMs, limit = 3 }) {
      if (!validTime(nowMs) || !Array.isArray(targets) ||
          targets.length > 100 || !Number.isSafeInteger(limit) ||
          limit < 1 || limit > 3 || targets.some((target) =>
            !validId(target?.anidbId) || !validId(target.episodeId)) ||
          new Set(targets.map((target) =>
            `${target.anidbId}:${target.episodeId}`)).size !== targets.length) {
        throw new TypeError('Invalid associated availability targets');
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const changeId = latestChange.get().id;
        const shokoChangeId = latestShokoChange.get().id;
        const receipts = [];
        for (const target of targets) {
          if (receipts.length >= limit) break;
          const row = dueTarget.get(target.anidbId, target.episodeId, nowMs);
          if (!row || claim.run(nowMs + leaseMs, target.anidbId,
            target.episodeId, row.version).changes !== 1) continue;
          receipts.push({ state: 'claimed', target: { anidbId: target.anidbId,
            episodeId: target.episodeId }, observedMs: row.observedMs,
            eventObservedMs: row.eventObservedMs,
            version: row.version + 1, priority: row.priority,
            startedMs: nowMs, changeId,
            shokoChangeId,witnessVersion:witnessRevisions.version() });
        }
        db.exec('COMMIT'); begun = false;
        return receipts;
      } catch (error) { if (begun) db.exec('ROLLBACK'); throw error; }
    },
    retryBusy({ claim: receipt, nowMs }) {
      if (receipt?.state !== 'claimed' || !validId(receipt.target?.anidbId) ||
          !validId(receipt.target?.episodeId) || !validTime(receipt.observedMs) ||
          !validId(receipt.version) || ![0, 1].includes(receipt.priority) || !validTime(nowMs) ||
          nowMs < receipt.observedMs) {
        throw new TypeError('Invalid busy availability retry');
      }
      return requeueClaim(receipt, nowMs).changes === 1
        ? { state: 'held', reason: 'metadata_busy' }
        : { state: 'held', reason: 'stale_claim' };
    },
    recordResult({ claim: receipt, state, checkedMs, proof = null, backgroundDisposition = null }) {
      if (receipt?.state !== 'claimed' || !validId(receipt.target?.anidbId) ||
          !validId(receipt.target?.episodeId) || !validTime(receipt.observedMs) ||
          !validId(receipt.version) || !validTime(receipt.startedMs) ||
          ![0, 1].includes(receipt.priority) ||
          !validTime(receipt.changeId) ||
          !validTime(receipt.shokoChangeId) ||
          !['available', 'unknown'].includes(state) || !validTime(checkedMs) ||
          (proof !== null && (state !== 'available' || !validProof(proof))) ||
          (backgroundDisposition !== null && (state !== 'unknown' || receipt.priority !== 0 ||
            backgroundDisposition !== 'supplemental'))) {
        throw new TypeError('Invalid availability result');
      }
      if (checkedMs < receipt.observedMs || checkedMs < receipt.startedMs) {
        return { state: 'held', reason: 'clock_regressed' };
      }
      const eventAge = checkedMs - (receipt.eventObservedMs ?? receipt.observedMs);
      const freshEvent = state === 'unknown' && receipt.priority === 1 && eventAge < freshEventWindowMs;
      const retryDelay = backgroundDisposition === 'supplemental' ? supplementalRetryMs : retryMs;
      const dueMs = checkedMs + (state === 'available'
        ? positiveLifetimeMs : freshEvent ? freshEventRetryMs : retryDelay);
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        if(receipt[fromFile]){
          const {anidbId,episodeId}=receipt.target;
          const row=dueTarget.get(anidbId,episodeId,checkedMs);
          if(row?.priority!==1 || row.version+1!==receipt.version ||
             row.observedMs!==receipt.observedMs ||
             claim.run(checkedMs+leaseMs,anidbId,episodeId,row.version).changes!==1){
            db.exec('ROLLBACK');begun=false;
            return {state:'held',reason:'stale_claim'};
          }
        }
        const change = proof && cardChanged.get(proof.libraryId,
          proof.ratingKey);
        const fileChange = proof && (proof.parts ?? [proof]).map(part=>shokoChanged.get(part.fileId)).find(change=>change?.id>receipt.shokoChangeId);
        if (fileChange && fileChange.id > receipt.shokoChangeId) {
          requeueClaim(receipt, checkedMs);
          db.exec('COMMIT'); begun = false;
          return { state: 'held', reason: 'shoko_changed' };
        }
        if (change && change.id > receipt.changeId) {
          requeueClaim(receipt, checkedMs);
          db.exec('COMMIT'); begun = false;
          return { state: 'held', reason: 'card_changed' };
        }
        const multipart = proof?.parts;
        const observedVersion=proof?.observationVersion ?? receipt.witnessVersion ?? 0;
        if ((multipart && (witnessRevisions.splitCandidatesChanged(multipart,observedVersion) ||
            multipart.some(part=>witnessRevisions.multipartWithdrawn(receipt.target,part,observedVersion)))) ||
          (proof && (proof.parts??[proof]).some(part=>witnessRevisions.changed(part,receipt.witnessVersion??0,receipt.target)))) {
          requeueClaim(receipt, checkedMs);
          db.exec('COMMIT');begun=false;return {state:'held',reason:'source_generation_changed'};
        }
        const recentRetry = state === 'unknown' && receipt.priority === 1 && eventAge < recentEventRetryMs;
        const updated = record.run(state, dueMs, recentRetry ? 1 : 0,
          state === 'available' ? checkedMs : null,
          proof?.fileId ?? null, proof?.libraryId ?? null,
          proof?.ratingKey ?? null, proof?.partId ?? null,
          proof?.presentation ?? null,
          proof?.parts ? JSON.stringify(proof.parts) : null,
          receipt.target.anidbId, receipt.target.episodeId,
          receipt.observedMs, receipt.version);
        if(receipt[fromFile] && updated.changes!==1){
          db.exec('ROLLBACK');begun=false;
          return {state:'held',reason:'stale_claim'};
        }
        if (updated.changes === 1 && proof) witnessRevisions.publishProof(receipt.target, proof.parts ?? [proof]);
        db.exec('COMMIT'); begun = false;
        return updated.changes === 1 ? { state: 'recorded' } :
          { state: 'held', reason: 'stale_claim' };
      } catch (error) { if (begun) db.exec('ROLLBACK'); throw error; }
    },
    close() { db.close(); },
  };
}

// An explicit tick checks one target. No automatic timer or broad Plex scan.
export function createDirectAvailabilityWorker({ queue, observeTarget,
  now = Date.now, requireProof = false,
  onRecordedAvailable, backgroundDisposition = () => null } = {}) {
  if (typeof queue?.claimNext !== 'function' ||
      typeof queue?.recordResult !== 'function' ||
      typeof queue?.retryBusy !== 'function' ||
      typeof observeTarget !== 'function' || typeof now !== 'function' ||
      typeof requireProof !== 'boolean' || typeof backgroundDisposition !== 'function' ||
      (onRecordedAvailable !== undefined &&
        typeof onRecordedAvailable !== 'function')) {
    throw new TypeError('Invalid direct availability worker');
  }
  let busy = false;
  return {
    async runOnce() {
      if (busy) return { state: 'held', reason: 'check_in_progress' };
      busy = true;
      try {
        const receipt = queue.claimNext({ nowMs: now() });
        if (receipt.state === 'idle') return receipt;
        let outcome;
        let disposition = null;
        if (receipt.priority === 0) {
          try { disposition = backgroundDisposition(receipt.target); } catch { /* Fall through to the normal check. */ }
        }
        if (disposition !== 'supplemental') {
          try { outcome = await observeTarget(receipt.target, { routine: receipt.priority === 0 }); }
          catch { outcome = { state: 'unknown' }; }
          const suggested = outcome?.backgroundDisposition;
          disposition = receipt.priority === 0 && outcome?.state === 'unknown' &&
            suggested === 'supplemental' ? suggested : null;
        }
        if (outcome?.state === 'busy') {
          return queue.retryBusy({ claim: receipt, nowMs: now() });
        }
        const proof = outcome?.proof;
        const state = outcome?.state === 'available' &&
          (proof == null ? !requireProof : validProof(proof))
          ? 'available' : 'unknown';
        const saved = queue.recordResult({ claim: receipt, state,
          checkedMs: now(), proof: state === 'available'
            ? proof ?? null : null, backgroundDisposition: disposition });
        if (saved.state === 'recorded' && state === 'available' && proof) {
          onRecordedAvailable?.(proof, receipt.target, outcome);
        }
        return saved.state === 'recorded'
          ? { state: 'checked', target: receipt.target, result: state }
          : saved;
      } finally { busy = false; }
    },
  };
}

// Optional file-centric tick. The normal queue claim remains the entry point;
// up to three due episodes from one observed file are claimed before the
// fresh Shoko file read. Each result is independently proven and recorded.
export function createFileAvailabilityWorker({ queue, inventory,
  resolveKind, readCandidate, observeCandidate, observeFallback,
  now = Date.now, onRecordedAvailable } = {}) {
  if (typeof queue?.claimNext !== 'function' ||
      typeof queue?.claimAssociated !== 'function' ||
      typeof queue?.recordResult !== 'function' ||
      typeof queue?.retryBusy !== 'function' ||
      (onRecordedAvailable !== undefined &&
        typeof onRecordedAvailable !== 'function') ||
      typeof inventory?.getObservedFileIds !== 'function' ||
      typeof inventory?.getFile !== 'function' ||
      [resolveKind, readCandidate, observeCandidate, observeFallback, now]
        .some((fn) => typeof fn !== 'function')) {
    throw new TypeError('Invalid file availability worker');
  }
  let busy = false;
  return {
    async runOnce() {
      if (busy) return { state: 'held', reason: 'check_in_progress' };
      busy = true;
      try {
        const first = queue.claimNext({ nowMs: now() });
        if (first.state === 'idle') return first;
        let fileId = null;
        let file;
        try {
          const ids = inventory.getObservedFileIds(first.target);
          if (Array.isArray(ids) && ids.length === 1 && validId(ids[0])) {
            fileId = ids[0];
            file = inventory.getFile(fileId);
          }
        } catch { /* The single-target observer remains available. */ }
        const pairs = file?.state === 'linked' &&
          Array.isArray(file.pairs) && file.pairs.length <= 100 &&
          file.pairs.every((pair) => validId(pair?.anidbId) &&
            validId(pair.episodeId)) ? file.pairs : null;
        const matches = pairs?.some((pair) =>
          pair.anidbId === first.target.anidbId &&
          pair.episodeId === first.target.episodeId);
        let receipts = [first];
        if (matches) {
          const associated = pairs.filter((pair) =>
            pair.anidbId === first.target.anidbId &&
            pair.episodeId !== first.target.episodeId);
          try { receipts = [first, ...queue.claimAssociated({
            targets: associated, nowMs: now(), limit: 3 })]; }
          catch { /* Continue with only the first claimed target. */ }
        }
        let candidate = null;
        let kind = null;
        if (matches) {
          try {
            candidate = await readCandidate({ fileId });
            if (candidate?.state === 'candidate') {
              kind = await resolveKind(first.target);
            }
          }
          catch { /* All claimed targets remain Unknown and due for retry. */ }
        }
        if (candidate?.state === 'busy' || kind?.state === 'busy') {
          let firstResult;
          for (const receipt of receipts) {
            const result = queue.retryBusy({ claim: receipt, nowMs: now() });
            if (receipt === first) firstResult = result;
          }
          return firstResult;
        }
        let firstResult;
        const budget = { cardReads: 0, physicalProbes: 0 };
        for (const receipt of receipts) {
          let outcome;
          try {
            if (matches) {
              const linked = candidate?.state === 'candidate' &&
                candidate.fileId === fileId &&
                Array.isArray(candidate.pairs) && candidate.pairs.some((pair) =>
                  pair?.anidbId === receipt.target.anidbId &&
                  pair.episodeId === receipt.target.episodeId);
              outcome = linked && ['series', 'movie'].includes(kind)
                ? await observeCandidate({ candidate, budget,
                  target: { ...receipt.target, kind } }) : { state: 'unknown' };
            } else outcome = await observeFallback(receipt.target);
          } catch { outcome = { state: 'unknown' }; }
          if (outcome?.state === 'busy') {
            const saved = queue.retryBusy({ claim: receipt, nowMs: now() });
            if (receipt === first) firstResult = saved;
            continue;
          }
          const proof = outcome?.proof;
          const state = outcome?.state === 'available' && validProof(proof)
            ? 'available' : 'unknown';
          const saved = queue.recordResult({ claim: receipt, state,
            checkedMs: now(), proof: state === 'available' ? proof : null });
          if (saved.state === 'recorded' && state === 'available') {
            onRecordedAvailable?.(proof, receipt.target, outcome);
          }
          if (receipt === first) firstResult = saved.state === 'recorded'
            ? { state: 'checked', target: receipt.target, result: state,
              batchSize: receipts.length } : saved;
        }
        return firstResult.state === 'checked'
          ? { ...firstResult, load: { ...budget } } : firstResult;
      } finally { busy = false; }
    },
  };
}
