import { createReviewedWitness } from './reviewed-identities.mjs';
import { DatabaseSync } from 'node:sqlite';
import { compositeComponents } from './multipart-proof-components.mjs';
import { prepareCurrentFileProofRead } from './current-file-proof-read.mjs';
import { createWitnessRevisions } from './witness-revisions.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const held = () => ({ state: 'held', reason: 'invalid_exact_proof' });

// Positive evidence from the internal exact Shoko/public Plex same-file
// observer. A stale proof is retained as history, never presented as current.
export function openFileProofLedger(dbPath, { positiveLifetimeMs,
  now = Date.now, discardPriorProofs = false, evidenceTrusted = () => true } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' ||
      !Number.isSafeInteger(positiveLifetimeMs) ||
      positiveLifetimeMs < 1 || positiveLifetimeMs > 7 * 24 * 60 * 60_000 ||
      typeof now !== 'function' || typeof discardPriorProofs !== 'boolean' || typeof evidenceTrusted !== 'function') {
    throw new TypeError('Invalid file proof ledger configuration');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS file_availability_proofs (
      anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
      episode_id INTEGER NOT NULL CHECK(episode_id>0),
      file_id INTEGER NOT NULL CHECK(file_id>0),
      library_id INTEGER NOT NULL CHECK(library_id>0),
      rating_key INTEGER NOT NULL CHECK(rating_key>0),
      part_id INTEGER NOT NULL CHECK(part_id>0),
      verified_ms INTEGER NOT NULL CHECK(verified_ms>=0),
      presentation TEXT NOT NULL DEFAULT 'exact'
        CHECK(presentation IN ('exact','alternate_card')),
      PRIMARY KEY(anidb_id,episode_id,file_id,library_id,rating_key,part_id)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(file_availability_proofs)').all()
      .some((column) => column.name === 'presentation')) {
      db.exec(`ALTER TABLE file_availability_proofs ADD COLUMN presentation
        TEXT NOT NULL DEFAULT 'exact'
        CHECK(presentation IN ('exact','alternate_card'))`);
    }
    if (!db.prepare('PRAGMA table_info(file_availability_proofs)').all().some(c=>c.name==='components_json')) {
      db.exec('ALTER TABLE file_availability_proofs ADD COLUMN components_json TEXT');
      // v300 could not retain all witnesses. Retire only legacy scalar cache
      // rows whose indexed Part belongs to an explicitly multipart Media.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='plex_card_observations'").get()) db.exec(
        `DELETE FROM file_availability_proofs AS f WHERE EXISTS(SELECT 1 FROM plex_card_observations c,json_each(CASE WHEN json_valid(c.identity_signature) THEN c.identity_signature ELSE '[]' END,'$[1]') p
        WHERE c.library_id=f.library_id AND c.rating_key=f.rating_key AND json_extract(p.value,'$[0]')=f.part_id AND json_extract(p.value,'$[9]')>1)`);
    }
    // A sparse payload index keeps the component arm of source invalidation
    // in SQLite's multi-index OR plan instead of scanning every scalar proof.
    db.exec('CREATE INDEX IF NOT EXISTS file_proof_component_payload ON file_availability_proofs(components_json) WHERE components_json IS NOT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS file_proof_components ON file_availability_proofs(anidb_id,episode_id) WHERE components_json IS NOT NULL');
    db.exec(`CREATE INDEX IF NOT EXISTS file_proof_episode
      ON file_availability_proofs(anidb_id,episode_id,verified_ms DESC)`);
    db.exec(`CREATE INDEX IF NOT EXISTS file_proof_file
      ON file_availability_proofs(file_id,verified_ms)`);
    db.exec(`CREATE INDEX IF NOT EXISTS file_proof_card
      ON file_availability_proofs(library_id,rating_key,verified_ms)`);
    // Saved positives remain current until their configured lifetime expires.
    // Accepted Shoko/Plex changes invalidate them, but changes while Negev is
    // stopped may remain visible until the resumed source sweep observes them.
    // An explicit discard is available for a recovery that cannot trust the
    // saved source generation.
    if (discardPriorProofs) db.exec('DELETE FROM file_availability_proofs');
  } catch (error) { db.close(); throw error; }
  const witnessRevisions = createWitnessRevisions(db);
  const upsert = db.prepare(`INSERT INTO file_availability_proofs
    (anidb_id,episode_id,file_id,library_id,rating_key,part_id,verified_ms,presentation,components_json)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
      verified_ms=excluded.verified_ms,
      presentation=excluded.presentation,components_json=excluded.components_json
    WHERE excluded.verified_ms>=file_availability_proofs.verified_ms`);
  const editionEvidence = prepareCurrentFileProofRead(db,`SELECT episode_id AS episodeId,file_id AS fileId,
    library_id AS libraryId,rating_key AS ratingKey,part_id AS partId,components_json AS parts
    FROM file_availability_proofs WHERE anidb_id=? AND verified_ms>? AND verified_ms<=?
    ORDER BY episode_id,verified_ms DESC LIMIT 129`);
  const current = prepareCurrentFileProofRead(db, `SELECT verified_ms AS verifiedMs,presentation
    FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
      AND verified_ms<=?
    ORDER BY (verified_ms>? AND presentation='exact') DESC,
      verified_ms DESC LIMIT 1`);
  const currentForFile = prepareCurrentFileProofRead(db, `SELECT verified_ms AS verifiedMs,presentation
    FROM file_availability_proofs WHERE anidb_id=? AND episode_id=? AND verified_ms<=?
      AND (file_id=? OR EXISTS (SELECT 1 FROM json_each(components_json) c
        WHERE json_extract(c.value,'$.fileId')=?))
    ORDER BY (verified_ms>? AND presentation='exact') DESC,verified_ms DESC LIMIT 1`);
  const independentExactProof = prepareCurrentFileProofRead(db, `SELECT 1 AS found
    FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
      AND verified_ms>? AND verified_ms<=? AND presentation='exact' AND file_id<>?
      AND NOT EXISTS (SELECT 1
        FROM json_each(CASE WHEN json_valid(components_json) THEN components_json ELSE '[]' END) c
        WHERE json_extract(c.value,'$.fileId')=?)
    LIMIT 1`);
  const playbackRows=prepareCurrentFileProofRead(db,`SELECT library_id,rating_key,components_json
    FROM file_availability_proofs WHERE anidb_id=? AND episode_id=? AND presentation='exact'
      AND verified_ms>? AND verified_ms<=? ORDER BY verified_ms DESC LIMIT 16`);
  const directForAnime = prepareCurrentFileProofRead(db, `SELECT episode_id AS episodeId,
    library_id, rating_key, components_json FROM file_availability_proofs
    WHERE anidb_id=? AND presentation='exact' AND verified_ms>? AND verified_ms<=?
    ORDER BY episode_id,verified_ms DESC LIMIT 10001`);
  const positiveForAnime = prepareCurrentFileProofRead(db, `SELECT DISTINCT episode_id AS episodeId
    FROM file_availability_proofs WHERE anidb_id=? AND verified_ms>?
      AND verified_ms<=? ORDER BY episode_id LIMIT 10001`);
  const currentTitleIds = prepareCurrentFileProofRead(db, `SELECT anidb_id AS anidbId
    FROM file_availability_proofs WHERE verified_ms>? AND verified_ms<=?
    GROUP BY anidb_id HAVING COUNT(DISTINCT episode_id) BETWEEN 1 AND 10000`);
  const currentTitles = prepareCurrentFileProofRead(db, `SELECT anidb_id AS anidbId,
      COUNT(DISTINCT episode_id) AS verifiedEpisodeCount,
      MAX(verified_ms) AS lastVerifiedMs
    FROM file_availability_proofs
    WHERE anidb_id>? AND verified_ms>? AND verified_ms<=?
    GROUP BY anidb_id ORDER BY anidb_id LIMIT ?`);
  const currentTitleCard = prepareCurrentFileProofRead(db, `SELECT library_id AS libraryId,
      rating_key AS ratingKey
    FROM file_availability_proofs
    WHERE anidb_id=? AND verified_ms>? AND verified_ms<=?
    ORDER BY (presentation='exact') DESC,verified_ms DESC,
      library_id,rating_key LIMIT 1`);
  let sourceStillCurrent;
  return {
    reviewedWitness: plex => createReviewedWitness({ db, plex, now, lifetime:positiveLifetimeMs }),
    nominateExactPartFiles({ libraryId, ratingKey, partId }) {
      return db.prepare(`SELECT DISTINCT file_id FROM file_availability_proofs
        WHERE library_id=? AND rating_key=? AND part_id=? AND components_json IS NULL LIMIT 4`)
        .all(libraryId, ratingKey, partId).map(row => row.file_id);
    },
    observe({ anidbId, episodeId, proof, checkedMs } = {}) {
      const observedNow = now();
      if (!validId(anidbId) || !validId(episodeId) ||
          !validId(proof?.fileId) || !validId(proof.libraryId) ||
          !validId(proof.ratingKey) || !validId(proof.partId) ||
          !validTime(checkedMs) || !validTime(observedNow) ||
          checkedMs > observedNow ||
          (![undefined, 'alternate_card'].includes(proof.presentation) || proof.parts !== undefined)) return held();
      const identity = [anidbId, episodeId, proof.fileId,
        proof.libraryId, proof.ratingKey, proof.partId];
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = upsert.run(...identity, checkedMs, proof.presentation ?? 'exact', null);
        if (saved.changes === 1) witnessRevisions.publishProof({ anidbId, episodeId }, [proof]);
        db.exec('COMMIT');
        return { state: saved.changes === 1 ? 'recorded' : 'stale' };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    observeGuarded({ anidbId, episodeId, proof, revision,
      checkedMs } = {}) {
      const observedNow = now();
      const storageKey = proof?.storageKey;
      const source = revision?.source;
      const card = revision?.card;
      if (!validId(anidbId) || !validId(episodeId) ||
          !validId(proof?.fileId) || !validId(proof.libraryId) ||
          !validId(proof.ratingKey) || !validId(proof.partId) ||
          typeof storageKey !== 'string' || storageKey.length > 128 ||
          !/^(0|[1-9]\d{0,30}):[1-9]\d{0,30}:[1-9]\d{0,15}$/.test(storageKey) ||
          typeof source?.updated !== 'string' ||
          !Number.isFinite(Date.parse(source.updated)) ||
          !validTime(source.observedMs) ||
          typeof card?.identitySignature !== 'string' ||
          card.identitySignature.length < 1 ||
          card.identitySignature.length > 100_000 ||
          !validTime(card.observedMs) || !validTime(checkedMs) ||
          !validTime(observedNow) || checkedMs > observedNow ||
          source.observedMs > checkedMs || card.observedMs > checkedMs ||
          ![undefined, 'alternate_card'].includes(proof.presentation)) {
        return held();
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const sources = db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
          WHERE type='table' AND name IN ('shoko_inventory_files',
            'shoko_inventory_pairs','plex_card_observations',
            'plex_part_candidates')`).get();
        if (sources.count !== 4) {
          db.exec('ROLLBACK');
          return { state: 'held', reason: 'source_generation_changed' };
        }
        sourceStillCurrent ??= db.prepare(`SELECT 1 AS current
          FROM shoko_inventory_files f
          JOIN shoko_inventory_pairs e ON e.file_id=f.file_id
          JOIN plex_card_observations c ON c.library_id=?
            AND c.rating_key=?
          JOIN plex_part_candidates p ON p.library_id=c.library_id
            AND p.rating_key=c.rating_key
          WHERE f.file_id=? AND f.state='linked' AND f.updated=?
            AND f.observed_ms=? AND e.anidb_id=? AND e.episode_id=?
            AND c.observed_ms=? AND c.identity_signature=?
            AND p.part_id=? AND p.candidate_key=? LIMIT 1`);
        const components = compositeComponents(proof,revision,checkedMs);
        if (proof.parts !== undefined && !components) { db.exec('ROLLBACK'); return held(); }
        const target = { anidbId, episodeId };
        if (components && (witnessRevisions.splitCandidatesChanged(components,proof.observationVersion ?? 0) ||
            components.some(part=>witnessRevisions.multipartWithdrawn(target,part,proof.observationVersion ?? 0)))) {
          db.exec('ROLLBACK'); return { state: 'held', reason: 'source_generation_changed' };
        }
        if (components && components.some(part=>!sourceStillCurrent.get(part.libraryId,part.ratingKey,part.fileId,part.sourceUpdated,part.sourceObservedMs,anidbId,episodeId,part.cardObservedMs,part.cardSignature,part.partId,part.storageKey))) {
          db.exec('ROLLBACK'); return {state:'held',reason:'source_generation_changed'};
        }
        const currentSource = sourceStillCurrent.get(proof.libraryId,
          proof.ratingKey, proof.fileId, source.updated, source.observedMs,
          anidbId, episodeId, card.observedMs, card.identitySignature,
          proof.partId, storageKey);
        if (!currentSource) {
          db.exec('ROLLBACK');
          return { state: 'held', reason: 'source_generation_changed' };
        }
        const saved = upsert.run(anidbId, episodeId, proof.fileId,
          proof.libraryId, proof.ratingKey, proof.partId, checkedMs,
          proof.presentation ?? 'exact',components ? JSON.stringify(components) : null);
        if (saved.changes === 1) witnessRevisions.publishProof(target, components ?? [proof]);
        db.exec('COMMIT');
        return { state: saved.changes === 1 ? 'recorded' : 'stale' };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    getEditionEvidence(anidbId) {
      if (!validId(anidbId) || !evidenceTrusted()) return [];
      const nowMs=now();
      const rows=editionEvidence.all(anidbId,nowMs-positiveLifetimeMs,nowMs);
      return rows.length>128 ? [] : rows.map(row=>({...row,parts:row.parts===null ? null : JSON.parse(row.parts)}));
    },
    getCurrent({ anidbId, episodeId, fileId } = {}) {
      if (!validId(anidbId) || !validId(episodeId) || (fileId !== undefined && !validId(fileId))) {
        throw new TypeError('Invalid file proof target');
      }
      if (!evidenceTrusted()) return {state:'unknown'};
      const nowMs = now();
      if (!validTime(nowMs)) throw new TypeError('Invalid file proof clock');
      const row = fileId === undefined ? current.get(anidbId, episodeId, nowMs,
        nowMs - positiveLifetimeMs) : currentForFile.get(anidbId, episodeId, nowMs,
        fileId, fileId, nowMs - positiveLifetimeMs);
      if (!validTime(row?.verifiedMs)) return { state: 'unknown' };
      return { state: row.verifiedMs + positiveLifetimeMs > nowMs
        ? 'available' : 'previously_available',
      verifiedAtMs: row.verifiedMs,
      ...(row.presentation === 'alternate_card'
        ? { presentation: 'alternate_card' } : {}) };
    },
    hasCurrentExactReplacement({ anidbId, episodeId, fileId } = {}) {
      if (!validId(anidbId) || !validId(episodeId) || !validId(fileId)) {
        throw new TypeError('Invalid replacement proof target');
      }
      const nowMs = now();
      if (!validTime(nowMs)) throw new TypeError('Invalid file proof clock');
      return evidenceTrusted() && independentExactProof.get(anidbId, episodeId,
        nowMs - positiveLifetimeMs, nowMs, fileId, fileId)?.found === 1;
    },
    destinations({anidbId,episodeId}){
      if(!validId(anidbId)||!validId(episodeId)||!evidenceTrusted())return [];
      const at=now(),sets=new Map();
      for(const row of playbackRows.all(anidbId,episodeId,at-positiveLifetimeMs,at)){
        const parts=JSON.parse(row.components_json??'[]');
        const keys=[...new Set(parts.length?parts.map(p=>p.splitEpisode?p.ratingKey:row.rating_key):[row.rating_key])];
        if(keys.length&&keys.every(validId))sets.set([row.library_id,...keys].join(':'),{libraryId:row.library_id,keys});
      }
      return [...sets.values()];
    },
    playableEntries(anidbId, sections) {
      if (!validId(anidbId) || !evidenceTrusted()) return new Map();
      const at = now();
      const rows = directForAnime.all(anidbId, at - positiveLifetimeMs, at);
      const entries = new Map(), seen = new Map();
      if (rows.length > 10000) return entries;
      for (const row of rows) {
        const id = row.episodeId;
        seen.set(id, (seen.get(id) ?? 0) + 1);
        if (seen.get(id) > 16 || !sections.has(row.library_id)) continue;
        const parts = JSON.parse(row.components_json ?? '[]');
        const keys = [...new Set(parts.length ? parts.map(part => part.splitEpisode ?
          part.ratingKey : row.rating_key) : [row.rating_key])];
        if (!keys.length || !keys.every(validId)) continue;
        if (!entries.has(id)) entries.set(id, []);
        entries.get(id).push([row.library_id, ...keys]);
      }
      return entries;
    },
    getRecentAvailableIds({ anidbId } = {}) {
      if (!validId(anidbId)) throw new TypeError('Invalid file proof anime');
      if (!evidenceTrusted()) return [];
      const nowMs = now();
      if (!validTime(nowMs)) throw new TypeError('Invalid file proof clock');
      const rows = positiveForAnime.all(anidbId,
        nowMs - positiveLifetimeMs, nowMs);
      return rows.length > 10_000 ? [] : rows.map((row) => row.episodeId);
    },
    getCurrentTitleCard({ anidbId } = {}) {
      if (!validId(anidbId)) throw new TypeError('Invalid file proof anime');
      if (!evidenceTrusted()) return null;
      const nowMs = now();
      if (!validTime(nowMs)) throw new TypeError('Invalid file proof clock');
      const card = currentTitleCard.get(anidbId,
        nowMs - positiveLifetimeMs, nowMs);
      return card ? { libraryId: card.libraryId,
        ratingKey: card.ratingKey } : null;
    },
    getCurrentTitleIds() {
      if (!evidenceTrusted()) return [];
      const nowMs = now();
      if (!validTime(nowMs)) throw new TypeError('Invalid file proof clock');
      return currentTitleIds.all(nowMs - positiveLifetimeMs, nowMs).map(row => row.anidbId);
    },
    browseEvidence() {
      if (!evidenceTrusted()) return [];
      const time = now();
      const dates = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plex_library_dates'").get();
      const statement = prepareCurrentFileProofRead(db, `SELECT anidb_id AS anidbId,
        json_group_array(DISTINCT episode_id) AS ids, MAX(verified_ms) AS lastVerifiedMs,
        ${dates ? 'MAX(d.added_ms)' : 'NULL'} AS addedMs
        FROM file_availability_proofs f
        ${dates ? 'LEFT JOIN plex_library_dates d USING(library_id,rating_key)' : ''}
        WHERE verified_ms>? AND verified_ms<=? GROUP BY anidb_id ORDER BY anidb_id`);
      return statement.all(time-positiveLifetimeMs,time);
    },
    listCurrentTitles({ afterAnidbId = 0, limit = 20 } = {}) {
      if (!evidenceTrusted()) return {items:[],nextAfterAnidbId:null};
      const nowMs = now();
      if (!Number.isSafeInteger(afterAnidbId) || afterAnidbId < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
          !validTime(nowMs)) throw new TypeError('Invalid library browse page');
      const rows = currentTitles.all(afterAnidbId,
        nowMs - positiveLifetimeMs, nowMs, limit + 1);
      const items = rows.slice(0, limit).map(({ anidbId,
        verifiedEpisodeCount, lastVerifiedMs }) =>
        ({ anidbId, verifiedEpisodeCount, lastVerifiedMs }));
      return { items, nextAfterAnidbId: rows.length > limit
        ? items.at(-1).anidbId : null };
    },
    close() { db.close(); },
  };
}
