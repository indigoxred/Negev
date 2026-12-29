import { createWitnessRevisions } from './witness-revisions.mjs';
import { includesProvenFile } from './multipart-availability.mjs';
import { MULTIPART_METADATA_VERSION } from './multipart-proof-components.mjs';
import { providerRevisionOlder } from './shoko-provider-revision.mjs';
import { prepareCurrentFileProofRead } from './current-file-proof-read.mjs';
const validId = value => Number.isSafeInteger(value) && value > 0;

export function historicalTitleMultipart(parts) {
  return Array.isArray(parts) && parts.length >= 2 && parts.length <= 8 &&
    parts.every(part => part?.metadataVersion === MULTIPART_METADATA_VERSION &&
      part.mediaId === undefined && part.partIndex === undefined && part.partCount === undefined &&
      [part.fileId, part.libraryId, part.ratingKey, part.partId].every(validId) &&
      part.libraryId === parts[0].libraryId && part.ratingKey === parts[0].ratingKey) &&
    ['fileId', 'partId'].every(key => new Set(parts.map(part => part[key])).size === parts.length);
}
// Called inside an accepted source-change transaction. A source read may
// have started before a proof but committed after it, so accepted changes
// withdraw all proofs for that file/card regardless of read-start time.
export function createFileProofInvalidator(db, { witnessRevisions } = {}) {
  if (typeof db?.prepare !== 'function') {
    throw new TypeError('Invalid file proof invalidator database');
  }
  witnessRevisions ??= createWitnessRevisions(db);
  let fileStatement;
  let filesStatement;
  let cardStatement;
  let prioritizeCardFiles;
  let splitCardPriority;
  let deleteSplitCardProofs;
  let rebaseMultipart;
  let reusedTarget;
  let replacementProof;
  let resetReusedTarget;
  let wakeCompletedJob;
  const savedMultipartReads = new Map();
  const prepare = (sql) => {
    const columns = db.prepare('PRAGMA table_info(file_availability_proofs)').all();
    if (!['file_id', 'library_id', 'rating_key', 'verified_ms'].every((name) =>
      columns.some((column) => column.name === name))) return null;
    if (columns.some(c=>c.name==='components_json') && sql.includes('WHERE file_id=?')) sql=sql.replace('WHERE file_id=?',"WHERE file_id=?1 OR (components_json IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(components_json) p WHERE json_extract(p.value,'$.fileId')=?1))");
    return db.prepare(sql + ' RETURNING anidb_id,episode_id,verified_ms,file_id');
  };
  const hasReusedTargets = () =>
    db.prepare('PRAGMA table_info(title_check_targets)').all().some(c => c.name === 'reused');
  const requeueReusedTargets = removed => {
    if (!removed.length || (!reusedTarget && !hasReusedTargets())) return;
    reusedTarget ??= db.prepare(`SELECT 1 FROM title_check_targets
      WHERE anidb_id=? AND episode_id=? AND reused=1`);
    replacementProof ??= prepareCurrentFileProofRead(db, `SELECT 1
      FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
      AND verified_ms>=? LIMIT 1`);
    resetReusedTarget ??= db.prepare(`UPDATE title_check_targets
      SET state='pending',checked_ms=NULL,reused=0
      WHERE anidb_id=? AND episode_id=? AND reused=1`);
    wakeCompletedJob ??= db.prepare(`UPDATE title_check_jobs
      SET state='checking',version=version+1,lease_until_ms=0
      WHERE anidb_id=? AND state='done'`);
    // Preserve independent evidence at least as recent as the withdrawn proof.
    // Reopening an entry leaves any older, still usable proof in the Library.
    for (const { anidb_id, episode_id, verified_ms } of removed) {
      if (reusedTarget.get(anidb_id, episode_id) &&
          !replacementProof.get(anidb_id, episode_id, verified_ms)) {
        resetReusedTarget.run(anidb_id, episode_id);
        wakeCompletedJob.run(anidb_id);
      }
    }
  };
  // A long recognition delay depends on the same file still covering its
  // claimed episode. Withdraw that delay in the proof transaction. The
  // regular worker still checks retirement, ownership and physical identity.
  const removeProofs = (statement, ...params) => {
    const removed = statement?.all(...params) ?? [];
    requeueReusedTargets(removed);

    return removed.length;
  };
  const invalidateTitle = (where, params, { scoped = false } = {}) => {
    const columns = db.prepare('PRAGMA table_info(title_check_positive_proofs)').all();
    if (!columns.some(c => c.name === 'proof_json')) return 0;
    const predicate = `EXISTS(SELECT 1 FROM title_check_positive_proofs p
      WHERE p.anidb_id=title_check_targets.anidb_id AND p.episode_id=title_check_targets.episode_id AND ${where})`;
    const affected = db.prepare(`SELECT DISTINCT anidb_id AS id FROM title_check_targets WHERE ${predicate}`).all(...params);
    const resetReuse = hasReusedTargets() ? ',reused=0' : '';
    db.prepare(`UPDATE title_check_targets SET state='pending',checked_ms=NULL${resetReuse} WHERE ${predicate}`).run(...params);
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
    return db.prepare(`DELETE FROM title_check_positive_proofs AS p WHERE ${where}`).run(...params).changes;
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
  const splitCardMatch = (library, rating) => `components_json IS NOT NULL AND EXISTS (
    SELECT 1 FROM json_each(components_json) w WHERE
      json_extract(w.value,'$.splitEpisode')=1 AND json_extract(w.value,'$.libraryId')=${library}
      AND json_extract(w.value,'$.ratingKey')=${rating})`;
  const hasComponents = () => db.prepare('PRAGMA table_info(file_availability_proofs)').all()
    .some(column=>column.name==='components_json');
  const prioritizeSplitCard = (libraryId,ratingKey) => {
    if (!hasComponents() || !db.prepare('PRAGMA table_info(file_backfill_priority)').all().some(column=>column.name==='rank')) return;
    splitCardPriority ??= db.prepare(`INSERT INTO file_backfill_priority(file_id,rank)
      SELECT DISTINCT file_id,1 FROM file_availability_proofs WHERE ${splitCardMatch('?1','?2')}
      ON CONFLICT(file_id) DO UPDATE SET rank=1 WHERE rank=0`);
    splitCardPriority.run(libraryId,ratingKey);
  };
  return {
    readSavedMultipart({ anidbId, episodeId }) {
      const witnesses = new Map();
      for (const [table, column, checkedColumn, condition] of [
        ['file_availability_proofs', 'components_json', 'verified_ms', '1=1'],
        ['direct_availability_targets', 'proof_components_json', 'verified_ms', "state='available'"],
        ['title_check_positive_proofs', 'proof_json', 'checked_ms', '1=1'],
      ]) {
        if (!savedMultipartReads.has(table)) {
          if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) continue;
          savedMultipartReads.set(table, db.prepare(`SELECT ${column} AS parts, ${checkedColumn} AS checkedMs
            FROM ${table} WHERE anidb_id=? AND episode_id=? AND ${column} IS NOT NULL AND ${condition}
            ORDER BY ${checkedColumn} DESC LIMIT 8`));
        }
        for (const row of savedMultipartReads.get(table).all(anidbId, episodeId)) {
          let parts;
          try { parts = JSON.parse(row.parts); } catch { continue; }
          const historical = table === 'title_check_positive_proofs' && historicalTitleMultipart(parts);
          if (!historical && (!Array.isArray(parts) ||
              !parts.every(part => part?.metadataVersion === MULTIPART_METADATA_VERSION) ||
              !includesProvenFile({ state: 'available', multipart: true, proof: { ...parts[0], parts } }, parts[0]?.fileId))) continue;
          const first = parts[0];
          const key = JSON.stringify([first.libraryId, first.ratingKey, first.mediaId,
            parts.map(part => [part.fileId, part.partId])]);
          const saved = witnesses.get(key);
          if (!saved) {
            witnesses.set(key, { parts,
              ...(historical ? { historicalTitle: { checkedMs: row.checkedMs, proofJson: row.parts } } : {}) });
          } else {
            // These ledgers can verify the same Media independently.
            saved.parts = saved.parts.map((part, index) => {
              const { sourceUpdated } = parts[index];
              return typeof sourceUpdated === 'string' && Number.isFinite(Date.parse(sourceUpdated)) &&
                (!part.sourceUpdated || providerRevisionOlder(part.sourceUpdated, sourceUpdated))
                ? { ...part, sourceUpdated } : part;
            });
          }
        }
      }
      return [...witnesses.values()];
    },
    invalidateHistoricalTitleMultipart({ anidbId, episodeId, checkedMs, proofJson }) {
      return invalidateTitle('p.anidb_id=? AND p.episode_id=? AND p.checked_ms=? AND p.proof_json=?',
        [anidbId, episodeId, checkedMs, proofJson], { scoped: true });
    },
    rebaseMultipartFileRevision({ fileId, previous, updated }) {
      // Called only after exact metadata matches. Preserve the original
      // playback verification time and all other component evidence.
      if (!rebaseMultipart) {
        const columns = db.prepare('PRAGMA table_info(file_availability_proofs)').all();
        if (!columns.some(c => c.name === 'components_json')) return;
        rebaseMultipart = db.prepare(`WITH matching AS (
          SELECT p.rowid AS proof_id, member.fullkey || '.sourceUpdated' AS member_path
          FROM file_availability_proofs p,
            json_each(CASE WHEN json_valid(p.components_json) THEN p.components_json ELSE '[]' END) member
          WHERE p.components_json IS NOT NULL AND member.type='object' AND typeof(member.key)='integer'
            AND json_extract(p.components_json, member.fullkey || '.fileId')=?
            AND json_extract(p.components_json, member.fullkey || '.sourceUpdated')=?
            AND json_extract(p.components_json, member.fullkey || '.metadataVersion')=${MULTIPART_METADATA_VERSION}
        )
        UPDATE file_availability_proofs AS p
        SET components_json=json_set(p.components_json, matching.member_path, ?)
        FROM matching WHERE p.rowid=matching.proof_id`);
      }
      rebaseMultipart.run(fileId, previous, updated);
    },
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
        removeProofs(db.prepare(`DELETE FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
          AND (file_id=?${component ? ' OR ' + referencesFile('components_json') : ''})
          RETURNING anidb_id,episode_id,verified_ms,file_id`), ...params, ...(component ? [fileId] : []));
      }
    },
    invalidateEpisodeParts({ anidbId, episodeId, parts }) {
      const params = [anidbId, episodeId, JSON.stringify(parts)];
      invalidateTitle(`p.anidb_id=? AND p.episode_id=? AND ${multipartMatches('p.proof_json')}`, params, { scoped: true });
      invalidateDirectComponents(`anidb_id=? AND episode_id=? AND ${multipartMatches('proof_components_json')}`, params);
      if (!db.prepare('PRAGMA table_info(file_availability_proofs)').all().some(c=>c.name==='components_json')) return;
      removeProofs(db.prepare(`DELETE FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?
        AND components_json IS NOT NULL AND ${multipartMatches('components_json')}
        RETURNING anidb_id,episode_id,verified_ms,file_id`), ...params);
    },
    invalidateFile(fileId) {
      witnessRevisions.changeFile(fileId);
      invalidateReferencedParts("json_extract(w.value,'$.fileId')=?",[fileId]);
      fileStatement ??= prepare(`DELETE FROM file_availability_proofs
        WHERE file_id=?`);
      return removeProofs(fileStatement, fileId);
    },
    invalidateFiles(fileIds) {
      if (!fileIds.length) return 0;
      for (const fileId of fileIds) witnessRevisions.changeFile(fileId);
      const ids = JSON.stringify(fileIds);
      const matchId = 'IN (SELECT value FROM json_each(:ids))';
      const memberMatches = `json_extract(w.value,'$.fileId') ${matchId}`;
      invalidateReferencedParts(memberMatches, [{ ids }]);
      if (!filesStatement) {
        const columns = db.prepare('PRAGMA table_info(file_availability_proofs)').all();
        if (!columns.some(c => c.name === 'file_id')) return 0;
        const components = columns.some(c => c.name === 'components_json');
        filesStatement = db.prepare(`DELETE FROM file_availability_proofs
          WHERE file_id ${matchId}${components
            ? ' OR (components_json IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(components_json) w WHERE ' + memberMatches + '))'
            : ''} RETURNING anidb_id,episode_id,verified_ms,file_id`);
      }
      // Both predicates use the same named parameter.
      return removeProofs(filesStatement, { ids });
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
      prioritizeSplitCard(libraryId,ratingKey);
      if (hasComponents()) deleteSplitCardProofs ??= db.prepare(`DELETE FROM file_availability_proofs
        WHERE ${splitCardMatch('?1','?2')} RETURNING anidb_id,episode_id,verified_ms,file_id`);
      return removeProofs(deleteSplitCardProofs,libraryId,ratingKey) + removeProofs(cardStatement, libraryId, ratingKey);
    },
    reconcileCardParts(libraryId, ratingKey, partIds, previousSignature, signature, retained) {
      let removed = [];
      if (partIds.length) {
        witnessRevisions.changeParts(libraryId, ratingKey, partIds);
        const ids = JSON.stringify(partIds);
        const keep = retained ? [retained.anidbId,retained.episodeId,retained.fileId] : [];
        const includesPart = `json_extract(w.value,'$.libraryId')=? AND json_extract(w.value,'$.ratingKey')=?
          AND json_extract(w.value,'$.partId') IN (SELECT value FROM json_each(?))`;
        invalidateReferencedParts(includesPart, [libraryId, ratingKey, ids]);
        const direct = db.prepare('PRAGMA table_info(direct_availability_targets)').all();
        if (direct.some(c => c.name === 'proof_part_id')) {
          db.prepare(`UPDATE direct_availability_targets SET
            state='pending',due_ms=MIN(due_ms,observed_ms),priority=1,version=version+1,
            verified_ms=NULL,proof_file_id=NULL,proof_library_id=NULL,
            proof_rating_key=NULL,proof_part_id=NULL
            WHERE proof_library_id=? AND proof_rating_key=? AND state='available'
              AND proof_part_id IN (SELECT value FROM json_each(?))
              ${retained ? "AND NOT (anidb_id=? AND episode_id=? AND proof_file_id IS ? AND proof_components_json IS NULL AND COALESCE(proof_presentation,'exact')='exact')" : ''}`)
            .run(libraryId, ratingKey, ids,...keep);
        }
        prioritizeSplitCard(libraryId,ratingKey);
        const file = db.prepare('PRAGMA table_info(file_availability_proofs)').all();
        if (file.some(c => c.name === 'part_id')) {
          const multipart = file.some(c => c.name === 'components_json');
          removed = db.prepare(`DELETE FROM file_availability_proofs WHERE
            (library_id=?1 AND rating_key=?2 AND part_id IN (SELECT value FROM json_each(?3))
              ${retained ? "AND NOT (anidb_id=?4 AND episode_id=?5 AND file_id=?6 AND components_json IS NULL AND presentation='exact')" : ''}) ${multipart
              ? `OR (components_json IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(components_json) w
                WHERE json_extract(w.value,'$.libraryId')=?1 AND json_extract(w.value,'$.ratingKey')=?2
                AND json_extract(w.value,'$.partId') IN (SELECT value FROM json_each(?3))))`
              : ''} RETURNING anidb_id,episode_id,verified_ms,file_id,
                ${multipart ? 'components_json IS NULL' : '1'} AS scalar`).all(libraryId, ratingKey, ids,...keep);
          // An exact Part update can withdraw the only witness while the
          // direct row is unknown or leased. Give just the displaced files
          // one ordinary backfill opportunity, behind new arrivals. No claim,
          // direct deadline or evidence is changed by this nomination.
          if (removed.length && db.prepare('PRAGMA table_info(file_backfill_priority)').all().some(c=>c.name==='rank')) {
            const nominate = db.prepare('INSERT OR IGNORE INTO file_backfill_priority(file_id,rank) VALUES(?,0)');
            for (const row of removed) if (row.scalar) nominate.run(row.file_id);
          }
        }
      }
      if (signature !== previousSignature &&
          db.prepare('PRAGMA table_info(file_availability_proofs)').all().some(c => c.name === 'components_json')) {
        // The remaining complete Media keep their original verification
        // time and exact Part identities when another Media on the card changes.
        db.prepare(`UPDATE file_availability_proofs SET components_json=(
          SELECT json_group_array(json(CASE WHEN json_extract(w.value,'$.cardSignature')=?1 AND
              json_extract(w.value,'$.libraryId')=?3 AND json_extract(w.value,'$.ratingKey')=?4
            THEN json_set(w.value,'$.cardSignature',?2) ELSE w.value END))
          FROM json_each(components_json) w)
          WHERE json_valid(components_json) AND ((library_id=?3 AND rating_key=?4)
            OR ${splitCardMatch('?3','?4')})`)
          .run(previousSignature, signature, libraryId, ratingKey);
      }
      requeueReusedTargets(removed);

    },
  };
}
