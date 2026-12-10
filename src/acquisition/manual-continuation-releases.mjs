import { createHash } from 'node:crypto';
import { hasExternalAttemptHistory } from './account-deletion-releases.mjs';
import { canonicalReleaseGuid, durableSelection } from './durable-release-candidate.mjs';
import { requestOwnerActive } from './request-owner.mjs';
import { hasAdvancedBonusClaims } from './bonus-pack-ledger.mjs';
import { hasReservationPackBinding, isProvablyUnsentReservation } from './unsent-reservation.mjs';

const validHash = hash => typeof hash === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash);

export function initializeManualContinuationReleases(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_manual_continuation_releases (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_releases(attempt_id) ON DELETE CASCADE,
    choice_attempt_id INTEGER REFERENCES acquisition_attempts(id),
    superseded_by_revision INTEGER
  ) STRICT`);
  if (!db.prepare('PRAGMA table_info(acquisition_manual_continuation_releases)').all()
    .some(column => column.name === 'superseded_by_revision')) {
    db.exec('ALTER TABLE acquisition_manual_continuation_releases ADD COLUMN superseded_by_revision INTEGER');
  }
}

// The saved replacement is already validated under the caller's write lock.
// Drop an earlier exact reservation only when none of its intact claims is
// wanted by the new Manual choice and no downloader work could have begun.
export function releaseSupersededManualReservations(db, requestId, control, nowMs) {
  if (control.mode !== 'manual' || control.phase !== 'chosen' ||
      !Number.isSafeInteger(control.choiceRevision) || control.choiceRevision < 1 ||
      control.choiceRevision > control.revision || !control.selection?.preview?.episodeIds.length ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_manual_continuation_releases'").get() ||
      !requestOwnerActive(db, requestId)) return;
  const selected = new Set(control.selection.preview.episodeIds);
  const attempted = db.prepare(`SELECT a.*,c.selection_json FROM acquisition_attempts a
    JOIN requests r ON r.id=a.request_id AND r.anidb_id=a.anidb_id AND r.created_ms<=a.created_ms
    JOIN acquisition_release_choices c ON c.attempt_id=a.id
    WHERE a.request_id=? AND a.status='reserved' AND a.torrent_hash IS NULL AND c.revision>0 AND c.revision<?
      AND EXISTS (SELECT 1 FROM acquisition_target_claims t WHERE t.attempt_id=a.id AND t.active=1)
      AND NOT EXISTS (SELECT 1 FROM acquisition_unsent_replacements u WHERE u.replacement_attempt_id=a.id)`)
    .all(requestId, control.choiceRevision);
  if (!attempted.length) return;
  const claims = db.prepare(`SELECT c.episode_id,c.active,EXISTS (
    SELECT 1 FROM request_targets rt JOIN targets t ON t.id=rt.target_id
    WHERE rt.request_id=? AND t.anidb_id=? AND t.anidb_id=c.anidb_id AND t.episode_id=c.episode_id
  ) AS requested FROM acquisition_target_claims c WHERE c.attempt_id=?`);
  const release = db.prepare('INSERT INTO acquisition_releases(attempt_id,released_ms) VALUES (?,?)');
  const receipt = db.prepare(`INSERT INTO acquisition_manual_continuation_releases
    (attempt_id,superseded_by_revision) VALUES (?,?)`);
  const deactivate = db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1');
  const deactivateBonuses = db.prepare(`UPDATE acquisition_bonus_files
    SET active=0,status='skipped',reason='parent_deactivated',checked_ms=?,next_check_ms=?
    WHERE attempt_id=? AND active=1`);
  for (const attempt of attempted) {
    let previous;
    try { previous = durableSelection(JSON.parse(attempt.selection_json)); }
    catch { continue; }
    if (!validHash(attempt.expected_hash) || previous?.preview?.torrentHash !== attempt.expected_hash ||
        previous.candidate?.indexerId !== attempt.indexer_id || !Array.isArray(previous.preview.episodeIds)) continue;
    const oldSelection = new Set(previous.preview.episodeIds);
    if (!claims.all(requestId, attempt.anidb_id, attempt.id).every(claim =>
      claim.active && claim.requested && oldSelection.has(claim.episode_id) && !selected.has(claim.episode_id)) ||
        hasReservationPackBinding(db, attempt.id) || !isProvablyUnsentReservation(db, attempt, nowMs)) continue;
    release.run(attempt.id, nowMs);
    receipt.run(attempt.id, control.choiceRevision);
    deactivate.run(attempt.id);
    deactivateBonuses.run(nowMs, nowMs, attempt.id);
  }
}

function findUnsentManualRemainders(db, requestId, control, nowMs, hasTable) {
  const selection = control.selection;
  const selectedHash = selection?.preview?.torrentHash;
  const { indexerId, guid, selectionPolicy } = selection?.candidate ?? {};
  if (control.mode !== 'manual' || control.phase !== 'consumed' ||
      !validHash(selectedHash) || typeof guid !== 'string' || !guid ||
      !Number.isSafeInteger(indexerId) || indexerId < 1 || !Number.isSafeInteger(control.revision) ||
      !Array.isArray(selection.preview.episodeIds) || !selection.preview.episodeIds.length ||
      !requestOwnerActive(db, requestId)) return [];

  const request = db.prepare('SELECT anidb_id,created_ms FROM requests WHERE id=?').get(requestId);
  const selectionJson = JSON.stringify(selection);
  const originals = db.prepare(`SELECT a.id,a.created_ms,c.selection_json
    FROM acquisition_release_choices c JOIN acquisition_attempts a ON a.id=c.attempt_id
    WHERE a.request_id=? AND a.anidb_id=? AND a.indexer_id=? AND a.expected_hash=? AND a.torrent_hash=?
      AND a.status='torrent_observed' AND c.revision>=? AND c.revision<?`)
    .all(requestId, request.anidb_id, indexerId, selectedHash, selectedHash,
      control.choiceRevision ?? 1, control.revision).filter(row => {
      try { return JSON.stringify(durableSelection(JSON.parse(row.selection_json))) === selectionJson; }
      catch { return false; }
    });
  if (originals.length > 1) return [];
  const original = originals[0];
  const selectedEpisodes = new Set(selection.preview.episodeIds);
  if (!original) {
    const hasManualReceipt = control.choiceRevision === undefined ? selectionPolicy?.allowUhd === true :
      Number.isSafeInteger(control.choiceRevision) && control.choiceRevision > 0 && control.choiceRevision < control.revision;
    if (!hasManualReceipt || selectedEpisodes.size !== selection.preview.episodeIds.length ||
        selection.preview.episodeIds.some(id => !Number.isSafeInteger(id) || id < 1)) return [];
    const selectedIds = JSON.stringify(selection.preview.episodeIds);
    const savedScope = db.prepare(`SELECT COUNT(*) AS count FROM request_targets rt JOIN targets t ON t.id=rt.target_id
      WHERE rt.request_id=? AND t.anidb_id=? AND t.episode_id IN (SELECT value FROM json_each(?))`)
      .get(requestId, request.anidb_id, selectedIds);
    if (savedScope.count !== selectedEpisodes.size) return [];
    // A public copy can satisfy a saved choice before a torrent was reserved.
    // A matching historical attempt still needs its own exact receipt.
    const digest = createHash('sha256').update(canonicalReleaseGuid(guid, indexerId)).digest('hex');
    const matchesLegacyDigest = hasTable('acquisition_candidate_aliases') ? `OR EXISTS (
      SELECT 1 FROM acquisition_candidate_aliases alias WHERE alias.indexer_id=a.indexer_id
        AND alias.canonical_digest=?4 AND alias.legacy_digest=a.candidate_digest)` : '';
    const possibleOriginal = db.prepare(`SELECT 1 FROM acquisition_attempts a
      WHERE a.request_id=?1 AND (a.expected_hash=?2 OR a.torrent_hash=?2 OR
        (a.indexer_id=?3 AND (a.candidate_digest=?4 ${matchesLegacyDigest})) OR EXISTS (
          SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id
            AND c.anidb_id=a.anidb_id AND c.episode_id IN (SELECT value FROM json_each(?5)))) LIMIT 1`)
      .get(requestId, selectedHash, indexerId, digest, selectedIds);
    if (possibleOriginal) return [];
    // Saving Manual required all active reserved claims to be absent, and its
    // reservation gate admitted only the selected episodes until consumption.
  }
  const later = db.prepare(`SELECT a.id,a.expected_hash FROM acquisition_attempts a
    WHERE a.request_id=? AND a.anidb_id=? AND a.id>? AND a.created_ms>=? AND a.updated_ms<=?
      AND a.status='reserved' AND a.torrent_hash IS NULL AND (a.expected_hash IS NULL OR a.expected_hash<>?)
      AND NOT EXISTS (SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM acquisition_release_choices c WHERE c.attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM acquisition_unsent_replacements r WHERE r.replacement_attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM request_group_extras e WHERE e.pack_attempt_id=a.id)`)
    .all(requestId, request.anidb_id, original?.id ?? 0, original?.created_ms ?? request.created_ms, nowMs, selectedHash);
  const claimScope = db.prepare(`SELECT c.episode_id,c.active,EXISTS (
    SELECT 1 FROM request_targets rt JOIN targets t ON t.id=rt.target_id
    WHERE rt.request_id=? AND t.anidb_id=? AND t.anidb_id=c.anidb_id AND t.episode_id=c.episode_id
  ) AS requested FROM acquisition_target_claims c WHERE c.attempt_id=?`);
  return later.filter(attempt => {
    const claims = claimScope.all(requestId, request.anidb_id, attempt.id);
    return (attempt.expected_hash === null || validHash(attempt.expected_hash)) &&
      claims.some(claim => claim.active) &&
      claims.every(claim => claim.requested && !selectedEpisodes.has(claim.episode_id)) &&
      !hasAdvancedBonusClaims(db, attempt.id, nowMs) && !hasExternalAttemptHistory(db, hasTable, attempt.id);
  }).map(attempt => ({ attemptId: attempt.id, choiceAttemptId: original?.id ?? null }));
}

// Called in the acquisition startup write transaction. Release only an old
// follow-on whose scope lies outside the exact retained Manual receipt.
export function repairUnsentManualRemainders(db, readReleaseControl, nowMs, deactivateBonuses) {
  if (!db.prepare('PRAGMA table_info(requests)').all().some(column => column.name === 'release_control')) return;
  const requestIds = db.prepare(`SELECT DISTINCT r.id FROM requests r JOIN acquisition_attempts a ON a.request_id=r.id
    WHERE r.cancelled_ms IS NULL AND a.status='reserved' AND a.torrent_hash IS NULL
      AND CASE WHEN json_valid(r.release_control) THEN json_extract(r.release_control,'$.phase') IN ('chosen','consumed')
        AND json_type(r.release_control,'$.selection')='object' ELSE 0 END
      AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
      AND NOT EXISTS (SELECT 1 FROM acquisition_releases l WHERE l.attempt_id=a.id)`).all();
  if (!requestIds.length) return;
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const hasTable = name => tables.has(name);
  const release = db.prepare('INSERT INTO acquisition_releases(attempt_id,released_ms) VALUES (?,?)');
  const deactivate = db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1');
  const receipt = db.prepare(`INSERT INTO acquisition_manual_continuation_releases
    (attempt_id,choice_attempt_id) VALUES (?,?)`);
  for (const { id } of requestIds) {
    const control = readReleaseControl(db, id, nowMs);
    if (control.phase === 'chosen') {
      releaseSupersededManualReservations(db, id, control, nowMs);
      continue;
    }
    for (const { attemptId, choiceAttemptId } of findUnsentManualRemainders(db, id, control, nowMs, hasTable)) {
      release.run(attemptId, nowMs);
      deactivate.run(attemptId);
      deactivateBonuses(attemptId, nowMs);
      receipt.run(attemptId, choiceAttemptId);
    }
  }
}
