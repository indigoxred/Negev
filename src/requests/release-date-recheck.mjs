import { activeRequestOwnerSql, requestAccessHold } from '../acquisition/request-owner.mjs';

const SLOT_MS = 5 * 60_000;
const REQUEST_MS = 60 * 60_000;

export function createReleaseDateRecheck(db, transact) {
  db.exec(`CREATE INDEX IF NOT EXISTS requests_release_date ON requests(eligible_after_ms)
    WHERE cancelled_ms IS NULL AND eligible_after_ms IS NOT NULL;
  CREATE TABLE IF NOT EXISTS request_release_date_checks (
    request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
    checked_ms INTEGER NOT NULL CHECK(checked_ms>=0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS request_release_date_clock (
    id INTEGER PRIMARY KEY CHECK(id=1),
    next_ms INTEGER NOT NULL CHECK(next_ms>=0)
  ) STRICT;
  INSERT INTO request_release_date_clock(id,next_ms) VALUES (1,0) ON CONFLICT(id) DO NOTHING`);
  const clock = db.prepare('SELECT next_ms FROM request_release_date_clock WHERE id=1');
  const pace = db.prepare('UPDATE request_release_date_clock SET next_ms=? WHERE id=1');
  const checked = db.prepare(`INSERT INTO request_release_date_checks(request_id,checked_ms) VALUES (?,?)
    ON CONFLICT(request_id) DO UPDATE SET checked_ms=excluded.checked_ms`);
  const latestCheck = db.prepare('SELECT checked_ms FROM request_release_date_checks WHERE request_id=?');
  const forget = db.prepare('DELETE FROM request_release_date_checks WHERE request_id=?');
  const current = db.prepare(`SELECT id,requester_id,anidb_id,episode_key,eligible_after_ms
    FROM requests WHERE id=? AND cancelled_ms IS NULL`);
  const reschedule = db.prepare('UPDATE requests SET eligible_after_ms=? WHERE id=?');
  const rescheduleExtra = db.prepare(`UPDATE request_group_extras SET eligible_after_ms=?,availability=?
    WHERE request_id=? AND anidb_id=? AND episode_id=? AND availability='upcoming' AND pack_attempt_id IS NULL`);
  return {
    claimReleaseDateRecheck(nowMs) {
      if (clock.get().next_ms > nowMs) return null;
      return transact(() => {
        if (clock.get().next_ms > nowMs) return null;
        const row = db.prepare(`SELECT r.id,r.requester_id,r.anidb_id,r.episode_key,r.eligible_after_ms
          FROM requests r LEFT JOIN request_release_date_checks c ON c.request_id=r.id
          WHERE r.cancelled_ms IS NULL AND r.eligible_after_ms>? AND
            (c.checked_ms IS NULL OR c.checked_ms<=?) AND ${activeRequestOwnerSql(db, 'r.id')}
          ORDER BY COALESCE(c.checked_ms,0),r.eligible_after_ms,r.id LIMIT 1`).get(nowMs, nowMs - REQUEST_MS);
        if (!row) return null;
        pace.run(nowMs + SLOT_MS);
        checked.run(row.id, nowMs);
        return { requestId: row.id, requesterId: row.requester_id, anidbId: row.anidb_id,
          episodeIds: row.episode_key.split(',').map(Number), previous: row.eligible_after_ms, checkedMs: nowMs };
      });
    },
    saveReleaseDateRecheck(candidate, evidence) {
      const { eligibleAfterMs, restricted } = evidence ?? {};
      if (typeof restricted !== 'boolean' || (eligibleAfterMs !== null &&
          (!Number.isSafeInteger(eligibleAfterMs) || eligibleAfterMs < 0))) return false;
      return transact(() => {
        const row = current.get(candidate.requestId);
        if (!row || row.requester_id !== candidate.requesterId || row.anidb_id !== candidate.anidbId ||
            row.episode_key !== candidate.episodeIds.join(',') || row.eligible_after_ms !== candidate.previous ||
            latestCheck.get(row.id)?.checked_ms !== candidate.checkedMs ||
            requestAccessHold(db, row.id, restricted) || eligibleAfterMs === row.eligible_after_ms) return false;
        reschedule.run(eligibleAfterMs, row.id);
        if (candidate.episodeIds.length === 1) {
          rescheduleExtra.run(eligibleAfterMs, eligibleAfterMs === null ? 'missing' : 'upcoming',
            row.id, row.anidb_id, candidate.episodeIds[0]);
        }
        if (eligibleAfterMs === null) forget.run(row.id);
        return true;
      });
    },
  };
}
