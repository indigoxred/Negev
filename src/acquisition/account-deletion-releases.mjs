const EXTERNAL_ATTEMPT_TABLES = ['acquisition_starts', 'handoff_intents', 'pure_move_intents',
  'completion_checks', 'native_completion_checks','pure_move_completion_checks', 'start_checks', 'recognition_recoveries',
  'acquisition_rejections', 'acquisition_dispatch_refusals', 'acquisition_start_rejections',
  'acquisition_retirements', 'acquisition_prestart_mismatch_retirements',
  'acquisition_stall_retirement_intents', 'acquisition_media_retirement_intents',
  'shoko_rescan_attempts', 'shoko_rescan_files', 'shoko_recovery_observations'];

export function hasExternalAttemptHistory(db, hasTable, attemptId, { ignoreDispatchRefusal = false } = {}) {
  return EXTERNAL_ATTEMPT_TABLES.some(table => hasTable(table) &&
    !(ignoreDispatchRefusal && table === 'acquisition_dispatch_refusals') &&
    db.prepare(`SELECT 1 FROM ${table} WHERE attempt_id=?`).get(attemptId));
}

export function externalAttemptHistorySql(hasTable, attemptIdExpression) {
  return EXTERNAL_ATTEMPT_TABLES.filter(hasTable).map(table =>
    `EXISTS (SELECT 1 FROM ${table} history WHERE history.attempt_id=${attemptIdExpression})`).join(' OR ') || '0';
}

export function isUnsentAccountReservation(db, hasTable, attempt) {
  // beginDispatch changes the status in its write transaction before any send.
  return attempt.status === 'reserved' && attempt.torrent_hash === null &&
    !hasExternalAttemptHistory(db, hasTable, attempt.id);
}

// Release receipts can also describe a sent attempt. This narrower receipt
// records the proof that an attempt left behind by account deletion was unsent.
export function initializeAccountDeletionReleases(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_account_deletion_releases (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_releases(attempt_id) ON DELETE CASCADE
  ) STRICT`);
}

// Call within the caller's write transaction after proving attempts unsent.
export function releaseDeletedAccountReservations(db, hasTable, attemptIds) {
  if (attemptIds.length === 0) return;
  initializeAccountDeletionReleases(db);
  const release = db.prepare(`INSERT OR IGNORE INTO acquisition_releases(attempt_id,released_ms)
    SELECT id,MAX(updated_ms,?) FROM acquisition_attempts WHERE id=?`);
  const receipt = db.prepare('INSERT OR IGNORE INTO acquisition_account_deletion_releases(attempt_id) VALUES (?)');
  const clearTargets = db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1');
  const clearBonuses = hasTable('acquisition_bonus_files') ? db.prepare(`UPDATE acquisition_bonus_files
    SET active=0,status='skipped',reason='account_deleted' WHERE attempt_id=? AND active=1`) : null;
  const nowMs = Date.now();
  for (const attemptId of attemptIds) {
    release.run(nowMs, attemptId);
    receipt.run(attemptId);
    clearTargets.run(attemptId);
    clearBonuses?.run(attemptId);
  }
}

export function repairDeletedAccountReservations(db, transact) {
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
  // Standalone acquisition ledgers can exist without account tables.
  if (!hasUsers) return;
  transact(() => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all().map(row => row.name));
    const hasTable = name => tables.has(name);
    const hasUserFloor = hasTable('durable_id_counters') ? `EXISTS (SELECT 1 FROM durable_id_counters d
      WHERE d.table_name='users' AND d.last_id>=r.requester_id)` : '0';
    const candidates = db.prepare(`SELECT a.id,a.request_id,a.status,a.torrent_hash,
      ${hasUserFloor} AS has_user_floor,
      a.anidb_id=r.anidb_id AND a.created_ms>=r.created_ms AND r.cancelled_ms IS NULL
      AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
      AND NOT EXISTS (
        SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1
          AND (c.anidb_id<>r.anidb_id OR NOT EXISTS (
            SELECT 1 FROM request_targets rt JOIN targets t ON t.id=rt.target_id
            WHERE rt.request_id=r.id AND t.anidb_id=c.anidb_id AND t.episode_id=c.episode_id))
      ) AS linked_reservation FROM acquisition_attempts a
      JOIN requests r ON r.id=a.request_id
      WHERE r.watch_closed=1 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=r.requester_id)
        AND NOT EXISTS (SELECT 1 FROM acquisition_releases l WHERE l.attempt_id=a.id)
        AND (EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
          OR EXISTS (SELECT 1 FROM acquisition_bonus_files b WHERE b.attempt_id=a.id AND b.active=1))`).all();
    const unsent = candidates.filter(attempt => isUnsentAccountReservation(db, hasTable, attempt));
    if (!unsent.length) return;

    // Later deletion retained whole requests with a start or a link to an
    // attempt outside the deletion set. A link to another owner is outside
    // that set even without a start. Follow preserved links in either
    // direction through all the departing owner's closed requests.
    const retained = new Set(db.prepare(`WITH RECURSIVE
      links(source_id,target_id) AS (
        SELECT a.request_id,b.request_id FROM acquisition_unsent_replacements u
          JOIN acquisition_attempts a ON a.id=u.attempt_id
          JOIN acquisition_attempts b ON b.id=u.replacement_attempt_id
          WHERE a.request_id<>b.request_id
        UNION
        SELECT b.request_id,a.request_id FROM acquisition_unsent_replacements u
          JOIN acquisition_attempts a ON a.id=u.attempt_id
          JOIN acquisition_attempts b ON b.id=u.replacement_attempt_id
          WHERE a.request_id<>b.request_id
      ),
      kept(id) AS (
        SELECT a.request_id FROM acquisition_starts s
          JOIN acquisition_attempts a ON a.id=s.attempt_id
          JOIN requests r ON r.id=a.request_id WHERE r.watch_closed=1
        UNION
        SELECT source.id FROM links l JOIN requests source ON source.id=l.source_id
          JOIN requests target ON target.id=l.target_id
          WHERE source.watch_closed=1 AND source.requester_id<>target.requester_id
        UNION
        SELECT target.id FROM kept k JOIN links l ON l.source_id=k.id
          JOIN requests source ON source.id=l.source_id
          JOIN requests target ON target.id=l.target_id
          WHERE target.watch_closed=1 AND source.requester_id=target.requester_id
      )
      SELECT id FROM kept`).all().map(row => row.id));
    releaseDeletedAccountReservations(db, hasTable, unsent
      .filter(attempt => (attempt.has_user_floor && retained.has(attempt.request_id)) ||
        // Older deletion retained requests with a reservation. Intact,
        // chronological target links still prove that reservation after a
        // later account allocation creates a user-ID floor.
        attempt.linked_reservation)
      .map(attempt => attempt.id));
  });
}
