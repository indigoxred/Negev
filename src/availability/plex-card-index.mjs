import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createFileProofInvalidator } from './file-proof-invalidator.mjs';
import { createWitnessRevisions } from './witness-revisions.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validPath = (value) => typeof value === 'string' && value.length <= 4096 &&
  path.posix.isAbsolute(value) && path.posix.normalize(value) === value &&
  !/[\0\r\n\\]/.test(value);
const validCandidateKey = (value, size) => typeof value === 'string' &&
  value.length <= 128 && /^(0|[1-9]\d{0,30}):([1-9]\d{0,30}):([1-9]\d{0,15})$/.test(value) &&
  (size === undefined || value.slice(value.lastIndexOf(':') + 1) === String(size));
const validGuid = (value) => value == null || (typeof value === 'string' &&
  value.length <= 512 && !/[\0\r\n]/.test(value));
const partSignature = part => [
  part.partId, part.size, part.plexPath, part.itemGuid ?? null,
  part.showGuid ?? null, [...(part.externalGuids ?? [])].sort(),
  part.candidateKey ?? null, part.mediaId ?? null,
  part.partIndex ?? null, part.partCount ?? null,
  ...(part.singleMediaId || part.inaccessible ? [part.singleMediaId ?? null, part.inaccessible === true, part.parentShowKey ?? null] : []),
];
const cardSignature = (kind, parts) => JSON.stringify([kind,
  [...parts].sort((a, b) => a.partId - b.partId).map(partSignature)]);

export function onlyStorageKeyChanged(signature,part){
  const oldKey=JSON.parse(signature)[1][0]?.[6];
  return validCandidateKey(oldKey,part.size) && validCandidateKey(part.candidateKey,part.size) &&
    oldKey!==part.candidateKey && signature===cardSignature('episode',[{...part,candidateKey:oldKey}]);
}

const samePartMetadata = (before, after) =>
  JSON.stringify(before.slice(0,10).filter((_, i) => i !== 2 && i !== 6)) ===
    JSON.stringify(after.slice(0,10).filter((_, i) => i !== 2 && i !== 6)) &&
  (before[10] == null || before[10] === after[10]) && Boolean(before[11]) === Boolean(after[11]) &&
  (before[12] == null || before[12] === after[12]);

function compareExactParts(kind, parts, previousSignature) {
  let previous;
  try {
    const [oldKind, rows] = JSON.parse(previousSignature);
    if (oldKind !== kind || !Array.isArray(rows) ||
        rows.some(row => !Array.isArray(row) || ![10,13].includes(row.length) || !validId(row[0]))) return null;
    previous = new Map(rows.map(row => [row[0], row]));
  } catch { return null; }
  const current = new Map(parts.map(part => [part.partId, partSignature(part)]));
  const sizeMismatches = new Set(parts.filter(part => part.physicalSizeMismatch === true).map(part => part.partId));
  const changed = [...previous.values()].filter(before => {
    const after = current.get(before[0]);
    return !after || !samePartMetadata(before, after) ||
      (before[6] !== null && (sizeMismatches.has(before[0]) ||
        (after[6] !== null && before[6] !== after[6])));
  }).map(row => row[0]);
  // Missing physical evidence is transient. Keep the last verified key and
  // path until the exact card can settle that Part's physical identity.
  const merged = parts.map(part => {
    const before = previous.get(part.partId);
    return before?.[6] && part.candidateKey == null && !sizeMismatches.has(part.partId) &&
      samePartMetadata(before, current.get(part.partId))
      ? { ...part, plexPath: before[2], candidateKey: before[6] } : part;
  });
  return { changed, merged };
}

// Positive discovery only. Stored paths are private candidates, not playback
// proof. A target check must re-read each card and prove the physical Part.
export function openPlexCardIndex(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('Durable Plex index path required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS plex_card_observations (
      library_id INTEGER NOT NULL CHECK(library_id>0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      kind TEXT NOT NULL CHECK(kind IN ('episode','movie')),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      identity_signature TEXT,
      PRIMARY KEY(library_id,rating_key)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(plex_card_observations)').all()
      .some((column) => column.name === 'identity_signature')) {
      db.exec('ALTER TABLE plex_card_observations ADD COLUMN identity_signature TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS plex_library_dates (
      library_id INTEGER NOT NULL, rating_key INTEGER NOT NULL, added_ms INTEGER NOT NULL,
      PRIMARY KEY(library_id,rating_key),
      FOREIGN KEY(library_id,rating_key) REFERENCES plex_card_observations(library_id,rating_key) ON DELETE CASCADE
    ) STRICT`);
    db.exec(`CREATE INDEX IF NOT EXISTS plex_oldest_card
      ON plex_card_observations(library_id,kind,observed_ms,rating_key)`);
    db.exec(`CREATE TABLE IF NOT EXISTS plex_part_candidates (
      library_id INTEGER NOT NULL,
      rating_key INTEGER NOT NULL,
      part_id INTEGER NOT NULL CHECK(part_id>0),
      file_size INTEGER NOT NULL CHECK(file_size>0),
      plex_path TEXT NOT NULL,
      candidate_key TEXT,
      PRIMARY KEY(library_id,rating_key,part_id),
      FOREIGN KEY(library_id,rating_key)
        REFERENCES plex_card_observations(library_id,rating_key)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(plex_part_candidates)').all()
      .some((column) => column.name === 'candidate_key')) {
      db.exec('ALTER TABLE plex_part_candidates ADD COLUMN candidate_key TEXT');
    }
    // Keep a removal timestamp after deleting a card. An older page read may
    // finish later, including after a service restart.
    db.exec(`CREATE TABLE IF NOT EXISTS plex_card_removals (
      library_id INTEGER NOT NULL CHECK(library_id>0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      PRIMARY KEY(library_id,rating_key)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS plex_card_change_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_id INTEGER NOT NULL CHECK(library_id>0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE INDEX IF NOT EXISTS plex_change_card
      ON plex_card_change_events(library_id,rating_key,id)`);
    db.exec('CREATE INDEX IF NOT EXISTS plex_candidate_size ON plex_part_candidates(file_size,library_id,rating_key)');
    db.exec('CREATE INDEX IF NOT EXISTS plex_candidate_identity ON plex_part_candidates(candidate_key,library_id,rating_key)');
    db.exec(`CREATE TABLE IF NOT EXISTS plex_card_cursors (
      library_id INTEGER NOT NULL CHECK(library_id>0),
      kind TEXT NOT NULL CHECK(kind IN ('episode','movie')),
      offset INTEGER NOT NULL CHECK(offset>=0),
      PRIMARY KEY(library_id,kind)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS plex_sweep_passes (
      library_id INTEGER NOT NULL CHECK(library_id>0),
      kind TEXT NOT NULL CHECK(kind IN ('episode','movie')),
      pass_num INTEGER NOT NULL CHECK(pass_num>0),
      total_size INTEGER NOT NULL CHECK(total_size>=0),
      started_ms INTEGER NOT NULL CHECK(started_ms>=0),
      status TEXT NOT NULL CHECK(status IN ('running','complete','invalid')),
      PRIMARY KEY(library_id,kind,pass_num)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS plex_sweep_keys (
      library_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      pass_num INTEGER NOT NULL,
      ordinal INTEGER NOT NULL CHECK(ordinal>=0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      PRIMARY KEY(library_id,kind,pass_num,ordinal),
      UNIQUE(library_id,kind,pass_num,rating_key),
      FOREIGN KEY(library_id,kind,pass_num)
        REFERENCES plex_sweep_passes(library_id,kind,pass_num) ON DELETE CASCADE
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS plex_card_retries (
      library_id INTEGER NOT NULL CHECK(library_id>0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      kind TEXT NOT NULL CHECK(kind IN ('episode','movie')),
      attempts INTEGER NOT NULL CHECK(attempts>0),
      due_ms INTEGER NOT NULL CHECK(due_ms>=0),
      PRIMARY KEY(library_id,rating_key)
    ) STRICT`);
    db.exec('CREATE INDEX IF NOT EXISTS plex_retry_due ON plex_card_retries(library_id,kind,due_ms)');
    db.exec('PRAGMA foreign_keys=ON');
  } catch (error) { db.close(); throw error; }
  const previous = db.prepare(`SELECT observed_ms,identity_signature,kind
    FROM plex_card_observations
    WHERE library_id=? AND rating_key=?`);
  const previousRemoval = db.prepare(`SELECT observed_ms FROM plex_card_removals
    WHERE library_id=? AND rating_key=?`);
  const saveChange = db.prepare(`INSERT INTO plex_card_change_events
    (library_id,rating_key,observed_ms) VALUES (?,?,?)`);
  let invalidateProof = null;
  const witnessRevisions = createWitnessRevisions(db);
  const invalidateFileProof = createFileProofInvalidator(db, { witnessRevisions });
  const invalidateProvenCard = (observedMs, libraryId, ratingKey) => {
    if (!invalidateProof) {
      const columns = new Set(db.prepare(
        'PRAGMA table_info(direct_availability_targets)').all()
        .map((column) => column.name));
      if (columns.has('proof_library_id') && columns.has('proof_rating_key')) {
        invalidateProof = db.prepare(`UPDATE direct_availability_targets SET
          state='pending',due_ms=?,priority=1,version=version+1,
          verified_ms=NULL,proof_file_id=NULL,proof_library_id=NULL,
          proof_rating_key=NULL,proof_part_id=NULL
          WHERE proof_library_id=? AND proof_rating_key=?
            AND state='available'`);
      }
    }
    invalidateProof?.run(observedMs, libraryId, ratingKey);
    invalidateFileProof.invalidateCard(libraryId, ratingKey);
  };
  const saveRemoval = db.prepare(`INSERT INTO plex_card_removals
    (library_id,rating_key,observed_ms) VALUES (?,?,?)
    ON CONFLICT(library_id,rating_key) DO UPDATE SET
    observed_ms=excluded.observed_ms`);
  const clearRemoval = db.prepare(`DELETE FROM plex_card_removals
    WHERE library_id=? AND rating_key=?`);
  const saveCard = db.prepare(`INSERT INTO plex_card_observations
    (library_id,rating_key,kind,observed_ms,identity_signature)
    VALUES (?,?,?,?,?)
    ON CONFLICT(library_id,rating_key) DO UPDATE SET
    kind=excluded.kind,observed_ms=excluded.observed_ms,
    identity_signature=excluded.identity_signature`);
  const clearParts = db.prepare(`DELETE FROM plex_part_candidates
    WHERE library_id=? AND rating_key=?`);
  const clearCard = db.prepare(`DELETE FROM plex_card_observations
    WHERE library_id=? AND rating_key=?`);
  const addPart = db.prepare(`INSERT INTO plex_part_candidates
    (library_id,rating_key,part_id,file_size,plex_path,candidate_key)
    VALUES (?,?,?,?,?,?)`);
  const legacyParts = db.prepare(`SELECT part_id AS partId, file_size AS size, plex_path AS plexPath,
    candidate_key AS candidateKey
    FROM plex_part_candidates WHERE library_id=? AND rating_key=?
    ORDER BY part_id`);
  const oldRetry = db.prepare(`SELECT attempts FROM plex_card_retries
    WHERE library_id=? AND rating_key=?`);
  const saveRetry = db.prepare(`INSERT INTO plex_card_retries
    (library_id,rating_key,kind,attempts,due_ms) VALUES (?,?,?,?,?)
    ON CONFLICT(library_id,rating_key) DO UPDATE SET
    kind=excluded.kind,attempts=excluded.attempts,due_ms=excluded.due_ms`);
  // A different card for the same physical Part may be a legitimate
  // second presentation. Only a fresh read may retire its predecessor.
  const nominatePrevious = db.prepare(`INSERT OR IGNORE INTO plex_card_retries
    (library_id,rating_key,kind,attempts,due_ms)
    SELECT p.library_id,p.rating_key,c.kind,1,?
    FROM plex_part_candidates p JOIN plex_card_observations c USING(library_id,rating_key)
    WHERE p.candidate_key=? AND p.library_id=? AND p.rating_key<>?
      AND c.kind=? AND c.observed_ms<? LIMIT 2`);
  const clearRetry = db.prepare(`DELETE FROM plex_card_retries
    WHERE library_id=? AND rating_key=?`);
  const dueRetry = db.prepare(`SELECT rating_key AS ratingKey FROM plex_card_retries
    WHERE library_id=? AND kind=? AND due_ms<=?
    ORDER BY due_ms,rating_key LIMIT 1`);
  const oldestUnqueuedCard = db.prepare(`SELECT c.rating_key AS ratingKey
    FROM plex_card_observations c
    WHERE c.library_id=? AND c.kind=? AND c.observed_ms<=?
      AND NOT EXISTS (SELECT 1 FROM plex_card_retries r
        WHERE r.library_id=c.library_id AND r.rating_key=c.rating_key)
    ORDER BY c.observed_ms,c.rating_key LIMIT 1`);
  const cursor = db.prepare(`SELECT offset FROM plex_card_cursors
    WHERE library_id=? AND kind=?`);
  const saveCursor = db.prepare(`INSERT INTO plex_card_cursors
    (library_id,kind,offset) VALUES (?,?,?) ON CONFLICT(library_id,kind)
    DO UPDATE SET offset=excluded.offset`);
  const latestPass = db.prepare(`SELECT pass_num AS passNum,
    total_size AS totalSize, started_ms AS startedMs, status
    FROM plex_sweep_passes WHERE library_id=? AND kind=?
    ORDER BY pass_num DESC LIMIT 1`);
  const priorPass = db.prepare(`SELECT pass_num AS passNum,
    total_size AS totalSize, started_ms AS startedMs, status
    FROM plex_sweep_passes WHERE library_id=? AND kind=? AND pass_num=?`);
  const startPass = db.prepare(`INSERT INTO plex_sweep_passes
    (library_id,kind,pass_num,total_size,started_ms,status)
    VALUES (?,?,?,?,?,'running')`);
  const markPass = db.prepare(`UPDATE plex_sweep_passes SET status=?
    WHERE library_id=? AND kind=? AND pass_num=?`);
  const addSweepKey = db.prepare(`INSERT INTO plex_sweep_keys
    (library_id,kind,pass_num,ordinal,rating_key) VALUES (?,?,?,?,?)`);
  const sweepCount = db.prepare(`SELECT COUNT(*) AS count FROM plex_sweep_keys
    WHERE library_id=? AND kind=? AND pass_num=?`);
  const sweepMismatch = db.prepare(`SELECT COUNT(*) AS count
    FROM plex_sweep_keys current
    LEFT JOIN plex_sweep_keys previous
      ON previous.library_id=current.library_id AND previous.kind=current.kind
      AND previous.pass_num=? AND previous.ordinal=current.ordinal
    WHERE current.library_id=? AND current.kind=? AND current.pass_num=?
      AND (previous.rating_key IS NULL OR previous.rating_key<>current.rating_key)`);
  const unseenCards = db.prepare(`SELECT c.rating_key AS ratingKey
    FROM plex_card_observations c WHERE c.library_id=? AND c.kind=?
      AND c.observed_ms<? AND NOT EXISTS (
        SELECT 1 FROM plex_sweep_keys k WHERE k.library_id=c.library_id
          AND k.kind=c.kind AND k.pass_num=? AND k.rating_key=c.rating_key)`);
  // Retire superseded generations incrementally. Keep the current and prior
  // pass, the only pair eligible to establish stable omission proof.
  const retireSweepKeys = db.prepare(`DELETE FROM plex_sweep_keys WHERE rowid IN
    (SELECT rowid FROM plex_sweep_keys WHERE library_id=? AND kind=? AND pass_num<?
      ORDER BY pass_num,ordinal LIMIT 100)`);
  const retireEmptyPass = db.prepare(`DELETE FROM plex_sweep_passes WHERE rowid IN
    (SELECT p.rowid FROM plex_sweep_passes p WHERE library_id=? AND kind=?
      AND pass_num<? AND NOT EXISTS (SELECT 1 FROM plex_sweep_keys k
        WHERE k.library_id=p.library_id AND k.kind=p.kind AND k.pass_num=p.pass_num)
      ORDER BY pass_num LIMIT 1)`);
  const candidateQueries = new Map();
  const identityQueries = new Map();
  const sizeCandidates = (libraryCount) => {
    if (!candidateQueries.has(libraryCount)) candidateQueries.set(libraryCount,
      db.prepare(`SELECT DISTINCT p.library_id AS libraryId,
        p.rating_key AS ratingKey FROM plex_part_candidates p
        JOIN plex_card_observations c ON c.library_id=p.library_id
          AND c.rating_key=p.rating_key
        WHERE p.file_size=? AND c.kind=? AND p.library_id IN
          (${Array(libraryCount).fill('?').join(',')})
        ORDER BY p.library_id,p.rating_key LIMIT 11`));
    return candidateQueries.get(libraryCount);
  };
  const identityCandidates = (libraryCount) => {
    if (!identityQueries.has(libraryCount)) identityQueries.set(libraryCount,
      db.prepare(`SELECT DISTINCT p.library_id AS libraryId,
        p.rating_key AS ratingKey FROM plex_part_candidates p
        JOIN plex_card_observations c ON c.library_id=p.library_id
          AND c.rating_key=p.rating_key
        WHERE p.candidate_key=? AND c.kind=? AND p.library_id IN
          (${Array(libraryCount).fill('?').join(',')})
        ORDER BY p.library_id,p.rating_key LIMIT 11`));
    return identityQueries.get(libraryCount);
  };
  return {
    getWitnessVersion: () => witnessRevisions.version(),
    splitCandidatesChanged: (parts, version) => witnessRevisions.splitCandidatesChanged(parts,version),
    getCardRevision({ libraryId, ratingKey, includeLegacy = false } = {}) {
      if (!validId(libraryId) || !validId(ratingKey)) {
        throw new TypeError('Invalid Plex card revision target');
      }
      const row = previous.get(libraryId, ratingKey);
      return !row || (row.identity_signature == null && !includeLegacy) ? null : {
        observedMs: row.observed_ms,
        identitySignature: row.identity_signature };
    },
    forgetCard({ libraryId, ratingKey, observedMs, expectedRevision }) {
      if (!validId(libraryId) || !validId(ratingKey) ||
          !Number.isSafeInteger(observedMs) || observedMs < 0 ||
          (expectedRevision !== undefined && expectedRevision !== null &&
            (!Number.isSafeInteger(expectedRevision.observedMs) || expectedRevision.observedMs < 0 ||
              typeof expectedRevision.identitySignature !== 'string' || !expectedRevision.identitySignature))) {
        throw new TypeError('Invalid Plex card removal observation');
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const old = previous.get(libraryId, ratingKey);
        const removed = previousRemoval.get(libraryId, ratingKey);
        // A delayed negative read may only retire the exact card generation
        // observed before its await. Newer index/proof commits remain intact.
        if (expectedRevision !== undefined && (expectedRevision === null ? !!old :
            !old || old.observed_ms !== expectedRevision.observedMs ||
            old.identity_signature !== expectedRevision.identitySignature)) {
          db.exec('ROLLBACK'); begun = false;
          return { state: 'stale_card' };
        }
        if ((old && old.observed_ms >= observedMs) ||
            (removed && removed.observed_ms >= observedMs)) {
          db.exec('ROLLBACK'); begun = false;
          return { state: 'stale_card' };
        }
        if (old) {
          clearParts.run(libraryId, ratingKey);
          clearCard.run(libraryId, ratingKey);
        }
        saveRemoval.run(libraryId, ratingKey, observedMs);
        saveChange.run(libraryId, ratingKey, observedMs);
        invalidateProvenCard(observedMs, libraryId, ratingKey);
        clearRetry.run(libraryId, ratingKey);
        db.exec('COMMIT'); begun = false;
        return { state: old ? 'card_forgotten' : 'card_absent' };
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      }
    },
    recordCard({ libraryId, ratingKey, kind, parts, observedMs, expectedRevision,
      exactVersion, changesOnly = false, revalidated }) {
      if (!validId(libraryId) || !validId(ratingKey) ||
          !['episode', 'movie'].includes(kind) ||
          !Number.isSafeInteger(observedMs) || observedMs < 0 ||
          !Array.isArray(parts) || parts.length < 1 || parts.length > 400 ||
          parts.some((part) => !validId(part?.partId) ||
            part.libraryId !== libraryId || !validId(part.size) ||
            !validPath(part.plexPath) ||
            !validGuid(part.itemGuid) || !validGuid(part.showGuid) ||
            (part.externalGuids != null && (!Array.isArray(part.externalGuids) ||
              part.externalGuids.length > 50 ||
              part.externalGuids.some((guid) => !validGuid(guid)))) ||
            (part.candidateKey != null &&
              !validCandidateKey(part.candidateKey, part.size))) ||
          new Set(parts.map((part) => part.partId)).size !== parts.length) {
        throw new TypeError('Invalid Plex card observation');
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const old = previous.get(libraryId, ratingKey);
        const removed = previousRemoval.get(libraryId, ratingKey);
        if (expectedRevision !== undefined && (expectedRevision === null ? !!old :
            !old || old.observed_ms !== expectedRevision.observedMs ||
            old.identity_signature !== expectedRevision.identitySignature)) {
          db.exec('ROLLBACK'); begun=false; return {state:'stale_card'};
        }
        let exact = old && expectedRevision && Number.isSafeInteger(exactVersion)
          ? compareExactParts(kind, parts, old.identity_signature) : null;
        if (!exact && old?.identity_signature && !Number.isSafeInteger(exactVersion)) {
          // Index-only enrichment with a singleton Media ID preserves an
          // existing proof when the old complete Part identity is unchanged.
          const enriched = cardSignature(kind,parts);
          const legacySignature = JSON.stringify([kind,[...parts].sort((a,b)=>a.partId-b.partId).map(part=>partSignature(part).slice(0,10))]);
          if (enriched !== legacySignature && old.identity_signature === legacySignature && !parts.some(part=>part.inaccessible)) {
            exact = { changed: [], merged: parts };
          }
        }
        const legacy = old && expectedRevision?.identitySignature === null;
        if (legacy && Number.isSafeInteger(exactVersion) && old.kind === kind) {
          // Old size-only rows can gain an exact signature if their complete
          // saved membership agrees with the live card. Adding the verified
          // key in that case does not change or renew an existing proof.
          const indexed = legacyParts.all(libraryId, ratingKey);
          const current = parts.map(({ partId, size, plexPath }) => ({ partId, size, plexPath, candidateKey: null }))
            .sort((a, b) => a.partId - b.partId);
          if (JSON.stringify(indexed) === JSON.stringify(current)) exact = { changed: [], merged: parts };
        }
        if (changesOnly && !exact?.changed.length) {
          db.exec('ROLLBACK'); begun = false; return { state: 'unchanged_card' };
        }
        if ((legacy && !exact) || (Number.isSafeInteger(exactVersion) &&
            witnessRevisions.cardChangedAfter(libraryId, ratingKey, exactVersion)) ||
            exact?.changed.some(partId => {
              const part = { libraryId, ratingKey, partId };
              return witnessRevisions.partPublishedAfter(part, exactVersion) ||
                witnessRevisions.partChangedAfter(part, exactVersion);
            })) {
          db.exec('ROLLBACK'); begun = false; return { state: 'stale_card' };
        }
        const accepted = exact?.merged ?? parts;
        const signature = cardSignature(kind, accepted);
        if (expectedRevision && old?.observed_ms === observedMs && !removed &&
            old.identity_signature === signature) {
          db.exec('ROLLBACK'); begun=false; return {state:'unchanged_card'};
        }
        if ((old && (old.observed_ms > observedMs || (old.observed_ms === observedMs && !exact))) ||
            (removed && removed.observed_ms >= observedMs)) {
          db.exec('ROLLBACK'); begun = false;
          return { state: 'stale_card' };
        }
        const changed = !old || old.identity_signature !== signature;
        saveCard.run(libraryId, ratingKey, kind, observedMs, signature);
        const addedMs = parts[0]?.addedAt * 1000;
        if (Number.isSafeInteger(addedMs) && addedMs>0 && addedMs<=observedMs &&
            parts.every(part=>part.addedAt===parts[0].addedAt)) {
          db.prepare(`INSERT INTO plex_library_dates VALUES(?,?,?)
            ON CONFLICT(library_id,rating_key) DO UPDATE SET added_ms=excluded.added_ms
            WHERE added_ms<>excluded.added_ms`).run(libraryId,ratingKey,addedMs);
        } else if (changed) {
          db.prepare('DELETE FROM plex_library_dates WHERE library_id=? AND rating_key=?').run(libraryId,ratingKey);
        }
        if (changed && exact) {
          // Only a freshly proven singleton can keep its existing scalar
          // rows. Require byte-for-byte identical card metadata except for
          // the physical key. Never infer a move from size or path alone.
          let retained;
          if (revalidated && kind==='episode' && expectedRevision && Number.isSafeInteger(exactVersion) &&
              exact.changed.length===1 && parts.length===1 && !parts[0].inaccessible &&
              !parts[0].physicalSizeMismatch && parts[0].partCount==null &&
              revalidated.libraryId===libraryId && revalidated.ratingKey===ratingKey &&
              revalidated.partId===parts[0].partId && validCandidateKey(revalidated.storageKey,parts[0].size) &&
              revalidated.storageKey===parts[0].candidateKey &&
              [revalidated.fileId,revalidated.anidbId,revalidated.episodeId].every(validId)) {
            if (onlyStorageKeyChanged(old.identity_signature,parts[0]) &&
                !witnessRevisions.changed(revalidated,exactVersion,revalidated)) retained=revalidated;
          }
          invalidateFileProof.reconcileCardParts(libraryId, ratingKey, exact.changed,
            old.identity_signature, signature, retained);
        } else if (changed) {
          saveChange.run(libraryId, ratingKey, observedMs);
          invalidateProvenCard(observedMs, libraryId, ratingKey);
        }
        if (removed) clearRemoval.run(libraryId, ratingKey);
        clearParts.run(libraryId, ratingKey);
        if (changed && accepted.length===1 && accepted[0].candidateKey) {
          nominatePrevious.run(observedMs,accepted[0].candidateKey,libraryId,ratingKey,kind,observedMs);
        }
        for (const part of accepted) addPart.run(libraryId, ratingKey,
          part.partId, part.size, part.plexPath, part.candidateKey ?? null);
        clearRetry.run(libraryId, ratingKey);
        db.exec('COMMIT'); begun = false;
        return { state: 'recorded_card' };
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      }
    },
    deferCard({ libraryId, ratingKey, kind, nowMs }) {
      if (!validId(libraryId) || !validId(ratingKey) ||
          !['episode', 'movie'].includes(kind) ||
          !Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new TypeError('Invalid Plex card retry');
      }
      const attempts = Math.min((oldRetry.get(libraryId, ratingKey)?.attempts ?? 0) + 1, 7);
      const dueMs = nowMs + Math.min(60_000 * 2 ** (attempts - 1), 3_600_000);
      if (!Number.isSafeInteger(dueMs)) throw new TypeError('Invalid retry clock');
      saveRetry.run(libraryId, ratingKey, kind, attempts, dueMs);
      return { state: 'retry_deferred' };
    },
    nextRetry({ libraryId, kind, nowMs }) {
      if (!validId(libraryId) || !['episode', 'movie'].includes(kind) ||
          !Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new TypeError('Invalid Plex retry query');
      }
      const row = dueRetry.get(libraryId, kind, nowMs);
      return row ? { ratingKey: row.ratingKey } : null;
    },
    scheduleOldestCardRecheck({ libraryId, kind, nowMs,
      maxAgeMs = 18 * 60 * 60_000 }) {
      if (!validId(libraryId) || !['episode', 'movie'].includes(kind) ||
          !Number.isSafeInteger(nowMs) || nowMs < 0 ||
          !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 60_000 ||
          maxAgeMs > 7 * 24 * 60 * 60_000) {
        throw new TypeError('Invalid Plex stale card recheck');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (dueRetry.get(libraryId, kind, nowMs)) {
          db.exec('ROLLBACK');
          return { state: 'retry_already_due' };
        }
        const row = oldestUnqueuedCard.get(libraryId, kind, nowMs - maxAgeMs);
        if (!row) {
          db.exec('ROLLBACK');
          return { state: 'no_stale_card' };
        }
        saveRetry.run(libraryId, row.ratingKey, kind, 1, nowMs);
        db.exec('COMMIT');
        return { state: 'recheck_queued', ratingKey: row.ratingKey };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    clearRetry({ libraryId, ratingKey }) {
      if (!validId(libraryId) || !validId(ratingKey)) {
        throw new TypeError('Invalid Plex retry clear');
      }
      clearRetry.run(libraryId, ratingKey);
    },
    lookupCards({ sizes, libraryIds, kind }) {
      if (!Array.isArray(sizes) || sizes.length < 1 || sizes.length > 50 ||
          sizes.some((size) => !validId(size)) ||
          !Array.isArray(libraryIds) || libraryIds.length < 1 ||
          libraryIds.length > 20 || libraryIds.some((id) => !validId(id)) ||
          !['episode', 'movie'].includes(kind)) {
        throw new TypeError('Invalid Plex candidate query');
      }
      const cards = new Map();
      for (const size of new Set(sizes)) {
        for (const row of sizeCandidates(libraryIds.length).all(size, kind, ...libraryIds)) {
          cards.set(`${row.libraryId}:${row.ratingKey}`,
            { libraryId: row.libraryId, ratingKey: row.ratingKey });
          if (cards.size > 10) {
            return { state: 'held', reason: 'candidate_budget_exceeded' };
          }
        }
      }
      return { state: 'candidates', cards: [...cards.values()].sort((a, b) =>
        a.libraryId - b.libraryId || a.ratingKey - b.ratingKey) };
    },
    lookupCardsByCandidateKey({ keys, libraryIds, kind }) {
      if (!Array.isArray(keys) || keys.length < 1 || keys.length > 50 ||
          keys.some((key) => !validCandidateKey(key)) ||
          !Array.isArray(libraryIds) || libraryIds.length < 1 ||
          libraryIds.length > 20 || libraryIds.some((id) => !validId(id)) ||
          !['episode', 'movie'].includes(kind)) {
        throw new TypeError('Invalid Plex identity candidate query');
      }
      const cards = new Map();
      for (const key of new Set(keys)) {
        for (const row of identityCandidates(libraryIds.length).all(key, kind,
          ...libraryIds)) {
          cards.set(`${row.libraryId}:${row.ratingKey}`,
            { libraryId: row.libraryId, ratingKey: row.ratingKey });
          if (cards.size > 10) {
            return { state: 'held', reason: 'candidate_budget_exceeded' };
          }
        }
      }
      return { state: 'candidates', cards: [...cards.values()].sort((a, b) =>
        a.libraryId - b.libraryId || a.ratingKey - b.ratingKey) };
    },
    getCursor({ libraryId, kind }) {
      if (!validId(libraryId) || !['episode', 'movie'].includes(kind)) {
        throw new TypeError('Invalid Plex cursor');
      }
      return cursor.get(libraryId, kind)?.offset ?? 0;
    },
    advanceCursor({ libraryId, kind, expectedOffset, nextOffset,
      pageKeys, totalSize, observedMs }) {
      if (!validId(libraryId) || !['episode', 'movie'].includes(kind) ||
          !Number.isSafeInteger(expectedOffset) || expectedOffset < 0 ||
          !Number.isSafeInteger(nextOffset) || nextOffset < 0 ||
          (pageKeys !== undefined && (!Array.isArray(pageKeys) ||
            pageKeys.length > 5 || pageKeys.some((key) => !validId(key)) ||
            new Set(pageKeys).size !== pageKeys.length ||
            !Number.isSafeInteger(totalSize) || totalSize < 0 ||
            (pageKeys.length > 0 && totalSize < expectedOffset + pageKeys.length) ||
            !Number.isSafeInteger(observedMs) || observedMs < 0))) {
        throw new TypeError('Invalid Plex cursor advance');
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const old = cursor.get(libraryId, kind)?.offset ?? 0;
        if (old !== expectedOffset) {
          db.exec('ROLLBACK'); begun = false;
          return { state: 'held', reason: 'stale_cursor' };
        }
        if (pageKeys !== undefined) {
          let pass = latestPass.get(libraryId, kind);
          if (expectedOffset === 0) {
            const passNum = (pass?.passNum ?? 0) + 1;
            startPass.run(libraryId, kind, passNum, totalSize, observedMs);
            pass = { passNum, totalSize, startedMs: observedMs, status: 'running' };
          }
          if (pass?.status === 'running') {
            if (pass.totalSize !== totalSize) {
              markPass.run('invalid', libraryId, kind, pass.passNum);
            } else {
              try {
                for (let i = 0; i < pageKeys.length; i++) {
                  addSweepKey.run(libraryId, kind, pass.passNum,
                    expectedOffset + i, pageKeys[i]);
                }
              } catch {
                markPass.run('invalid', libraryId, kind, pass.passNum);
              }
              if (nextOffset === 0 &&
                  sweepCount.get(libraryId, kind, pass.passNum).count === totalSize &&
                  latestPass.get(libraryId, kind)?.status === 'running') {
                markPass.run('complete', libraryId, kind, pass.passNum);
                const prior = priorPass.get(libraryId, kind, pass.passNum - 1);
                if (prior?.status === 'complete' && prior.totalSize === totalSize &&
                    prior.startedMs < pass.startedMs && pass.startedMs <= observedMs &&
                    sweepCount.get(libraryId, kind, prior.passNum).count === totalSize &&
                    sweepMismatch.get(prior.passNum, libraryId, kind,
                      pass.passNum).count === 0) {
                  for (const row of unseenCards.all(libraryId, kind,
                    prior.startedMs, pass.passNum)) {
                    clearParts.run(libraryId, row.ratingKey);
                    clearCard.run(libraryId, row.ratingKey);
                    saveRemoval.run(libraryId, row.ratingKey, observedMs);
                    saveChange.run(libraryId, row.ratingKey, observedMs);
                    invalidateProvenCard(observedMs, libraryId, row.ratingKey);
                    clearRetry.run(libraryId, row.ratingKey);
                  }
                }
              }
            }
          }
        }
        const latest = latestPass.get(libraryId, kind);
        if (latest) {
          retireSweepKeys.run(libraryId, kind, latest.passNum - 1);
          retireEmptyPass.run(libraryId, kind, latest.passNum - 1);
        }
        saveCursor.run(libraryId, kind, nextOffset);
        db.exec('COMMIT'); begun = false;
        return { state: 'cursor_advanced', offset: nextOffset };
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      }
    },
    close() { db.close(); },
  };
}
