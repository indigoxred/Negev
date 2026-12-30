import { validSplitComponents } from './split-episode-proof.mjs';
import { physicalRenewal } from './physical-renewal.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createFileProofInvalidator, historicalTitleMultipart } from './file-proof-invalidator.mjs';
import { createWitnessRevisions } from './witness-revisions.mjs';
import { compareProviderRevisions, providerRevisionOlder } from './shoko-provider-revision.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('availability/shoko-inventory-worker');
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const PAGE_METADATA_BUDGET = 4;
const METADATA_RETRY_MS = 5 * 60_000;
const sortInventoryPairs = pairs => [...pairs].sort((a, b) => a.anidbId - b.anidbId || a.episodeId - b.episodeId);
const validHintPath = (value) => typeof value === 'string' &&
  value.length <= 4096 && path.posix.isAbsolute(value) &&
  path.posix.normalize(value) === value && !/[\0\r\n\\]/.test(value);
const validHint = (hint) => validId(hint?.size) &&
  Array.isArray(hint.sourcePaths) && hint.sourcePaths.length > 0 &&
  hint.sourcePaths.length <= 20 &&
  hint.sourcePaths.every(validHintPath) &&
  new Set(hint.sourcePaths).size === hint.sourcePaths.length;
const canonicalStoredPaths = (pathsJson, size) => {
  try {
    const sourcePaths = JSON.parse(pathsJson);
    return validHint({ size, sourcePaths })
      ? JSON.stringify([...sourcePaths].sort()) : null;
  } catch { return null; }
};
const validItem = (item) => {
  if (!validId(item?.fileId) || typeof item.updated !== 'string' ||
      !Number.isFinite(Date.parse(item.updated)) ||
      !['provisional', 'linked', 'unverified'].includes(item.state) ||
      !Array.isArray(item.pairs) || item.pairs.length > 100 ||
      (item.state === 'linked') !== (item.pairs.length > 0)) return false;
  const seen = new Set();
  for (const pair of item.pairs) {
    if (!validId(pair?.anidbId) || !validId(pair?.episodeId)) return false;
    const key = `${pair.anidbId}:${pair.episodeId}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
};

// A file linked to more episodes than the ledger keeps is stored as
// unverified with no links: it gives no availability evidence, and one such
// file no longer makes its whole page invalid and stall the pass.
const MAX_PAIRS = 100;
const boundPairs = (item) => Array.isArray(item?.pairs) && item.pairs.length > MAX_PAIRS
  ? { ...item, state: 'unverified', pairs: [] } : item;

// Both observations must account for every linked target exactly once.
// Missing, legacy or ambiguous metadata always keeps file-wide invalidation.
function changedCoveragePairs(before, after, pairs) {
  if (!before || !after || before.identity !== after.identity ||
      !/^[a-f0-9]{64}$/.test(after.identity)) return null;
  const matchesPairs = ranges => Array.isArray(ranges) && ranges.length === pairs.length &&
    ranges.every((range, i) => Array.isArray(range) && range.length === 4 &&
      range[0] === pairs[i].anidbId && range[1] === pairs[i].episodeId &&
      Number.isFinite(range[2]) && Number.isFinite(range[3]) &&
      range[2] >= 0 && range[2] < range[3] && range[3] <= 100);
  if (!matchesPairs(before.ranges) || !matchesPairs(after.ranges)) return null;
  const changed = pairs.filter((_, i) => before.ranges[i][2] !== after.ranges[i][2] ||
    before.ranges[i][3] !== after.ranges[i][3]);
  return changed.length ? changed : null;
}

// Inventory is positive discovery only. Old rows are never deleted by a
// partial pass, and they cannot by themselves establish current availability.
export function openShokoInventoryLedger(dbPath, { pageSize = 100 } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new TypeError('Invalid durable Shoko inventory configuration');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  let activePageSize;
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    db.exec('CREATE TABLE IF NOT EXISTS observed_intervals(file_id INTEGER PRIMARY KEY,updated TEXT,observed_ms INTEGER,ranges TEXT)');
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_inventory_cursor (
      id INTEGER PRIMARY KEY CHECK(id=1),
      page INTEGER NOT NULL CHECK(page>0),
      pass INTEGER NOT NULL CHECK(pass>0),
      page_size INTEGER NOT NULL CHECK(page_size BETWEEN 1 AND 100),
      sort_mode TEXT NOT NULL DEFAULT 'FileID' CHECK(sort_mode='FileID')
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_inventory_files (
      file_id INTEGER PRIMARY KEY CHECK(file_id>0),
      updated TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('provisional','linked','unverified')),
      pairs_json TEXT NOT NULL,
      seen_pass INTEGER NOT NULL CHECK(seen_pass>=0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_provider_revision_floors (
      file_id INTEGER PRIMARY KEY, updated TEXT NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_file_metadata_signatures (
      file_id INTEGER PRIMARY KEY, signature TEXT NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_inventory_metadata_rechecks (
      file_id INTEGER PRIMARY KEY REFERENCES shoko_inventory_files(file_id),
      updated TEXT NOT NULL,
      last_attempt INTEGER NOT NULL DEFAULT 0,
      next_attempt_ms INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS shoko_metadata_recheck_order
      ON shoko_inventory_metadata_rechecks(last_attempt,file_id)`);
    if (!db.prepare('PRAGMA table_info(shoko_inventory_metadata_rechecks)').all()
      .some(column => column.name === 'next_attempt_ms')) {
      db.exec('ALTER TABLE shoko_inventory_metadata_rechecks ADD COLUMN next_attempt_ms INTEGER NOT NULL DEFAULT 0');
    }
    db.exec(`CREATE INDEX IF NOT EXISTS shoko_metadata_recheck_due
      ON shoko_inventory_metadata_rechecks(next_attempt_ms)`);
    if (!db.prepare('PRAGMA table_info(shoko_file_metadata_signatures)').all()
      .some(column => column.name === 'classification_json')) {
      db.exec('ALTER TABLE shoko_file_metadata_signatures ADD COLUMN classification_json TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_inventory_pairs (
      file_id INTEGER NOT NULL REFERENCES shoko_inventory_files(file_id),
      anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
      episode_id INTEGER NOT NULL CHECK(episode_id>0),
      PRIMARY KEY(file_id,anidb_id,episode_id)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_inventory_file_hints (
      file_id INTEGER PRIMARY KEY REFERENCES shoko_inventory_files(file_id),
      updated TEXT NOT NULL,
      size INTEGER NOT NULL CHECK(size>0),
      paths_json TEXT NOT NULL,
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_provisional_rechecks (
      file_id INTEGER PRIMARY KEY CHECK(file_id>0),
      last_attempt_ms INTEGER NOT NULL CHECK(last_attempt_ms>=0)
    ) STRICT`);
    db.exec(`CREATE INDEX IF NOT EXISTS shoko_provisional_age
      ON shoko_inventory_files(observed_ms,file_id)
      WHERE state='provisional'`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_inventory_passes (
      pass INTEGER PRIMARY KEY CHECK(pass>0),
      total INTEGER NOT NULL CHECK(total>=0),
      started_ms INTEGER NOT NULL CHECK(started_ms>=0),
      seen_count INTEGER NOT NULL CHECK(seen_count>=0),
      last_file_id INTEGER NOT NULL CHECK(last_file_id>=0),
      digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','complete','invalid'))
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS shoko_file_change_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL CHECK(file_id>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      before_json TEXT,
      after_json TEXT,
      delivered INTEGER NOT NULL DEFAULT 1 CHECK(delivered IN (0,1))
    ) STRICT`);
    const changeColumns = new Set(db.prepare(
      'PRAGMA table_info(shoko_file_change_events)').all()
      .map((column) => column.name));
    for (const [name, declaration] of [
      ['before_json', 'TEXT'], ['after_json', 'TEXT'],
      ['delivered', 'INTEGER NOT NULL DEFAULT 1 CHECK(delivered IN (0,1))'],
    ]) {
      if (!changeColumns.has(name)) db.exec(`ALTER TABLE shoko_file_change_events
        ADD COLUMN ${name} ${declaration}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS shoko_change_file
      ON shoko_file_change_events(file_id,id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS shoko_change_undelivered
      ON shoko_file_change_events(id) WHERE delivered=0`);
    db.exec(`CREATE INDEX IF NOT EXISTS shoko_inventory_episode
      ON shoko_inventory_pairs(anidb_id,episode_id,file_id)`);
    const columns = db.prepare('PRAGMA table_info(shoko_inventory_cursor)').all();
    if (!columns.some((column) => column.name === 'sort_mode')) {
      // Older cursors paged in path order. Restart their positive-only pass
      // rather than interpreting page N as page N in file-ID order.
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`ALTER TABLE shoko_inventory_cursor ADD COLUMN
          sort_mode TEXT NOT NULL DEFAULT 'FileID' CHECK(sort_mode='FileID')`);
        db.exec('UPDATE shoko_inventory_cursor SET page=1,pass=pass+1 WHERE id=1');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    const saved = db.prepare(`SELECT page_size AS pageSize,sort_mode AS sortMode
      FROM shoko_inventory_cursor WHERE id=1`).get();
    if (!saved) db.prepare(`INSERT INTO shoko_inventory_cursor(id,page,pass,page_size)
      VALUES (1,1,1,?)`).run(pageSize);
    const size = saved?.pageSize ?? pageSize;
    if (!Number.isSafeInteger(size) || size < 1 || size > 100) {
      throw new TypeError('Invalid saved Shoko inventory page size');
    }
    if (saved && saved.sortMode !== 'FileID') {
      throw new TypeError('Invalid saved Shoko inventory sort mode');
    }
    // Keep an older durable cursor at its original page size. Changing it
    // mid-pass would skip or repeat file IDs after a restart.
    activePageSize = size;
  } catch (error) { db.close(); throw error; }
  const cursor = db.prepare('SELECT page,pass,page_size AS pageSize FROM shoko_inventory_cursor WHERE id=1');
  const find = db.prepare(`SELECT file_id AS fileId,updated,state,pairs_json AS pairsJson,
    seen_pass AS seenPass,observed_ms AS observedMs FROM shoko_inventory_files WHERE file_id=?`);
  const markSeen = db.prepare('UPDATE shoko_inventory_files SET seen_pass=MAX(seen_pass,?) WHERE file_id=?');
  const findProviderFloor = db.prepare('SELECT updated FROM shoko_provider_revision_floors WHERE file_id=?');
  const saveProviderFloor = db.prepare(`INSERT INTO shoko_provider_revision_floors VALUES (?,?)
    ON CONFLICT(file_id) DO UPDATE SET updated=excluded.updated`);
  const clearProviderFloor = db.prepare('DELETE FROM shoko_provider_revision_floors WHERE file_id=?');
  const findMetadataRecheck = db.prepare('SELECT updated FROM shoko_inventory_metadata_rechecks WHERE file_id=?');
  const saveMetadataRecheck = db.prepare(`INSERT INTO shoko_inventory_metadata_rechecks(file_id,updated)
    VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET updated=excluded.updated,
    next_attempt_ms=CASE WHEN updated<>excluded.updated THEN 0 ELSE next_attempt_ms END`);
  const markMetadataAttempt = db.prepare(`UPDATE shoko_inventory_metadata_rechecks
    SET last_attempt=(SELECT COALESCE(MAX(last_attempt),0)+1 FROM shoko_inventory_metadata_rechecks),next_attempt_ms=?
    WHERE file_id=?`);
  const nextMetadataDue = db.prepare('SELECT MIN(next_attempt_ms) AS due FROM shoko_inventory_metadata_rechecks');
  const dueMetadataRechecks = db.prepare(`SELECT file_id AS fileId FROM shoko_inventory_metadata_rechecks
    WHERE next_attempt_ms<=? ORDER BY last_attempt,file_id LIMIT ?`);
  const clearMetadataRecheck = db.prepare('DELETE FROM shoko_inventory_metadata_rechecks WHERE file_id=?');
  const getProviderRevision = fileId => {
    let updated = find.get(fileId)?.updated;
    for (const { updated: floor } of [findProviderFloor.get(fileId), findMetadataRecheck.get(fileId)].filter(Boolean)) {
      if (!updated || providerRevisionOlder(updated, floor)) updated = floor;
    }
    return updated;
  };
  // A metadata sweep can observe the same provisional revision more often
  // than the quiet period. Only its latest change receipt can establish the
  // earlier start of that interval. Always return the current revision.
  const oldestProvisional = db.prepare(`SELECT f.file_id AS fileId,
    f.observed_ms AS observedMs FROM shoko_inventory_files f
    LEFT JOIN shoko_provisional_rechecks r ON r.file_id=f.file_id
    WHERE f.state='provisional' AND f.observed_ms<=:now
      AND (r.last_attempt_ms IS NULL OR r.last_attempt_ms<=:before)
      AND (f.observed_ms<=:before OR EXISTS (
        SELECT 1 FROM shoko_file_change_events e
        WHERE e.id=(SELECT MAX(id) FROM shoko_file_change_events WHERE file_id=f.file_id)
          AND e.observed_ms<=:before AND e.file_id=f.file_id
          AND CASE WHEN json_valid(e.after_json) THEN
            json_type(e.after_json,'$.fileId')='integer' AND
            json_type(e.after_json,'$.observedMs')='integer' AND
            json_type(e.after_json,'$.updated')='text' AND
            json_type(e.after_json,'$.pairs')='array' AND
            json_extract(e.after_json,'$.fileId')=f.file_id AND
            json_extract(e.after_json,'$.observedMs')=e.observed_ms AND
            json_extract(e.after_json,'$.state')='provisional' AND
            json_extract(e.after_json,'$.updated')=f.updated AND
            json_extract(e.after_json,'$.pairs')='[]' AND f.pairs_json='[]'
          END))
    ORDER BY COALESCE(r.last_attempt_ms,0),f.observed_ms,f.file_id LIMIT 1`);
  const saveProvisionalAttempt = db.prepare(`INSERT INTO shoko_provisional_rechecks
    (file_id,last_attempt_ms) VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET
    last_attempt_ms=MAX(last_attempt_ms,excluded.last_attempt_ms)`);
  const clearProvisionalAttempt = db.prepare(`DELETE FROM shoko_provisional_rechecks
    WHERE file_id=?`);
  const save = db.prepare(`INSERT INTO shoko_inventory_files
    (file_id,updated,state,pairs_json,seen_pass,observed_ms) VALUES (?,?,?,?,?,?)
    ON CONFLICT(file_id) DO UPDATE SET updated=excluded.updated,state=excluded.state,
      pairs_json=excluded.pairs_json,seen_pass=excluded.seen_pass,
      observed_ms=excluded.observed_ms`);
  const readMetadataSignature = db.prepare(`SELECT signature, classification_json AS classification
    FROM shoko_file_metadata_signatures WHERE file_id=?`);
  const saveMetadataSignature = db.prepare(`INSERT INTO shoko_file_metadata_signatures
    (file_id,signature,classification_json) VALUES (?,?,?)
    ON CONFLICT(file_id) DO UPDATE SET signature=excluded.signature,classification_json=excluded.classification_json`);
  const clearMetadata = db.prepare('DELETE FROM shoko_file_metadata_signatures WHERE file_id=?');
  const removePairs = db.prepare('DELETE FROM shoko_inventory_pairs WHERE file_id=?');
  const markEventUnverified = db.prepare(`UPDATE shoko_inventory_files SET
    state='unverified',pairs_json='[]',observed_ms=? WHERE file_id=?`);
  const addPair = db.prepare(`INSERT INTO shoko_inventory_pairs(file_id,anidb_id,episode_id)
    VALUES (?,?,?)`);
  const findPairs = db.prepare(`SELECT file_id FROM shoko_inventory_pairs
    WHERE anidb_id=? AND episode_id=? ORDER BY file_id`);
  const findHint = db.prepare(`SELECT updated,size,paths_json AS pathsJson,
    observed_ms AS observedMs FROM shoko_inventory_file_hints WHERE file_id=?`);
  const pageHintIds = db.prepare(`SELECT f.file_id AS fileId
    FROM shoko_inventory_files f JOIN shoko_inventory_file_hints h
      ON h.file_id=f.file_id AND h.updated=f.updated
    WHERE f.state='linked' AND f.file_id>?
    ORDER BY f.file_id LIMIT ?`);
  const saveHint = db.prepare(`INSERT INTO shoko_inventory_file_hints
    (file_id,updated,size,paths_json,observed_ms) VALUES (?,?,?,?,?)
    ON CONFLICT(file_id) DO UPDATE SET updated=excluded.updated,
      size=excluded.size,paths_json=excluded.paths_json,
      observed_ms=excluded.observed_ms`);
  const removeHint = db.prepare(`DELETE FROM shoko_inventory_file_hints
    WHERE file_id=?`);
  const advance = db.prepare(`UPDATE shoko_inventory_cursor SET page=?,pass=?
    WHERE id=1 AND page=? AND pass=?`);
  const findPass = db.prepare(`SELECT pass,total,started_ms AS startedMs,
    seen_count AS seenCount,last_file_id AS lastFileId,digest,status
    FROM shoko_inventory_passes WHERE pass=?`);
  const startPass = db.prepare(`INSERT INTO shoko_inventory_passes
    (pass,total,started_ms,seen_count,last_file_id,digest,status)
    VALUES (?,?,?,0,0,'','running')`);
  const updatePass = db.prepare(`UPDATE shoko_inventory_passes SET
    seen_count=?,last_file_id=?,digest=?,status=? WHERE pass=?`);
  const prunePasses = db.prepare(`DELETE FROM shoko_inventory_passes
    WHERE pass<?`);
  const omitted = db.prepare(`SELECT file_id AS fileId,updated,state,
    pairs_json AS pairsJson,seen_pass AS seenPass,
    observed_ms AS observedMs FROM shoko_inventory_files
    WHERE seen_pass<? AND observed_ms<? AND state='linked'
    ORDER BY file_id LIMIT 101`);
  const saveChange = db.prepare(`INSERT INTO shoko_file_change_events
    (file_id,observed_ms,before_json,after_json,delivered)
    VALUES (?,?,?,?,0)`);
  const nextUndelivered = db.prepare(`SELECT id,observed_ms AS observedMs,
    before_json AS beforeJson,after_json AS afterJson
    FROM shoko_file_change_events WHERE delivered=0 ORDER BY id LIMIT 1`);
  const markDelivered = db.prepare(`UPDATE shoko_file_change_events SET
    delivered=1 WHERE id=? AND delivered=0`);
  let invalidateDirect = null;
  const witnessRevisions = createWitnessRevisions(db);
  const invalidateFileProof = createFileProofInvalidator(db, { witnessRevisions });
  const retireMetadataRecheck = (fileId, deferred) => {
    const floor = findProviderFloor.get(fileId)?.updated;
    if (!floor || providerRevisionOlder(floor, deferred.updated)) saveProviderFloor.run(fileId, deferred.updated);
    clearMetadataRecheck.run(fileId);
  };
  const invalidateDirectFile = (fileId, observedMs) => {
    if (!invalidateDirect) {
      const columns = new Set(db.prepare(
        'PRAGMA table_info(direct_availability_targets)').all()
        .map((column) => column.name));
      if (columns.has('proof_file_id')) {
        invalidateDirect = db.prepare(`UPDATE direct_availability_targets SET
          state='pending',due_ms=?,priority=1,version=version+1,
          verified_ms=NULL,proof_file_id=NULL,proof_library_id=NULL,
          proof_rating_key=NULL,proof_part_id=NULL
          WHERE proof_file_id=? AND state='available'`);
      }
    }
    invalidateDirect?.run(observedMs, fileId);
  };
  const invalidateProvenFile = (fileId, observedMs) => {
    invalidateDirectFile(fileId, observedMs);
    invalidateFileProof.invalidateFile(fileId);
  };
  const invalidateProvenFiles = invalidations => {
    for (const [fileId, observedMs] of invalidations) invalidateDirectFile(fileId, observedMs);
    invalidateFileProof.invalidateFiles([...invalidations.keys()]);
  };
  const forgetRange=db.prepare('DELETE FROM observed_intervals WHERE file_id=?');
  const retainRange=db.prepare('UPDATE observed_intervals SET observed_ms=? WHERE file_id=? AND observed_ms=?');
  const retireInventoryFile = (fileId, observedMs) => {
    forgetRange.run(fileId);
    const previous = find.get(fileId);
    const fencedMs = Math.max(observedMs, (previous?.observedMs ?? -1) + 1);
    if (!Number.isSafeInteger(fencedMs)) return held('invalid_file_event');
    invalidateProvenFile(fileId, fencedMs);
    if (previous) {
      const deferred = findMetadataRecheck.get(fileId);
      if (deferred) retireMetadataRecheck(fileId, deferred);
      markEventUnverified.run(fencedMs, fileId);
      removePairs.run(fileId);
      removeHint.run(fileId);
    }
    return { state: 'invalidated', fileId };
  };
  const needsPageMetadata = item => {
    if (!validItem(item) || item.state !== 'linked') return false;
    const stored = find.get(item.fileId);
    return stored?.state === 'linked' && providerRevisionOlder(stored.updated, item.updated) &&
      !providerRevisionOlder(item.updated, getProviderRevision(item.fileId)) &&
      stored.pairsJson === JSON.stringify(sortInventoryPairs(item.pairs)) &&
      Boolean(readMetadataSignature.get(item.fileId)?.classification);
  };
  function saveObservation(item, seenPass, observedMs, {
    omission = false, explicitLinks = false, invalidations,
  } = {}) {
    const previous = find.get(item.fileId);
    if (!omission && providerRevisionOlder(item.updated, getProviderRevision(item.fileId))) {
      // The page still proves this ID was present for omission reconciliation.
      if (seenPass > 0) markSeen.run(seenPass, item.fileId);
      return held('stale_provider_revision');
    }
    if (previous && (previous.observedMs > observedMs ||
        (previous.observedMs === observedMs &&
          previous.seenPass === 0 && seenPass > 0))) return;
    // Keep the persisted spelling for witnesses that bind to this revision.
    if (previous && item.updated !== previous.updated &&
        compareProviderRevisions(item.updated, previous.updated) === 0) {
      item = { ...item, updated: previous.updated };
    }
    // Shoko links and locations are unordered. Their response order must not
    // invalidate a file proof or enqueue a false identity change.
    const pairs = sortInventoryPairs(item.pairs);
    const pairsJson = JSON.stringify(pairs);
    const previousPairs = previous ? sortInventoryPairs(JSON.parse(previous.pairsJson)) : null;
    const oldHint = findHint.get(item.fileId);
    const hintProvided = Object.hasOwn(item, 'hint');
    const hintValid = hintProvided && validHint(item.hint);
    const pathsJson = hintValid
      ? JSON.stringify([...item.hint.sourcePaths].sort()) : null;
    const hintChanged = oldHint && hintProvided &&
      (!hintValid || oldHint.size !== item.hint.size ||
        canonicalStoredPaths(oldHint.pathsJson, oldHint.size) !== pathsJson);
    const signatureProvided=typeof item.metadataSignature==='string' && /^[a-f0-9]{64}$/.test(item.metadataSignature);
    const stored = readMetadataSignature.get(item.fileId);
    const classification = signatureProvided ? item.coverageClassification ?? null : null;
    const deferred = findMetadataRecheck.get(item.fileId);
    if (deferred && !omission && !classification &&
        !(explicitLinks && JSON.stringify(previousPairs) !== pairsJson)) {
      if (seenPass > 0) markSeen.run(seenPass, item.fileId);
      return held('file_metadata_unverified');
    }
    const classificationJson = classification && JSON.stringify(classification);
    const metadataChanged = signatureProvided
      ? stored?.signature !== item.metadataSignature || (stored?.classification ?? null) !== classificationJson
      : seenPass === 0 && stored !== undefined;
    // Only complete, equal exact-file metadata can establish a timestamp-only
    // refresh. Page hints and incomplete metadata still invalidate normally.
    const timestampOnly = previous?.state === 'linked' && item.state === 'linked' &&
      stored?.classification && classification && !metadataChanged && !hintChanged;
    const identityChanged = !previous || (previous.updated !== item.updated && !timestampOnly) ||
      previous.state !== item.state ||
      JSON.stringify(previousPairs) !== pairsJson;
    const rebaseRevision = timestampOnly && !identityChanged && previous.updated !== item.updated;
    // A metadata-only change can arrive in the same clock tick with an
    // unchanged Shoko timestamp. Advance its durable generation so in-flight
    // component snapshots cannot survive the invalidation transaction.
    if(previous && metadataChanged)observedMs=Math.max(observedMs,previous.observedMs+1);
    let affectedPairs = null;
    if (metadataChanged && !identityChanged && !hintChanged && stored?.classification && classification) {
      try { affectedPairs = changedCoveragePairs(JSON.parse(stored.classification), classification, pairs); }
      catch { /* An unreadable classification cannot protect a sibling proof. */ }
    }
    if (identityChanged || hintChanged || metadataChanged) {
      forgetRange.run(item.fileId);
      const before = previous ? { fileId: item.fileId,
        updated: previous.updated, state: previous.state,
        pairs: previousPairs, seenPass: previous.seenPass,
        observedMs: previous.observedMs } : null;
      // Change receipts carry identity, never optional source paths or other
      // page-only hints from a Shoko response.
      const after = { fileId: item.fileId, updated: item.updated,
        state: item.state, pairs, seenPass, observedMs, ...(affectedPairs ? { affectedPairs } : {}) };
      saveChange.run(item.fileId, observedMs,
        JSON.stringify(before), JSON.stringify(after));
    } else retainRange.run(observedMs,item.fileId,previous.observedMs);
    if (previous && (identityChanged || hintChanged || metadataChanged)) {
      if (affectedPairs) {
        for (const target of affectedPairs) invalidateFileProof.invalidateEpisodeFile(target, item.fileId);
      } else if (invalidations) invalidations.set(item.fileId, observedMs);
      else invalidateProvenFile(item.fileId, observedMs);
    }
    if (rebaseRevision) invalidateFileProof.rebaseMultipartFileRevision({
      fileId: item.fileId, previous: previous.updated, updated: item.updated,
    });
    witnessRevisions.observeFile(item.fileId);
    if (signatureProvided) saveMetadataSignature.run(item.fileId, item.metadataSignature, classificationJson);
    else if (identityChanged || hintChanged || metadataChanged) clearMetadata.run(item.fileId);
    save.run(item.fileId, item.updated, item.state, pairsJson,
      seenPass, observedMs);
    if (deferred) {
      if (omission) retireMetadataRecheck(item.fileId, deferred);
      else clearMetadataRecheck.run(item.fileId);
    }
    if (!omission) clearProviderFloor.run(item.fileId);
    if (item.state !== 'provisional') clearProvisionalAttempt.run(item.fileId);
    if (item.state !== 'linked' ||
        (previous && previous.updated !== item.updated) ||
        hintProvided) {
      if (item.state === 'linked' && hintValid) {
        saveHint.run(item.fileId, item.updated, item.hint.size,
          pathsJson, observedMs);
      } else if (rebaseRevision && !hintProvided && oldHint?.updated === previous.updated) {
        saveHint.run(item.fileId, item.updated, oldHint.size, oldHint.pathsJson,
          oldHint.observedMs);
      } else removeHint.run(item.fileId);
    }
    removePairs.run(item.fileId);
    for (const pair of pairs) addPair.run(item.fileId, pair.anidbId, pair.episodeId);
  }
  function applyExactMetadata({ version, attempts, floors }, observedMs, invalidations, pageItems = []) {
    for (const [fileId, exact] of attempts) {
      if (!findMetadataRecheck.get(fileId) || (floors && floors.get(fileId) !== getProviderRevision(fileId))) continue;
      markMetadataAttempt.run(observedMs + METADATA_RETRY_MS, fileId);
      const fresh = exact?.item;
      if (exact?.state !== 'file' || fresh?.fileId !== fileId || !validItem(fresh) ||
          witnessRevisions.fileObservedAfter(fileId, version)) continue;
      const seenPass = find.get(fileId).seenPass;
      const pageItem = pageItems.find(item => item.fileId === fileId);
      const includeHint = findHint.get(fileId) || (pageItem && Object.hasOwn(pageItem, 'hint'));
      const item = includeHint && validHint(exact.metadataHint)
        ? { ...fresh, hint: exact.metadataHint } : fresh;
      saveObservation(item, seenPass, observedMs, { explicitLinks: exact.explicitLinks, invalidations });
    }
  }
  return {
    getProviderRevision,
    // Older workers could deliver a reassociation without scheduling the
    // file itself. Resume only recent, still-current pairs. Never replay an
    // invalidation or infer absence from a journal row.
    recentRelinks(nowMs) {
      const proofs = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_availability_proofs'").get();
      return db.prepare(`WITH recent AS MATERIALIZED (
        SELECT file_id, observed_ms, before_json, after_json, delivered
        FROM shoko_file_change_events ORDER BY id DESC LIMIT 256
      ) SELECT r.file_id fileId, MAX(r.observed_ms) observedMs
        FROM recent r JOIN shoko_inventory_files f USING(file_id)
        WHERE delivered=1 AND r.observed_ms BETWEEN ? AND ? AND f.state='linked'
          AND json_valid(before_json) AND json_valid(after_json)
          AND json_extract(before_json,'$.state')='linked'
          AND json_extract(after_json,'$.state')='linked'
          AND json_extract(after_json,'$.pairs')=f.pairs_json
          AND json_extract(before_json,'$.pairs')<>f.pairs_json
          ${proofs ? 'AND NOT EXISTS (SELECT 1 FROM file_availability_proofs p WHERE p.file_id=r.file_id)' : ''}
        GROUP BY r.file_id ORDER BY observedMs DESC LIMIT 32`).all(nowMs-86400000,nowMs)
        .map(row=>({...row}));
    },
    physicalRenewal:(plex,now)=>physicalRenewal({db,plex,now,invalidate:invalidateProvenFile}),
    recordIntervals(candidate,source){
      const row=find.get(candidate.fileId);
      if(row?.state!=='linked'||row.updated!==candidate.updated||row.observedMs!==source.observedMs)return;
      if(!candidate.coverage?.some(r=>r.start>0||r.end<100)){
        forgetRange.run(candidate.fileId);
        return;
      }
      const ranges=candidate.pairs.map(({anidbId,episodeId})=>{
        const r=candidate.coverage.find(x=>x.episodeId===episodeId);
        return [anidbId,episodeId,r?.start,r?.end];
      });
      db.prepare('INSERT OR REPLACE INTO observed_intervals VALUES(?,?,?,?)')
        .run(candidate.fileId,row.updated,row.observedMs,JSON.stringify(ranges));
    },
    getMetadataDueMs: () => nextMetadataDue.get().due,
    getDueMetadataRechecks: nowMs => dueMetadataRechecks.all(nowMs, PAGE_METADATA_BUDGET).map(row => row.fileId),
    recordExactMetadata(metadata, observedMs) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const invalidations = new Map();
        applyExactMetadata(metadata, observedMs, invalidations);
        invalidateProvenFiles(invalidations);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    readSavedMultipart: target => invalidateFileProof.readSavedMultipart(target),
    getPageMetadataRechecks(items, nowMs) {
      const newlyChanged = [];
      for (const item of items) {
        if (newlyChanged.length >= PAGE_METADATA_BUDGET) break;
        if (!needsPageMetadata(item)) continue;
        const pending = findMetadataRecheck.get(item.fileId);
        if (!pending || providerRevisionOlder(pending.updated, item.updated)) {
          newlyChanged.push(item.fileId);
        }
      }
      // Use part of the existing page budget for new revisions. Ordinary
      // queued retries keep their deadline and receive the remaining turns.
      const due = dueMetadataRechecks.all(nowMs, PAGE_METADATA_BUDGET).map(row => row.fileId);
      return [...new Set([...newlyChanged.slice(0, PAGE_METADATA_BUDGET / 2),
        ...due, ...newlyChanged])].slice(0, PAGE_METADATA_BUDGET);
    },
    getWitnessVersion: () => witnessRevisions.version(),
    hasWitnessMutation: (part, expectedVersion, target) => witnessRevisions.changed(part, expectedVersion, target),
    hasMultipartWithdrawal: (target, part, expectedVersion) =>
      witnessRevisions.multipartWithdrawn(target, part, expectedVersion),
    getFileMutationRevision(fileId) {
      if(!validId(fileId))throw new TypeError('Invalid Shoko file ID');
      return witnessRevisions.fileVersion(fileId);
    },
    getOldestProvisionalFile({ beforeMs, nowMs = beforeMs } = {}) {
      if (!Number.isSafeInteger(beforeMs) || beforeMs < 0 || !Number.isSafeInteger(nowMs) || nowMs < beforeMs) {
        throw new TypeError('Invalid provisional recheck time');
      }
      const row = oldestProvisional.get({before:beforeMs, now:nowMs});
      return row ? { fileId: row.fileId, observedMs: row.observedMs } : null;
    },
    recordProvisionalRecheck({ fileId, attemptedMs } = {}) {
      if (!validId(fileId) || !Number.isSafeInteger(attemptedMs) ||
          attemptedMs < 0) throw new TypeError('Invalid provisional recheck');
      saveProvisionalAttempt.run(fileId, attemptedMs);
      return { state: 'recorded' };
    },
    invalidateFileEvent({ fileId, observedMs }) {
      if (!validId(fileId) || !Number.isSafeInteger(observedMs) ||
          observedMs < 0) return held('invalid_file_event');
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = retireInventoryFile(fileId, observedMs);
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    withdrawContradictedProofs({ target, parts, contradicted = parts,
      changedFileId, expectedVersion, observedMs, providerRevisions = [], omissions }) {
      const validPart = part => [part?.fileId, part?.libraryId, part?.ratingKey, part?.partId, part?.mediaId].every(validId);
      const validContradiction = witness => {
        const { parts, contradicted, providerRevisions, historicalTitle } = witness ?? {};
        if (!Array.isArray(parts) || parts.length < 2 || parts.length > 8 ||
            !Array.isArray(contradicted) || !contradicted.length || !contradicted.every(part => parts.includes(part)) ||
            !Array.isArray(providerRevisions) || providerRevisions.length > parts.length ||
            !providerRevisions.every(revision => contradicted.some(part => part.fileId === revision?.fileId) &&
              typeof revision.updated === 'string' && Number.isFinite(Date.parse(revision.updated)))) return false;
        if (historicalTitle === undefined) {
          if (parts[0]?.splitEpisode) return validSplitComponents({...parts[0],parts});
          return parts.every(validPart) &&
            parts.every(part => ['libraryId', 'ratingKey', 'mediaId'].every(key => part[key] === parts[0][key]));
        }
        if (!omissions || !historicalTitleMultipart(parts) ||
            !Number.isSafeInteger(historicalTitle?.checkedMs) || historicalTitle.checkedMs < 0 ||
            typeof historicalTitle.proofJson !== 'string' || historicalTitle.proofJson.length > 4096 ||
            !contradicted.every(part => providerRevisions.some(revision => revision.fileId === part.fileId))) return false;
        try { return JSON.stringify(JSON.parse(historicalTitle.proofJson)) === JSON.stringify(parts); }
        catch { return false; }
      };
      const witnesses = omissions === undefined ? [{ parts, contradicted, providerRevisions }] : omissions;
      if (!validId(target?.anidbId) || !validId(target.episodeId) ||
          !Array.isArray(witnesses) || witnesses.length < 1 || witnesses.length > 24 ||
          !witnesses.every(validContradiction) ||
          (changedFileId !== undefined && (omissions !== undefined || !parts.some(part => part.fileId === changedFileId))) ||
          !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
          !Number.isSafeInteger(observedMs) || observedMs < 0) return held('invalid_contradiction');
      db.exec('BEGIN IMMEDIATE');
      try {
        // Shoko revisions belong to a file, even when several Plex Media or
        // historical and current journals refer to it. Read the newest saved
        // evidence under the write lock so an older unlink cannot retire it.
        const savedProviderRevisions = new Map();
        if (omissions !== undefined) {
          for (const { parts } of invalidateFileProof.readSavedMultipart(target)) {
            for (const { fileId, sourceUpdated } of parts) {
              if (typeof sourceUpdated !== 'string' || !Number.isFinite(Date.parse(sourceUpdated))) continue;
              const saved = savedProviderRevisions.get(fileId);
              if (!saved || providerRevisionOlder(saved, sourceUpdated)) savedProviderRevisions.set(fileId, sourceUpdated);
            }
          }
        }
        const accepted = witnesses.filter(({ parts, providerRevisions, historicalTitle }) => {
          let proofChanged;
          if (historicalTitle) {
            proofChanged = parts.some(part => witnessRevisions.filePublishedAfter(part.fileId, expectedVersion));
          } else if (changedFileId === undefined) {
            proofChanged = (parts[0].splitEpisode?parts:[parts[0]]).some(part=>witnessRevisions.multipartChanged(target,part,expectedVersion));
          } else {
            proofChanged = witnessRevisions.filePublishedAfter(changedFileId, expectedVersion) ||
              witnessRevisions.multipartWithdrawn(target, parts[0], expectedVersion);
          }
          return !proofChanged &&
            !parts.some(part => witnessRevisions.observationChanged(part, expectedVersion)) &&
            !providerRevisions.some(({ fileId, updated }) =>
              providerRevisionOlder(updated, getProviderRevision(fileId)) ||
              providerRevisionOlder(updated, savedProviderRevisions.get(fileId)));
        });
        const applied = [];
        let result;
        if (accepted.length && changedFileId !== undefined) {
          result = retireInventoryFile(changedFileId, observedMs);
          applied.push(...accepted);
        } else {
          for (const witness of accepted) {
            const { parts, contradicted, historicalTitle } = witness;
            if (historicalTitle) {
              // Older receipts have no Media identity. Withdraw only the
              // exact persisted title row and fence that target's file.
              if (!invalidateFileProof.invalidateHistoricalTitleMultipart({ ...target, ...historicalTitle })) continue;
              for (const { fileId } of contradicted) witnessRevisions.changeCoverage(target, fileId);
            } else {
              invalidateFileProof.invalidateEpisodeParts({ ...target, parts: contradicted });
              if (parts[0].splitEpisode) {
                for (const part of parts) witnessRevisions.withdrawMultipart(target,part);
              } else witnessRevisions.withdrawMultipart(target, parts[0]);
            }
            applied.push(witness);
          }
          result = applied.length ? { state: 'invalidated' } : held('source_generation_changed');
        }
        if (result.state === 'invalidated') {
          // A contradiction can arrive ahead of inventory. Remember its
          // provider revision so replayed payloads cannot restore old proof.
          for (const { fileId, updated } of applied.flatMap(witness => witness.providerRevisions)) {
            const current = getProviderRevision(fileId);
            if (!current || providerRevisionOlder(current, updated)) {
              saveProviderFloor.run(fileId, updated);
              witnessRevisions.observeFile(fileId);
            }
          }
        }
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    deliverPendingChanges({ handle, limit = 100 } = {}) {
      if (typeof handle !== 'function' || !Number.isSafeInteger(limit) ||
          limit < 1 || limit > 100) throw new TypeError('Invalid change delivery');
      let count = 0;
      while (count < limit) {
        const change = nextUndelivered.get();
        if (!change) break;
        try {
          const after = JSON.parse(change.afterJson);
          const affectedPairs = after?.affectedPairs;
          if (affectedPairs) delete after.affectedPairs;
          const result = handle({ before: JSON.parse(change.beforeJson), after,
            ...(affectedPairs ? { affectedPairs } : {}),
            observedMs: change.observedMs });
          if (result && typeof result.then === 'function') {
            void Promise.resolve(result).catch(() => {});
            return held('change_delivery_failed');
          }
          if (result?.state === 'held') return held('change_delivery_failed');
        } catch (error) { return heldAfter(error, 'change_delivery_failed'); }
        if (markDelivered.run(change.id).changes !== 1) {
          return held('change_delivery_failed');
        }
        count++;
      }
      if (count === limit && nextUndelivered.get()) {
        return held('change_delivery_backlog');
      }
      return { state: 'delivered', count };
    },
    getCursor() { return { ...cursor.get() }; },
    getCompletedPass(passNumber) {
      if (!validId(passNumber)) throw new TypeError('Invalid Shoko inventory pass');
      const pass = findPass.get(passNumber);
      return pass?.status === 'complete' ? { pass: passNumber,
        total: pass.total, digest: pass.digest } : null;
    },
    getFile(fileId) {
      if (!validId(fileId)) throw new TypeError('Invalid Shoko file ID');
      const row = find.get(fileId);
      if (!row) return null;
      const { pairsJson, ...other } = row;
      return { ...other, pairs: JSON.parse(pairsJson) };
    },
    getFileHint(fileId) {
      if (!validId(fileId)) throw new TypeError('Invalid Shoko file ID');
      const file = find.get(fileId);
      const hint = findHint.get(fileId);
      if (file?.state !== 'linked' || hint?.updated !== file.updated ||
          typeof hint.pathsJson !== 'string' || hint.pathsJson.length > 82_000) {
        return null;
      }
      try {
        const value = { size: hint.size,
          sourcePaths: JSON.parse(hint.pathsJson) };
        return validHint(value) ? { ...value, updated: hint.updated,
          observedMs: hint.observedMs } : null;
      } catch { return null; }
    },
    listFileHintIds({ afterFileId = 0, limit = 10 } = {}) {
      if (!Number.isSafeInteger(afterFileId) || afterFileId < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
        throw new TypeError('Invalid Shoko hint page');
      }
      return pageHintIds.all(afterFileId, limit).map((row) => row.fileId);
    },
    getObservedFileIds({ anidbId, episodeId }) {
      if (!validId(anidbId) || !validId(episodeId)) {
        throw new TypeError('Invalid AniDB episode identity');
      }
      return findPairs.all(anidbId, episodeId).map((row) => row.file_id);
    },
    recordFileObservation({ item: observed, observedMs, explicitLinks }) {
      const item = boundPairs(observed);
      if (!validItem(item) || !Number.isSafeInteger(observedMs) || observedMs < 0) {
        return held('invalid_file_observation');
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const skipped = saveObservation(item, 0, observedMs, { explicitLinks });
        db.exec('COMMIT'); begun = false;
        return skipped ?? { state: 'recorded_file', fileId: item.fileId };
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      }
    },
    recordPage({ expected, result: observed, observedMs, metadata }) {
      const result = Array.isArray(observed?.items)
        ? { ...observed, items: observed.items.map(boundPairs) } : observed;
      if (!validId(expected?.page) || !validId(expected.pass) ||
          !Number.isSafeInteger(observedMs) || observedMs < 0 ||
          result?.state !== 'page' || result.page !== expected.page ||
          !Number.isSafeInteger(result.total) || result.total < 0 ||
          !Array.isArray(result.items) || result.items.length > activePageSize ||
          (result.items.length === 0 &&
            (expected.page - 1) * activePageSize < result.total)) {
        return held('invalid_file_page');
      }
      const seen = new Set();
      for (const item of result.items) {
        if (!validItem(item) || seen.has(item.fileId)) {
          return held('invalid_file_page');
        }
        seen.add(item.fileId);
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const current = cursor.get();
        if (current.page !== expected.page || current.pass !== expected.pass) {
          db.exec('ROLLBACK'); begun = false;
          return held('stale_cursor');
        }
        let pass = findPass.get(current.pass);
        if (!pass) {
          startPass.run(current.pass, result.total, observedMs);
          pass = findPass.get(current.pass);
        }
        const offset = (current.page - 1) * activePageSize;
        const ordered = result.items.every((item, index) =>
          item.fileId > (index === 0 ? pass.lastFileId :
            result.items[index - 1].fileId));
        const positivePage = ['running', 'invalid'].includes(pass.status) &&
          (current.page === 1 || pass.startedMs <= observedMs) &&
          pass.seenCount === offset &&
          result.items.length === Math.min(activePageSize,
            Math.max(0, result.total - offset)) && ordered &&
          (current.page === 1 || pass.seenCount > 0);
        const consistent = positivePage && pass.status === 'running' && pass.total === result.total;
        const count = pass.seenCount + result.items.length;
        const digest = consistent ? createHash('sha256')
          .update(pass.digest).update('|')
          .update(result.items.map((item) => item.fileId).join(','))
          .digest('hex') : pass.digest;
        const last = current.page * activePageSize >= result.total;
        let status = consistent ? (last && count === result.total
          ? 'complete' : 'running') : 'invalid';
        // Valid ascending identities remain positive evidence when an appended
        // tail changes the total. Continue the bounded traversal, but keep its
        // pass invalid for omission and feed-gap proof. Reordered/shifted pages
        // still contribute no observations and restart the traversal.
        const invalidations = new Map();
        if (positivePage) {
          for (const item of result.items) {
            const deferred = metadata && findMetadataRecheck.get(item.fileId);
            if (!metadata || (!deferred && !needsPageMetadata(item))) {
              saveObservation(item, current.pass, observedMs, { invalidations });
              continue;
            }
            // A page still establishes presence. Treat omitted or malformed
            // links as ambiguous while an exact recheck is pending.
            if (witnessRevisions.fileObservedAfter(item.fileId, metadata.version) ||
                providerRevisionOlder(item.updated, getProviderRevision(item.fileId))) {
              markSeen.run(current.pass, item.fileId);
              continue;
            }
            if (deferred && item.explicitLinks === true && item.state !== 'unverified' &&
                find.get(item.fileId).pairsJson !== JSON.stringify(sortInventoryPairs(item.pairs))) {
              saveObservation(item, current.pass, observedMs, { explicitLinks: true, invalidations });
            } else {
              saveMetadataRecheck.run(item.fileId, item.updated);
            }
            markSeen.run(current.pass, item.fileId);
          }
        }
        if (metadata) applyExactMetadata(metadata, observedMs, invalidations, result.items);
        const retired = [];
        let retirementHeld;
        if (status === 'complete') {
          const prior = findPass.get(current.pass - 1);
          if (prior?.status === 'complete' && prior.total === result.total &&
              prior.digest === digest) {
            const candidates = omitted.all(prior.pass, prior.startedMs);
            if (candidates.length > 100) {
              status = 'invalid';
              retirementHeld = 'omission_budget_exceeded';
            }
            // Both universes have already matched. Retire a bounded batch
            // even when more omissions remain, so the durable linked rows
            // form a backlog that later matching passes can drain. An
            // overflow pass stays invalid and cannot clear feed-gap debt.
            for (const before of candidates.slice(0, 100)) {
              const old = { fileId: before.fileId, updated: before.updated,
                state: before.state, pairs: JSON.parse(before.pairsJson),
                seenPass: before.seenPass, observedMs: before.observedMs };
              saveObservation({ fileId: old.fileId, updated: old.updated,
                state: 'unverified', pairs: [] }, current.pass, observedMs, { omission: true, invalidations });
              retired.push({ before: old, after: { ...old,
                state: 'unverified', pairs: [], seenPass: current.pass,
                observedMs } });
            }
          }
        }
        invalidateProvenFiles(invalidations);
        updatePass.run(count, result.items.at(-1)?.fileId ?? pass.lastFileId,
          digest, status, current.pass);
        const abandonPass = status === 'invalid' && (!positivePage || last);
        const nextPage = last || abandonPass ? 1 : current.page + 1;
        const nextPass = last || abandonPass ? current.pass + 1 : current.pass;
        advance.run(nextPage, nextPass, current.page, current.pass);
        if (last || abandonPass) prunePasses.run(current.pass - 1);
        db.exec('COMMIT'); begun = false;
        if (abandonPass) return held(retirementHeld ?? 'invalid_file_pass');
        return { state: 'recorded', page: current.page, pass: current.pass,
          nextPage, ...(retired.length ? { retired } : {}),
          ...(retirementHeld ? { retirementHeld } : {}) };
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      }
    },
    close() { db.close(); },
  };
}

// One explicitly called tick reads at most one bounded Shoko page. There is
// no timer and no acquisition or Plex status side effect.
export function createShokoInventoryWorker({ ledger, readPage, readFile, now = Date.now,
  onChangedFile } = {}) {
  if (typeof ledger?.getCursor !== 'function' || typeof ledger?.recordPage !== 'function' ||
      typeof ledger?.deliverPendingChanges !== 'function' ||
      typeof readPage !== 'function' || typeof now !== 'function' ||
      (readFile !== undefined && (typeof readFile !== 'function' ||
        typeof ledger.getPageMetadataRechecks !== 'function' || typeof ledger.getWitnessVersion !== 'function')) ||
      (onChangedFile !== undefined && typeof onChangedFile !== 'function')) {
    throw new TypeError('Invalid Shoko inventory worker');
  }
  const readMetadata = async (ids, metadata) => {
    for (const fileId of ids) {
      let exact;
      try { exact = await readFile(fileId); }
      catch { /* Durable retries rotate behind the other queued files. */ }
      metadata.attempts.set(fileId, exact);
    }
  };
  return {
    getMetadataDueMs: () => readFile ? ledger.getMetadataDueMs() : null,
    async tickMetadata() {
      if (!readFile) return { state: 'idle' };
      if (onChangedFile) {
        const pending = ledger.deliverPendingChanges({ handle: onChangedFile });
        if (pending.state === 'held') return pending;
      }
      const observedMs = now();
      const ids = ledger.getDueMetadataRechecks(observedMs);
      if (!ids.length) return { state: 'idle' };
      const metadata = { version: ledger.getWitnessVersion(), attempts: new Map(),
        floors: new Map(ids.map(fileId => [fileId, ledger.getProviderRevision(fileId)])) };
      await readMetadata(ids, metadata);
      ledger.recordExactMetadata(metadata, observedMs);
      return onChangedFile ? ledger.deliverPendingChanges({ handle: onChangedFile }) : { state: 'recorded' };
    },
    async tick() {
      if (onChangedFile) {
        const pending = ledger.deliverPendingChanges({ handle: onChangedFile });
        if (pending.state === 'held' || pending.count > 0) return pending;
      }
      const expected = ledger.getCursor();
      // Timestamp the page before its HTTP read. A targeted event recheck
      // completed during that read must outrank this older page snapshot.
      const observedMs = now();
      const metadata = readFile ? { version: ledger.getWitnessVersion(), attempts: new Map() } : undefined;
      let result;
      try { result = await readPage({ page: expected.page, pageSize: expected.pageSize }); }
      catch (error) { return heldAfter(error, 'file_page_unavailable'); }
      if (result?.state !== 'page') return held('file_page_unavailable');
      if (metadata && Array.isArray(result.items)) {
        await readMetadata(ledger.getPageMetadataRechecks(result.items, observedMs), metadata);
      }
      const saved = ledger.recordPage({ expected, result, observedMs, metadata });
      if (saved.state === 'recorded' && onChangedFile) {
        const delivery = ledger.deliverPendingChanges({ handle: onChangedFile });
        if (delivery.state === 'held') return delivery;
      }
      if (saved.state === 'recorded' && saved.retired) {
        const { retired, ...summary } = saved;
        return summary;
      }
      return saved;
    },
  };
}
