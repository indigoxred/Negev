import { DatabaseSync } from 'node:sqlite';

// Historical rows only. Production cannot create a stalled-delete intent.
export function historicalIntent(path, {attemptId, hash, nowMs}, sent = false) {
  const db = new DatabaseSync(path);
  try {
    if (sent) {
      const changed = db.prepare("UPDATE acquisition_stall_retirement_intents SET status='delete_unknown',updated_ms=? WHERE attempt_id=? AND torrent_hash=? AND status='requested'").run(nowMs,attemptId,hash);
      return {state:'delete_unknown',sendNow:changed.changes===1};
    }
    db.prepare("INSERT INTO acquisition_stall_retirement_intents(attempt_id,torrent_hash,status,created_ms,updated_ms) VALUES (?,?,'requested',?,?)").run(attemptId,hash,nowMs,nowMs);
    return {state:'retirement_requested'};
  } finally { db.close(); }
}
