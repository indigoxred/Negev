import { hasExternalAttemptHistory } from './account-deletion-releases.mjs';
import { durableSelection } from './durable-release-candidate.mjs';
import { requestOwnerActive } from './request-owner.mjs';

const validHash = hash => typeof hash === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash);

export function initializeManualContinuationReleases(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_manual_continuation_releases (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_releases(attempt_id) ON DELETE CASCADE,
    choice_attempt_id INTEGER NOT NULL CHECK(choice_attempt_id>0)
  ) STRICT`);
}

function findUnsentManualRemainders(db, requestId, control, nowMs, hasTable) {
  const selection = control.selection;
  const selectedHash = selection?.preview?.torrentHash;
  const indexerId = selection?.candidate?.indexerId;
  if (control.mode !== 'manual' || control.phase !== 'consumed' ||
      !validHash(selectedHash) || !Number.isSafeInteger(indexerId) || !Number.isSafeInteger(control.revision) ||
      !Array.isArray(selection.preview.episodeIds) || !selection.preview.episodeIds.length ||
      !requestOwnerActive(db, requestId)) return [];

  const selectionJson = JSON.stringify(selection);
  const originals = db.prepare(`SELECT a.id,a.anidb_id,a.created_ms,c.selection_json
    FROM acquisition_release_choices c JOIN acquisition_attempts a ON a.id=c.attempt_id
    JOIN requests r ON r.id=a.request_id AND r.anidb_id=a.anidb_id
    WHERE a.request_id=? AND a.indexer_id=? AND a.expected_hash=? AND a.torrent_hash=?
      AND a.status='torrent_observed' AND c.revision>=? AND c.revision<?`)
    .all(requestId, indexerId, selectedHash, selectedHash,
      control.choiceRevision ?? 1, control.revision).filter(row => {
      try { return JSON.stringify(durableSelection(JSON.parse(row.selection_json))) === selectionJson; }
      catch { return false; }
    });
  if (originals.length !== 1) return [];
  const original = originals[0];
  const selectedEpisodes = new Set(selection.preview.episodeIds);
  const later = db.prepare(`SELECT a.id,a.expected_hash FROM acquisition_attempts a
    WHERE a.request_id=? AND a.anidb_id=? AND a.id>? AND a.created_ms>=? AND a.updated_ms<=?
      AND a.status='reserved' AND a.torrent_hash IS NULL AND (a.expected_hash IS NULL OR a.expected_hash<>?)
      AND NOT EXISTS (SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM acquisition_release_choices c WHERE c.attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM acquisition_unsent_replacements r WHERE r.replacement_attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM request_group_extras e WHERE e.pack_attempt_id=a.id)`)
    .all(requestId, original.anidb_id, original.id, original.created_ms, nowMs, selectedHash);
  const claimScope = db.prepare(`SELECT c.episode_id,c.active,EXISTS (
    SELECT 1 FROM request_targets rt JOIN targets t ON t.id=rt.target_id
    WHERE rt.request_id=? AND t.anidb_id=? AND t.anidb_id=c.anidb_id AND t.episode_id=c.episode_id
  ) AS requested FROM acquisition_target_claims c WHERE c.attempt_id=?`);
  const bonus = db.prepare('SELECT 1 FROM acquisition_bonus_files WHERE attempt_id=? LIMIT 1');
  return later.filter(attempt => {
    const claims = claimScope.all(requestId, original.anidb_id, attempt.id);
    return (attempt.expected_hash === null || validHash(attempt.expected_hash)) &&
      claims.some(claim => claim.active) &&
      claims.every(claim => claim.requested && !selectedEpisodes.has(claim.episode_id)) &&
      !bonus.get(attempt.id) && !hasExternalAttemptHistory(db, hasTable, attempt.id);
  }).map(attempt => ({ attemptId: attempt.id, choiceAttemptId: original.id }));
}

// Called in the acquisition startup write transaction. Release only an old
// follow-on whose scope lies outside the exact retained Manual receipt.
export function repairUnsentManualRemainders(db, readReleaseControl, nowMs) {
  if (!db.prepare('PRAGMA table_info(requests)').all().some(column => column.name === 'release_control')) return;
  const requestIds = db.prepare(`SELECT DISTINCT r.id FROM requests r JOIN acquisition_attempts a ON a.request_id=r.id
    WHERE r.cancelled_ms IS NULL AND a.status='reserved' AND a.torrent_hash IS NULL
      AND CASE WHEN json_valid(r.release_control) THEN json_extract(r.release_control,'$.phase')='consumed'
        AND json_type(r.release_control,'$.selection')='object' ELSE 0 END
      AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
      AND NOT EXISTS (SELECT 1 FROM acquisition_releases l WHERE l.attempt_id=a.id)`).all();
  if (!requestIds.length) return;
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const hasTable = name => tables.has(name);
  const release = db.prepare('INSERT INTO acquisition_releases(attempt_id,released_ms) VALUES (?,?)');
  const deactivate = db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1');
  const receipt = db.prepare('INSERT INTO acquisition_manual_continuation_releases VALUES (?,?)');
  for (const { id } of requestIds) {
    const control = readReleaseControl(db, id, nowMs);
    for (const { attemptId, choiceAttemptId } of findUnsentManualRemainders(db, id, control, nowMs, hasTable)) {
      release.run(attemptId, nowMs);
      deactivate.run(attemptId);
      receipt.run(attemptId, choiceAttemptId);
    }
  }
}
