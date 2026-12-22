import { currentRequestScopeSql } from './request-check-scope.mjs';

// Read on each inspection and again in the choice transaction. A queue
// reason alone never authorizes overriding another attempt's ownership.
export function readManualRecovery(db, requestId, nowMs) {
  const installed = name => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (!installed('acquisition_target_claims')) return null;
  const modern=db.prepare('PRAGMA table_info(acquisition_request_checks)').all()
    .some(column=>column.name==='scan_targets_json');
  const reason = modern && db.prepare(`SELECT c.reason FROM acquisition_request_checks c
    JOIN requests r ON r.id=c.request_id WHERE c.request_id=? AND c.state='held'
    AND c.scan_targets_json=${currentRequestScopeSql}`).get(requestId)?.reason;
  const stalled = installed('stall_recovery') && db.prepare(`SELECT s.attempt_id, s.episode_ids,s.state,s.first_ms,s.last_ms,a.torrent_hash
    FROM stall_recovery s JOIN acquisition_attempts a ON a.id=s.attempt_id AND a.request_id=s.request_id
    WHERE s.request_id=? AND (s.state='manual' OR (s.state='watch' AND s.samples>=2 AND
      ${installed('stall_timing')?'(SELECT elapsed_ms FROM stall_timing WHERE attempt_id=s.attempt_id)>=300000':'0'}))
      AND a.status='torrent_observed'
    ORDER BY s.first_ms,s.attempt_id LIMIT 1`).get(requestId);
  const rows = db.prepare(`SELECT t.episode_id id, c.attempt_id claimed,
    ${installed('acquisition_bonus_files') ? `EXISTS(SELECT 1 FROM acquisition_bonus_files b
      WHERE b.anidb_id=t.anidb_id AND b.episode_id=t.episode_id AND b.active=1)` : '0'} bonus
    FROM request_targets rt JOIN targets t ON t.id=rt.target_id
      LEFT JOIN acquisition_target_claims c ON c.anidb_id=t.anidb_id AND c.episode_id=t.episode_id AND c.active=1
    WHERE rt.request_id=? ORDER BY t.episode_id`).all(requestId);
  const eligible = rows.filter(row=>!row.bonus && !row.claimed).map(row=>row.id);
  if (stalled) {
    const exact = rows.filter(row=>!row.bonus && row.claimed===stalled.attempt_id).map(row=>row.id);
    if (!Number.isSafeInteger(nowMs) || stalled.last_ms>nowMs || nowMs-stalled.last_ms>300000 ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(stalled.torrent_hash)) return {eligible:[],exhausted:false};
    let ids;
    try { ids=JSON.parse(stalled.episode_ids); } catch { return {eligible:[],exhausted:false}; }
    if (exact.length && Array.isArray(ids) && ids.length===exact.length && exact.every(id=>ids.includes(id)))
      return {eligible:exact, stalledAttempt:stalled.attempt_id, stalledSince:stalled.first_ms,
        early:stalled.state==='watch',originalHash:stalled.torrent_hash, exhausted:true};
    return {eligible:[],exhausted:false};
  }
  return {eligible,owned:rows.filter(row=>row.claimed||row.bonus).map(row=>row.id),exhausted:['no_safe_release','no_release_candidates'].includes(reason)};
}

export function recoveryCovers(scope, episodeIds, hash) {
  return Boolean(scope && episodeIds.length && new Set(episodeIds).size===episodeIds.length && episodeIds.every(id=>scope.eligible.includes(id)) &&
    (!scope.stalledAttempt || scope.eligible.length===episodeIds.length && scope.originalHash!==hash));
}
