import { DatabaseSync } from 'node:sqlite';
import { rememberIdFloor } from '../runtime/durable-id.mjs';
import { initializeAccountDeletionReleases } from '../acquisition/account-deletion-releases.mjs';

const held = (reason) => ({ state: 'held', reason });
const validId = (id) => Number.isSafeInteger(id) && id > 0;

// Tables keyed by request_id that only exist once their module has opened.
// Rows for a request that never started a download are removed with it.
const REQUEST_CHILD_TABLES = ['request_targets', 'rss_watch_timing',
  'acquisition_request_checks', 'acquisition_request_suspensions',
  'preferred_release_waits', 'acquisition_quality_retry', 'rss_release_wakes'];
const RESERVATION_CHILD_TABLES = ['acquisition_target_claims', 'acquisition_file_plans',
  'acquisition_bonus_files', 'acquisition_bonus_plans', 'acquisition_releases',
  'acquisition_release_choices'];
const EXTERNAL_ATTEMPT_TABLES = ['handoff_intents', 'pure_move_intents', 'completion_checks',
  'pure_move_completion_checks', 'start_checks', 'recognition_recoveries',
  'acquisition_rejections', 'acquisition_dispatch_refusals',
  'acquisition_start_rejections', 'acquisition_retirements',
  'acquisition_prestart_mismatch_retirements', 'acquisition_stall_retirement_intents',
  'acquisition_media_retirement_intents', 'shoko_rescan_attempts', 'shoko_rescan_files',
  'shoko_recovery_observations'];

// Permanently removes a disabled account and its requests, in one
// transaction. A request that already started a download keeps its record,
// because that record describes files already in Plex or still downloading;
// it stops watching for new episodes so nothing more is fetched for it.
// An undispatched reservation is removable under the same write lock as the
// dispatch transition. Anything sent without a start receipt must reconcile
// first. Foreign keys stay enabled; used invitations lose their creator link.
export function deleteAccount(dbPath, { adminUserId, userId }) {
  if (typeof dbPath !== 'string' || !dbPath || !validId(adminUserId) || !validId(userId)) {
    throw new TypeError('Invalid account deletion');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA foreign_keys=ON');
    db.exec('BEGIN IMMEDIATE');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all().map((row) => row.name));
    const has = (name) => tables.has(name);
    try {
      const findUser = db.prepare('SELECT id,username,role,disabled FROM users WHERE id=?');
      const admin = findUser.get(adminUserId);
      if (!admin || admin.role !== 'admin' || admin.disabled) {
        db.exec('ROLLBACK');
        return held('admin_required');
      }
      if (userId === adminUserId) { db.exec('ROLLBACK'); return held('cannot_delete_self'); }
      const user = findUser.get(userId);
      if (!user) { db.exec('ROLLBACK'); return held('user_unavailable'); }
      if (!user.disabled) { db.exec('ROLLBACK'); return held('disable_first'); }

      const requestIds = has('requests')
        ? db.prepare('SELECT id FROM requests WHERE requester_id=?').all(userId).map((row) => row.id)
        : [];
      const startedIds = new Set();
      const reservations = [];
      const refused = [];
      if (has('acquisition_attempts') && requestIds.length) {
        const attempts = db.prepare(`SELECT * FROM acquisition_attempts WHERE request_id IN
          (SELECT id FROM requests WHERE requester_id=?)`).all(userId);
        for (const attempt of attempts) {
          if (has('acquisition_starts') && db.prepare(
            'SELECT 1 FROM acquisition_starts WHERE attempt_id=?').get(attempt.id)) {
            startedIds.add(attempt.request_id);
          } else if (attempt.status === 'dispatch_unknown' && attempt.torrent_hash === null &&
              has('acquisition_dispatch_refusals') && has('acquisition_releases') &&
              db.prepare('SELECT 1 FROM acquisition_dispatch_refusals WHERE attempt_id=? AND torrent_hash=? AND http_status=403').get(attempt.id,attempt.expected_hash) &&
              db.prepare('SELECT 1 FROM acquisition_releases WHERE attempt_id=?').get(attempt.id) &&
              !db.prepare('SELECT 1 FROM acquisition_target_claims WHERE attempt_id=? AND active=1').get(attempt.id) &&
              !(has('acquisition_bonus_files') && db.prepare('SELECT 1 FROM acquisition_bonus_files WHERE attempt_id=? AND active=1').get(attempt.id)) &&
              !EXTERNAL_ATTEMPT_TABLES.filter(table=>has(table) && table!=='acquisition_dispatch_refusals').some(table=>db.prepare(`SELECT 1 FROM ${table} WHERE attempt_id=?`).get(attempt.id))) {
            refused.push(attempt);
          } else if (attempt.status === 'reserved' && attempt.torrent_hash === null &&
              !EXTERNAL_ATTEMPT_TABLES.filter(has).some(table => db.prepare(
                `SELECT 1 FROM ${table} WHERE attempt_id=?`).get(attempt.id))) {
            reservations.push(attempt.id);
          } else {
            db.exec('ROLLBACK');
            return held('acquisition_unsettled');
          }
        }
      }
      // Save ID floors before deleting rows: stale workers must see missing
      // records even when another request or candidate is created immediately.
      rememberIdFloor(db, 'users');
      if (has('requests')) rememberIdFloor(db, 'requests');
      if (has('acquisition_attempts')) rememberIdFloor(db, 'acquisition_attempts');
      // Retain settled refusal receipts when a sibling download requires this
      // request's history. Otherwise remove only demonstrably unsent attempts.
      const removableAttempts = new Set(reservations.filter(id => !startedIds.has(
        db.prepare('SELECT request_id FROM acquisition_attempts WHERE id=?').get(id).request_id)));
      for (const attempt of refused) if (!startedIds.has(attempt.request_id)) {
        removableAttempts.add(attempt.id);
      }
      if (has('acquisition_unsent_replacements')) {
        // Preserve a complete journal chain when either endpoint is retained
        // download history (including an endpoint owned by another account).
        const links=db.prepare('SELECT attempt_id,replacement_attempt_id FROM acquisition_unsent_replacements').all();
        let changed=true;
        while(changed) {
          changed=false;
          for(const link of links) if(removableAttempts.has(link.attempt_id)!==removableAttempts.has(link.replacement_attempt_id)) {
            const retained=removableAttempts.has(link.attempt_id)?link.attempt_id:link.replacement_attempt_id;
            removableAttempts.delete(retained);
            const requestId=db.prepare('SELECT request_id FROM acquisition_attempts WHERE id=?').get(retained).request_id;
            if(requestIds.includes(requestId)) startedIds.add(requestId);
            changed=true;
          }
          for(const id of removableAttempts) if(startedIds.has(db.prepare('SELECT request_id FROM acquisition_attempts WHERE id=?').get(id).request_id)) {
            removableAttempts.delete(id);changed=true;
          }
        }
        for(const id of removableAttempts) db.prepare('DELETE FROM acquisition_unsent_replacements WHERE attempt_id=? OR replacement_attempt_id=?').run(id,id);
      }
      const retainedReservations = reservations.filter(id => !removableAttempts.has(id));
      if (retainedReservations.length) {
        initializeAccountDeletionReleases(db);
        const release = db.prepare(`INSERT OR IGNORE INTO acquisition_releases(attempt_id,released_ms)
          SELECT id,MAX(updated_ms,?) FROM acquisition_attempts WHERE id=?`);
        const receipt = db.prepare('INSERT OR IGNORE INTO acquisition_account_deletion_releases(attempt_id) VALUES (?)');
        const clearTargets = db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1');
        const clearBonuses = has('acquisition_bonus_files') ? db.prepare(`UPDATE acquisition_bonus_files
          SET active=0,status='skipped',reason='account_deleted' WHERE attempt_id=? AND active=1`) : null;
        const nowMs = Date.now();
        for (const attemptId of retainedReservations) {
          release.run(nowMs, attemptId);
          receipt.run(attemptId);
          clearTargets.run(attemptId);
          clearBonuses?.run(attemptId);
        }
      }
      for (const attemptId of removableAttempts) {
        if(has('acquisition_dispatch_refusals')) db.prepare('DELETE FROM acquisition_dispatch_refusals WHERE attempt_id=?').run(attemptId);
        for (const table of RESERVATION_CHILD_TABLES.filter(has)) {
          db.prepare(`DELETE FROM ${table} WHERE attempt_id=?`).run(attemptId);
        }
        db.prepare('DELETE FROM acquisition_attempts WHERE id=?').run(attemptId);
      }
      const removable = requestIds.filter((id) => !startedIds.has(id));
      const childDeletes = REQUEST_CHILD_TABLES.filter(has)
        .map((table) => db.prepare(`DELETE FROM ${table} WHERE request_id=?`));
      const clearInstallment = has('parent_watch_installments')
        ? db.prepare('UPDATE parent_watch_installments SET request_id=NULL WHERE request_id=?') : null;
      const deleteRequest = has('requests') ? db.prepare('DELETE FROM requests WHERE id=?') : null;
      for (const requestId of removable) {
        for (const statement of childDeletes) statement.run(requestId);
        clearInstallment?.run(requestId);
        deleteRequest.run(requestId);
      }
      if (startedIds.size) {
        db.prepare('UPDATE requests SET watch_closed=1 WHERE requester_id=? AND watch_closed=0')
          .run(userId);
      }
      if (has('pending_title_intents')) {
        db.prepare('DELETE FROM pending_title_intents WHERE requester_id=?').run(userId);
      }
      if (has('parent_watches')) {
        const watches = db.prepare('SELECT tvdb_id FROM parent_watches WHERE requester_id=?')
          .all(userId).map((row) => row.tvdb_id);
        for (const table of ['parent_watch_installments', 'parent_watch_frontiers',
          'parent_watch_relation_evidence'].filter(has)) {
          const statement = db.prepare(`DELETE FROM ${table} WHERE tvdb_id=?`);
          for (const tvdbId of watches) statement.run(tvdbId);
        }
        db.prepare('DELETE FROM parent_watches WHERE requester_id=?').run(userId);
      }
      for (const [table, sql] of [
        ['user_sessions', 'DELETE FROM user_sessions WHERE user_id=?'],
        ['airing_preferences', 'DELETE FROM airing_preferences WHERE user_id=?'],
        ['password_resets', 'DELETE FROM password_resets WHERE user_id=?1 OR created_by=?1'],
      ]) if (has(table)) db.prepare(sql).run(userId);
      if (has('invitations')) {
        const columns = new Set(db.prepare('PRAGMA table_info(invitations)').all().map((c) => c.name));
        if (columns.has('used_by')) {
          db.prepare('UPDATE invitations SET used_by=NULL WHERE used_by=?').run(userId);
        }
        // Unused invitations from a removed admin no longer have an owner.
        db.prepare(`DELETE FROM invitations WHERE created_by=? AND used_ms IS NULL`).run(userId);
        db.prepare('UPDATE invitations SET created_by=NULL WHERE created_by=?').run(userId);
      }
      db.prepare('DELETE FROM users WHERE id=?').run(userId);
      db.exec('COMMIT');
      return { state: 'deleted', userId, username: user.username,
        deletedRequests: removable.length, keptStartedRequests: startedIds.size };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* Already rolled back. */ }
      throw error;
    }
  } finally { db.close(); }
}
