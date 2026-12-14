import { validSplitComponents } from './split-episode-proof.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createWitnessRevisions } from './witness-revisions.mjs';
import { indexedScalarPlayable } from './current-file-proof-read.mjs';
import { currentMultipartMetadata, MULTIPART_METADATA_VERSION } from './multipart-proof-components.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const leaseMs = 10 * 60_000;
const positiveLifetimeMs = 30 * 60_000;

// A title check is a durable, bounded read job. Its stored positive is never
// media proof by itself; callers must use only recent exact observer results.
export function openTitleCheckLedger(dbPath, { requireProof = false, evidenceTrusted = () => true,
  cachedAvailable = () => false } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' ||
      typeof requireProof !== 'boolean' || typeof evidenceTrusted !== 'function' ||
      typeof cachedAvailable !== 'function') {
    throw new TypeError('Durable title-check database required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS title_check_jobs (
      anidb_id INTEGER PRIMARY KEY CHECK(anidb_id>0),
      generation INTEGER NOT NULL CHECK(generation>0),
      state TEXT NOT NULL CHECK(state IN ('loading','checking','done','held')),
      kind TEXT CHECK(kind IN ('series','movie')),
      total_count INTEGER CHECK(total_count>=0 AND total_count<=10000),
      next_page INTEGER NOT NULL CHECK(next_page>0 AND next_page<=1000),
      version INTEGER NOT NULL CHECK(version>0),
      requested_ms INTEGER NOT NULL CHECK(requested_ms>=0),
      lease_until_ms INTEGER NOT NULL CHECK(lease_until_ms>=0)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(title_check_jobs)').all().some(c => c.name === 'force')) {
      db.exec('ALTER TABLE title_check_jobs ADD COLUMN force INTEGER NOT NULL DEFAULT 0 CHECK(force IN (0,1))');
    }
    if (!db.prepare('PRAGMA table_info(title_check_jobs)').all().some(c => c.name === 'last_turn')) {
      db.exec('ALTER TABLE title_check_jobs ADD COLUMN last_turn INTEGER NOT NULL DEFAULT 0 CHECK(last_turn>=0)');
    }
    db.exec(`CREATE INDEX IF NOT EXISTS title_check_turn_order
      ON title_check_jobs(last_turn,requested_ms,anidb_id)
      WHERE state IN ('loading','checking');
    CREATE INDEX IF NOT EXISTS title_check_last_turn ON title_check_jobs(last_turn)`);
    db.exec(`CREATE TABLE IF NOT EXISTS title_check_targets (
      anidb_id INTEGER NOT NULL,
      generation INTEGER NOT NULL CHECK(generation>0),
      ordinal INTEGER NOT NULL CHECK(ordinal>=0),
      episode_id INTEGER NOT NULL CHECK(episode_id>0),
      state TEXT NOT NULL CHECK(state IN ('pending','available','unknown')),
      checked_ms INTEGER,
      PRIMARY KEY(anidb_id,generation,episode_id),
      UNIQUE(anidb_id,generation,ordinal),
      FOREIGN KEY(anidb_id) REFERENCES title_check_jobs(anidb_id)
    ) STRICT`);
    const targetColumns = new Set(db.prepare('PRAGMA table_info(title_check_targets)').all().map(c => c.name));
    for (const [field, fallback] of [['in_scope',1],['priority',1],['reused',0],['scope_known',0]]) {
      if (!targetColumns.has(field)) db.exec(`ALTER TABLE title_check_targets
        ADD COLUMN ${field} INTEGER NOT NULL DEFAULT ${fallback} CHECK(${field} IN (0,1))`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS title_check_next_target ON
      title_check_targets(anidb_id,generation,state,ordinal)`);
    db.exec(`CREATE TABLE IF NOT EXISTS title_check_positive_proofs (
      anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
      episode_id INTEGER NOT NULL CHECK(episode_id>0),
      checked_ms INTEGER NOT NULL CHECK(checked_ms>=0),
      PRIMARY KEY(anidb_id,episode_id)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(title_check_positive_proofs)').all()
      .some(c => c.name === 'proof_json')) {
      db.exec('ALTER TABLE title_check_positive_proofs ADD COLUMN proof_json TEXT');
    }
    if (requireProof) db.exec('DELETE FROM title_check_positive_proofs WHERE proof_json IS NULL');
    db.exec('PRAGMA foreign_keys=ON');
  } catch (error) { db.close(); throw error; }
  const witnessRevisions=createWitnessRevisions(db);
  const transaction = (work) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const find = db.prepare(`SELECT anidb_id AS anidbId,generation,state,kind,force,
    total_count AS totalCount,next_page AS nextPage,version,
    lease_until_ms AS leaseUntilMs FROM title_check_jobs WHERE anidb_id=?`);
  const add = db.prepare(`INSERT INTO title_check_jobs
    (anidb_id,generation,state,next_page,version,requested_ms,lease_until_ms,force,last_turn)
    VALUES (?,1,'loading',1,1,?,0,?,(SELECT COALESCE(MAX(last_turn),0)+1 FROM title_check_jobs))`);
  const restart = db.prepare(`UPDATE title_check_jobs SET generation=generation+1,
    force=?,state='loading',kind=NULL,total_count=NULL,next_page=1,version=version+1,
    requested_ms=?,lease_until_ms=0,
    last_turn=(SELECT COALESCE(MAX(last_turn),0)+1 FROM title_check_jobs) WHERE anidb_id=?`);
  const clearTargets = db.prepare(`DELETE FROM title_check_targets WHERE anidb_id=?`);
  const due = db.prepare(`SELECT anidb_id AS anidbId FROM title_check_jobs
    WHERE state IN ('loading','checking') AND lease_until_ms<=?
    ORDER BY last_turn,requested_ms,anidb_id LIMIT 1`);
  const claim = db.prepare(`UPDATE title_check_jobs SET version=version+1,
    lease_until_ms=?,last_turn=(SELECT COALESCE(MAX(last_turn),0)+1 FROM title_check_jobs)
    WHERE anidb_id=? AND version=?`);
  const countTargets = db.prepare(`SELECT COUNT(*) AS count FROM title_check_targets
    WHERE anidb_id=? AND generation=?`);
  // For pending rows checked_ms is the next permitted attempt time; completed
  // rows retain its original meaning (the observation time). This preserves
  // durable per-target pacing without turning incomplete reads into results.
  const nextTarget = db.prepare(`SELECT episode_id AS episodeId,
    COALESCE(checked_ms,0) AS retryAtMs FROM title_check_targets
    WHERE anidb_id=? AND generation=? AND in_scope=1 AND state='pending'
    ORDER BY COALESCE(checked_ms,0),priority,ordinal LIMIT 1`);
  const deferTarget = db.prepare(`UPDATE title_check_targets SET checked_ms=?
    WHERE anidb_id=? AND generation=? AND episode_id=? AND state='pending'`);
  const hasTarget = db.prepare(`SELECT 1 FROM title_check_targets
    WHERE anidb_id=? AND generation=? AND episode_id=?`);
  const targetStatus = db.prepare(`SELECT state,checked_ms AS checkedMs,reused
    FROM title_check_targets WHERE anidb_id=? AND generation=? AND episode_id=? AND in_scope=1`);
  const scalarPlayable=indexedScalarPlayable(db,{
    libraryId:"json_extract(proof_json,'$[0].libraryId')",
    ratingKey:"json_extract(proof_json,'$[0].ratingKey')",
    partId:"json_extract(proof_json,'$[0].partId')",
  });
  const currentProof=`${currentMultipartMetadata('proof_json',true)}
    AND CASE WHEN json_valid(proof_json) THEN json_array_length(proof_json)>1 OR (${scalarPlayable}) ELSE 1 END`;
  const proofStatus = db.prepare(`SELECT checked_ms AS checkedMs
    FROM title_check_positive_proofs WHERE anidb_id=? AND episode_id=?
    AND ${currentProof}`);
  const upsertProof = db.prepare(`INSERT INTO title_check_positive_proofs
    (anidb_id,episode_id,checked_ms,proof_json) VALUES (?,?,?,?)
    ON CONFLICT(anidb_id,episode_id) DO UPDATE SET checked_ms=excluded.checked_ms,proof_json=excluded.proof_json
    WHERE checked_ms<=excluded.checked_ms`);
  const removeProof = db.prepare(`DELETE FROM title_check_positive_proofs
    WHERE anidb_id=? AND episode_id=? AND checked_ms<=?`);
  const pruneProofs = db.prepare(`DELETE FROM title_check_positive_proofs
    WHERE anidb_id=? AND episode_id NOT IN
      (SELECT episode_id FROM title_check_targets
        WHERE anidb_id=? AND generation=?)`);
  const resetTarget = db.prepare(`UPDATE title_check_targets
    SET state='pending',checked_ms=NULL,reused=0 WHERE anidb_id=? AND generation=?
    AND episode_id=?`);
  const requeueJob = db.prepare(`UPDATE title_check_jobs SET
    state=CASE WHEN state='done' THEN 'checking' ELSE state END,
    version=version+1,lease_until_ms=0 WHERE anidb_id=? AND generation=?`);
  const addTarget = db.prepare(`INSERT INTO title_check_targets
    (anidb_id,generation,ordinal,episode_id,state,checked_ms,in_scope,priority,reused,scope_known)
    VALUES (?,?,?,?,?,?,?,?,?,1)`);
  const recordPage = db.prepare(`UPDATE title_check_jobs SET kind=?,
    total_count=?,next_page=?,state=?,lease_until_ms=0
    WHERE anidb_id=? AND generation=? AND version=?`);
  const hold = db.prepare(`UPDATE title_check_jobs SET state='held',
    lease_until_ms=0 WHERE anidb_id=? AND generation=? AND version=?`);
  const recordTarget = db.prepare(`UPDATE title_check_targets SET state=?,checked_ms=?
    WHERE anidb_id=? AND generation=? AND episode_id=? AND state='pending'`);
  const release = db.prepare(`UPDATE title_check_jobs SET lease_until_ms=0,
    state=? WHERE anidb_id=? AND generation=? AND version=?`);
  const defer = db.prepare(`UPDATE title_check_jobs SET lease_until_ms=?
    WHERE anidb_id=? AND generation=? AND version=?`);
  const counts = db.prepare(`SELECT COUNT(*) AS totalCount,
    COUNT(*) FILTER (WHERE state<>'pending') AS checkedCount,
    COUNT(*) FILTER (WHERE state='available') AS runAvailableCount,
    COUNT(*) FILTER (WHERE reused=1) AS reusedCount,
    COUNT(*) FILTER (WHERE scope_known=0) AS unscopedEntries
    FROM title_check_targets WHERE anidb_id=? AND generation=?
      AND in_scope=1`);
  const positiveCount = db.prepare(`SELECT COUNT(*) AS count
    FROM title_check_positive_proofs WHERE anidb_id=?
      AND ${currentProof}
      AND checked_ms>? AND checked_ms<=?`);
  const lastVerifiedCount = db.prepare(`SELECT COUNT(*) AS count
    FROM title_check_positive_proofs WHERE anidb_id=? AND checked_ms<=?
      AND ${currentProof}`);
  const recentPositiveIds = db.prepare(`SELECT episode_id AS episodeId
    FROM title_check_positive_proofs WHERE anidb_id=?
      AND ${currentProof}
      AND checked_ms>? AND checked_ms<=?
    ORDER BY episode_id LIMIT 10001`);
  const eventId = (table) => db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table)
    ? db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM ${table}`).get().id : 0;
  const witnesses = (proof) => {
    const parts = proof?.parts ?? (proof ? [proof] : []);
    if (!Array.isArray(parts) || parts.length < 1 || parts.length > 8 ||
      parts.some(p => ![p?.fileId,p?.libraryId,p?.ratingKey,p?.partId].every(validId))) return null;
    if (proof?.splitEpisode === true) {
      return validSplitComponents(proof) && parts.every(part=>part.metadataVersion===MULTIPART_METADATA_VERSION) ? parts : null;
    }
    if (proof.parts !== undefined && (parts.length < 2 || parts.some((p,i) =>
      p.libraryId !== proof.libraryId || p.ratingKey !== proof.ratingKey ||
      p.metadataVersion!==MULTIPART_METADATA_VERSION || !validId(p.mediaId) || p.mediaId !== proof.mediaId || p.partIndex !== i ||
      p.partCount !== parts.length) || ['fileId','partId'].some(k => new Set(parts.map(p=>p[k])).size !== parts.length))) return null;
    return parts.map(({ fileId, libraryId, ratingKey, partId, metadataVersion,
      mediaId, partIndex, partCount, storageKey, sourceUpdated }) => ({ fileId, libraryId, ratingKey, partId,
      ...(proof.parts ? { metadataVersion, mediaId, partIndex, partCount,
        ...(typeof sourceUpdated === 'string' && Number.isFinite(Date.parse(sourceUpdated)) ? { sourceUpdated } : {}),
        ...(typeof storageKey === 'string' && storageKey.length <= 256 ? { storageKey } : {}) } : {}) }));
  };
  const changed = (table, fence, sql, params) => eventId(table) > (fence ?? 0) &&
    db.prepare(`SELECT 1 FROM ${table} WHERE id>? AND ${sql} LIMIT 1`).get(fence ?? 0,...params);
  const validReceipt = (receipt, state) =>
    receipt?.state === state && validId(receipt.anidbId) &&
    validId(receipt.generation) && validId(receipt.version);
  return {
    start({ anidbId, nowMs, force = false }) {
      if (!validId(anidbId) || !validTime(nowMs) || typeof force !== 'boolean') {
        throw new TypeError('Invalid title-check start');
      }
      return transaction(() => {
        const old = find.get(anidbId);
        if (!old) {
          add.run(anidbId, nowMs, Number(force));
          return { state: 'queued', generation: 1 };
        }
        if (['loading', 'checking'].includes(old.state) && (!force || old.force)) {
          return { state: 'shared', generation: old.generation };
        }
        if (!validId(old.generation + 1)) {
          return { state: 'held', reason: 'generation_exhausted' };
        }
        clearTargets.run(anidbId);
        restart.run(Number(force), nowMs, anidbId);
        return { state: 'queued', generation: old.generation + 1 };
      });
    },
    claimNext({ nowMs }) {
      if (!validTime(nowMs) || !validTime(nowMs + leaseMs)) {
        throw new TypeError('Invalid title-check clock');
      }
      return transaction(() => {
        const selection = due.get(nowMs);
        if (!selection) return { state: 'idle' };
        const job = find.get(selection.anidbId);
        const episode = job.state === 'checking' ? nextTarget.get(job.anidbId,
          job.generation) : null;
        if (job.state === 'checking' && !episode) {
          release.run('done', job.anidbId, job.generation, job.version);
          return { state: 'idle' };
        }
        if(episode && episode.retryAtMs>nowMs){
          defer.run(episode.retryAtMs,job.anidbId,job.generation,job.version);
          return {state:'idle'};
        }
        const updated = claim.run(nowMs + leaseMs, job.anidbId, job.version);
        if (updated.changes !== 1) return { state: 'idle' };
        return { state: job.state === 'loading' ? 'claimed_page' : 'claimed_target',
          anidbId: job.anidbId, generation: job.generation,
          version: job.version + 1,
          changeId: eventId('plex_card_change_events'),
          shokoChangeId: eventId('shoko_file_change_events'),
          witnessVersion: witnessRevisions.version(),
          ...(job.state === 'loading' ? { page: job.nextPage } :
            { episodeId: episode.episodeId, kind: job.kind }) };
      });
    },
    recordPage({ claim: receipt, detail, checkedMs }) {
      if (!validReceipt(receipt, 'claimed_page') || !validId(receipt.page) ||
          !validTime(checkedMs)) throw new TypeError('Invalid title page result');
      return transaction(() => {
        const job = find.get(receipt.anidbId);
        if (job?.generation !== receipt.generation ||
            job.version !== receipt.version || job.state !== 'loading' ||
            job.nextPage !== receipt.page) return { state: 'held', reason: 'stale_claim' };
        const episodes = detail?.episodes;
        const valid = detail?.state === 'details' &&
          detail.anidbId === receipt.anidbId && detail.page === receipt.page &&
          ['series', 'movie'].includes(detail.kind) &&
          Number.isSafeInteger(detail.total) && detail.total >= 0 &&
          detail.total <= 10_000 && Array.isArray(episodes) &&
          episodes.length <= 100 && episodes.every((item) => validId(item?.id)) &&
          new Set(episodes?.map((item) => item.id)).size === episodes?.length &&
          (detail.nextPage === null ||
            (detail.nextPage === receipt.page + 1 && detail.nextPage <= 100 &&
              episodes.length > 0)) &&
          receipt.page <= 100;
        if (!valid) {
          hold.run(receipt.anidbId, receipt.generation, receipt.version);
          return { state: 'held', reason: 'catalogue_changed' };
        }
        const priorCount = countTargets.get(receipt.anidbId, receipt.generation).count;
        const changed = (job.kind !== null && job.kind !== detail.kind) ||
          (job.totalCount !== null && job.totalCount !== detail.total) ||
          priorCount + episodes.length > detail.total ||
          (detail.nextPage === null && priorCount + episodes.length !== detail.total) ||
          (detail.nextPage !== null && priorCount + episodes.length >= detail.total) ||
          episodes.some((item) => hasTarget.get(receipt.anidbId,
            receipt.generation, item.id));
        if (changed) {
          hold.run(receipt.anidbId, receipt.generation, receipt.version);
          return { state: 'held', reason: 'catalogue_changed' };
        }
        for (let i = 0; i < episodes.length; i++) {
          const episode = episodes[i];
          const included = episode.type == null || ['Episode', 'Special'].includes(episode.type);
          const cached = included && !job.force && evidenceTrusted() &&
            cachedAvailable({ anidbId:receipt.anidbId, episodeId:episode.id, nowMs:checkedMs });
          addTarget.run(receipt.anidbId, receipt.generation,
            priorCount + i, episode.id, included ? cached ? 'available' : 'pending' : 'unknown',
            cached ? checkedMs : null, Number(included), episode.type==='Special'?0:1, Number(Boolean(cached)));
        }
        if (detail.nextPage === null) {
          pruneProofs.run(receipt.anidbId, receipt.anidbId,
            receipt.generation);
        }
        recordPage.run(detail.kind, detail.total, detail.nextPage ?? receipt.page,
          detail.nextPage === null
            ? (nextTarget.get(receipt.anidbId, receipt.generation) ? 'checking' : 'done') : 'loading',
          receipt.anidbId, receipt.generation, receipt.version);
        return { state: 'recorded_page' };
      });
    },
    recordTarget({ claim: receipt, status, checkedMs, proof = null }) {
      if (!validReceipt(receipt, 'claimed_target') || !validId(receipt.episodeId) ||
          !['available', 'unknown'].includes(status) || !validTime(checkedMs)) {
        throw new TypeError('Invalid title target result');
      }
      return transaction(() => {
        const job = find.get(receipt.anidbId);
        if (job?.generation !== receipt.generation ||
            job.version !== receipt.version || job.state !== 'checking') {
          return { state: 'held', reason: 'stale_claim' };
        }
        const parts = witnesses(proof);
        if (status === 'available' && requireProof && !parts) status = 'unknown';
        const multipart = status === 'available' && parts?.length > 1 ? proof.parts : null;
        const observedVersion=proof?.observationVersion ?? receipt.witnessVersion ?? 0;
        if ((multipart && (witnessRevisions.splitCandidatesChanged(multipart,observedVersion) ||
            multipart.some(part=>witnessRevisions.multipartWithdrawn(receipt,part,observedVersion)))) || (parts && parts.some(part =>
          witnessRevisions.changed(part,receipt.witnessVersion ?? 0,receipt) ||
          changed('plex_card_change_events',receipt.changeId,'library_id=? AND rating_key=?',[part.libraryId,part.ratingKey]) ||
          changed('shoko_file_change_events',receipt.shokoChangeId,'file_id=?',[part.fileId])))) {
          requeueJob.run(receipt.anidbId,receipt.generation);
          return { state:'held', reason:'source_generation_changed' };
        }
        if (recordTarget.run(status, checkedMs, receipt.anidbId,
          receipt.generation, receipt.episodeId).changes !== 1) {
          return { state: 'held', reason: 'stale_claim' };
        }
        if (status === 'available') {
          const saved = upsertProof.run(receipt.anidbId, receipt.episodeId, checkedMs,
            parts ? JSON.stringify(parts) : null);
          if (saved.changes === 1 && parts) witnessRevisions.publishProof(receipt, proof.parts ?? parts);
        } else {
          removeProof.run(receipt.anidbId, receipt.episodeId, checkedMs);
        }
        const state = nextTarget.get(receipt.anidbId, receipt.generation)
          ? 'checking' : 'done';
        release.run(state, receipt.anidbId, receipt.generation, receipt.version);
        return { state: 'recorded_target' };
      });
    },
    invalidateTarget({ anidbId, episodeId, observedMs }) {
      if (!validId(anidbId) || !validId(episodeId) || !validTime(observedMs)) {
        throw new TypeError('Invalid title target invalidation');
      }
      return transaction(() => {
        const job = find.get(anidbId);
        if (!job) return { state: 'unchanged' };
        const proof = proofStatus.get(anidbId, episodeId);
        const proofWithdrawn = proof && proof.checkedMs <= observedMs &&
          removeProof.run(anidbId, episodeId, observedMs).changes === 1;
        const target = targetStatus.get(anidbId, job.generation, episodeId);
        if (!target || (target.state !== 'pending' &&
            (!validTime(target.checkedMs) || target.checkedMs > observedMs))) {
          return { state: proofWithdrawn ? 'queued' : 'unchanged' };
        }
        // A source change can remove one file without contradicting the
        // independent canonical proof reused by this run.
        if (target.reused && evidenceTrusted() &&
            cachedAvailable({ anidbId, episodeId, nowMs: observedMs })) {
          return { state: 'unchanged' };
        }
        if (target.state !== 'pending') {
          resetTarget.run(anidbId, job.generation, episodeId);
        }
        // A pending target can be an in-flight read. Revoke its receipt too;
        // otherwise a result observed before this change can restore a proof.
        requeueJob.run(anidbId, job.generation);
        return { state: 'queued' };
      });
    },
    defer({ claim: receipt, retryAtMs }) {
      if (!(validReceipt(receipt, 'claimed_page') ||
          validReceipt(receipt, 'claimed_target')) || !validTime(retryAtMs)) {
        throw new TypeError('Invalid title-check retry');
      }
      return transaction(() => {
        const job = find.get(receipt.anidbId);
        if (job?.generation !== receipt.generation ||
            job.version !== receipt.version ||
            job.state !== (receipt.state === 'claimed_page'
              ? 'loading' : 'checking')) {
          return { state: 'held', reason: 'stale_claim' };
        }
        let dueMs=retryAtMs;
        if(receipt.state==='claimed_target'){
          if(!validId(receipt.episodeId)||deferTarget.run(retryAtMs,receipt.anidbId,
              receipt.generation,receipt.episodeId).changes!==1)return {state:'held',reason:'stale_claim'};
          dueMs=nextTarget.get(receipt.anidbId,receipt.generation)?.retryAtMs??retryAtMs;
        }
        defer.run(dueMs, receipt.anidbId,
          receipt.generation, receipt.version);
        return { state: 'deferred' };
      });
    },
    getProgress({ anidbId, nowMs }) {
      if (!validId(anidbId) || !validTime(nowMs)) {
        throw new TypeError('Invalid title-check progress query');
      }
      const job = find.get(anidbId);
      if (!job) return null;
      const row = counts.get(anidbId, job.generation);
      const recent = positiveCount.get(anidbId,
        nowMs - positiveLifetimeMs, nowMs);
      const retained = lastVerifiedCount.get(anidbId, nowMs);
      return { state: job.state, generation: job.generation,
        ...(job.state==='loading' && job.leaseUntilMs>nowMs ? {retryAtMs:job.leaseUntilMs} : {}),
        totalCount: job.state==='loading' || job.totalCount===null ? null : row.totalCount,
        checkedCount: row.checkedCount, runAvailableCount:row.runAvailableCount, reusedCount:row.reusedCount,
        ...(row.unscopedEntries ? { unscopedEntries: row.unscopedEntries } : {}),
        recentAvailableCount: evidenceTrusted() ? recent.count : 0,
        lastVerifiedAvailableCount: evidenceTrusted() ? retained.count : 0 };
    },
    listWork(nowMs) {
      return db.prepare(`SELECT j.anidb_id AS anidbId, j.state, j.requested_ms AS requestedMs,
        COUNT(t.episode_id) AS totalCount,
        COUNT(*) FILTER (WHERE t.scope_known=1 AND t.priority=1) AS regularTotal,
        COUNT(*) FILTER (WHERE t.scope_known=1 AND t.priority=0) AS specialTotal,
        COUNT(*) FILTER (WHERE t.scope_known=1 AND t.priority=1 AND t.state<>'pending') AS regularChecked,
        COUNT(*) FILTER (WHERE t.scope_known=1 AND t.priority=0 AND t.state<>'pending') AS specialChecked,
        COUNT(*) FILTER (WHERE t.scope_known=1 AND t.priority=1 AND t.state='unknown') AS regularMisses,
        COUNT(*) FILTER (WHERE t.scope_known=1 AND t.priority=0 AND t.state='unknown') AS specialMisses,
        COUNT(*) FILTER (WHERE t.state<>'pending') AS checkedCount,
        COUNT(*) FILTER (WHERE t.state='pending' AND t.checked_ms>?) AS retrying,
        COUNT(*) FILTER (WHERE t.state='unknown' AND t.scope_known=1) AS withoutProof,
        COUNT(*) FILTER (WHERE t.scope_known=0) AS unscopedEntries
        FROM title_check_jobs j LEFT JOIN title_check_targets t
          ON t.anidb_id=j.anidb_id AND t.generation=j.generation AND t.in_scope=1
        GROUP BY j.anidb_id ORDER BY j.state IN ('loading','checking') DESC,j.requested_ms DESC LIMIT 20`).all(nowMs);
    },
    getTargetStatus({ anidbId, episodeId, nowMs }) {
      if (!evidenceTrusted()) return {state:'unknown'};
      if (!validId(anidbId) || !validId(episodeId) || !validTime(nowMs)) {
        throw new TypeError('Invalid title target status query');
      }
      const row = proofStatus.get(anidbId, episodeId);
      if (!row || !validTime(row.checkedMs) || row.checkedMs > nowMs) {
        return { state: 'unknown' };
      }
      return row.checkedMs + positiveLifetimeMs > nowMs
        ? { state: 'available' } : { state: 'previously_available' };
    },
    getRecentAvailableIds({ anidbId, nowMs }) {
      if (!evidenceTrusted()) return [];
      if (!validId(anidbId) || !validTime(nowMs)) {
        throw new TypeError('Invalid title coverage query');
      }
      const rows = recentPositiveIds.all(anidbId,
        nowMs - positiveLifetimeMs, nowMs);
      return rows.length > 10_000 ? [] : rows.map((row) => row.episodeId);
    },
    close() { db.close(); },
  };
}
