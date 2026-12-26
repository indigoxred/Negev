// Test-only writer for pre-cutover SQLite fixtures. Never shipped in the application.
import { createHash } from 'node:crypto';
import { installRegistrations, restoreRegistrations } from '../../src/acquisition/publication-registration.mjs';
import { MAX_ACQUISITION_VIDEOS } from '../../src/acquisition/torrent-file-limits.mjs';
import { DatabaseSync } from 'node:sqlite';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const recognitionReasons = new Set(['shoko_unrecognized_file', 'shoko_metadata_missing',
  'registration_unconfirmed']);
const integrityHold = row => row?.state === 'review' && !recognitionReasons.has(row.reason);
const held = (reason) => ({ state: 'held', reason });

// Reconcile exact published manifests for existing active requests too.
// Retired or released attempts must never be replayed.
export function openShokoRescanLedger(dbPath, { currentProof } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('Durable Shoko rescan path required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    for (const name of ['requests', 'acquisition_attempts',
      'acquisition_target_claims', 'pure_move_intents']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(name)) throw new TypeError('Acquisition journals must open first');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_rescan_policy (
      id INTEGER PRIMARY KEY CHECK(id=1),
      minimum_attempt_id INTEGER NOT NULL CHECK(minimum_attempt_id>0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_rescan_attempts (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      status TEXT NOT NULL CHECK(status IN ('pending','done','review')),
      next_due_ms INTEGER NOT NULL CHECK(next_due_ms>=0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_rescan_files (
      attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
      file_name TEXT NOT NULL,
      file_id INTEGER NOT NULL CHECK(file_id>0),
      status TEXT NOT NULL CHECK(status IN
        ('observed','dispatched','linked','unresolved')),
      first_seen_ms INTEGER NOT NULL CHECK(first_seen_ms>=0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms>=first_seen_ms),
      PRIMARY KEY(attempt_id,file_name)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_rescan_events (
      id INTEGER PRIMARY KEY,
      attempt_id INTEGER NOT NULL,
      file_name TEXT NOT NULL,
      file_id INTEGER NOT NULL CHECK(file_id>0),
      event TEXT NOT NULL CHECK(event IN ('observed','dispatch','accepted','unconfirmed','linked','unresolved')),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      UNIQUE(attempt_id,file_name,event),
      FOREIGN KEY(attempt_id,file_name) REFERENCES shoko_rescan_files(attempt_id,file_name)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_recovery_observations (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      state TEXT NOT NULL,reason TEXT NOT NULL,observed_ms INTEGER NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_rescan_sweeps (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      progress_json TEXT NOT NULL
    ) STRICT`);
    db.prepare(`INSERT OR IGNORE INTO shoko_rescan_policy(id,minimum_attempt_id)
      SELECT 1,COALESCE(MAX(id),0)+1 FROM acquisition_attempts`).run();
  } catch (error) { db.close(); throw error; }
  installRegistrations(db);
  const registration = db.prepare('SELECT * FROM pure_move_registrations WHERE attempt_id=?');
  const due = db.prepare(`SELECT a.id AS attemptId,r.id AS requestId,
    r.anidb_id AS anidbId,p.manifest_json AS manifestJson,
    p.updated_ms AS publishedMs
    FROM acquisition_attempts a
    JOIN requests r ON r.id=a.request_id AND r.status='held' AND
      r.cancelled_ms IS NULL
    JOIN pure_move_intents p ON p.attempt_id=a.id AND
      p.status='published_observed'
    JOIN acquisition_target_claims c ON c.attempt_id=a.id AND c.active=1
    LEFT JOIN shoko_rescan_attempts progress ON progress.attempt_id=a.id
    WHERE NOT EXISTS (SELECT 1 FROM acquisition_retirements x WHERE x.attempt_id=a.id)
      AND p.updated_ms<=? AND (progress.attempt_id IS NULL OR
      (progress.status IN ('pending','review') AND progress.next_due_ms<=?))
    GROUP BY a.id ORDER BY CASE WHEN ?=1 THEN CASE
      WHEN COALESCE(progress.status,'pending')='pending' AND p.updated_ms>=? THEN 0
      WHEN p.updated_ms>=? THEN 1
      ELSE 2 END ELSE 0 END,COALESCE(progress.next_due_ms,p.updated_ms),a.id LIMIT ?`);
  const eligible = db.prepare(`SELECT p.manifest_json AS manifestJson
    FROM acquisition_attempts a
    JOIN pure_move_intents p ON p.attempt_id=a.id AND
      p.status='published_observed' WHERE a.id=?
      AND NOT EXISTS (SELECT 1 FROM acquisition_retirements retired WHERE retired.attempt_id=a.id)
      AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)`);
  const fileRow = db.prepare(`SELECT file_id AS fileId,status,
    first_seen_ms AS firstSeenMs,updated_ms AS updatedMs
    FROM shoko_rescan_files WHERE attempt_id=? AND file_name=?`);

  const observation = db.prepare(`SELECT state,reason,observed_ms AS observedMs
    FROM shoko_recovery_observations WHERE attempt_id=?`);
  const writeObservation = db.prepare(`INSERT INTO shoko_recovery_observations VALUES(?,?,?,?)
    ON CONFLICT(attempt_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,
      observed_ms=excluded.observed_ms WHERE observed_ms<=excluded.observed_ms`);
  const attemptStatus = db.prepare(`SELECT status FROM shoko_rescan_attempts
    WHERE attempt_id=?`);
  const reviewRows = db.prepare(`SELECT a.attempt_id AS attemptId,
    r.id AS requestId,r.anidb_id AS anidbId,
    COALESCE(o.reason,'shoko_rescan_unresolved') AS reason,
    COALESCE(o.observed_ms,a.updated_ms) AS observedMs
    FROM shoko_rescan_attempts a
    JOIN acquisition_attempts attempts ON attempts.id=a.attempt_id
    JOIN requests r ON r.id=attempts.request_id
    LEFT JOIN shoko_recovery_observations o ON o.attempt_id=a.attempt_id
    WHERE a.status='review' AND a.attempt_id>?
      AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.attempt_id AND c.active=1)
      AND NOT EXISTS (SELECT 1 FROM acquisition_retirements x WHERE x.attempt_id=a.attempt_id)
    ORDER BY a.attempt_id LIMIT ?`);
  // Defer already-covered recognition work only. Matching current public
  // proof cannot establish original byte identity or authorise retirement.
  const coveredCandidate=db.prepare(`SELECT s.attempt_id attemptId,a.anidb_id anidbId,s.status,p.updated_ms publishedMs,
    o.reason,o.observed_ms observedMs,p.manifest_json manifest,p.manifest_digest digest,p.torrent_hash hash
    FROM shoko_rescan_attempts s JOIN acquisition_attempts a ON a.id=s.attempt_id
    JOIN requests r ON r.id=a.request_id AND r.anidb_id=a.anidb_id
    JOIN pure_move_intents p ON p.attempt_id=a.id AND p.torrent_hash=a.torrent_hash
    JOIN shoko_recovery_observations o ON o.attempt_id=a.id
    WHERE s.attempt_id=? AND ((s.status='review' AND o.state='review')
      OR (s.status='pending' AND o.state='awaiting_shoko' AND o.reason='shoko_processing'))
      AND r.status='held' AND r.cancelled_ms IS NULL AND p.status='published_observed'
      AND NOT EXISTS(SELECT 1 FROM shoko_rescan_sweeps w WHERE w.attempt_id=a.id)
`);
  const claims=db.prepare('SELECT episode_id ep,anidb_id aid FROM acquisition_target_claims WHERE attempt_id=? AND active=1');
  function canWait(row){
    const pending = row.status === 'pending';
    if (!pending && !recognitionReasons.has(row.reason)) return false;
    // Repeated "processing" observations update their timestamp without
    // changing the file. Require proof after publication and each witness.
    if (!hasFileProof(row.attemptId, row.anidbId, pending ? row.publishedMs : row.observedMs, true) ||
        createHash('sha256').update(row.manifest).digest('hex') !== row.digest) return false;
    const m=JSON.parse(row.manifest), ids=new Set();
    if(m.attemptId!==row.attemptId||m.torrentHash!==row.hash)return false;
    for(const file of m.files){
      if(file.scope==='bonus')return false;
      if(!file.episodeIds)continue;
      const status = fileRow.get(row.attemptId,file.name)?.status;
      if (pending ? !['linked','dispatched'].includes(status) : status !== 'unresolved') return false;
      for(const id of file.episodeIds)ids.add(id);
    }
    const active=claims.all(row.attemptId);
    return active.length===ids.size&&active.every(c=>c.aid===row.anidbId&&ids.has(c.ep));
  }
  // Presentation and temporary scheduling only. A later association must cover this exact publication,
  // not a different copy that happens to satisfy the member's request.
  function resolvedRecognition({ attemptId, anidbId, reason, observedMs }) {
    return recognitionReasons.has(reason) && hasFileProof(attemptId, anidbId, observedMs, false);
  }
  function hasFileProof(attemptId, anidbId, observedMs, exactOnly) {
    if (!currentProof) return false;
    try {
      const { files } = JSON.parse(eligible.get(attemptId).manifestJson);
      const videos = files.filter(file => file.scope !== 'bonus' && Array.isArray(file.episodeIds));
      return videos.length > 0 && videos.length <= MAX_ACQUISITION_VIDEOS && videos.every(file => {
        const witness = fileRow.get(attemptId, file.name);
        if (!validId(witness?.fileId) || !file.episodeIds.length) return false;
        return file.episodeIds.every(episodeId => {
          const proof = currentProof({ anidbId, episodeId, fileId: witness.fileId });
          return proof?.state === 'available' && (!exactOnly || !proof.presentation) && validTime(proof.verifiedAtMs) &&
            proof.verifiedAtMs > Math.max(observedMs, witness.updatedMs);
        });
      });
    } catch { return false; }
  }
  const insertFile = db.prepare(`INSERT INTO shoko_rescan_files
    (attempt_id,file_name,file_id,status,first_seen_ms,updated_ms)
    VALUES (?,?,?,'observed',?,?)`);
  const updateFile = db.prepare(`UPDATE shoko_rescan_files
    SET status=?,updated_ms=? WHERE attempt_id=? AND file_name=? AND
      file_id=? AND status=?`);
  const upsertAttempt = db.prepare(`INSERT INTO shoko_rescan_attempts
    (attempt_id,status,next_due_ms,updated_ms) VALUES (?,'pending',?,?)
    ON CONFLICT(attempt_id) DO UPDATE SET next_due_ms=excluded.next_due_ms,
      updated_ms=excluded.updated_ms WHERE status IN ('pending','review')`);
  const endAttempt = db.prepare(`INSERT INTO shoko_rescan_attempts
    (attempt_id,status,next_due_ms,updated_ms) VALUES (?,?,?,?)
    ON CONFLICT(attempt_id) DO UPDATE SET status=excluded.status,
      next_due_ms=excluded.next_due_ms,updated_ms=excluded.updated_ms
      WHERE status IN ('pending','review')`);
  const appendEvent = db.prepare(`INSERT OR IGNORE INTO shoko_rescan_events
    (attempt_id,file_name,file_id,event,observed_ms) VALUES (?,?,?,?,?)`);
  const eventRows = db.prepare(`SELECT id,attempt_id AS attemptId,file_name AS fileName,
    file_id AS fileId,event,observed_ms AS observedMs FROM shoko_rescan_events
    WHERE attempt_id=? AND id>? ORDER BY id LIMIT ?`);
  const sweep = db.prepare('SELECT progress_json FROM shoko_rescan_sweeps WHERE attempt_id=?');
  const writeSweep = db.prepare(`INSERT INTO shoko_rescan_sweeps VALUES (?,?)
    ON CONFLICT(attempt_id) DO UPDATE SET progress_json=excluded.progress_json`);
  const clearSweep = db.prepare('DELETE FROM shoko_rescan_sweeps WHERE attempt_id=?');
  const transact = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const hasFile = (attemptId, fileName) => {
    const row = eligible.get(attemptId);
    if (!row) return false;
    try {
      return JSON.parse(row.manifestJson)?.files?.some((file) =>
        file.name === fileName && file.scope !== 'bonus' && Array.isArray(file.episodeIds)) === true;
    } catch { return false; }
  };
  return {
    recordObservation({attemptId,state,reason,nowMs}) {
      if (!validId(attemptId) || !validTime(nowMs) || !eligible.get(attemptId) ||
          ![state,reason].every(x=>typeof x==='string' && /^[a-z][a-z0-9_]{0,79}$/.test(x))) {
        throw new TypeError('Invalid recovery observation');
      }
      transact(() => {
        const previous = observation.get(attemptId);
        // Recognition, including another file in the same pack, cannot clear
        // attribution. Only a completed exact sweep can resolve such a hold.
        if (integrityHold(previous) && !integrityHold({state, reason})) return;
        if (previous?.state === 'review' && !['review', 'linked'].includes(state)) return;
        writeObservation.run(attemptId, state, reason, nowMs);
      });
    },
    getObservation(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid recovery observation');
      return observation.get(attemptId) ?? null;
    },
    isEnrolled(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid rescan attempt');
      return Boolean(eligible.get(attemptId));
    },
    hasExactPublicationProof(attemptId,anidbId){
      return hasFileProof(attemptId,anidbId,0,true);
    },
    getAttemptStatus(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid rescan attempt');
      return attemptStatus.get(attemptId)?.status ?? null;
    },
    getSweep(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid rescan sweep');
      const value = sweep.get(attemptId);
      return value ? JSON.parse(value.progress_json) : null;
    },
    saveSweep({ attemptId, progress, nextDueMs, nowMs }) {
      if (!validId(attemptId) || !validTime(nextDueMs) || !validTime(nowMs) ||
          !validTime(progress?.fileIndex) || progress.fileIndex >= MAX_ACQUISITION_VIDEOS ||
          !eligible.get(attemptId)) throw new TypeError('Invalid rescan sweep');
      transact(() => {
        writeSweep.run(attemptId, JSON.stringify(progress));
        upsertAttempt.run(attemptId, nextDueMs, nowMs);
      });
    },
    clearSweep(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid rescan sweep');
      clearSweep.run(attemptId);
    },
    listDue({ nowMs, limit = 20, preferUrgent = false } = {}) {
      if (!validTime(nowMs) || typeof preferUrgent !== 'boolean' || !Number.isSafeInteger(limit) ||
          limit < 1 || limit > 50) throw new TypeError('Invalid rescan page');
      return due.all(nowMs >= 300_000 ? nowMs - 300_000 : -1,
        nowMs, preferUrgent ? 1 : 0, Math.max(0,nowMs-86_400_000), Math.max(0,nowMs-86_400_000), limit).map((row) => {
        try {
          const manifest = JSON.parse(row.manifestJson);
          restoreRegistrations(manifest,row.manifestJson,registration.get(row.attemptId));
          const videos = manifest?.files?.filter((file) =>
            file.scope !== 'bonus' && Array.isArray(file.episodeIds));
          return videos?.length > 0 && videos.length <= MAX_ACQUISITION_VIDEOS &&
            typeof manifest.torrentHash === 'string' &&
            /^[a-f0-9]{40}$/i.test(manifest.torrentHash) &&
            videos.every((file) => validId(file.size) &&
              typeof file.name === 'string' && file.name &&
              file.episodeIds.length > 0 &&
              file.episodeIds.every(validId))
            ? { ...row, manifest } : { ...row, manifest: null };
        } catch { return { ...row, manifest: null }; }
      });
    },
    listReviewNeeded({ afterAttemptId = 0, limit = 20 } = {}) {
      if (!validTime(afterAttemptId) || !Number.isSafeInteger(limit) ||
          limit < 1 || limit > 21) throw new TypeError('Invalid rescan review');
      const visible = [];
      // Filter before the page boundary so resolved rows cannot hide later holds.
      while (visible.length < limit) {
        const rows = reviewRows.all(afterAttemptId, limit);
        for (const row of rows) {
          if (!resolvedRecognition(row)) visible.push(row);
          if (visible.length === limit) return visible;
        }
        if (rows.length < limit) break;
        afterAttemptId = rows.at(-1).attemptId;
      }
      return visible;
    },
    getFile(attemptId, fileName) {
      if (!validId(attemptId) || typeof fileName !== 'string') {
        throw new TypeError('Invalid rescan file');
      }
      return fileRow.get(attemptId, fileName) ?? null;
    },
    observeFile({ attemptId, fileName, fileId, nowMs }) {
      if (!validId(attemptId) || !validId(fileId) || !validTime(nowMs) ||
          typeof fileName !== 'string') throw new TypeError('Invalid file witness');
      return transact(() => {
        if (!hasFile(attemptId, fileName)) return held('rescan_ineligible');
        const prior = fileRow.get(attemptId, fileName);
        if (prior) return prior.fileId === fileId
          ? { state: prior.status, firstSeenMs: prior.firstSeenMs }
          : held('shoko_file_changed');
        insertFile.run(attemptId, fileName, fileId, nowMs, nowMs);
        appendEvent.run(attemptId,fileName,fileId,'observed',nowMs);
        upsertAttempt.run(attemptId, nowMs + 60_000, nowMs);
        return { state: 'observed', firstSeenMs: nowMs };
      });
    },
    beginDispatch({ attemptId, fileName, fileId, nowMs }) {
      if (!validId(attemptId) || !validId(fileId) || !validTime(nowMs) ||
          typeof fileName !== 'string') throw new TypeError('Invalid rescan intent');
      return transact(() => {
        const prior = fileRow.get(attemptId, fileName);
        if (!prior || prior.fileId !== fileId ||
            prior.status !== 'observed' ||
            nowMs < prior.firstSeenMs + 60_000) {
          return held('rescan_not_confirmed');
        }
        if (updateFile.run('dispatched', nowMs, attemptId, fileName,
          fileId, 'observed').changes !== 1) return held('rescan_state_changed');
        appendEvent.run(attemptId,fileName,fileId,'dispatch',nowMs);
        upsertAttempt.run(attemptId, nowMs + 60_000, nowMs);
        return { state: 'dispatched' };
      });
    },
    listEvents({ attemptId, afterEventId = 0, limit = 200 }) {
      if (!validId(attemptId) || !Number.isSafeInteger(afterEventId) || afterEventId<0 || !Number.isSafeInteger(limit) || limit<1 || limit>500) throw new TypeError('Invalid rescan event page');
      return eventRows.all(attemptId,afterEventId,limit);
    },
    recordDispatchResult({ attemptId, fileName, fileId, result, nowMs }) {
      if (!validId(attemptId)||!validId(fileId)||typeof fileName!=='string'||!validTime(nowMs)||!['accepted','unconfirmed'].includes(result)) throw new TypeError('Invalid rescan dispatch result');
      return transact(()=>{
        const prior=fileRow.get(attemptId,fileName);
        const dispatch=db.prepare("SELECT observed_ms FROM shoko_rescan_events WHERE attempt_id=? AND file_name=? AND file_id=? AND event='dispatch'").get(attemptId,fileName,fileId);
        if(!prior||prior.fileId!==fileId||!dispatch||nowMs<dispatch.observed_ms) return held('rescan_not_confirmed');
        // One actual request has one result. A duplicate callback cannot add a
        // contradictory receipt or authorise another outbound request.
        const recorded=db.prepare("SELECT event FROM shoko_rescan_events WHERE attempt_id=? AND file_name=? AND event IN ('accepted','unconfirmed')").get(attemptId,fileName);
        if(recorded)return {state:recorded.event};
        appendEvent.run(attemptId,fileName,fileId,result,nowMs);
        return {state:result};
      });
    },
    markLinked({ attemptId, fileName, fileId, nowMs }) {
      if (!validId(attemptId) || !validId(fileId) || !validTime(nowMs) ||
          typeof fileName !== 'string') throw new TypeError('Invalid linked file');
      return transact(() => {
        const prior = fileRow.get(attemptId, fileName);
        if (!prior || prior.fileId !== fileId) return held('rescan_file_changed');
        if (prior.status !== 'linked') {
          updateFile.run('linked', nowMs, attemptId, fileName, fileId, prior.status);
          appendEvent.run(attemptId,fileName,fileId,'linked',nowMs);
        }
        upsertAttempt.run(attemptId, nowMs, nowMs);
        return { state: 'linked' };
      });
    },
    markUnresolved({ attemptId, fileName, fileId, nowMs }) {
      if (!validId(attemptId) || !validId(fileId) || !validTime(nowMs) ||
          typeof fileName !== 'string') throw new TypeError('Invalid unresolved file');
      return transact(() => {
        const prior = fileRow.get(attemptId, fileName);
        if (!prior || prior.fileId !== fileId ||
            prior.status !== 'dispatched') return held('rescan_state_changed');
        updateFile.run('unresolved', nowMs, attemptId, fileName,
          fileId, 'dispatched');
        appendEvent.run(attemptId,fileName,fileId,'unresolved',nowMs);
        upsertAttempt.run(attemptId, nowMs, nowMs);
        return { state: 'unresolved' };
      });
    },
    delayAttempt({ attemptId, nextDueMs, nowMs, pendingProcessing = false }) {
      if (!validId(attemptId) || !validTime(nextDueMs) || !validTime(nowMs) ||
          !eligible.get(attemptId)) {
        throw new TypeError('Invalid rescan delay');
      }
      // Serialize the proof-dependent deadline with source invalidations.
      transact(() => {
        // Always let a corrected association try the physical sweep first.
        // Preserve frequent checks on a new import, a provider failure,
        // a continuation or a file still waiting for its first dispatch.
        const row = currentProof && coveredCandidate.get(attemptId);
        if (row && (row.status === 'review' ||
            (pendingProcessing && nowMs - row.publishedMs >= 86_400_000)) && canWait(row)) {
          // After three days, a fully covered displaced batch can share the
          // daily review interval. Public proof still cannot close ownership.
          const daily = row.status === 'review' || nowMs - row.publishedMs >= 3 * 86_400_000;
          nextDueMs = Math.max(nextDueMs, nowMs + (daily ? 86_400_000 : 3_600_000));
        }
        upsertAttempt.run(attemptId, nextDueMs, nowMs);
      });
    },
    endAttempt({ attemptId, review, nowMs, digests = [], reason }) {
      if (!validId(attemptId) || typeof review !== 'boolean' ||
          (reason !== undefined && (!review || typeof reason !== 'string' ||
            !/^[a-z][a-z0-9_]{0,79}$/.test(reason) || recognitionReasons.has(reason))) ||
          !validTime(nowMs) || !eligible.get(attemptId)) {
        throw new TypeError('Invalid rescan completion');
      }
      return transact(() => {
        if (reason) writeObservation.run(attemptId, 'review', reason, nowMs);
        if (!review) {
          const prior = observation.get(attemptId);
          if (prior?.observedMs > nowMs) return held('rescan_state_changed');
          if (integrityHold(prior)) {
            const { files } = JSON.parse(eligible.get(attemptId).manifestJson);
            const videos = files.filter(file => file.scope !== 'bonus' && Array.isArray(file.episodeIds));
            if (!videos.length || videos.some(file =>
              fileRow.get(attemptId, file.name)?.status !== 'linked')) return held('rescan_not_confirmed');
          }
          // Commit the successful public sweep and its status together.
          writeObservation.run(attemptId, 'linked', 'playable', nowMs);
        }
        if (review && digests.length) writeSweep.run(attemptId,JSON.stringify({fileIndex:0,digests}));
        else clearSweep.run(attemptId);
        endAttempt.run(attemptId, review ? 'review' : 'done',
          review ? nowMs + 300_000 : nowMs, nowMs);
      });
    },
    close() { db.close(); },
  };
}
