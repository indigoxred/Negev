import { activeRequestOwnerSql } from './request-owner.mjs';

export const ORPHANED_PRESTART_REASON = 'request_owner_unavailable';
export const ORPHANED_PRESTART_REVIEW = 'orphaned_start';

// A disabled owner or a closed request left by an older account deletion
// cannot use the normal start worker. Expose only the observed, still-owned
// claim before any recorded start, completion, or handoff.
export function orphanedPrestartAttemptsSql(db) {
  const has = (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (!has('users')) return 'SELECT * FROM acquisition_attempts WHERE 0';
  const excluded = ['acquisition_starts', 'acquisition_releases', 'acquisition_rejections',
    'acquisition_retirements', 'acquisition_dispatch_refusals', 'acquisition_media_retirement_intents',
    'recognition_recoveries', 'acquisition_retained_packs', 'completion_checks', 'pure_move_intents', 'handoff_intents']
    .filter(has).map(table => `AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.attempt_id=a.id)`);
  return `SELECT a.* FROM acquisition_attempts a JOIN requests r ON r.id=a.request_id
    WHERE a.status='torrent_observed' AND a.torrent_hash=a.expected_hash
      AND a.anidb_id=r.anidb_id
      AND (r.watch_closed=1 OR EXISTS (SELECT 1 FROM users u WHERE u.id=r.requester_id))
      AND NOT ${activeRequestOwnerSql(db, 'a.request_id')}
      AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
      ${excluded.join('\n')}`;
}
