// All consumers use aliases r (request) and c (acquisition check). Keep the
// canonical target order identical to the queue's durable claim snapshot.
export const currentRequestScopeSql = `(SELECT json_group_array(json_array(anidb_id,episode_id))
  FROM (SELECT t.anidb_id,t.episode_id FROM request_targets rt
    JOIN targets t ON t.id=rt.target_id WHERE rt.request_id=r.id
    ORDER BY t.episode_id,t.anidb_id))`;

export const changedRequestScopeSql = `(c.scan_targets_json IS NOT NULL AND
  c.scan_targets_json<>${currentRequestScopeSql} OR
  c.reason='request_fully_available' AND c.scan_targets_json IS NULL)`;

export const currentRequestCompletionSql = `(c.state='held' AND
  c.reason='request_fully_available' AND c.scan_targets_json IS NOT NULL AND
  c.scan_targets_json=${currentRequestScopeSql})`;

// Ordinary choice writes advance the revision and retain a non-NULL control.
// This is positive untouched-Auto provenance, not just a current Auto label.
// A caller must still require an exact unchanged checked target scope.
export const untouchedAutoSql = `(r.release_control IS NULL AND c.checked_release_revision=0)`;

// A completed claim can explain a wait across requests. It cannot establish
// library availability or identify the owner to another member.
export const currentNativeDeliverySql = `EXISTS(
  SELECT 1 FROM native_completions n JOIN acquisition_attempts a ON a.id=n.attempt_id
  WHERE n.attempt_id=c.attempt_id AND a.anidb_id=c.anidb_id AND c.active=1
    AND NOT EXISTS(SELECT 1 FROM acquisition_rejections j WHERE j.attempt_id=n.attempt_id)
    AND NOT EXISTS(SELECT 1 FROM acquisition_releases x WHERE x.attempt_id=n.attempt_id)
    AND NOT EXISTS(SELECT 1 FROM acquisition_retirements r WHERE r.attempt_id=n.attempt_id)
)`;

// Only report a continuation for a persisted search phase. A temporary
// outage may also have a retry deadline, without any evidence of progress.
export function continuingSearchSql(db, alias) {
  if(!['q','c'].includes(alias))throw new TypeError('Invalid check alias');
  const columns=new Set(db.prepare('PRAGMA table_info(acquisition_request_checks)').all().map(row=>row.name));
  if(!columns.has('state'))return '0';
  const offset=columns.has('candidate_offset')?alias+'.candidate_offset':'0';
  const window=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_candidate_windows'").get()
    ? `EXISTS(SELECT 1 FROM acquisition_candidate_windows w WHERE w.request_id=${alias}.request_id
        AND CASE WHEN json_valid(w.remaining) THEN json_array_length(w.remaining) BETWEEN 2 AND 801
          AND NOT EXISTS(SELECT 1 FROM json_each(w.remaining) WHERE type<>'text' OR length(value)<>64
            OR value GLOB '*[^0-9a-f]*') ELSE 0 END)`
    : '0';
  return `(${alias}.state='held' AND (${alias}.reason IN
    ('season_pack_search_pending','season_pack_scan_complete','season_pack_uncertain_complete')
    OR (${alias}.reason='no_safe_release' AND ${offset}>0)
    OR (${alias}.reason='candidate_window_exhausted' AND ${window})))`;
}
