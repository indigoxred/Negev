import { DatabaseSync } from 'node:sqlite';

const held = (reason) => ({ state: 'held', reason });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validMs = (value) => Number.isSafeInteger(value) && value >= 0;

// A preparation is deliberately separate from requests and targets. The
// acquisition queue cannot see it until the exact submitter creates a normal
// request. A lease makes crash recovery and stale-worker rejection explicit.
export function openPendingTitleLedger(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('A durable request database path is required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS pending_title_intents (
      id INTEGER PRIMARY KEY,
      requester_id INTEGER NOT NULL CHECK(requester_id > 0),
      request_key TEXT NOT NULL,
      anidb_id INTEGER NOT NULL CHECK(anidb_id > 0),
      title TEXT NOT NULL,
      created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
      state TEXT NOT NULL CHECK(state IN
        ('pending','resolving','resolved','complete','cancelled')),
      next_due_ms INTEGER NOT NULL CHECK(next_due_ms >= 0),
      lease_until_ms INTEGER CHECK(lease_until_ms >= 0),
      version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      normal_request_id INTEGER CHECK(normal_request_id > 0),
      reason TEXT,
      UNIQUE(requester_id,request_key)
    ) STRICT`);
    db.exec(`CREATE INDEX IF NOT EXISTS pending_title_due
      ON pending_title_intents(state,next_due_ms,id)`);
    if(!db.prepare('PRAGMA table_info(pending_title_intents)').all().some(c=>c.name==='release_mode')) {
      db.exec("ALTER TABLE pending_title_intents ADD COLUMN release_mode TEXT NOT NULL DEFAULT 'auto'");
    }
    // An interrupted promotion may already have committed its exact command.
    // Reconcile that receipt before closing legacy duplicate-watch outcomes.
    const requestColumns = db.prepare('PRAGMA table_info(requests)').all();
    if (['id','requester_id','request_key','anidb_id','command_key'].every(name=>requestColumns.some(c=>c.name===name))) {
      db.exec(`UPDATE pending_title_intents AS p SET state='resolved',lease_until_ms=NULL,
        version=version+1,reason=NULL,normal_request_id=(SELECT r.id FROM requests r
          WHERE r.requester_id=p.requester_id AND r.request_key=p.request_key
            AND r.anidb_id=p.anidb_id AND r.command_key=CASE WHEN p.release_mode LIKE 'series:%' THEN json_array(p.anidb_id,'installment',NULL,'series',substr(p.release_mode,8)) ELSE json_array(p.anidb_id,'installment',NULL) END)
        WHERE (state IN ('pending','resolving') OR (state='complete' AND reason='already_monitored_elsewhere'))
          AND normal_request_id IS NULL AND EXISTS (SELECT 1 FROM requests r WHERE r.requester_id=p.requester_id
            AND r.request_key=p.request_key AND r.anidb_id=p.anidb_id
            AND r.command_key=CASE WHEN p.release_mode LIKE 'series:%' THEN json_array(p.anidb_id,'installment',NULL,'series',substr(p.release_mode,8)) ELSE json_array(p.anidb_id,'installment',NULL) END)`);
    }
    // Older workers retried this settled outcome forever. Preserve its history
    // without exposing the other account's request or creating another watch.
    db.exec(`UPDATE pending_title_intents SET state='complete',lease_until_ms=NULL,
      version=version+1 WHERE state IN ('pending','resolving')
      AND normal_request_id IS NULL AND reason='already_monitored_elsewhere'`);
    db.exec(`CREATE INDEX IF NOT EXISTS pending_title_active_owner
      ON pending_title_intents(requester_id,anidb_id,state,id)`);
    // Older workers permanently closed preparations when an account was
    // disabled. Restore only unsuperseded preparations; the worker still
    // checks the current account before submitting the original request key.
    db.exec(`UPDATE pending_title_intents AS stranded
      SET state='pending',next_due_ms=0,lease_until_ms=NULL,version=version+1
      WHERE state='complete' AND reason='account_access_changed'
        AND normal_request_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM pending_title_intents AS other
          WHERE other.requester_id=stranded.requester_id
            AND other.anidb_id=stranded.anidb_id AND other.id!=stranded.id
            AND (other.id>stranded.id OR other.state IN ('pending','resolving')))`);
  } catch (error) { db.close(); throw error; }

  const byId = db.prepare('SELECT * FROM pending_title_intents WHERE id=?');
  const byKey = db.prepare(`SELECT * FROM pending_title_intents
    WHERE requester_id=? AND request_key=?`);
  const activeByTitle = db.prepare(`SELECT * FROM pending_title_intents
    WHERE requester_id=? AND anidb_id=? AND state IN ('pending','resolving')
    ORDER BY id LIMIT 1`);
  const byOwner = db.prepare(`SELECT * FROM pending_title_intents
    WHERE requester_id=? AND id<? AND state!='resolved'
    ORDER BY id DESC LIMIT ?`);
  const insert = db.prepare(`INSERT INTO pending_title_intents
    (requester_id,request_key,anidb_id,title,created_ms,state,next_due_ms,reason)
    VALUES (?,?,?,?,?,'pending',?,?)`);
  const due = db.prepare(`SELECT id FROM pending_title_intents
    WHERE (state='pending' AND next_due_ms<=?) OR
      (state='resolving' AND lease_until_ms<=?)
    ORDER BY next_due_ms,id LIMIT 1`);
  const claim = db.prepare(`UPDATE pending_title_intents SET state='resolving',
    lease_until_ms=?,version=version+1 WHERE id=?`);
  const defer = db.prepare(`UPDATE pending_title_intents SET state='pending',
    next_due_ms=?,lease_until_ms=NULL,attempts=attempts+1,reason=?
    WHERE id=? AND state='resolving' AND version=?`);
  const finish = db.prepare(`UPDATE pending_title_intents SET state=?,
    lease_until_ms=NULL,normal_request_id=?,reason=?
    WHERE id=? AND state='resolving' AND version=?`);
  const cancel = db.prepare(`UPDATE pending_title_intents SET state='cancelled',
    reason='cancelled' WHERE id=? AND state='pending'`);
  const toItem = (row) => row && ({ id: row.id,
    requesterId: row.requester_id, anidbId: row.anidb_id,
    title: row.title, requestKey: row.request_key, nowMs: row.created_ms,
    state: row.state, nextDueMs: row.next_due_ms,
    leaseUntilMs: row.lease_until_ms, version: row.version,
    attempts: row.attempts, normalRequestId: row.normal_request_id,
    reason: row.reason, ...(row.release_mode.startsWith('series:') ? {expectedKind:'series',releaseMode:row.release_mode.slice(7)} :
      row.release_mode==='auto'?{}:{releaseMode:row.release_mode}) });
  const outcome = (row, created) => ({ state: row.state, intentId: row.id,
    ...(row.normal_request_id === null ? {} :
      { normalRequestId: row.normal_request_id }), created });
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  let requestOrigin;
  return {
    getRequestCreatedMs({ requestId, requesterId, anidbId }) {
      if (!validId(requestId) || !validId(requesterId) || !validId(anidbId)) {
        throw new TypeError('Invalid preparation origin lookup');
      }
      // Prepare lazily: this ledger also runs standalone before requests exist.
      requestOrigin ??= db.prepare(`SELECT p.created_ms FROM requests r
        JOIN pending_title_intents p ON p.requester_id=r.requester_id
          AND p.request_key=r.request_key AND p.anidb_id=r.anidb_id
          AND p.normal_request_id=r.id AND p.state='resolved'
        WHERE r.id=? AND r.requester_id=? AND r.anidb_id=?`);
      return requestOrigin.get(requestId, requesterId, anidbId)?.created_ms ?? null;
    },
    enqueue({ requesterId, anidbId, title, requestKey, nowMs,
      initialReason = null, expectedKind, releaseMode = 'auto' }) {
      if(expectedKind!==undefined && expectedKind!=='series')throw new TypeError('Invalid kind');
      // A scoped mode also fails closed on rollback to a worker without the series check.
      const mode=expectedKind ? 'series:'+releaseMode : releaseMode;
      if(!['auto','manual','auto_review'].includes(releaseMode))throw new TypeError('Invalid release mode');
      if (!validId(requesterId) || !validId(anidbId) ||
          typeof title !== 'string' || title.trim() !== title ||
          !title || title.length > 300 || /[\x00-\x1f\x7f]/.test(title) ||
          typeof requestKey !== 'string' ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(requestKey) || !validMs(nowMs) ||
          (initialReason !== null && !['detail_pending',
            'detail_unavailable', 'detail_incomplete',
            'release_state_unknown'].includes(initialReason))) {
        throw new TypeError('Invalid pending title intent');
      }
      return transaction(() => {
        const existing = byKey.get(requesterId, requestKey);
        if (existing) return existing.anidb_id === anidbId &&
          existing.release_mode===mode && existing.title === title ? outcome(existing, false) :
          held('idempotency_key_conflict');
        const active = activeByTitle.get(requesterId, anidbId);
        if (active) return active.release_mode===mode ? outcome(active,false) : held('idempotency_key_conflict');
        const id = Number(insert.run(requesterId, requestKey, anidbId,
          title, nowMs, nowMs, initialReason).lastInsertRowid);
        db.prepare('UPDATE pending_title_intents SET release_mode=? WHERE id=?').run(mode,id);
        return outcome(byId.get(id), true);
      });
    },
    get(intentId) {
      if (!validId(intentId)) throw new TypeError('Invalid intent ID');
      return toItem(byId.get(intentId)) ?? null;
    },
    getByKey({ requesterId, requestKey }) {
      if (!validId(requesterId) || typeof requestKey !== 'string' ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(requestKey)) {
        throw new TypeError('Invalid pending intent key');
      }
      return toItem(byKey.get(requesterId, requestKey)) ?? null;
    },
    getActiveForTitle({ requesterId, anidbId }) {
      if (!validId(requesterId) || !validId(anidbId)) {
        throw new TypeError('Invalid pending title lookup');
      }
      return toItem(activeByTitle.get(requesterId, anidbId)) ?? null;
    },
    listForUser({ requesterId, beforeId = Number.MAX_SAFE_INTEGER,
      limit = 20 }) {
      if (!validId(requesterId) || !validId(beforeId) ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new TypeError('Invalid pending title history page');
      }
      const rows = byOwner.all(requesterId, beforeId, limit + 1);
      const items = rows.slice(0, limit).map(toItem);
      return { items, nextBeforeId: rows.length > limit
        ? items.at(-1).id : null };
    },
    claimDue({ nowMs, leaseMs }) {
      if (!validMs(nowMs) || !Number.isSafeInteger(leaseMs) ||
          leaseMs < 1_000 || leaseMs > 300_000 ||
          !Number.isSafeInteger(nowMs + leaseMs)) {
        throw new TypeError('Invalid pending intent lease');
      }
      return transaction(() => {
        const row = due.get(nowMs, nowMs);
        if (!row) return null;
        claim.run(nowMs + leaseMs, row.id);
        return toItem(byId.get(row.id));
      });
    },
    defer({ intentId, version, nowMs, delayMs, reason }) {
      if (!validId(intentId) || !validId(version) || !validMs(nowMs) ||
          !Number.isSafeInteger(delayMs) || delayMs < 1_000 ||
          delayMs > 24 * 60 * 60_000 ||
          !Number.isSafeInteger(nowMs + delayMs) ||
          typeof reason !== 'string' || !reason || reason.length > 100) {
        throw new TypeError('Invalid pending intent retry');
      }
      return transaction(() => defer.run(nowMs + delayMs, reason,
        intentId, version).changes === 1
        ? { state: 'pending', nextDueMs: nowMs + delayMs } : held('stale_claim'));
    },
    finish({ intentId, version, normalRequestId = null, reason = null, nowMs }) {
      if (!validId(intentId) || !validId(version) || !validMs(nowMs) ||
          (normalRequestId !== null && !validId(normalRequestId)) ||
          (normalRequestId === null && (typeof reason !== 'string' ||
            !reason || reason.length > 100)) ||
          (normalRequestId !== null && reason !== null)) {
        throw new TypeError('Invalid pending intent result');
      }
      const state = normalRequestId === null ? 'complete' : 'resolved';
      return transaction(() => finish.run(state, normalRequestId, reason,
        intentId, version).changes === 1
        ? { state, intentId, ...(normalRequestId === null ? { reason } :
          { normalRequestId }) } : held('stale_claim'));
    },
    cancel({ requesterId, intentId, nowMs }) {
      if (!validId(requesterId) || !validId(intentId) || !validMs(nowMs)) {
        throw new TypeError('Invalid pending intent cancellation');
      }
      return transaction(() => {
        const row = byId.get(intentId);
        if (!row || row.requester_id !== requesterId) return held('intent_not_found');
        if (row.state === 'cancelled') return { state: 'cancelled', intentId };
        if (row.state !== 'pending') return held(row.state === 'resolving'
          ? 'resolution_in_progress' : 'intent_already_finished');
        cancel.run(intentId);
        return { state: 'cancelled', intentId };
      });
    },
    close() { db.close(); },
  };
}
