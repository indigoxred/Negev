import { createWitnessRevisions } from './witness-revisions.mjs';
// Called inside an accepted source-change transaction. A source read may
// have started before a proof but committed after it, so accepted changes
// withdraw all proofs for that file/card regardless of read-start time.
export function createFileProofInvalidator(db, { witnessRevisions } = {}) {
  if (typeof db?.prepare !== 'function') {
    throw new TypeError('Invalid file proof invalidator database');
  }
  witnessRevisions ??= createWitnessRevisions(db);
  let fileStatement;
  let cardStatement;
  let prioritizeCardFiles;
  const prepare = (sql) => {
    const columns = db.prepare('PRAGMA table_info(file_availability_proofs)').all();
    if (!['file_id', 'library_id', 'rating_key', 'verified_ms'].every((name) =>
      columns.some((column) => column.name === name))) return null;
    if (columns.some(c=>c.name==='components_json') && sql.includes('WHERE file_id=?')) sql=sql.replace('WHERE file_id=?',"WHERE file_id=?1 OR (components_json IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(components_json) p WHERE json_extract(p.value,'$.fileId')=?1))");
    return db.prepare(sql);
  };
  const invalidateTitle = (where, params, { scoped = false } = {}) => {
    const columns = db.prepare('PRAGMA table_info(title_check_positive_proofs)').all();
    if (!columns.some(c => c.name === 'proof_json')) return;
    const predicate = `EXISTS(SELECT 1 FROM title_check_positive_proofs p
      WHERE p.anidb_id=title_check_targets.anidb_id AND p.episode_id=title_check_targets.episode_id AND ${where})`;
    const affected = db.prepare(`SELECT DISTINCT anidb_id AS id FROM title_check_targets WHERE ${predicate}`).all(...params);
    db.prepare(`UPDATE title_check_targets SET state='pending',checked_ms=NULL WHERE ${predicate}`).run(...params);
    // The matching multipart generation protects this target's in-flight
    // receipt. Keep an unrelated target's claim in the same title job.
    const requeue = scoped
      ? `UPDATE title_check_jobs SET state='checking',version=version+1,lease_until_ms=0
        WHERE anidb_id=? AND state='done'`
      : `UPDATE title_check_jobs SET state=CASE WHEN state='done' THEN 'checking' ELSE state END,
        version=version+1,lease_until_ms=0 WHERE anidb_id=?`;
    if (affected.length) {
      const job = db.prepare(requeue);
      for (const { id } of affected) job.run(id);
    }
    db.prepare(`DELETE FROM title_check_positive_proofs AS p WHERE ${where}`).run(...params);
  };
  const invalidateDirectComponents=(where,params)=>{
    if (!db.prepare('PRAGMA table_info(direct_availability_targets)').all().some(c=>c.name==='proof_components_json')) return;
    db.prepare(`UPDATE direct_availability_targets SET state='pending',due_ms=MIN(due_ms,observed_ms),priority=1,
      version=version+1,verified_ms=NULL,proof_file_id=NULL,proof_library_id=NULL,proof_rating_key=NULL,proof_part_id=NULL,
      proof_components_json=NULL WHERE state='available' AND proof_components_json IS NOT NULL AND ${where}`).run(...params);
  };
  const invalidateReferencedParts = (where, params) => {
    const includesPart = column => `EXISTS(SELECT 1 FROM json_each(${column}) w WHERE ${where})`;
    invalidateTitle(includesPart('p.proof_json'), params);
    invalidateDirectComponents(includesPart('proof_components_json'), params);
  };
  // Preserve other cards and versions, including rows for the same episode.
  // Every contradicted part must belong to the saved multipart witness.
  const multipartMatches = (column) => `json_array_length(${column})>=2 AND NOT EXISTS (
    SELECT 1 FROM json_each(?) c WHERE NOT EXISTS (
      SELECT 1 FROM json_each(${column}) w WHERE
        json_extract(w.value,'$.fileId')=json_extract(c.value,'$.fileId') AND
        json_extract(w.value,'$.libraryId')=json_extract(c.value,'$.libraryId') AND
        json_extract(w.value,'$.ratingKey')=json_extract(c.value,'$.ratingKey') AND
        json_extract(w.value,'$.partId')=json_extract(c.value,'$.partId')))`;
  return {
    invalidateEpisodeFile(target, fileId) {
      const { anidbId, episodeId } = target;
      witnessRevisions.changeCoverage(target, fileId);
      const referencesFile = column => `EXISTS (SELECT 1 FROM json_each(${column}) w
        WHERE json_extract(w.value,'$.fileId')=?)`;
      const params = [anidbId, episodeId, fileId];
      invalidateTitle(`p.anidb_id=? AND p.episode_id=? AND ${referencesFile('p.proof_json')}`,
        params, { scoped: true });
      invalidateDirectComponents(`anidb_id=? AND episode_id=? AND ${referencesFile('proof_components_json')}`, params);
      if (db.prepare('PRAGMA table_info(direct_availability_targets)').all().some(c => c.name === 'proof_file_id')) {
        db.prepare(`UPDATE direct_availability_targets SET state='pending',due_ms=MIN(due_ms,observed_ms),
          priority=1,version=version+1,verified_ms=NULL,proof_file_id=NULL,proof_library_id=NULL,
          proof_rating_key=NULL,proof_part_id=NULL
          WHERE anidb_id=? AND episode_id=? AND proof_file_id=? AND state='available'`).run(...params);
      }
      const columns = db.prepare('PRAGMA table_info(file_availability_proofs)').all();
      if (columns.some(c => c.name === 'file_id')) {
        const component = columns.some(c => c.name === 'components_json');
        db.prepare(`DELETE FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
          AND (file_id=?${component ? ' OR ' + referencesFile('components_json') : ''})`)
          .run(...params, ...(component ? [fileId] : []));
      }
    },
    invalidateEpisodeParts({ anidbId, episodeId, parts }) {
      const params = [anidbId, episodeId, JSON.stringify(parts)];
      invalidateTitle(`p.anidb_id=? AND p.episode_id=? AND ${multipartMatches('p.proof_json')}`, params, { scoped: true });
      invalidateDirectComponents(`anidb_id=? AND episode_id=? AND ${multipartMatches('proof_components_json')}`, params);
      if (!db.prepare('PRAGMA table_info(file_availability_proofs)').all().some(c=>c.name==='components_json')) return;
      db.prepare(`DELETE FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
        AND components_json IS NOT NULL AND ${multipartMatches('components_json')}`).run(...params);
    },
    invalidateFile(fileId) {
      witnessRevisions.changeFile(fileId);
      invalidateReferencedParts("json_extract(w.value,'$.fileId')=?",[fileId]);
      fileStatement ??= prepare(`DELETE FROM file_availability_proofs
        WHERE file_id=?`);
      return fileStatement?.run(fileId).changes ?? 0;
    },
    invalidateCard(libraryId, ratingKey) {
      witnessRevisions.changeCard(libraryId,ratingKey);
      invalidateReferencedParts("json_extract(w.value,'$.libraryId')=? AND json_extract(w.value,'$.ratingKey')=?",[libraryId,ratingKey]);
      cardStatement ??= prepare(`DELETE FROM file_availability_proofs
        WHERE library_id=? AND rating_key=?`);
      // Recheck only files whose exact public proof this card is retiring.
      // The existing backfill worker still enforces its per-tick read budget.
      if (cardStatement && !prioritizeCardFiles) {
        const columns = db.prepare('PRAGMA table_info(file_backfill_priority)').all();
        if (columns.some((column) => column.name === 'rank')) {
          prioritizeCardFiles = db.prepare(`INSERT INTO file_backfill_priority
            (file_id,rank) SELECT DISTINCT file_id,1 FROM file_availability_proofs
            WHERE library_id=? AND rating_key=?
            ON CONFLICT(file_id) DO UPDATE SET rank=1 WHERE rank=0`);
        }
      }
      prioritizeCardFiles?.run(libraryId, ratingKey);
      return cardStatement?.run(libraryId, ratingKey).changes ?? 0;
    },
  };
}
