import { MULTIPART_METADATA_VERSION } from './multipart-proof-components.mjs';
// Filter stale multipart cache rows with SELECTs, never cleanup writes on a
// request path. The normal source-change transactions own invalidation.
export function prepareCurrentFileProofRead(db, sql) {
  if (!/^\s*SELECT\b/i.test(sql)) throw new TypeError('Expected proof read');
  const sources = db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type='table' AND name IN ('shoko_inventory_files','shoko_inventory_pairs',
      'plex_card_observations','plex_part_candidates')`);
  const statements = new Map();
  const statement = () => {
    const available = sources.get().count === 4;
    if (!statements.has(available)) {
      const components = "CASE WHEN json_valid(a.components_json) THEN a.components_json ELSE '[]' END";
      const valid = available ? `json_array_length(${components}) BETWEEN 2 AND 8
        AND NOT EXISTS (SELECT 1 FROM json_each(${components}) j WHERE
          COALESCE(json_extract(j.value,'$.metadataVersion'),0)<>${MULTIPART_METADATA_VERSION} OR NOT EXISTS (
          SELECT 1 FROM shoko_inventory_files f
          JOIN shoko_inventory_pairs e ON e.file_id=f.file_id
          JOIN plex_card_observations c ON c.library_id=a.library_id
            AND c.rating_key=CASE WHEN json_extract(j.value,'$.splitEpisode')=1
              THEN json_extract(j.value,'$.ratingKey') ELSE a.rating_key END
          JOIN plex_part_candidates p ON p.library_id=c.library_id AND p.rating_key=c.rating_key
          WHERE f.file_id=json_extract(j.value,'$.fileId') AND f.state='linked'
            AND f.updated=json_extract(j.value,'$.sourceUpdated')
            AND f.observed_ms>=json_extract(j.value,'$.sourceObservedMs')
            AND e.anidb_id=a.anidb_id AND e.episode_id=a.episode_id
            AND c.observed_ms>=json_extract(j.value,'$.cardObservedMs')
            AND c.identity_signature=json_extract(j.value,'$.cardSignature')
            AND p.part_id=json_extract(j.value,'$.partId')
            AND p.candidate_key=json_extract(j.value,'$.storageKey')))` : '0';
      statements.set(available, db.prepare(`WITH current_file_proofs AS NOT MATERIALIZED (
        SELECT * FROM file_availability_proofs a WHERE a.components_json IS NULL OR (${valid})
      ) ${sql.replaceAll('file_availability_proofs', 'current_file_proofs')}`));
    }
    return statements.get(available);
  };
  return {
    get: (...args) => statement().get(...args),
    all: (...args) => statement().all(...args),
  };
}
