import { externalAttemptHistorySql } from './account-deletion-releases.mjs';
import { advancedBonusClaimsSql } from './bonus-pack-ledger.mjs';
import { boundRequestGroupPackSql, reopenBoundRequestGroupPack } from '../requests/request-group-ledger.mjs';

const hasTable = (db, table) => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));

const coreJournals = ['acquisition_attempts', 'acquisition_releases', 'acquisition_target_claims',
  'acquisition_starts', 'acquisition_dispatch_refusals', 'acquisition_bonus_files',
  'request_groups', 'request_group_extras'];
const releaseReceipts = ['acquisition_unlisted_releases', 'acquisition_unsent_replacements',
  'acquisition_unlisted_pack_releases', 'acquisition_manual_continuation_releases'];
const installedTables = db => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
  .map(row => row.name));

function unsentReservationSql(db, tables, nowParameter) {
  if (!coreJournals.every(table => tables.has(table))) return null;
  const columns = new Set(db.prepare('PRAGMA table_info(acquisition_attempts)').all().map(row => row.name));
  if (!['id', 'request_id', 'status', 'updated_ms', 'torrent_hash'].every(name => columns.has(name))) return null;
  return `a.status='reserved' AND a.torrent_hash IS NULL AND a.updated_ms<=${nowParameter}
    AND NOT (${externalAttemptHistorySql(table => tables.has(table), 'a.id')})
    AND NOT ${advancedBonusClaimsSql('a.id', nowParameter)}`;
}

export function isProvablyUnsentReservation(db, attempt, nowMs) {
  if (!Number.isSafeInteger(attempt?.id) || attempt.status !== 'reserved' ||
      attempt.torrent_hash !== null || attempt.updated_ms > nowMs) return false;
  const unsent = unsentReservationSql(db, installedTables(db), '?2');
  return unsent !== null && Boolean(db.prepare(`SELECT 1 FROM acquisition_attempts a
    WHERE a.id=?1 AND (${unsent}) AND NOT EXISTS (
      SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id)`).get(attempt.id, nowMs));
}

export function hasReservationPackBinding(db, attemptId) {
  return Boolean(db.prepare('SELECT 1 FROM request_group_extras WHERE pack_attempt_id=? LIMIT 1').get(attemptId));
}

export function initializeUnsentRequestCancellation(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_request_cancellation_releases (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_releases(attempt_id) ON DELETE CASCADE
  ) STRICT`);
}

export function cancellableReservationsByRequest(db, requestIds, nowMs) {
  const plans = new Map(requestIds.map(id => [id, []]));
  if (!plans.size) return plans;
  const tables = installedTables(db);
  if (!tables.has('acquisition_attempts')) return plans;
  const ids = JSON.stringify(requestIds);
  const unsent = unsentReservationSql(db, tables, '?2');
  const requestScope = 'a.request_id IN (SELECT value FROM json_each(?1))';
  if (unsent === null) {
    for (const { request_id } of db.prepare(`SELECT DISTINCT a.request_id FROM acquisition_attempts a
      WHERE ${requestScope}`).all(ids)) plans.set(request_id, null);
    return plans;
  }
  const receipts = releaseReceipts.filter(table => tables.has(table)).map(table =>
    `EXISTS (SELECT 1 FROM ${table} u WHERE u.attempt_id=a.id)`).join(' OR ') || '0';
  const attempts = db.prepare(`SELECT a.id,a.request_id,(${unsent}) AS unsent,
      EXISTS (SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id) AS released,
      (${receipts}) AS release_receipt,
      (EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
        OR EXISTS (SELECT 1 FROM acquisition_bonus_files b WHERE b.attempt_id=a.id AND b.active=1)) AS has_active_claim,
      (${boundRequestGroupPackSql(db, 'a.request_id', 'a.id', 'g.id')}) AS reopenable_group,
      (SELECT COUNT(DISTINCT e.group_id) FROM request_group_extras e WHERE e.pack_attempt_id=a.id) AS pack_groups
    FROM acquisition_attempts a WHERE ${requestScope}`).all(ids, nowMs);
  for (const attempt of attempts) {
    const plan = plans.get(attempt.request_id);
    if (!plan) continue;
    if (attempt.unsent && attempt.released && attempt.release_receipt && !attempt.has_active_claim) continue;
    if (!attempt.unsent || attempt.released || attempt.pack_groups > 1 ||
        (attempt.pack_groups === 1 && attempt.reopenable_group === null)) {
      plans.set(attempt.request_id, null);
      continue;
    }
    plan.push({ attemptId: attempt.id, groupId: attempt.reopenable_group ?? undefined });
  }
  return plans;
}

export function cancellableReservations(db, requestId, nowMs) {
  return cancellableReservationsByRequest(db, [requestId], nowMs).get(requestId);
}

// Caller holds the same write transaction that proved all reservations unsent.
export function releaseCancelledReservations(db, requestId, plan, nowMs) {
  if (!plan.length) return;
  initializeUnsentRequestCancellation(db);
  for (const { attemptId, groupId } of plan) {
    if (groupId !== undefined &&
        !reopenBoundRequestGroupPack(db, { requestId, groupId, attemptId, nowMs, fallback: true })) {
      throw new Error('Unsent pack binding changed within cancellation');
    }
    db.prepare('INSERT INTO acquisition_releases(attempt_id,released_ms) VALUES (?,?)').run(attemptId, nowMs);
    db.prepare('INSERT INTO acquisition_request_cancellation_releases(attempt_id) VALUES (?)').run(attemptId);
    db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1').run(attemptId);
    if (hasTable(db, 'acquisition_bonus_files')) db.prepare(`UPDATE acquisition_bonus_files
      SET active=0,status='skipped',reason='parent_deactivated',checked_ms=?,next_check_ms=?
      WHERE attempt_id=? AND active=1`).run(nowMs, nowMs, attemptId);
  }
}
