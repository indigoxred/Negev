import {hasBlockedReleaseGroup} from './blocked-release-group.mjs';
import {stallLedger} from './stall-ledger.mjs';
import { exclusiveSubtitleNames } from './exclusive-subtitle-names.mjs';
import { selectMissingFiles } from './select-missing-files.mjs';
import { pendingRecognitionSql } from './recognition-release-sql.mjs';
import { canonicalReleaseGuid } from './durable-release-candidate.mjs';
import {matchesSubscription,validPreferredGroup} from './preferred-release.mjs';
import {releaseFacts,matchesReleaseFilters} from '../web/public/release-choice-fields.mjs';
import { MAX_ACQUISITION_VIDEOS, MAX_ACQUISITION_TARGETS } from './torrent-file-limits.mjs';
import { createBonusPackLedger } from './bonus-pack-ledger.mjs';
import { createTorrentSelectionLedger } from './torrent-selection-ledger.mjs';
import { createHash } from 'node:crypto';
import { releaseReservationGate, readReleaseControl, sameReleaseFiles, futureOnlyDispatchHold } from './release-control.mjs';
import { DatabaseSync } from 'node:sqlite';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { MAX_RELEASE_GUID_LENGTH } from './release-candidate-limits.mjs';
import { allocateDurableId } from '../runtime/durable-id.mjs';
import { requestAccessHold } from './request-owner.mjs';
import { orphanedPrestartAttemptsSql, ORPHANED_PRESTART_REASON,
  ORPHANED_PRESTART_REVIEW } from './orphaned-prestart-attempts.mjs';
import { initializeAccountDeletionReleases,
  repairDeletedAccountReservations } from './account-deletion-releases.mjs';
import { initializeManualContinuationReleases, repairUnsentManualRemainders } from './manual-continuation-releases.mjs';
import { awaitsCompatibleSeasonTransfer, fallbackRequestGroupPack, getBoundRequestGroupPack, getRequestGroupPack, getSharedExtraPack, hasSharedPackBinding, installRequestGroupSchema,
  getSelectedExtraTargets, isSelectedPackAnchor, releaseExpiredRequestGroupPacks,
  readPackOwnedEpisodeIds, reopenBoundRequestGroupPack, selectedExtraReadySql } from '../requests/request-group-ledger.mjs';
import { hasReservationPackBinding, initializeUnsentRequestCancellation,
  isProvablyUnsentReservation } from './unsent-reservation.mjs';
import { validRegisteredEd2k } from './registered-single-release.mjs';

const held = (reason) => ({ state: 'held', reason });
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validHash = (value) => typeof value === 'string' &&
  /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value);
const readPlanFile = row => {
  const targets = JSON.parse(row.episode_key);
  if (!Array.isArray(targets) && !validRegisteredEd2k(targets?.registeredEd2k)) {
    throw new TypeError('Invalid registered file plan');
  }
  return { name: row.file_name, size: row.file_size,
    ...(Array.isArray(targets) ? { episodeIds: targets } :
      { episodeIds: targets.episodeIds, registeredEd2k: targets.registeredEd2k }) };
};

function canonicalFilePlan(plannedFiles) {
  if (!Array.isArray(plannedFiles) || plannedFiles.length < 1 || plannedFiles.length > MAX_ACQUISITION_VIDEOS) {
    throw new TypeError('Invalid acquisition file plan');
  }
  const names = new Set();
  const targets = new Set();
  const registered = plannedFiles.some(file => file?.registeredEd2k !== undefined);
  const files = plannedFiles.map((file) => {
    if (typeof file?.name !== 'string' || file.name.length > 1000 ||
        torrentFileKind(file.name) !== 'video' ||
        !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 1024 ** 4 ||
        !Array.isArray(file.episodeIds) || file.episodeIds.length < 1 ||
        file.episodeIds.length > MAX_ACQUISITION_TARGETS || file.episodeIds.some((id) => !validId(id)) ||
        (registered && (
          file.episodeIds.length !== 1 || !validRegisteredEd2k(file.registeredEd2k)))) {
      throw new TypeError('Invalid acquisition file plan');
    }
    const nameKey = file.name.toLowerCase();
    if (names.has(nameKey)) throw new TypeError('Duplicate acquisition filename');
    names.add(nameKey);
    for (const id of file.episodeIds) {
      if (targets.has(id)) throw new TypeError('Duplicate acquisition target');
      targets.add(id);
    }
    return { name: file.name, size: file.size,
      episodeIds: [...file.episodeIds].sort((a, b) => a - b),
      ...(file.registeredEd2k ? { registeredEd2k: file.registeredEd2k } : {}) };
  });
  files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { files, targetIds: [...targets].sort((a, b) => a - b) };
}

// Durable intent only. A future dispatcher must write dispatch_unknown before
// any external call and reconcile an uncertain response without re-sending.
import {operations} from './operations.mjs';
export function openAcquisitionLedger(dbPath, {nativeRecovery} = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('A durable request database path is required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='requests'").get()) {
      throw new TypeError('Request ledger must be initialized first');
    }
    installRequestGroupSchema(db);
    // Created here as well as in the request queue so standalone downstream
    // queues can test a saved cutover hold before their first claim.
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_request_suspensions (
      request_id INTEGER PRIMARY KEY REFERENCES requests(id),
      reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 80),
      recorded_ms INTEGER NOT NULL CHECK(recorded_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_attempts (
      id INTEGER PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES requests(id),
      anidb_id INTEGER NOT NULL CHECK(anidb_id > 0),
      indexer_id INTEGER NOT NULL CHECK(indexer_id > 0),
      candidate_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('reserved','dispatch_unknown','torrent_observed')),
      evidence_policy TEXT NOT NULL DEFAULT 'strict' CHECK(evidence_policy IN ('strict','first_time_permissive')),
      expected_hash TEXT,
      torrent_hash TEXT,
      created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms >= created_ms),
      UNIQUE(indexer_id,candidate_digest)
    ) STRICT`);
    db.exec('CREATE INDEX IF NOT EXISTS acquisition_attempts_by_request ON acquisition_attempts(request_id)');
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_release_labels (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
      release_label TEXT NOT NULL
    ) STRICT`);
    // A different requested episode supplied the search term. Require
    // corroboration again at first Start even across a process restart.
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_filename_requirements (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE
    ) STRICT`);
    // A prior diagnostic ledger may lack the hash column. Such attempts stay
    // held; they are never upgraded into a second send.
    if (!db.prepare('PRAGMA table_info(acquisition_attempts)').all()
      .some((column) => column.name === 'expected_hash')) {
      db.exec('ALTER TABLE acquisition_attempts ADD COLUMN expected_hash TEXT');
    }
    if (!db.prepare('PRAGMA table_info(acquisition_attempts)').all()
      .some((column) => column.name === 'evidence_policy')) {
      db.exec("ALTER TABLE acquisition_attempts ADD COLUMN evidence_policy TEXT NOT NULL DEFAULT 'strict' CHECK(evidence_policy IN ('strict','first_time_permissive'))");
    }
    // A torrent retired as the wrong installment can later be requested for
    // its correct AniDB title. Keep the historical hash, and enforce active
    // exclusivity in the immediate reservation transaction below.
    const hashIndex = db.prepare('PRAGMA index_list(acquisition_attempts)').all()
      .find((index) => index.name === 'acquisition_expected_hash');
    if (hashIndex?.unique === 1) db.exec('DROP INDEX acquisition_expected_hash');
    db.exec(`CREATE INDEX IF NOT EXISTS acquisition_expected_hash
      ON acquisition_attempts(expected_hash) WHERE expected_hash IS NOT NULL`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_release_choices (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      revision INTEGER NOT NULL CHECK(revision>=0),
      selection_json TEXT NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_unsent_replacements (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      replacement_attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
      prepared_hash TEXT NOT NULL,
      recorded_ms INTEGER NOT NULL CHECK(recorded_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_unlisted_pack_releases (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      recorded_ms INTEGER NOT NULL CHECK(recorded_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_unlisted_releases (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_releases(attempt_id) ON DELETE CASCADE
    ) STRICT`);
    initializeUnsentRequestCancellation(db);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_dispatch_refusals (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      anidb_id INTEGER NOT NULL,indexer_id INTEGER NOT NULL,
      candidate_base TEXT NOT NULL,torrent_hash TEXT NOT NULL,
      refused_ms INTEGER NOT NULL CHECK(refused_ms>=0),
      http_status INTEGER NOT NULL CHECK(http_status=403)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dispatch_refusal_candidate
      ON acquisition_dispatch_refusals(indexer_id,anidb_id,candidate_base,attempt_id DESC)`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_target_claims (
      attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
      anidb_id INTEGER NOT NULL CHECK(anidb_id > 0),
      episode_id INTEGER NOT NULL CHECK(episode_id > 0),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      PRIMARY KEY(attempt_id,episode_id)
    ) STRICT`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS active_acquisition_target
      ON acquisition_target_claims(anidb_id,episode_id) WHERE active=1`);
    db.exec(`CREATE TABLE IF NOT EXISTS recognition_recoveries (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      file_id INTEGER NOT NULL CHECK(file_id>0),
      status TEXT NOT NULL CHECK(status IN
        ('observed','preserve_unknown','preserved','released')),
      first_seen_ms INTEGER NOT NULL CHECK(first_seen_ms>=0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms>=first_seen_ms)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_file_plans (
      attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
      file_name TEXT NOT NULL,
      file_size INTEGER NOT NULL CHECK(file_size > 0),
      episode_key TEXT NOT NULL,
      PRIMARY KEY(attempt_id,file_name)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_releases (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      released_ms INTEGER NOT NULL CHECK(released_ms >= 0)
    ) STRICT`);
    initializeAccountDeletionReleases(db);
    initializeManualContinuationReleases(db);
    db.exec(`CREATE TABLE IF NOT EXISTS native_deliveries (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL, save_path TEXT NOT NULL, download_path TEXT NOT NULL,
      CHECK(save_path<>download_path)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS native_completions (
      attempt_id INTEGER PRIMARY KEY REFERENCES native_deliveries(attempt_id),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS native_search_misses (
      file_id INTEGER PRIMARY KEY, location_id INTEGER NOT NULL,
      attempt_id INTEGER NOT NULL REFERENCES native_deliveries(attempt_id) ON DELETE CASCADE,
      file_name TEXT NOT NULL, observed_ms INTEGER NOT NULL, completed_ms INTEGER NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_starts (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('start_unknown','started_observed')),
      created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms >= created_ms)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(acquisition_starts)').all().some(c=>c.name==='send_token')) {
      db.exec('ALTER TABLE acquisition_starts ADD COLUMN send_token TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_start_rejections (
      send_token TEXT PRIMARY KEY,
      attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      rejected_ms INTEGER NOT NULL CHECK(rejected_ms>=0),
      http_status INTEGER NOT NULL CHECK(http_status=403)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_rejections (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason = 'file_wrong_identity'),
      rejected_ms INTEGER NOT NULL CHECK(rejected_ms >= 0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_retirements (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'file_wrong_identity'
        CHECK(reason IN ('file_wrong_identity','stalled_download','media_tracks_unsuitable','policy_reset')),
      retired_ms INTEGER NOT NULL CHECK(retired_ms >= 0)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(acquisition_retirements)').all()
      .some((column) => column.name === 'reason')) {
      db.exec("ALTER TABLE acquisition_retirements ADD COLUMN reason TEXT NOT NULL DEFAULT 'file_wrong_identity' CHECK(reason IN ('file_wrong_identity','stalled_download'))");
    }
    if (!db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='acquisition_retirements'")
      .get().sql.includes('policy_reset')) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE acquisition_retirements_new (
          attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
          torrent_hash TEXT NOT NULL,
          reason TEXT NOT NULL DEFAULT 'file_wrong_identity'
            CHECK(reason IN ('file_wrong_identity','stalled_download','media_tracks_unsuitable','policy_reset')),
          retired_ms INTEGER NOT NULL CHECK(retired_ms >= 0)
        ) STRICT;
        INSERT INTO acquisition_retirements_new
          SELECT attempt_id,torrent_hash,reason,retired_ms FROM acquisition_retirements;
        DROP TABLE acquisition_retirements;
        ALTER TABLE acquisition_retirements_new RENAME TO acquisition_retirements;
        COMMIT;`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_prestart_mismatch_retirements (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      retired_ms INTEGER NOT NULL CHECK(retired_ms >= 0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_stall_retirement_intents (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('requested','delete_unknown')),
      created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms >= created_ms),
      owner_unavailable INTEGER NOT NULL DEFAULT 0 CHECK(owner_unavailable IN (0,1))
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(acquisition_stall_retirement_intents)').all()
      .some(column => column.name === 'owner_unavailable')) {
      db.exec(`ALTER TABLE acquisition_stall_retirement_intents ADD COLUMN
        owner_unavailable INTEGER NOT NULL DEFAULT 0 CHECK(owner_unavailable IN (0,1))`);
    }
    if (!db.prepare('PRAGMA table_info(acquisition_stall_retirement_intents)').all()
      .some(column => column.name === 'satisfied_checked_ms')) {
      db.exec(`ALTER TABLE acquisition_stall_retirement_intents ADD COLUMN
        satisfied_checked_ms INTEGER CHECK(satisfied_checked_ms>=0)`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_media_retirement_intents (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN
        ('japanese_audio_missing','english_full_subtitles_missing',
         'outside_quality_profile','audio_language_unverified',
         'resolution_unavailable','media_tracks_unverified')),
      status TEXT NOT NULL CHECK(status IN ('requested','delete_unknown')),
      created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms >= created_ms)
    ) STRICT`);
  } catch (error) { db.close(); throw error; }

  let bonuses, selections;
  try {
    bonuses = createBonusPackLedger(db);
    selections = createTorrentSelectionLedger(db, transact, {
      recordBonusPlanInTransaction: bonuses.recordBonusPlanInTransaction,
    });
    repairDeletedAccountReservations(db, transact);
    transact(() => repairUnsentManualRemainders(db, readReleaseControl, Date.now(), bonuses.deactivateBonuses));
  } catch(error) { db.close();throw error; }
  const requestRow = db.prepare('SELECT id,anidb_id,status FROM requests WHERE id=? AND cancelled_ms IS NULL');
  const selectedExtraReady = db.prepare(`SELECT 1 FROM requests r WHERE r.id=?
    AND ${selectedExtraReadySql(db, 'r')}`);
  const attemptForRequest = db.prepare(`SELECT 1 AS present
    FROM acquisition_attempts attempt
    LEFT JOIN acquisition_releases released ON released.attempt_id=attempt.id
    LEFT JOIN acquisition_retirements retired ON retired.attempt_id=attempt.id
    WHERE attempt.request_id=? AND released.attempt_id IS NULL AND
      retired.attempt_id IS NULL AND ${pendingRecognitionSql(db, 'attempt')} LIMIT 1`);
  const requestedEpisode = db.prepare(`SELECT 1 AS present FROM request_targets rt
    JOIN targets t ON t.id=rt.target_id
    WHERE rt.request_id=? AND t.anidb_id=? AND t.episode_id=? LIMIT 1`);
  const candidateRow = db.prepare('SELECT id,request_id,anidb_id,status,evidence_policy,expected_hash,torrent_hash,updated_ms FROM acquisition_attempts WHERE indexer_id=? AND candidate_digest=?');
  const nativeDone = db.prepare('SELECT 1 FROM native_completions WHERE attempt_id=?');
  const busyTarget = db.prepare(`WITH target(aid,eid) AS (VALUES (?,?))
    SELECT c.attempt_id FROM acquisition_target_claims c,target WHERE c.anidb_id=target.aid AND c.episode_id=target.eid AND c.active=1
    UNION ALL SELECT b.attempt_id FROM acquisition_bonus_files b,target WHERE b.anidb_id=target.aid AND b.episode_id=target.eid AND b.active=1 LIMIT 1`);
  const historicalTarget = db.prepare(`SELECT claim.attempt_id
    FROM acquisition_target_claims claim
    LEFT JOIN acquisition_releases released ON released.attempt_id=claim.attempt_id
    LEFT JOIN acquisition_retirements retired ON retired.attempt_id=claim.attempt_id
    LEFT JOIN recognition_recoveries recovery ON recovery.attempt_id=claim.attempt_id
    WHERE claim.anidb_id=? AND claim.episode_id=?
      AND released.attempt_id IS NULL AND retired.attempt_id IS NULL
      AND (recovery.attempt_id IS NULL OR recovery.status<>'released')`);
  const anyTargetHistory = db.prepare(`WITH target(aid,eid) AS (VALUES (?,?))
    SELECT 1 FROM acquisition_target_claims c,target WHERE c.anidb_id=target.aid AND c.episode_id=target.eid
    UNION ALL SELECT 1 FROM acquisition_bonus_files b,target WHERE b.anidb_id=target.aid AND b.episode_id=target.eid LIMIT 1`);
  const replacementAlreadyUsed = db.prepare(`SELECT 1
    FROM recognition_recoveries recovery
    JOIN acquisition_target_claims original ON
      original.attempt_id=recovery.attempt_id
    JOIN acquisition_target_claims later ON
      later.anidb_id=original.anidb_id AND
      later.episode_id=original.episode_id AND
      later.attempt_id<>original.attempt_id
    JOIN acquisition_attempts attempt ON attempt.id=later.attempt_id
    WHERE recovery.status='released' AND attempt.request_id=? AND
      original.anidb_id=? AND original.episode_id=? AND NOT EXISTS
        (SELECT 1 FROM acquisition_dispatch_refusals d WHERE d.attempt_id=attempt.id) LIMIT 1`);
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_retained_packs (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    base_digest TEXT NOT NULL,
    observed_present_ms INTEGER NOT NULL,
    evidence_json TEXT NOT NULL,
    phase TEXT NOT NULL DEFAULT 'attached' CHECK(phase IN ('attached','parking','parked'))
  ) STRICT`);
  const busyHash = db.prepare(`SELECT a.id FROM acquisition_attempts a
    LEFT JOIN acquisition_retirements r ON r.attempt_id=a.id
    WHERE a.expected_hash=? AND a.id<>? AND NOT (
      a.status='reserved' AND a.torrent_hash IS NULL AND EXISTS (
        SELECT 1 FROM acquisition_releases released WHERE released.attempt_id=a.id AND (
          EXISTS (SELECT 1 FROM acquisition_unsent_replacements u WHERE u.attempt_id=a.id) OR
          EXISTS (SELECT 1 FROM acquisition_account_deletion_releases d WHERE d.attempt_id=a.id) OR
          EXISTS (SELECT 1 FROM acquisition_manual_continuation_releases m WHERE m.attempt_id=a.id) OR
          EXISTS (SELECT 1 FROM acquisition_unlisted_releases u WHERE u.attempt_id=a.id) OR
          EXISTS (SELECT 1 FROM acquisition_request_cancellation_releases c WHERE c.attempt_id=a.id) OR
          EXISTS (SELECT 1 FROM acquisition_unlisted_pack_releases p
            WHERE p.attempt_id=a.id AND p.recorded_ms=released.released_ms)))) AND NOT EXISTS
      (SELECT 1 FROM acquisition_dispatch_refusals d JOIN acquisition_releases released
        ON released.attempt_id=d.attempt_id WHERE d.attempt_id=a.id) AND
      (r.reason IS NULL OR r.reason NOT IN ('file_wrong_identity','policy_reset')
        OR (r.reason='file_wrong_identity' AND a.anidb_id=?))
    AND NOT EXISTS (SELECT 1 FROM acquisition_retained_packs p JOIN acquisition_releases l
      ON l.attempt_id=p.attempt_id WHERE p.attempt_id=a.id AND p.phase='parked'
      AND NOT EXISTS(SELECT 1 FROM acquisition_starts started WHERE started.attempt_id=a.id))
    AND a.id NOT IN (SELECT value FROM json_each(?))
    LIMIT 1`);
  // Preferences can change while a transfer is in flight. Bind exceptions
  // to the selected attempt instead of reading the watch at publication.
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_track_policy(
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    audio TEXT NOT NULL CHECK(audio IN ('japanese','dual','english')),
    uhd INTEGER NOT NULL CHECK(uhd IN (0,1))) STRICT`);
  const insertAttempt = db.prepare(`INSERT INTO acquisition_attempts
    (id,request_id,anidb_id,indexer_id,candidate_digest,status,evidence_policy,created_ms,updated_ms)
    VALUES (?,?,?,?,?,'reserved',?,?,?)`);
  const claimTarget = db.prepare('INSERT INTO acquisition_target_claims(attempt_id,anidb_id,episode_id) VALUES (?,?,?)');
  // Why a never-started attempt may be retired before its start: a recorded
  // wrong-installment check, or an admin release of that exact parked check.
  const hasTable = (name) => Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const orphanRelease = (attemptId) => hasTable('operator_review_actions') &&
    db.prepare(`SELECT 1 FROM operator_review_actions
      WHERE attempt_id=? AND stage=? AND action='release' AND reason=? LIMIT 1`)
      .get(attemptId, ORPHANED_PRESTART_REVIEW, ORPHANED_PRESTART_REASON);
  const stillOrphaned = (attemptId) => db.prepare(
    `SELECT 1 FROM (${orphanedPrestartAttemptsSql(db)}) a WHERE a.id=?`).get(attemptId);
  const prestartRetirementBasis = (attemptId) => {
    if (stillOrphaned(attemptId)) return orphanRelease(attemptId) ? 'owner_unavailable' : null;
    if (!hasTable('start_checks')) return null;
    if (db.prepare(`SELECT 1 FROM start_checks WHERE attempt_id=? AND
      state='held' AND reason='related_installment_mismatch'`).get(attemptId)) {
      return 'mismatch';
    }
    if (hasTable('operator_review_actions') && db.prepare(`SELECT 1
      FROM start_checks c JOIN operator_review_actions o ON o.attempt_id=c.attempt_id
        AND o.stage='start' AND o.action='release' AND o.check_version=c.version
      WHERE c.attempt_id=? AND c.state='held' AND c.next_due_ms IS NULL`).get(attemptId)) {
      return 'operator_release';
    }
    return null;
  };
  const findAttempt = db.prepare(`SELECT id,request_id,anidb_id,indexer_id,candidate_digest,status,evidence_policy,expected_hash,torrent_hash,created_ms,updated_ms
    FROM acquisition_attempts WHERE id=?`);
  const attemptEpisodes = db.prepare('SELECT c.episode_id FROM acquisition_target_claims c WHERE c.attempt_id=? AND NOT EXISTS (SELECT 1 FROM acquisition_selection_excluded_targets e WHERE e.attempt_id=c.attempt_id AND e.episode_id=c.episode_id) ORDER BY c.episode_id');
  const activeAttemptEpisodes = db.prepare(`SELECT episode_id FROM acquisition_target_claims
    WHERE attempt_id=? AND active=1 ORDER BY episode_id`);
  const planRows = db.prepare('SELECT file_name,file_size,episode_key FROM acquisition_file_plans WHERE attempt_id=? ORDER BY file_name');
  const insertPlan = db.prepare('INSERT INTO acquisition_file_plans(attempt_id,file_name,file_size,episode_key) VALUES (?,?,?,?)');
  const touchAttempt = db.prepare('UPDATE acquisition_attempts SET updated_ms=? WHERE id=?');
  const findRelease = db.prepare('SELECT released_ms FROM acquisition_releases WHERE attempt_id=?');
  const findUnsentReplacement = db.prepare('SELECT 1 FROM acquisition_unsent_replacements WHERE attempt_id=?');
  const findUnlistedRelease = db.prepare('SELECT 1 FROM acquisition_unlisted_releases WHERE attempt_id=?');
  const findRequestCancellationRelease = db.prepare('SELECT 1 FROM acquisition_request_cancellation_releases WHERE attempt_id=?');
  const recordUnlistedRelease = db.prepare('INSERT INTO acquisition_unlisted_releases(attempt_id) VALUES (?)');
  const findUnlistedPackRelease = db.prepare('SELECT 1 FROM acquisition_unlisted_pack_releases WHERE attempt_id=?');
  const findManualContinuationRelease = db.prepare('SELECT 1 FROM acquisition_manual_continuation_releases WHERE attempt_id=?');
  const findAccountDeletionRelease = db.prepare('SELECT 1 FROM acquisition_account_deletion_releases WHERE attempt_id=?');
  const findDispatchRefusal = db.prepare('SELECT torrent_hash,refused_ms,indexer_id,candidate_base FROM acquisition_dispatch_refusals WHERE attempt_id=?');
  const latestDispatchRefusal = db.prepare(`SELECT attempt_id FROM acquisition_dispatch_refusals
    WHERE indexer_id=? AND anidb_id=? AND candidate_base=? ORDER BY attempt_id DESC LIMIT 1`);
  const insertRelease = db.prepare('INSERT INTO acquisition_releases(attempt_id,released_ms) VALUES (?,?)');
  const deactivateClaims = db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND active=1');
  const prepare = db.prepare("UPDATE acquisition_attempts SET expected_hash=?,updated_ms=? WHERE id=? AND status='reserved' AND expected_hash IS NULL");
  // All initial hash bindings, including atomic reservation, share the
  // release label. Never reconstruct one on a later bind or from the files.
  const requiresFilenameProof=db.prepare('SELECT 1 FROM acquisition_filename_requirements WHERE attempt_id=?');
  const rememberLabel=db.prepare('INSERT INTO acquisition_release_labels(release_label,attempt_id) VALUES(?,?)');
  function prepareAttempt(id,hash,nowMs,candidate){
    if(prepare.run(hash,nowMs,id).changes!==1)throw new Error('Preparation changed');
    if(candidate?.siblingEpisodeId)
      db.prepare('INSERT INTO acquisition_filename_requirements(attempt_id) VALUES(?)').run(id);
    const title=candidate?.title;
    if(typeof title==='string' && title.trim() && title.length<=500 &&
        !/[\x00-\x1f\x7f]|:\/\/|magnet:|(?:token|api[_-]?key|passkey|password|auth)\s*=/i.test(title))
      rememberLabel.run(title,id);
  }
  const begin = db.prepare("UPDATE acquisition_attempts SET status='dispatch_unknown',updated_ms=? WHERE id=? AND status='reserved' AND expected_hash IS NOT NULL");
  const observe = db.prepare("UPDATE acquisition_attempts SET status='torrent_observed',torrent_hash=?,updated_ms=? WHERE id=? AND status='dispatch_unknown'");
  // Deleting an unsent replacement leaves the earlier withdrawal receipt.
  // The original completed attempt is retained by normal account deletion.
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_published_claim_replacements (
    previous_attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    episode_id INTEGER NOT NULL,
    replacement_attempt_id INTEGER REFERENCES acquisition_attempts(id) ON DELETE SET NULL,
    confirmed_missing_ms INTEGER NOT NULL CHECK(confirmed_missing_ms >= 0),
    PRIMARY KEY(previous_attempt_id, episode_id)
  ) STRICT`);
  const replacePublishedClaim = db.prepare(`UPDATE acquisition_target_claims SET active=0
    WHERE attempt_id=? AND anidb_id=? AND episode_id=? AND active=1`);
  const recordPublishedReplacement = db.prepare(`INSERT INTO acquisition_published_claim_replacements
    VALUES (?,?,?,?)`);
  let completedClaim;
  // Disabled by default. An activation must supply two independent
  // synchronous snapshots, never a flag or a value from a release candidate.
  function nativeReplacement(id, anime, episode, owner, at, successorId) {
    if (!nativeRecovery) return null;
    try {
      const before = nativeRecovery.now();
      const scope = {attemptId:id, anidbId:anime, episodeId:episode, requestId:owner};
      const snapshot=nativeRecovery.readSnapshot?.({...scope});
      if(nativeRecovery.readSnapshot && !snapshot)return null;
      const grant = snapshot ? snapshot.grant : nativeRecovery.readApproval({...scope});
      const proof = snapshot ? snapshot.disposition : nativeRecovery.readDisposition({...scope});
      const time=nativeRecovery.now();
      if (!validTime(before) || before>time || !validTime(time) || (at !== undefined && (at>time || time-at>1000)) ||
          !grant || !proof || Object.entries(scope).some(([key,value]) => grant[key] !== value || proof[key] !== value) ||
          !validTime(grant.approvedMs) || !validTime(grant.expiresMs) ||
          grant.approvedMs > time || grant.expiresMs <= time || grant.expiresMs-grant.approvedMs > 3600000 ||
          !validTime(proof.observedMs) || proof.observedMs < grant.approvedMs ||
          proof.observedMs > time || time-proof.observedMs > 30000 ||
          proof.state !== 'confirmed_wrong_season' || proof.complete !== true ||
          proof.prequelVerified !== true || proof.registration !== 'absent' || proof.requested !== 'absent' ||
          proof.anidbId !== anime || proof.actualAnimeId !== grant.actualAnimeId ||
          !validId(grant.actualAnimeId) || grant.actualAnimeId === anime ||
          !validHash(grant.originalHash) || !validHash(grant.replacementHash) ||
          proof.originalHash !== grant.originalHash || proof.replacementHash !== grant.replacementHash ||
          grant.originalHash.toLowerCase() === grant.replacementHash.toLowerCase() ||
          proof.replacementEpisodeId !== episode || proof.replacementRegistered !== true ||
          !validRegisteredEd2k(grant.plannedFile?.registeredEd2k) ||
          proof.registeredEd2k !== grant.plannedFile.registeredEd2k ||
          JSON.stringify(canonicalFilePlan([proof.plannedFile]))!==JSON.stringify(canonicalFilePlan([grant.plannedFile])) ||
          !validId(grant.actorId) || !validId(grant.sessionVersion) ||
          !db.prepare("SELECT 1 FROM users WHERE id=? AND disabled=0 AND role='admin' AND session_version=?")
            .get(grant.actorId,grant.sessionVersion) ||
          !db.prepare("SELECT 1 FROM users WHERE id=? AND disabled=0").get(grant.requesterId) ||
          requestRow.get(owner)?.status !== 'held' || findRelease.get(id) || findRejection.get(id) ||
          findRetirement.get(id) || findStallIntent.get(id)) return null;
      if(hasTable('native_claim_successors') && db.prepare(`SELECT 1 FROM native_claim_successors n
        JOIN acquisition_dispatch_refusals r ON r.attempt_id=n.attempt_id
        WHERE n.original_id=? AND n.episode_id=?`).get(id,episode)) return null;
      const origin = db.prepare(`SELECT a.id,a.torrent_hash,s.created_ms started_ms,n.observed_ms completed_ms
        FROM acquisition_attempts a JOIN native_completions n ON n.attempt_id=a.id
        JOIN native_deliveries d ON d.attempt_id=a.id AND d.torrent_hash=a.torrent_hash
        JOIN acquisition_starts s ON s.attempt_id=a.id AND s.torrent_hash=a.torrent_hash
        WHERE a.id=? AND a.request_id=? AND a.anidb_id=? AND a.status='torrent_observed'
        AND a.expected_hash=a.torrent_hash AND d.save_path='/Shoko' AND d.download_path=''
        AND s.created_ms>=a.created_ms AND n.observed_ms>=s.created_ms`).get(id,owner,anime);
      if (!origin || origin.torrent_hash !== grant.originalHash || origin.completed_ms > grant.approvedMs) return null;
      const rows = planRows.all(id).map(readPlanFile);
      const misses = db.prepare('SELECT * FROM native_search_misses WHERE attempt_id=? LIMIT 101').all(id);
      // Successful identification clears advisory misses. Only a complete,
      // independently attested pre-recovery receipt can replace that join.
      const archive=snapshot ? snapshot.archive : misses.length ? null : nativeRecovery.readDeliveryReceipt?.({...scope});
      if(snapshot && misses.length)return null;
      if (!misses.length && (archive?.state!=='verified_delivery' || archive.originalHash!==origin.torrent_hash ||
          archive.requestId!==owner || archive.anidbId!==anime || archive.attemptId!==id ||
          !validTime(archive.capturedMs) || archive.capturedMs<origin.completed_ms ||
          archive.capturedMs>grant.approvedMs || !Array.isArray(archive.members) ||
          archive.members.length!==rows.length)) return null;
      if (!Array.isArray(grant.members) || !Array.isArray(proof.members) ||
          !rows.length || rows.length>100 || (!archive && misses.length!==rows.length) ||
          grant.members.length!==rows.length || proof.members.length!==rows.length ||
          attemptEpisodes.all(id).length!==rows.length) return null;
      if (!validId(grant.requesterId) || !db.prepare(`SELECT 1 FROM requests WHERE id=? AND requester_id=?
          AND kind='series' AND monitor_future=0 AND anidb_id=? AND cancelled_ms IS NULL`).get(owner,grant.requesterId,anime) ||
          !validId(grant.publicLibraryId) || proof.publicLibraryId!==grant.publicLibraryId ||
          db.prepare('SELECT 1 FROM shoko_inventory_pairs WHERE anidb_id=? AND episode_id=?').get(anime,episode) ||
          db.prepare('SELECT 1 FROM file_availability_proofs WHERE anidb_id=? AND episode_id=?').get(anime,episode)) return null;
      const links=db.prepare(`SELECT i.anidb_id,i.episode_id,p.rating_key,p.part_id
        FROM shoko_inventory_pairs i JOIN shoko_inventory_files f USING(file_id)
        LEFT JOIN file_availability_proofs p USING(file_id,anidb_id,episode_id)
        WHERE i.file_id=? AND f.state='linked' AND p.library_id=? AND p.presentation='exact'
          AND p.verified_ms BETWEEN ? AND ? AND f.observed_ms<=?
          AND (SELECT count(*) FROM shoko_inventory_pairs WHERE file_id=i.file_id)=1 LIMIT 2`);
      const cards=new Set(),parts=new Set();
      const keys=['fileId','locationId','episodeId','actualEpisodeId','ratingKey','partId'];
      const originals=new Set(attemptEpisodes.all(id).map(row=>row.episode_id));
      if (keys.some(k=>new Set(grant.members.map(m=>m[k])).size!==rows.length)) return null;
      for (const m of grant.members) {
        const matches=links.all(m.fileId,grant.publicLibraryId,origin.started_ms,proof.observedMs,proof.observedMs);
        const match=matches[0];
        if(matches.length!==1 || match.anidb_id!==grant.actualAnimeId || match.episode_id!==m.actualEpisodeId ||
            match.rating_key!==m.ratingKey || match.part_id!==m.partId || cards.has(match.rating_key) || parts.has(match.part_id))return null;
        cards.add(match.rating_key);
        parts.add(match.part_id);
        const p=proof.members.find(item=>item.fileId===m.fileId);
        const file=rows.find(row=>row.episodeIds.length===1 && row.episodeIds[0]===m.episodeId);
        const miss=misses.find(row=>row.file_id===m.fileId);
        if (!file) return null;
        if(archive){
          const prior=archive.members.find(item=>item.fileId===m.fileId);
          if(!prior || prior.episodeId!==m.episodeId || prior.locationId!==m.locationId ||
              prior.name!==file.name || prior.size!==file.size ||
              db.prepare('SELECT 1 FROM native_search_misses WHERE file_id=?').get(m.fileId))return null;
        } else if(!miss || miss.file_name!==file.name || miss.location_id!==m.locationId ||
            miss.observed_ms<origin.started_ms || miss.completed_ms>grant.approvedMs || miss.observed_ms>miss.completed_ms)return null;
        if (!p || !originals.delete(m.episodeId) || p.actualAnimeId!==grant.actualAnimeId ||
            m.actualAnimeId!==grant.actualAnimeId || keys.some(k=>!validId(m[k]) || p[k]!==m[k]) ||
            !requestedEpisode.get(owner,anime,m.episodeId) || m.size!==file.size || p.size!==file.size ||
            grant.members.some(other=>other.episodeId===m.actualEpisodeId)) return null;
      }
      const planned=canonicalFilePlan([grant.plannedFile]);
      if (!grant.members.some(m=>m.episodeId===episode) || planned.targetIds[0]!==episode) return null;
      const end=nativeRecovery.now();
      if(!validTime(end) || end<time || end>=grant.expiresMs || end-proof.observedMs>30000)return null;
      const fingerprint=value=>createHash('sha256').update(JSON.stringify([value,archive])).digest('hex');
      const {renewal,...original}=grant;
      if (renewal!==undefined) {
        // A renewal cannot reserve. Reconstruct the previous approval with
        // only its times restored, binding the entire plan and receipt.
        if (!validId(successorId) || renewal?.successorId!==successorId ||
            !validTime(renewal.approvedMs) || !validTime(renewal.expiresMs) ||
            renewal.expiresMs<=renewal.approvedMs || renewal.expiresMs>grant.approvedMs ||
            fingerprint({...original,approvedMs:renewal.approvedMs,expiresMs:renewal.expiresMs})!==renewal.priorDigest)
          return null;
      }
      return {...origin, approved_hash:grant.replacementHash,digest:fingerprint(grant),
        priorDigest:renewal?.priorDigest,plan:JSON.stringify(planned.files)};
    } catch { return null; }
  }
  const replacementClaim = (id, anime, episode, owner, at) =>
    nativeReplacement(id,anime,episode,owner,at) ?? getCompletedClaim(id, anime, episode);

  // Install fences only in the transaction that actually transfers a claim.
  // A previous binary cannot accidentally send a reserved successor on rollback.
  function journalNativeReplacement(id,previous,episode,digest) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_claim_successors (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      original_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
      episode_id INTEGER NOT NULL, approval_digest TEXT NOT NULL, sending INTEGER NOT NULL DEFAULT 0,
      UNIQUE(original_id,episode_id)) STRICT;
      CREATE TRIGGER IF NOT EXISTS native_successor_dispatch BEFORE UPDATE OF status ON acquisition_attempts
      WHEN NEW.status='dispatch_unknown' AND OLD.status='reserved' AND EXISTS
        (SELECT 1 FROM native_claim_successors WHERE attempt_id=NEW.id AND sending=0)
      BEGIN SELECT RAISE(ABORT,'native successor requires revalidation'); END;
      CREATE TRIGGER IF NOT EXISTS native_successor_hold BEFORE UPDATE OF active ON acquisition_target_claims
      WHEN OLD.active=1 AND NEW.active=0 AND EXISTS
        (SELECT 1 FROM native_claim_successors WHERE attempt_id=OLD.attempt_id)
        AND NOT EXISTS (SELECT 1 FROM acquisition_dispatch_refusals WHERE attempt_id=OLD.attempt_id)
      BEGIN SELECT RAISE(ABORT,'native successor ownership protected'); END;
      CREATE TRIGGER IF NOT EXISTS native_successor_refused AFTER UPDATE OF active ON acquisition_target_claims
      WHEN OLD.active=1 AND NEW.active=0 AND EXISTS
        (SELECT 1 FROM native_claim_successors WHERE attempt_id=OLD.attempt_id)
      BEGIN
        UPDATE acquisition_target_claims SET active=1
          WHERE attempt_id=(SELECT original_id FROM native_claim_successors WHERE attempt_id=OLD.attempt_id)
          AND episode_id=OLD.episode_id AND anidb_id=OLD.anidb_id AND active=0;
        SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT,'original claim changed') END;
      END;
      CREATE TRIGGER IF NOT EXISTS native_successor_start BEFORE INSERT ON acquisition_starts
      WHEN EXISTS (SELECT 1 FROM native_claim_successors WHERE attempt_id=NEW.attempt_id AND sending=0)
      BEGIN SELECT RAISE(ABORT,'native successor requires revalidation'); END;`);
    db.prepare('INSERT INTO native_claim_successors VALUES(?,?,?,?,0)').run(id,previous,episode,digest);
  }
  function withNativeFence(row,time,delivery,send) {
    const link=hasTable('native_claim_successors') &&
      db.prepare('SELECT * FROM native_claim_successors WHERE attempt_id=?').get(row.id);
    if (!link) return send();
    if (delivery === null) delivery = db.prepare('SELECT torrent_hash AS hash,save_path AS savePath,download_path AS downloadPath FROM native_deliveries WHERE attempt_id=?').get(row.id);
    if (delivery?.savePath!=='/Shoko' || delivery.downloadPath!=='' || delivery.hash!==row.expected_hash)
      return held('replacement_scope_unverified');
    const current=nativeReplacement(link.original_id,row.anidb_id,link.episode_id,row.request_id,time,row.id);
    if (!current || current.approved_hash!==row.expected_hash ||
        busyTarget.get(row.anidb_id,link.episode_id)?.attempt_id!==row.id ||
        JSON.stringify(planRows.all(row.id).map(readPlanFile))!==current.plan) return held('replacement_scope_unverified');
    if(current.digest!==link.approval_digest){
      if(current.priorDigest!==link.approval_digest) return held('replacement_scope_unverified');
      db.exec(`CREATE TABLE IF NOT EXISTS native_claim_renewals (
        attempt_id INTEGER PRIMARY KEY REFERENCES native_claim_successors(attempt_id),
        prior_digest TEXT NOT NULL, replacement_digest TEXT NOT NULL, renewed_ms INTEGER NOT NULL
      ) STRICT`);
      if(db.prepare('SELECT 1 FROM native_claim_renewals WHERE attempt_id=?').get(row.id))
        return held('replacement_scope_unverified');
      db.prepare('INSERT INTO native_claim_renewals VALUES(?,?,?,?)')
        .run(row.id,link.approval_digest,current.digest,time);
      db.prepare('UPDATE native_claim_successors SET approval_digest=? WHERE attempt_id=?')
        .run(current.digest,row.id);
    }
    const latch=db.prepare('UPDATE native_claim_successors SET sending=? WHERE attempt_id=?');
    latch.run(1,row.id);
    try { return send(); } finally { latch.run(0,row.id); }
  }
  function getCompletedClaim(attemptId, anidbId, episodeId, activeOnly = true) {
    if (!completedClaim) {
      // Only historical databases have publication and rescan receipts.
      if (!hasTable('pure_move_intents') || !hasTable('shoko_rescan_attempts')) return null;
      // Start records send intent before contacting the downloader. The exact
      // published move and completed rescan establish completion even when
      // the start acknowledgement was never recorded.
      completedClaim = db.prepare(`SELECT a.torrent_hash,a.id,s.updated_ms AS completed_ms
        FROM acquisition_target_claims claim JOIN acquisition_attempts a ON a.id=claim.attempt_id
        JOIN acquisition_starts started ON started.attempt_id=a.id AND started.torrent_hash=a.torrent_hash
        JOIN pure_move_intents moved ON moved.attempt_id=a.id AND moved.torrent_hash=a.torrent_hash
          AND moved.status='published_observed' AND moved.created_ms>=started.created_ms
        JOIN shoko_rescan_attempts s ON s.attempt_id=a.id AND s.status='done' AND s.updated_ms>=moved.updated_ms
        WHERE claim.attempt_id=? AND claim.anidb_id=? AND claim.episode_id=? AND (?=0 OR claim.active=1)
          AND a.status='torrent_observed' AND a.expected_hash=a.torrent_hash
          AND NOT EXISTS (SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM acquisition_retirements r WHERE r.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM acquisition_rejections r WHERE r.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM recognition_recoveries r WHERE r.attempt_id=a.id)`);
    }
    return completedClaim.get(attemptId,anidbId,episodeId,Number(activeOnly));
  }
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_completed_hash_reuses (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    indexer_id INTEGER NOT NULL,
    base_digest TEXT NOT NULL,
    preceding_attempts_json TEXT NOT NULL,
    observed_absent_ms INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS acquisition_completed_hash_request_digest
    ON acquisition_completed_hash_reuses(request_id,indexer_id,base_digest,attempt_id DESC)`);
  const findHashReuse = db.prepare(`SELECT a.id,a.candidate_digest FROM acquisition_completed_hash_reuses reuse
    JOIN acquisition_attempts a ON a.id=reuse.attempt_id
    WHERE reuse.request_id=?1 AND reuse.indexer_id=?2 AND reuse.base_digest=?3
    UNION ALL
    SELECT a.id,a.candidate_digest FROM acquisition_retained_packs r
    JOIN acquisition_attempts a ON a.id=r.attempt_id
    WHERE a.request_id=?1 AND a.indexer_id=?2 AND r.base_digest=?3
    ORDER BY id DESC LIMIT 1`);
  const reusedPredecessors = db.prepare(`SELECT preceding_attempts_json FROM acquisition_completed_hash_reuses WHERE attempt_id=?1
    UNION ALL SELECT json_extract(evidence_json,'$.precedingAttempts') FROM acquisition_retained_packs WHERE attempt_id=?1`);
  const recordHashReuse = db.prepare('INSERT INTO acquisition_completed_hash_reuses VALUES (?,?,?,?,?,?)');
  const retainedRow = db.prepare('SELECT evidence_json,phase FROM acquisition_retained_packs WHERE attempt_id=?');
  const insertRetained = db.prepare('INSERT INTO acquisition_retained_packs(attempt_id,base_digest,observed_present_ms,evidence_json) VALUES (?,?,?,?)');
  const getRetainedPack = id => {
    const row=retainedRow.get(id);
    return row ? {...JSON.parse(row.evidence_json),phase:row.phase} : null;
  };
  function includesOnlyExcludedFiles(attemptId, anidbId, torrentHash, episodeIds, files) {
    if (attemptEpisodes.all(attemptId).some(row => episodeIds.includes(row.episode_id)) ||
        db.prepare(`SELECT 1 FROM acquisition_bonus_files WHERE attempt_id=? AND anidb_id=?
          AND episode_id IN (SELECT value FROM json_each(?))`).get(attemptId, anidbId, JSON.stringify(episodeIds))) return false;
    const selection = selections.getTorrentSelection(attemptId);
    if (selection?.torrentHash !== torrentHash) return false;
    const manifest = new Map(selection.files.map(file => [file.name, file.size]));
    const excluded = new Set(selection.excludedFileNames);
    return files.every(file => manifest.get(file.name) === file.size && excluded.has(file.name));
  }
  function findCompletedHashPredecessors({ preparedHash, request, episodeIds, plannedFiles, existing, absentTorrentObservedMs }) {
    const conflicts = [];
    const fresh = canonicalFilePlan(plannedFiles);
    if (JSON.stringify(fresh.targetIds) !== JSON.stringify([...episodeIds].sort((a,b)=>a-b))) return null;
    for (let count = 0; count <= 32; count++) {
      const earlier = busyHash.get(preparedHash, 0, request.anidb_id, JSON.stringify(conflicts));
      if (!earlier) return !existing || conflicts.includes(existing.id) ? conflicts : null;
      const recorded = attemptEpisodes.all(earlier.id);
      if (count === 32 || !recorded.length ||
          !includesOnlyExcludedFiles(earlier.id, request.anidb_id, preparedHash, episodeIds, fresh.files)) return null;
      const prior = getCompletedClaim(earlier.id, request.anidb_id, recorded[0].episode_id, false);
      if (!prior || prior.torrent_hash !== preparedHash || prior.completed_ms > absentTorrentObservedMs) return null;
      conflicts.push(earlier.id);
    }
    return null;
  }
  function inspectRetainedPredecessor({request, preparedHash, episodeIds, plannedFiles, existing, nowMs}) {
    const precedingAttempts = findCompletedHashPredecessors({
      request, preparedHash, episodeIds, plannedFiles, existing, absentTorrentObservedMs:nowMs,
    });
    if (!precedingAttempts?.length) return null;
    const all = [];
    const retainedSource=db.prepare(`SELECT a.id,a.created_ms AS attempt_created_ms,
      started.created_ms AS started_ms,moved.manifest_json FROM acquisition_attempts a
      JOIN acquisition_starts started ON started.attempt_id=a.id
      JOIN pure_move_intents moved ON moved.attempt_id=a.id
      WHERE a.id=?`);
    const completed = precedingAttempts.map(id=>retainedSource.get(id))
      .sort((a,b)=>b.started_ms-a.started_ms||b.id-a.id);
    for (const claim of completed) {
      const manifest=JSON.parse(claim.manifest_json);
      if (manifest.attemptId!==claim.id || manifest.torrentHash!==preparedHash ||
          !Array.isArray(manifest.files) || !manifest.files.length ||
          manifest.files.some(file=>!['video','subtitle'].includes(torrentFileKind(file.name)))) return null;
      all.push(...manifest.files.map(file=>file.name));
    }
    const latest=completed[0];
    const parked=db.prepare(`SELECT p.attempt_id FROM acquisition_retained_packs p
      JOIN acquisition_attempts a ON a.id=p.attempt_id
      JOIN acquisition_releases r ON r.attempt_id=p.attempt_id
      WHERE p.phase='parked' AND a.expected_hash=? AND a.anidb_id=? AND a.id>?
      ORDER BY a.id DESC LIMIT 1`).get(preparedHash,request.anidb_id,latest.id);
    const parkedReceipt=parked ? getRetainedPack(parked.attempt_id) : null;
    const firstAdded = getRetainedPack(latest.id)?.addedOn ?? parkedReceipt?.addedOn;
    return {precedingAttempts,latest,firstAdded,parkedReceipt,
      publishedNames:JSON.parse(latest.manifest_json).files.map(file=>file.name),
      allPublishedNames:[...new Set(all)]};
  }

  function unfinishedRetainedPack(own,{requestId,torrentHash,episodeIds,plannedFiles}) {
    if(own?.request_id!==requestId || own.expected_hash!==torrentHash ||
        !['reserved','dispatch_unknown'].includes(own.status) ||
        JSON.stringify(attemptEpisodes.all(own.id).map(row=>row.episode_id))!==
          JSON.stringify([...episodeIds].sort((a,b)=>a-b))) return null;
    const receipt=getRetainedPack(own.id);
    if(!receipt) return null;
    const signature=files=>JSON.stringify(files.map(({name,size})=>[name,size]).sort());
    const intended=receipt.after.filter(row=>row[4]===1&&torrentFileKind(row[1])==='video')
      .map(row=>({name:row[1],size:row[2]}));
    return signature(plannedFiles)===signature(intended) ? receipt : null;
  }

  const findStart = db.prepare('SELECT torrent_hash,manifest_digest,status,updated_ms,created_ms FROM acquisition_starts WHERE attempt_id=?');
  const insertStart = db.prepare(`INSERT INTO acquisition_starts
    (attempt_id,torrent_hash,manifest_digest,status,created_ms,updated_ms)
    VALUES (?,?,?,'start_unknown',?,?)`);
  const findRejection = db.prepare('SELECT torrent_hash,reason,rejected_ms FROM acquisition_rejections WHERE attempt_id=?');
  const insertRejection = db.prepare(`INSERT INTO acquisition_rejections
    (attempt_id,torrent_hash,reason,rejected_ms) VALUES (?,?,?,?)`);
  const findRetirement = db.prepare('SELECT torrent_hash,reason,retired_ms FROM acquisition_retirements WHERE attempt_id=?');
  const findRecovery = db.prepare(`SELECT status FROM recognition_recoveries
    WHERE attempt_id=?`);
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_candidate_aliases (
    indexer_id INTEGER NOT NULL,canonical_digest TEXT NOT NULL,legacy_digest TEXT NOT NULL,
    PRIMARY KEY(indexer_id,canonical_digest,legacy_digest)) STRICT`);
  const findAliasedDigests=db.prepare(`SELECT candidate_digest FROM acquisition_attempts WHERE indexer_id=? AND candidate_digest=?
    UNION SELECT a.candidate_digest FROM acquisition_candidate_aliases alias
    JOIN acquisition_attempts a ON a.indexer_id=alias.indexer_id AND a.candidate_digest=alias.legacy_digest
    WHERE alias.indexer_id=? AND alias.canonical_digest=?`);
  const aliasedDigest = (indexerId, canonicalDigest) => {
    const matches=findAliasedDigests.all(indexerId,canonicalDigest,indexerId,canonicalDigest);
    if(matches.length>1)throw new TypeError('Ambiguous legacy release identity');
    return matches[0]?.candidate_digest??canonicalDigest;
  };
  const digestForCandidate = (candidate, anidbId, requestId) => {
    const guid=canonicalReleaseGuid(candidate.guid,candidate.indexerId);
    const base=createHash('sha256').update(guid).digest('hex');
    const reuse = requestId && findHashReuse.get(requestId, candidate.indexerId, base);
    const hashIdentity=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const refused=latestDispatchRefusal.get(candidate.indexerId,anidbId,base);
    let digest=reuse?.candidate_digest ?? aliasedDigest(candidate.indexerId,base);
    const legacy=candidateRow.get(candidate.indexerId,digest);
    if(reuse && findDispatchRefusal.get(reuse.id)) {
      digest = hashIdentity(['completed-hash-refusal-retry-v1',requestId,reuse.candidate_digest,reuse.id]);
    } else if(!reuse && refused)digest=hashIdentity(['dispatch-refusal-retry-v1',anidbId,guid,refused.attempt_id]);
    else if(legacy && findRetirement.get(legacy.id)?.reason==='policy_reset') {
      digest=aliasedDigest(candidate.indexerId,hashIdentity(['release-policy-reset-v1',anidbId,guid]));
    } else if(legacy && legacy.anidb_id!==anidbId && findRetirement.get(legacy.id)?.reason==='file_wrong_identity') {
      digest=aliasedDigest(candidate.indexerId,hashIdentity(['wrong-installment-reassignment-v1',anidbId,guid]));
    }
    // A parked retained attachment never started and its exact zero-priority
    // row remains available to a fresh request under the same candidate.
    while (getRetainedPack(candidateRow.get(candidate.indexerId,digest)?.id ?? 0)?.phase==='parked') {
      const prior=candidateRow.get(candidate.indexerId,digest);
      digest=hashIdentity(['retained-pack-parked',requestId,prior.id,digest]);
    }
    // Each proven-unsent replacement is a new intent, including A -> B -> A.
    // Follow only receipts committed under the same lock as the release.
    for (;;) {
      const prior=candidateRow.get(candidate.indexerId,digest);
      if (!prior || prior.anidb_id !== anidbId || prior.status !== 'reserved' ||
          prior.torrent_hash !== null || !findRelease.get(prior.id)) return digest;
      if (findUnsentReplacement.get(prior.id) || findUnlistedPackRelease.get(prior.id) || findUnlistedRelease.get(prior.id) ||
          findManualContinuationRelease.get(prior.id) || findRequestCancellationRelease.get(prior.id)) {
        digest = hashIdentity(['unsent-replacement-retry-v1', anidbId, guid, prior.id]);
      } else if (findAccountDeletionRelease.get(prior.id)) {
        digest = hashIdentity(['account-deletion-retry-v1', anidbId, guid, prior.id]);
      } else return digest;
    }
  };
  const findPrestartMismatchRetirement = db.prepare(
    'SELECT retired_ms FROM acquisition_prestart_mismatch_retirements WHERE attempt_id=?');
  const insertPrestartMismatchRetirement = db.prepare(
    'INSERT INTO acquisition_prestart_mismatch_retirements(attempt_id,retired_ms) VALUES (?,?)');
  const findStallIntent = db.prepare(`SELECT torrent_hash,status,created_ms,updated_ms,owner_unavailable,satisfied_checked_ms
    FROM acquisition_stall_retirement_intents WHERE attempt_id=?`);
  const findMediaIntent = db.prepare(`SELECT torrent_hash,reason,status,created_ms,updated_ms
    FROM acquisition_media_retirement_intents WHERE attempt_id=?`);
  const insertMediaIntent = db.prepare(`INSERT INTO acquisition_media_retirement_intents
    (attempt_id,torrent_hash,reason,status,created_ms,updated_ms)
    VALUES (?,?,?,'requested',?,?)`);
  const beginMediaDelete = db.prepare(`UPDATE acquisition_media_retirement_intents
    SET status='delete_unknown',updated_ms=?
    WHERE attempt_id=? AND torrent_hash=? AND status='requested'`);
  const resetRejectedMediaDelete = db.prepare(`UPDATE acquisition_media_retirement_intents
    SET status='requested',updated_ms=?
    WHERE attempt_id=? AND torrent_hash=? AND status='delete_unknown'`);
  const insertStallIntent = db.prepare(`INSERT INTO acquisition_stall_retirement_intents
    (attempt_id,torrent_hash,status,created_ms,updated_ms,owner_unavailable)
    VALUES (?,?,'requested',?,?,?)`);
  const beginStallDelete = db.prepare(`UPDATE acquisition_stall_retirement_intents
    SET status='delete_unknown',updated_ms=?
    WHERE attempt_id=? AND torrent_hash=? AND status='requested'`);
  const cancelStallIntent = db.prepare(`DELETE FROM acquisition_stall_retirement_intents
    WHERE attempt_id=? AND torrent_hash=? AND status='requested'`);
  const rejectedNeedsReview = db.prepare(`SELECT a.id AS attemptId,
    a.request_id AS requestId,a.anidb_id AS anidbId,
    r.reason,r.rejected_ms AS observedMs
    FROM acquisition_rejections r
    JOIN acquisition_attempts a ON a.id=r.attempt_id
    LEFT JOIN acquisition_retirements t ON t.attempt_id=r.attempt_id
    WHERE t.attempt_id IS NULL AND a.id>?
    ORDER BY a.id LIMIT ?`);
  const insertRetirement = db.prepare(`INSERT INTO acquisition_retirements
    (attempt_id,torrent_hash,reason,retired_ms) VALUES (?,?,?,?)`);
  const handoffTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_intents'");

  function transact(action) {
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (begun) db.exec('ROLLBACK');
      throw error;
    }
  }

  // Capture the original full consent under the same lock which admits a
  // physical subset. Never infer a missing historical revision after dispatch.
  const rememberReleaseChoice=(attemptId,requestId,nowMs,refresh=false)=>{
    const control=readReleaseControl(db,requestId,nowMs);
    if(control.phase==='chosen'&&control.selection)db.prepare(`INSERT INTO acquisition_release_choices
      (attempt_id,revision,selection_json) VALUES (?,?,?) ON CONFLICT(attempt_id) ${refresh
        ? 'DO UPDATE SET revision=excluded.revision,selection_json=excluded.selection_json'
        : 'DO NOTHING'}`)
      .run(attemptId,control.revision,JSON.stringify(control.selection));
  };

  function subscriptionHold(row,control) {
    if (!control.preference?.strict || control.mode==='manual' && control.phase==='chosen')return null;
    const title=db.prepare('SELECT release_label FROM acquisition_release_labels WHERE attempt_id=?').get(row.id)?.release_label;
    const p=control.preference;
    return title && matchesSubscription({title},p) &&
      matchesReleaseFilters({title},{audio:p.audio==='japanese'?'japanese_dual':p.audio,quality:'all'})
      ? null : 'release_choice_changed';
  }

  function dispatchReleaseHold(row, nowMs, futureOnlyEvidence) {
    if (!db.prepare('PRAGMA table_info(requests)').all().some(column => column.name === 'release_control')) return null;
    const control = readReleaseControl(db, row.request_id, nowMs);
    if (['selecting', 'proposal'].includes(control.phase) ||
        control.mode === 'manual' && control.phase === 'consumed') return 'release_selection_pending';
    const mismatch=subscriptionHold(row,control);
    if(mismatch)return mismatch;
    const episodes = activeAttemptEpisodes.all(row.id).map(claim => claim.episode_id);
    const futureOnlyHold = futureOnlyDispatchHold(control, episodes, futureOnlyEvidence);
    if (futureOnlyHold) return futureOnlyHold;
    if (control.phase !== 'chosen') return null;

    const receipt = db.prepare('SELECT revision,selection_json FROM acquisition_release_choices WHERE attempt_id=?').get(row.id);
    const { candidate, preview } = control.selection ?? {};
    if (receipt?.revision !== control.revision || receipt.selection_json !== JSON.stringify(control.selection) ||
        candidate?.indexerId !== row.indexer_id || digestForCandidate(candidate, row.anidb_id, row.request_id) !== row.candidate_digest ||
        preview?.torrentHash !== row.expected_hash || !Array.isArray(preview.episodeIds)) return 'release_choice_changed';
    const expected = selectMissingFiles(preview.files, preview.episodeIds, preview.episodeIds.filter(id => !episodes.includes(id)));
    const planned = planRows.all(row.id).map(readPlanFile);
    return expected.state === 'missing_files' && JSON.stringify(expected.episodeIds) === JSON.stringify(episodes) &&
      sameReleaseFiles(expected.files, planned) ? null : 'release_choice_changed';
  }
  const replaceableUnsent=(attemptId,requestId,episodeIds,nowMs=Number.MAX_SAFE_INTEGER)=>{
    if (hasTable('native_claim_successors') && db.prepare('SELECT 1 FROM native_claim_successors WHERE attempt_id=?').get(attemptId))return false;
    const old=findAttempt.get(attemptId);
    if (old?.request_id !== requestId || !isProvablyUnsentReservation(db, old, nowMs) ||
        hasReservationPackBinding(db, attemptId)) return false;
    const active=activeAttemptEpisodes.all(attemptId).map(row=>row.episode_id);
    return active.length>0&&active.some(id=>episodeIds.includes(id));
  };
  const unsentRevision=attemptId=>createHash('sha256').update(JSON.stringify([
    findAttempt.get(attemptId),activeAttemptEpisodes.all(attemptId),planRows.all(attemptId),
  ])).digest('hex');

  // Called only inside the reservation/revision transaction. Original target
  // claims and every prior file map remain available as historical evidence.
  function saveNarrowedSelection(attemptId, previous, remaining, removedIds, checkedMs, nowMs, selection) {
    const revision=db.prepare('SELECT COALESCE(MAX(revision),0)+1 n FROM acquisition_selection_revisions WHERE attempt_id=?').get(attemptId).n;
    db.prepare('INSERT INTO acquisition_selection_revisions VALUES (?,?,?,?,?,?,?)').run(attemptId,revision,
      JSON.stringify(previous),JSON.stringify(remaining),JSON.stringify(removedIds),checkedMs,nowMs);
    for (const id of removedIds) {
      db.prepare('INSERT INTO acquisition_selection_excluded_targets VALUES (?,?,?)').run(attemptId,id,nowMs);
      db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=? AND episode_id=?').run(attemptId,id);
    }
    const names=new Set(remaining.map(file=>file.name));
    const removed=previous.filter(file=>!names.has(file.name));
    for (const file of removed) db.prepare('DELETE FROM acquisition_file_plans WHERE attempt_id=? AND file_name=?').run(attemptId,file.name);
    if (selection) {
      const removedNames=removed.map(file=>file.name);
      const retainedNames=[...remaining,...(bonuses.getBonusPlan(attemptId)??[])].map(file=>file.name);
      const subtitles=exclusiveSubtitleNames(selection.files,removedNames,retainedNames);
      const excluded=[...new Set([...selection.excludedFileNames,...removedNames,...subtitles])].sort();
      db.prepare('UPDATE acquisition_torrent_selections SET excluded_json=? WHERE attempt_id=?').run(JSON.stringify(excluded),attemptId);
    }
    touchAttempt.run(nowMs,attemptId);
  }

  // Caller holds the write transaction. A bound hash alone is never evidence of a send.
  function releaseUnsentBoundPack({ requestId, candidates, nowMs, fallback }) {
    const attemptIds = db.prepare(`SELECT DISTINCT e.pack_attempt_id AS id
      FROM request_group_extras e JOIN request_groups g ON g.id=e.group_id
      JOIN acquisition_attempts a ON a.id=e.pack_attempt_id AND a.request_id=?
      WHERE g.pack_state='bound'`)
      .all(requestId);
    if (attemptIds.length !== 1) return null;
    const attemptId = attemptIds[0].id;
    const row = findAttempt.get(attemptId);
    const selection = selections.getTorrentSelection(attemptId);
    if (row?.request_id !== requestId || row.status !== 'reserved' ||
        !isProvablyUnsentReservation(db, row, nowMs) || !validHash(row.expected_hash) ||
        selection?.torrentHash !== row.expected_hash ||
        !activeAttemptEpisodes.all(attemptId).length ||
        candidates?.some(candidate => candidate.indexerId === row.indexer_id &&
          digestForCandidate(candidate, row.anidb_id, row.request_id) === row.candidate_digest)) return null;
    const group = getBoundRequestGroupPack(db, requestId, attemptId, { includeEmpty: true });
    if (!group || !reopenBoundRequestGroupPack(db, { requestId, groupId: group.groupId, attemptId, nowMs, fallback })) return null;
    insertRelease.run(attemptId, nowMs);
    deactivateClaims.run(attemptId);
    bonuses.deactivateBonuses(attemptId, nowMs);
    db.prepare('INSERT INTO acquisition_unlisted_pack_releases VALUES (?,?)').run(attemptId, nowMs);
    return true;
  }

  function hasFreshPackCoverage(requestId, { availableEpisodeIds, checkedMs } = {}, nowMs, attemptId = null) {
    if (!validTime(checkedMs) || checkedMs > nowMs || nowMs - checkedMs > 30_000 ||
        !Array.isArray(availableEpisodeIds) || requestAccessHold(db, requestId, false)) return false;
    const targets = attemptId === null ? db.prepare(`SELECT t.episode_id FROM request_targets r
      JOIN targets t ON t.id=r.target_id WHERE r.request_id=?`).all(requestId)
      : activeAttemptEpisodes.all(attemptId);
    const available = new Set(availableEpisodeIds);
    return targets.length > 0 && available.size === targets.length && targets.every(target => available.has(target.episode_id));
  }

  const ops=operations(db);
  db.exec('CREATE TABLE IF NOT EXISTS captioned_release(attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id), label TEXT NOT NULL) STRICT');
  const stalls=stallLedger(db,{transact,hasTable,selection:selections.getTorrentSelection,
    canPark(row,alternative,ms){
      if(!alternative || !validHash(alternative.hash) || row.hash===alternative.hash ||
         !Array.isArray(alternative.plannedFiles) || !alternative.candidate ||
         ms<alternative.checkedMs || ms-alternative.checkedMs>30000)return false;
      const {candidate,hash,plannedFiles,futureOnlyEvidence,restricted}=alternative;
      const prior=findAttempt.get(row.attemptId);
      const aid=prior.anidb_id;
      return !requestAccessHold(db,row.requestId,restricted) &&
        !candidateRow.get(candidate.indexerId,digestForCandidate(candidate,aid,row.requestId)) &&
        !busyHash.get(hash,0,aid,'[]') &&
        JSON.stringify(canonicalFilePlan(plannedFiles).targetIds)===JSON.stringify(row.episodeIds) &&
        row.episodeIds.every(id=>requestedEpisode.get(row.requestId,aid,id)&&!replacementAlreadyUsed.get(row.requestId,aid,id)) &&
        !awaitsCompatibleSeasonTransfer(db,{requestId:row.requestId,torrentHash:hash,nowMs:ms}) &&
        !releaseReservationGate(db,row.requestId,candidate,row.episodeIds,ms,hash,plannedFiles,
          alternative.availableEpisodeIds,alternative.activeEpisodeIds,[],futureOnlyEvidence);
    }});
  return {
    ...stalls.api,
    forgetSearchMiss(id){
      if(db.prepare('SELECT 1 FROM native_search_misses WHERE file_id=?').get(id))
        db.prepare('DELETE FROM native_search_misses WHERE file_id=?').run(id);
    },
    rememberSearchMiss({id,location,name,size,at,end}) {
      // An import can race the next qBit status tick. Require a unique
      // started delivery here and its completion receipt before any use.
      const matches=db.prepare(`SELECT d.attempt_id FROM native_deliveries d
        JOIN acquisition_starts s ON s.attempt_id=d.attempt_id AND s.torrent_hash=d.torrent_hash
        JOIN acquisition_attempts a ON a.id=d.attempt_id AND a.torrent_hash=d.torrent_hash
        JOIN acquisition_file_plans p ON p.attempt_id=d.attempt_id
        LEFT JOIN native_completions n ON n.attempt_id=d.attempt_id
        WHERE s.created_ms<=? AND d.save_path='/Shoko' AND p.file_name=? AND p.file_size=?
          AND (n.observed_ms IS NULL OR n.observed_ms>=?) LIMIT 2`).all(at,name,size,at-300000);
      if(matches.length!==1)return;
      db.prepare('DELETE FROM native_search_misses WHERE completed_ms<?').run(end-30*86400000);
      db.prepare('INSERT OR IGNORE INTO native_search_misses VALUES(?,?,?,?,?,?)')
        .run(id,location,matches[0].attempt_id,name,at,end);
    },
    searchMisses({anidbId,torrentHash},nowMs) {
      if(!validHash(torrentHash)||!validId(anidbId))return [];
      return db.prepare(`SELECT m.file_id id,m.location_id location,m.file_name name,
        m.observed_ms at,m.completed_ms end FROM native_search_misses m
        JOIN acquisition_attempts a ON a.id=m.attempt_id
        JOIN native_completions n ON n.attempt_id=m.attempt_id
        WHERE a.anidb_id=? AND a.torrent_hash=? AND m.completed_ms BETWEEN ? AND ?
        ORDER BY m.completed_ms DESC LIMIT 128`).all(anidbId,torrentHash.toLowerCase(),nowMs-30*86400000,nowMs);
    },
    // Match only the original native delivery, independently of mirror GUID.
    // Intent only. Shoko independently establishes the source, the actual
    // file identity and the outcome of native and ordinary fallback matching.
    deliveryContext({name,size,nowMs}) {
      if(typeof name!=='string'||!validId(size)||!validTime(nowMs))return null;
      const owners=db.prepare(`SELECT a.id,a.request_id,a.anidb_id,a.torrent_hash
        FROM acquisition_file_plans p JOIN acquisition_attempts a ON a.id=p.attempt_id
        JOIN native_deliveries d ON d.attempt_id=a.id AND d.torrent_hash=a.torrent_hash
        JOIN acquisition_starts s ON s.attempt_id=a.id AND s.torrent_hash=a.torrent_hash
        JOIN native_completions n ON n.attempt_id=a.id
        WHERE p.file_name=? AND p.file_size=? AND d.save_path='/Shoko'
          AND a.status='torrent_observed' AND a.expected_hash=a.torrent_hash
          AND s.created_ms>=a.created_ms AND n.observed_ms>=s.created_ms AND n.observed_ms<=?
        LIMIT 2`);
      const rows=owners.all(name,size,nowMs);
      if(rows.length!==1)return null;
      const {id:attemptId,request_id:requestId,anidb_id:animeId,torrent_hash:torrentHash}=rows[0];
      const intId=id=>validId(id)&&id<=2147483647;
      if(![attemptId,requestId,animeId].every(intId)||!/^[a-f0-9]{40}$/.test(torrentHash)||
         findRelease.get(attemptId)||findRejection.get(attemptId)||findRetirement.get(attemptId))return null;
      const request=db.prepare("SELECT title FROM requests WHERE id=? AND anidb_id=? AND cancelled_ms IS NULL AND kind='series' AND status='held'").get(requestId,animeId);
      const label=db.prepare('SELECT release_label FROM acquisition_release_labels WHERE attempt_id=?').get(attemptId)?.release_label;
      if(!request||!label)return null;
      const claims=db.prepare(`SELECT c.episode_id FROM acquisition_target_claims c
        JOIN targets t ON t.anidb_id=c.anidb_id AND t.episode_id=c.episode_id
        JOIN request_targets rt ON rt.target_id=t.id AND rt.request_id=?
        WHERE c.attempt_id=? AND c.anidb_id=? AND c.active=1 LIMIT 101`).all(requestId,attemptId,animeId);
      const ids=new Set(claims.map(c=>c.episode_id)),names=new Set(),files=[];
      const plans=db.prepare('SELECT file_name,file_size,episode_key FROM acquisition_file_plans WHERE attempt_id=? LIMIT 101').all(attemptId);
      if(!plans.length||plans.length>100||plans.length!==ids.size||
          plans.length!==activeAttemptEpisodes.all(attemptId).length)return null;
      plans.sort((a,b)=>a.file_name<b.file_name?-1:a.file_name>b.file_name?1:0);
      for(const row of plans){
        const {name:fileName,size:fileSize,episodeIds}=readPlanFile(row);
        const key=fileName.normalize('NFC').toLowerCase();
        if(Buffer.byteLength(fileName)>255||fileName.includes(':')||!fileName.isWellFormed()||fileName.trim()!==fileName||/[\\/\x00-\x1f\x7f-\x9f]/.test(fileName)||
           !/^.+\.mkv$/i.test(fileName)||names.has(key)||!validId(fileSize)||
           !Array.isArray(episodeIds)||episodeIds.length!==1||!intId(episodeIds[0])||!ids.delete(episodeIds[0])||
           owners.all(fileName,fileSize,nowMs).length!==1)return null;
        names.add(key);
        files.push({fileIndex:files.length,fileName,fileSize,episodeId:episodeIds[0]});
      }
      return {title:request.title,label,body:{version:1,attemptId,requestId,torrentHash,animeId,files}};
    },
    nativeSearchOwner({anidbId,torrentHash,file,at}) {
      if(!validHash(torrentHash)||!validId(anidbId)||!validTime(at))return false;
      const rows=db.prepare(`SELECT a.id,a.anidb_id,a.torrent_hash,p.episode_key
        FROM acquisition_file_plans p JOIN acquisition_attempts a ON a.id=p.attempt_id
        JOIN native_deliveries d ON d.attempt_id=a.id AND d.torrent_hash=a.torrent_hash
        JOIN acquisition_starts s ON s.attempt_id=a.id AND s.torrent_hash=a.torrent_hash
        JOIN native_completions n ON n.attempt_id=a.id
        WHERE p.file_name=? AND p.file_size=? AND d.save_path='/Shoko'
          AND a.status='torrent_observed' AND s.created_ms<=? AND n.observed_ms>=?
          AND n.observed_ms>=s.created_ms
        LIMIT 2`).all(file.name,file.size,at,at-300000);
      if(rows.length!==1 || rows[0].anidb_id!==anidbId ||
          rows[0].torrent_hash!==torrentHash.toLowerCase())return false;
      const ids=readPlanFile(rows[0]).episodeIds;
      return ids.length===file.episodeIds.length && ids.every(id=>file.episodeIds.includes(id));
    },
    // A saved plan alone is insufficient. Tie each previous publication
    // to its own current, authorized public proof and Shoko file.
    completedNativeSingle(requestId,anidbId,hash,ms){
      if(!validHash(hash) || requestRow.get(requestId)?.status!=='held' ||
          !hasTable('file_availability_proofs') || !hasTable('shoko_inventory_pairs'))return null;
      // Plain episode keys exclude registry-bound plans. A claimed coordinate
      // alone cannot substitute for the original completed single-file plan.
      const rows=db.prepare(`SELECT a.id AS attemptId,c.episode_id AS episodeId,f.file_name AS name,f.file_size AS size
        FROM acquisition_attempts a JOIN native_completions n ON n.attempt_id=a.id
        JOIN acquisition_target_claims c ON c.attempt_id=a.id AND c.active=1 AND c.anidb_id=a.anidb_id
        JOIN acquisition_file_plans f ON f.attempt_id=a.id AND f.episode_key=json_array(c.episode_id)
        JOIN file_availability_proofs p ON p.anidb_id=c.anidb_id AND p.episode_id=c.episode_id
        JOIN shoko_inventory_pairs i ON i.file_id=p.file_id AND i.anidb_id=p.anidb_id AND i.episode_id=p.episode_id
        WHERE a.request_id=? AND a.anidb_id=? AND a.status='torrent_observed'
          AND a.expected_hash=? AND a.torrent_hash=?
          AND n.observed_ms<=? AND p.presentation='exact' AND p.verified_ms BETWEEN n.observed_ms AND ?
          AND (SELECT count(*) FROM file_availability_proofs WHERE anidb_id=c.anidb_id AND episode_id=c.episode_id)=1
          AND (SELECT count(*) FROM shoko_inventory_pairs WHERE file_id=p.file_id)=1
          AND (SELECT count(*) FROM acquisition_file_plans WHERE attempt_id=a.id)=1 LIMIT 2`)
        .all(requestId,anidbId,hash,hash,ms,ms);
      if(rows.length!==1)return null;
      const [row]=rows,id=row.attemptId;
      return activeAttemptEpisodes.all(id).length===1 && !findRelease.get(id) && !findRejection.get(id) &&
        !findRetirement.get(id) && !findPrestartMismatchRetirement.get(id) ? row : null;
    },
    courHistory(requestId,anidbId,ids,libraries,ms){
      if(!libraries?.length||ids.length!==3)return [];
      const stmt=db.prepare(`SELECT f.file_name,p.library_id,p.file_id FROM acquisition_attempts a
        JOIN acquisition_file_plans f ON f.attempt_id=a.id
        JOIN pure_move_intents m ON m.attempt_id=a.id AND m.status='published_observed'
        JOIN shoko_rescan_files r ON r.attempt_id=a.id
        JOIN file_availability_proofs p ON p.file_id=r.file_id AND p.anidb_id=a.anidb_id
        JOIN shoko_inventory_pairs i ON i.file_id=p.file_id AND i.episode_id=p.episode_id AND i.anidb_id=p.anidb_id
        WHERE a.request_id=? AND a.anidb_id=? AND p.episode_id=? AND f.episode_key=json_array(p.episode_id)
          AND p.presentation='exact' AND p.verified_ms BETWEEN ? AND ?
          AND (SELECT count(*) FROM acquisition_file_plans WHERE attempt_id=a.id)=1
          AND (SELECT count(*) FROM shoko_rescan_files WHERE attempt_id=a.id)=1 LIMIT 2`);
      const rows=ids.map(id=>stmt.all(requestId,anidbId,id,ms-7*86400000,ms));
      if(rows.some(v=>v.length!==1||!libraries.includes(v[0].library_id))||
        new Set(rows.map(v=>v[0].file_id)).size!==3)return [];
      return rows.map(v=>v[0].file_name);
    },
    rememberCaptionedRelease(id,label){
      db.prepare('INSERT OR IGNORE INTO captioned_release VALUES(?,?)').run(id,label);
      return db.prepare('SELECT label FROM captioned_release WHERE attempt_id=?').get(id)?.label===label;
    },
    captionedRelease(id){
      return db.prepare('SELECT label FROM captioned_release WHERE attempt_id=?').get(id)?.label;
    },
    isStallScope(requestId,ids) {
      if(!validId(requestId))return false;
      return !!db.prepare(`SELECT 1 FROM (
        SELECT request_id,attempt_id,successor,state,last_ms,first_ms FROM stall_recovery
        UNION ALL SELECT request_id,w.attempt_id,NULL,w.state,w.last_ms,w.first_ms
          FROM stall_idle_windows w JOIN acquisition_attempts a ON a.id=w.attempt_id
        ) s JOIN acquisition_target_claims c
        ON c.attempt_id=coalesce(s.successor,s.attempt_id) AND c.active=1
        WHERE s.request_id=? AND (s.state!='watch' OR s.last_ms-s.first_ms>=1800000)
        AND c.episode_id IN (SELECT value FROM json_each(?))`).get(requestId,JSON.stringify(ids));
    },
    discoveryScope(requestId,ids,ms,includeOwner=false) {
      const request=requestRow.get(requestId);
      const owned=[], recoveryRows=new Map(), attempts=new Set();
      const successors=hasTable('native_claim_successors') &&
        db.prepare('SELECT * FROM native_claim_successors WHERE attempt_id=?');
      let correction;
      for(const id of ids){
        const aid=busyTarget.get(request.anidb_id,id)?.attempt_id;
        if(!aid)continue;
        if(!stalls.live(aid)){
          // A stopped Add may have been interrupted after reservation.
          // Keep the exact registry lookup on resume, never authorize a
          // different owner or consume a renewal during discovery.
          const link=successors && successors.get(aid);
          if(link){
            const row=findAttempt.get(aid);
            const fresh=row?.status==='reserved' && row.request_id===requestId &&
              link.episode_id===id && nativeReplacement(link.original_id,request.anidb_id,id,requestId,ms,aid);
            if(fresh && fresh.approved_hash===row.expected_hash &&
                [fresh.digest,fresh.priorDigest].includes(link.approval_digest) &&
                JSON.stringify(planRows.all(aid).map(readPlanFile))===fresh.plan)
              correction={episodeId:id,hash:fresh.approved_hash};
            else owned.push(id);
          }
          continue;
        }
        const prior=replacementClaim(aid,request.anidb_id,id,requestId);
        if(prior){
          if(prior.digest)correction={episodeId:id,hash:prior.approved_hash};
          continue;
        }
        attempts.add(aid);
        const row=stalls.eligible(aid,ms);
        if(row?.requestId===requestId && row.episodeIds.every(target=>ids.includes(target))){
          recoveryRows.set(aid,row);
          owned.push(id);
        }
        else owned.push(id);
      }
      const recovery=[...recoveryRows.values()].sort((a,b)=>a.first_ms-b.first_ms)[0]??null;
      const allCompleted = !recovery && owned.length===ids.length && attempts.size>0 &&
        [...attempts].every(id=>nativeDone.get(id));
      return {owned:owned.filter(id=>!recovery?.episodeIds.includes(id)),recovery,...(correction?{correction}:{}),
        ...(includeOwner && allCompleted && ids.length===1 && attempts.size===1
          ? {completedOwner: [...attempts][0]} : {}),
        ...(allCompleted?{allCompleted:true}:{})};
    },
    operations:ops,
    ...bonuses,
    ...selections,
    getRequestGroupPack(requestId, nowMs) { return getRequestGroupPack(db, requestId, nowMs); },
    getSharedExtraPack(requestId, nowMs, torrentHash) { return getSharedExtraPack(db, requestId, nowMs, null, torrentHash); },
    hasSharedPackBinding(attemptId) { return hasSharedPackBinding(db, attemptId); },
    getSelectedExtraTargets(input) { return getSelectedExtraTargets(db, input); },
    isSelectedPackAnchor(requestId) { return isSelectedPackAnchor(db, requestId); },
    getBoundRequestGroupPack(requestId, candidate) {
      if (!validId(requestId) || !validId(candidate?.indexerId) || typeof candidate.guid !== 'string' ||
          !candidate.guid || candidate.guid.length > MAX_RELEASE_GUID_LENGTH) {
        throw new TypeError('Invalid selected pack candidate');
      }
      const request = requestRow.get(requestId);
      if (!request) return null;
      const attempt = candidateRow.get(candidate.indexerId, digestForCandidate(candidate, request.anidb_id, requestId));
      if (attempt?.request_id !== requestId || attempt.status === 'torrent_observed' || findRetirement.get(attempt.id) ||
          findRejection.get(attempt.id) || findRelease.get(attempt.id) ||
          findRecovery.get(attempt.id)?.status === 'released') return null;
      return getBoundRequestGroupPack(db, requestId, attempt.id);
    },
    fallbackRequestGroupPack(input) { return transact(() => fallbackRequestGroupPack(db, input)); },
    settleAvailableRequestGroupPack({ requestId, availableEpisodeIds, checkedMs, nowMs }) {
      if (!validId(requestId) || !validTime(nowMs)) return null;
      return transact(() => {
        if (!hasFreshPackCoverage(requestId, { availableEpisodeIds, checkedMs }, nowMs)) return false;
        const settled = db.prepare(`UPDATE request_groups SET pack_state='fallback'
          WHERE parent_request_id=? AND pack_state='searching' AND created_ms<=?`).run(requestId, checkedMs);
        return settled.changes > 0 || releaseUnsentBoundPack({ requestId, nowMs, fallback: true });
      });
    },
    recoverUnlistedRequestGroupPack({ requestId, candidates, nowMs, fallback = false }) {
      if (!validId(requestId) || !validTime(nowMs) || !Array.isArray(candidates) || typeof fallback !== 'boolean' ||
          candidates.length > 50 || candidates.some(candidate =>
            !validId(candidate?.indexerId) || typeof candidate.guid !== 'string' ||
            !candidate.guid || candidate.guid.length > MAX_RELEASE_GUID_LENGTH)) {
        throw new TypeError('Invalid unlisted pack recovery');
      }
      return transact(() => {
        const request = requestRow.get(requestId);
        if (!request || requestAccessHold(db, requestId, false)) return null;
        const control = readReleaseControl(db, requestId, nowMs);
        if (control.mode !== 'auto' || control.phase !== 'consumed') return null;
        if (!releaseUnsentBoundPack({ requestId, candidates, nowMs, fallback })) return null;
        return getRequestGroupPack(db, requestId, nowMs);
      });
    },
    releaseUnlistedRequestReservations({ requestId, searchedEpisodeIds, searchStartedMs, emptyQuerySinceMs, nowMs }) {
      if (!validId(requestId) || !validTime(searchStartedMs) || !validTime(emptyQuerySinceMs) ||
          !validTime(nowMs) || nowMs < searchStartedMs || nowMs < emptyQuerySinceMs ||
          !Array.isArray(searchedEpisodeIds) || !searchedEpisodeIds.length || searchedEpisodeIds.length > 2_000 ||
          searchedEpisodeIds.some(id => !validId(id))) throw new TypeError('Invalid unlisted request recovery');
      return transact(() => {
        const request = requestRow.get(requestId);
        if (request?.status !== 'held' || requestAccessHold(db, requestId, false)) return 0;
        const control = readReleaseControl(db, requestId, nowMs);
        if (control.mode !== 'auto' || control.phase !== 'consumed') return 0;
        const attempts = db.prepare(`SELECT a.* FROM acquisition_attempts a
          WHERE a.request_id=? AND a.anidb_id=? AND a.status='reserved' AND a.updated_ms<=?
            AND a.updated_ms<? AND a.torrent_hash IS NULL
            AND NOT EXISTS (SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id)
            AND NOT EXISTS (SELECT 1 FROM request_group_extras e WHERE e.pack_attempt_id=a.id)
            AND EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)`)
          .all(requestId, request.anidb_id, searchStartedMs, emptyQuerySinceMs);
        const scope = new Set(searchedEpisodeIds);
        let released = 0;
        for (const attempt of attempts) {
          if (!activeAttemptEpisodes.all(attempt.id).every(row => scope.has(row.episode_id)) ||
              !isProvablyUnsentReservation(db, attempt, nowMs)) continue;
          insertRelease.run(attempt.id, nowMs);
          recordUnlistedRelease.run(attempt.id);
          deactivateClaims.run(attempt.id);
          bonuses.deactivateBonuses(attempt.id, nowMs);
          released++;
        }
        return released;
      });
    },
    // A downloader hash collision can be a normal wait for an independently
    // requested file. Prove the exact exclusion from the saved manifest and
    // report a wait without granting ownership or changing either request.
    getRetainedPack,
    beginRetainedPackPark({attemptId,nowMs}) {
      return transact(()=>{
        const row=findAttempt.get(attemptId);
        const receipt=getRetainedPack(attemptId);
        if(!row || !receipt || !validTime(nowMs) || nowMs<row.updated_ms ||
            row.status!=='torrent_observed' || findStart.get(attemptId) || findRelease.get(attemptId) ||
            findRetirement.get(attemptId) || findStallIntent.get(attemptId) || findMediaIntent.get(attemptId)){
          return held('retained_pack_changed');
        }
        db.prepare("UPDATE acquisition_retained_packs SET phase='parking' WHERE attempt_id=? AND phase='attached'")
          .run(attemptId);
        return {state:'retained_pack_parking'};
      });
    },
    finishRetainedPackPark({attemptId,nowMs}) {
      return transact(()=>{
        const row=findAttempt.get(attemptId);
        if(row?.status!=='torrent_observed' || !validTime(nowMs) || nowMs<row.updated_ms ||
            getRetainedPack(attemptId)?.phase!=='parking' || findStart.get(attemptId) ||
            findRelease.get(attemptId)) return held('retained_pack_changed');
        db.prepare("UPDATE acquisition_retained_packs SET phase='parked' WHERE attempt_id=?").run(attemptId);
        insertRelease.run(attemptId,nowMs);
        deactivateClaims.run(attemptId);
        return {state:'retained_pack_parked'};
      });
    },
    recordRetainedPackEnable({attemptId,nowMs}) {
      return transact(()=>{
        const receipt=getRetainedPack(attemptId);
        const row=findAttempt.get(attemptId);
        if(!receipt || row?.status!=='dispatch_unknown' || !validTime(nowMs) || nowMs<row.updated_ms ||
            receipt.phase!=='attached' || findRelease.get(attemptId)) return held('retained_pack_unverified');
        db.prepare('UPDATE acquisition_retained_packs SET evidence_json=? WHERE attempt_id=?')
          .run(JSON.stringify({...receipt,enableIntentMs:nowMs}),attemptId);
        return {state:'retained_pack_enable_recorded'};
      });
    },
    recordRetainedPackPaths({attemptId,pathEvidence}) {
      return transact(()=>{
        const receipt=getRetainedPack(attemptId);
        if(!receipt || findAttempt.get(attemptId)?.status!=='dispatch_unknown' ||
            !Array.isArray(pathEvidence) || pathEvidence.length!==receipt.chosenNames.length ||
            pathEvidence.some(([name,witness],i)=>name!==receipt.chosenNames[i] || (witness!==null &&
              (!Array.isArray(witness) || witness.length!==7 || !['','.!qB'].includes(witness[0]) ||
                witness.slice(1).some(value=>!/^\d+$/.test(value)))))) {
          return held('retained_pack_unverified');
        }
        if(receipt.pathEvidence && JSON.stringify(receipt.pathEvidence)!==JSON.stringify(pathEvidence)) {
          return held('retained_pack_changed');
        }
        db.prepare('UPDATE acquisition_retained_packs SET evidence_json=? WHERE attempt_id=?')
          .run(JSON.stringify({...receipt,pathEvidence}),attemptId);
        return {state:'retained_pack_paths_recorded'};
      });
    },
    inspectRetainedPack({ requestId, candidate, torrentHash, episodeIds, plannedFiles, nowMs }) {
      const request=requestRow.get(requestId);
      if (!request || !validHash(torrentHash)) return null;
      const own=candidateRow.get(candidate.indexerId,digestForCandidate(candidate,request.anidb_id,requestId));
      if(unfinishedRetainedPack(own,{requestId,torrentHash,episodeIds,plannedFiles})) {
        return {state:'retained_pack_already_reserved',evidence:getRetainedPack(own.id)};
      }
      return inspectRetainedPredecessor({request,preparedHash:torrentHash,episodeIds,plannedFiles,
        existing:own,nowMs});
    },
    canQueueExcludedTransfer({ requestId, torrentHash, episodeIds, plannedFiles }) {
      if (!validId(requestId) || !validHash(torrentHash) || !Array.isArray(episodeIds) ||
          episodeIds.length === 0 || episodeIds.length > MAX_ACQUISITION_TARGETS ||
          episodeIds.some(id => !validId(id))) return false;
      const request = requestRow.get(requestId);
      if (!request) return false;
      const plan = canonicalFilePlan(plannedFiles);
      if (JSON.stringify(plan.targetIds) !== JSON.stringify([...episodeIds].sort((a, b) => a - b))) return false;
      const inspected = [];
      for (let count = 0; count <= 32; count++) {
        const prior = busyHash.get(torrentHash, 0, request.anidb_id, JSON.stringify(inspected));
        if (!prior) return inspected.length > 0;
        const owner = findAttempt.get(prior.id);
        if (count === 32 || owner.request_id === requestId || owner.anidb_id !== request.anidb_id ||
            owner.status !== 'torrent_observed' || owner.torrent_hash !== torrentHash ||
            findRelease.get(prior.id) || findRetirement.get(prior.id) || findRejection.get(prior.id) ||
            findRecovery.get(prior.id) ||
            !includesOnlyExcludedFiles(prior.id, request.anidb_id, torrentHash, episodeIds, plan.files)) return false;
        inspected.push(prior.id);
      }
      return false;
    },
    // A read-only preflight shortcut. An active claim blocks another release
    // for the same episode, but an unfinished claim for this exact candidate
    // must still reach the normal replay/reconciliation path.
    inspectCandidateTargets({ requestId, candidate, episodeIds, recovery, nowMs } = {}) {
      if (!validId(requestId) || !validId(candidate?.indexerId) ||
          typeof candidate.guid !== 'string' || !candidate.guid ||
          candidate.guid.length > MAX_RELEASE_GUID_LENGTH ||
          !Array.isArray(episodeIds) || episodeIds.length < 1 ||
          episodeIds.length > MAX_ACQUISITION_TARGETS || episodeIds.some((id) => !validId(id)) ||
          new Set(episodeIds).size !== episodeIds.length) {
        throw new TypeError('Invalid candidate target inspection');
      }
      const request = requestRow.get(requestId);
      if (!request) return { state: 'unavailable' };
      const digest = digestForCandidate(candidate, request.anidb_id, requestId);
      const own = candidateRow.get(candidate.indexerId, digest);
      if (own && findRecovery.get(own.id)?.status === 'released') {
        return { state: 'skip_active' };
      }
      // A proven-unsent reservation can own a smaller physical selection than
      // a new full-pack preview. Resume that exact scope, even if the other
      // attempt which originally justified the cut has since retired. This is
      // only an observation: reserve, hash binding and the saved file plan
      // still revalidate the selection before the one permitted send.
      if (own?.status === 'reserved' && own.request_id === requestId &&
          own.anidb_id === request.anidb_id && !findStart.get(own.id) &&
          !findRelease.get(own.id) && !findRejection.get(own.id) && !findRetirement.get(own.id)) {
        const retained = attemptEpisodes.all(own.id).map(row => row.episode_id);
        const active = activeAttemptEpisodes.all(own.id).map(row => row.episode_id);
        if (retained.length && retained.length < episodeIds.length &&
            retained.every(id => episodeIds.includes(id)) &&
            JSON.stringify(retained) === JSON.stringify(active)) {
          return { state: 'reserved_subset', episodeIds: retained };
        }
      }
      const activeEpisodeIds = [], unsentReplacements=[];
      for (const id of episodeIds) {
        const active = busyTarget.get(request.anidb_id, id);
        // An observation only: final reservation must still parse the new
        // torrent, prove absence and atomically retire the unsent reservation.
        if(active&&active.attempt_id!==own?.id&&replaceableUnsent(active.attempt_id,requestId,episodeIds)){
          if(!unsentReplacements.some(r=>r.attemptId===active.attempt_id))unsentReplacements.push({
            attemptId:active.attempt_id,revision:unsentRevision(active.attempt_id)});
          continue;
        }
        if (!own && recovery && active?.attempt_id===recovery.attemptId &&
            recovery.requestId===requestId && recovery.episodeIds.includes(id) && stalls.current(recovery,nowMs,true)) continue;
        // A finalized claim can reach the fresh absence gate; it still owns
        // the episode until a strictly verified replacement is reserved.
        if (active && !own && replacementClaim(active.attempt_id, request.anidb_id, id, requestId)) continue;
        if (active && (active.attempt_id !== own?.id ||
            own.request_id !== requestId || own.status === 'torrent_observed')) {
          activeEpisodeIds.push(id);
        }
      }
      // Never expand or resubmit a candidate that already owns a torrent.
      // A new candidate may contain independent files beside another attempt.
      if (activeEpisodeIds.length) return own || activeEpisodeIds.length === episodeIds.length
        ? { state: 'skip_active' } : { state: 'partially_active', activeEpisodeIds,
          ...(unsentReplacements.length?{unsentReplacements}:{}) };
      return { state: 'eligible',...(unsentReplacements.length?{unsentReplacements}:{}) };
    },
    listCompletedClaimHashes({requestId, episodeIds }) {
      const request = requestRow.get(requestId);
      if (!request || !Array.isArray(episodeIds)) return [];
      const hashes = new Set();
      for (const episodeId of episodeIds) {
        const active = busyTarget.get(request.anidb_id, episodeId);
        if (!active) continue;
        const done = replacementClaim(active.attempt_id, request.anidb_id, episodeId, requestId);
        if (done) hashes.add(done.torrent_hash);
      }
      return [...hashes];
    },
    requiresPublishedReplacementProof({ requestId, episodeIds }) {
      if (!validId(requestId) || !Array.isArray(episodeIds)) return false;
      const request = requestRow.get(requestId);
      if (!request) return false;
      const receipt = db.prepare(`SELECT 1 FROM acquisition_published_claim_replacements r
        JOIN acquisition_attempts a ON a.id=r.replacement_attempt_id
        WHERE a.request_id=? AND r.episode_id=? LIMIT 1`);
      return episodeIds.some(episodeId => {
        if (receipt.get(requestId, episodeId)) return true;
        const active = busyTarget.get(request.anidb_id, episodeId);
        return active && !!replacementClaim(active.attempt_id, request.anidb_id, episodeId, requestId);
      });
    },
    isNativePredecessor(hash) {
      return !!nativeRecovery && !!db.prepare('SELECT 1 FROM native_completions n ' +
        'JOIN acquisition_attempts a ON a.id=n.attempt_id WHERE a.torrent_hash=?').get(hash);
    },
    isNativeSuccessor(attemptId) {
      return hasTable('native_claim_successors') &&
        !!db.prepare('SELECT 1 FROM native_claim_successors WHERE attempt_id=?').get(attemptId);
    },
    getPublishedReplacementPredecessors(attemptId) {
      return db.prepare(`SELECT DISTINCT a.torrent_hash FROM acquisition_published_claim_replacements r
        JOIN acquisition_attempts a ON a.id=r.previous_attempt_id
        WHERE r.replacement_attempt_id=? LIMIT 21`).all(attemptId).map(row => row.torrent_hash);
    },
    getObservedReleaseChoice({requestId,candidate,episodeIds,files,torrentHash,revision}={}){
      if(!validId(requestId)||!validId(candidate?.indexerId)||typeof candidate.guid!=='string'||
          !Array.isArray(episodeIds)||!validHash(torrentHash)||!Number.isSafeInteger(revision))return null;
      return transact(()=>{
      const request=requestRow.get(requestId);
      if(request?.status!=='held')return null;
      const attempt=candidateRow.get(candidate.indexerId,digestForCandidate(candidate, request.anidb_id, requestId));
      if(attempt?.request_id!==requestId||attempt.status!=='torrent_observed'||
          attempt.torrent_hash!==torrentHash||findRelease.get(attempt.id)||findRejection.get(attempt.id)||
          findRetirement.get(attempt.id)||findRecovery.get(attempt.id)?.status==='released')return null;
      let receipt=db.prepare('SELECT revision,selection_json FROM acquisition_release_choices WHERE attempt_id=?').get(attempt.id);
      let recovered=false;
      if(!receipt) {
        const owned=activeAttemptEpisodes.all(attempt.id).map(row=>row.episode_id);
        const planned=planRows.all(attempt.id).map(readPlanFile);
        // The exact full-plan path already has its own ownership proof.
        if(sameReleaseFiles(planned,files) && JSON.stringify(owned)===JSON.stringify([...episodeIds].sort((a,b)=>a-b)))return null;
        const disposition=held('legacy_release_choice_reselection_required');
        const control=readReleaseControl(db,requestId,0);
        if(control.revision!==revision || control.phase!=='chosen' ||
            control.selection?.candidate?.indexerId!==candidate.indexerId ||
            canonicalReleaseGuid(control.selection.candidate.guid,candidate.indexerId)!==canonicalReleaseGuid(candidate.guid,candidate.indexerId) ||
            control.selection.preview?.torrentHash!==torrentHash ||
            !sameReleaseFiles(control.selection.preview.files,files) ||
            attempt.expected_hash!==torrentHash)return disposition;
        // A legacy first reservation of a physical subset lacks evidence of
        // the excluded original files. Only a complete retained narrowing
        // chain from the exact full choice can recover that missing receipt.
        const revisions=db.prepare('SELECT * FROM acquisition_selection_revisions WHERE attempt_id=? ORDER BY revision').all(attempt.id);
        if(!revisions.length)return disposition;
        try {
          let prior=canonicalFilePlan(files);
          const original=db.prepare('SELECT episode_id FROM acquisition_target_claims WHERE attempt_id=? ORDER BY episode_id').all(attempt.id).map(row=>row.episode_id);
          if(JSON.stringify(prior.targetIds)!==JSON.stringify([...episodeIds].sort((a,b)=>a-b)) ||
              JSON.stringify(original)!==JSON.stringify(prior.targetIds))return disposition;
          for(let i=0;i<revisions.length;i++) {
            const row=revisions[i],previous=JSON.parse(row.previous_plan_json),remaining=JSON.parse(row.remaining_plan_json),excluded=JSON.parse(row.excluded_episode_ids_json);
            if(row.revision!==i+1 || !sameReleaseFiles(previous,prior.files) || row.checked_ms>row.revised_ms)return disposition;
            const narrowed=selectMissingFiles(prior.files,prior.targetIds,excluded);
            if(narrowed.state!=='missing_files' || !sameReleaseFiles(remaining,narrowed.files))return disposition;
            prior=canonicalFilePlan(remaining);
          }
          if(!sameReleaseFiles(prior.files,planned) || JSON.stringify(prior.targetIds)!==JSON.stringify(owned))return disposition;
          const universe=selections.getTorrentSelection(attempt.id);
          if(!universe || universe.torrentHash!==torrentHash || files.some(file=>!universe.files.some(item=>item.name===file.name&&item.size===file.size)))return disposition;
        } catch { return disposition; }
        receipt={revision,selection_json:JSON.stringify(control.selection)};
        recovered=true;
      }
      if(receipt?.revision!==revision)return null;
      const selected=JSON.parse(receipt.selection_json),preview=selected.preview;
      if(preview?.torrentHash!==torrentHash||!sameReleaseFiles(preview.files,files)||
          JSON.stringify([...preview.episodeIds].sort((a,b)=>a-b))!==JSON.stringify([...episodeIds].sort((a,b)=>a-b)))return null;
      const owned=activeAttemptEpisodes.all(attempt.id).map(row=>row.episode_id);
      if(!owned.length||owned.some(id=>!episodeIds.includes(id)))return null;
      const planned=planRows.all(attempt.id).map(readPlanFile);
      const expected=selectMissingFiles(preview.files,preview.episodeIds,preview.episodeIds.filter(id=>!owned.includes(id)));
      if(expected.state!=='missing_files'||!sameReleaseFiles(planned,expected.files))return null;
      if(recovered)db.prepare('INSERT INTO acquisition_release_choices VALUES (?,?,?)').run(attempt.id,revision,receipt.selection_json);
      return {torrentHash:attempt.torrent_hash,files:preview.files};
      });
    },
    // Read-only short circuit for a torrent this request already owns. A
    // matching claim can be reported busy without repeating the expensive
    // absence fence; it cannot authorize another dispatch or media action.
    getOwnedObservedCandidate({ requestId, candidate, episodeIds } = {}) {
      if (!validId(requestId) || !validId(candidate?.indexerId) ||
          typeof candidate.guid !== 'string' || !candidate.guid ||
          candidate.guid.length > MAX_RELEASE_GUID_LENGTH ||
          !Array.isArray(episodeIds) || episodeIds.length < 1 ||
          episodeIds.length > MAX_ACQUISITION_TARGETS || episodeIds.some((id) => !validId(id)) ||
          new Set(episodeIds).size !== episodeIds.length) {
        throw new TypeError('Invalid observed candidate lookup');
      }
      const request = requestRow.get(requestId);
      if (request?.status !== 'held' || episodeIds.some((id) =>
        !requestedEpisode.get(requestId, request.anidb_id, id))) return null;
      const digest = digestForCandidate(candidate, request.anidb_id, requestId);
      const existing = candidateRow.get(candidate.indexerId, digest);
      if (existing?.status !== 'torrent_observed' ||
          existing.request_id !== requestId ||
          existing.anidb_id !== request.anidb_id ||
          findRelease.get(existing.id) || findRejection.get(existing.id) ||
          findRetirement.get(existing.id) ||
          JSON.stringify(activeAttemptEpisodes.all(existing.id).map((row) =>
            row.episode_id)) !== JSON.stringify([...episodeIds].sort((a, b) =>
              a - b))) return null;
      return { state: 'owned_observed', attemptId: existing.id };
    },
    listPendingRemovalReview({ afterAttemptId = 0, limit = 20 } = {}) {
      if (!Number.isSafeInteger(afterAttemptId) || afterAttemptId < 0 || !validId(limit) || limit > 50) throw new TypeError('Invalid removal review page');
      return db.prepare(`SELECT a.id AS attemptId,a.request_id AS requestId,a.anidb_id AS anidbId,
        'removal_unconfirmed' AS reason,i.updated_ms AS observedMs
        FROM acquisition_stall_retirement_intents i JOIN acquisition_attempts a ON a.id=i.attempt_id
        WHERE i.status='delete_unknown' AND a.id>? AND a.status='torrent_observed'
          AND NOT EXISTS (SELECT 1 FROM acquisition_retirements r WHERE r.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM acquisition_prestart_mismatch_retirements r WHERE r.attempt_id=a.id)
        ORDER BY a.id LIMIT ?`).all(afterAttemptId,limit).map(row=>({...row}));
    },
    listRejectedNeedsReview({ afterAttemptId = 0, limit = 20 } = {}) {
      if (!Number.isSafeInteger(afterAttemptId) || afterAttemptId < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new TypeError('Invalid rejected review page');
      }
      return rejectedNeedsReview.all(afterAttemptId, limit).map((row) => ({ ...row }));
    },
    inspectRequestAttempts(requestId) {
      if (!validId(requestId)) throw new TypeError('Invalid request ID');
      return { state: attemptForRequest.get(requestId) ? 'attempt_present' : 'no_attempt' };
    },
    needsLegacyReleaseReselection(requestId) {
      if(!validId(requestId))throw new TypeError('Invalid request ID');
      if(!hasTable('acquisition_request_checks') || db.prepare(
        'SELECT reason FROM acquisition_request_checks WHERE request_id=?').get(requestId)?.reason!==
          'legacy_release_choice_reselection_required')return false;
      // A UI read never repairs or consumes consent. Verify the durable hold
      // still describes this choice so a successful reselection clears it.
      const row=db.prepare('SELECT anidb_id,release_control FROM requests WHERE id=?').get(requestId);
      if(!row?.release_control)return false;
      try {
        const control=JSON.parse(row.release_control),s=control.selection;
        if(control.phase!=='chosen' || !s?.candidate || !s.preview)return false;
        const attempt=candidateRow.get(s.candidate.indexerId,digestForCandidate(s.candidate,row.anidb_id,requestId));
        return Boolean(attempt?.request_id===requestId && attempt.status==='torrent_observed' &&
          attempt.torrent_hash===s.preview.torrentHash && !findRelease.get(attempt.id) &&
          !findRetirement.get(attempt.id) && !findRejection.get(attempt.id) &&
          !db.prepare('SELECT 1 FROM acquisition_release_choices WHERE attempt_id=?').get(attempt.id));
      } catch { return false; }
    },
    reserve({ requestId, candidate, episodeIds, parked, activeEpisodeIds = [], preparedHash, plannedFiles, availableEpisodeIds = [], unsentReplacements=[],
      evidencePolicy = 'strict', nowMs, restricted, futureOnlyEvidence, claimPreparedTorrent = false,
      missingEvidenceObservedMs, absentTorrentHash, absentTorrentObservedMs, absentPredecessorHashes = [], retainedTorrent }) {
      if (!validId(requestId) || !validTime(nowMs) ||
          !['strict', 'first_time_permissive'].includes(evidencePolicy) ||
          !validId(candidate?.indexerId) || typeof candidate.guid !== 'string' ||
          !candidate.guid || candidate.guid.length > MAX_RELEASE_GUID_LENGTH ||
          !Array.isArray(episodeIds) || episodeIds.length === 0 || episodeIds.length > MAX_ACQUISITION_TARGETS ||
          episodeIds.some((id) => !validId(id)) ||
          new Set(episodeIds).size !== episodeIds.length ||
          !Array.isArray(unsentReplacements)||unsentReplacements.length>MAX_ACQUISITION_TARGETS||
          unsentReplacements.some(r=>!validId(r?.attemptId)||!/^[a-f0-9]{64}$/.test(r?.revision))||
          new Set(unsentReplacements.map(r=>r.attemptId)).size!==unsentReplacements.length||
          !Array.isArray(activeEpisodeIds) || activeEpisodeIds.length > MAX_ACQUISITION_TARGETS ||
          activeEpisodeIds.some(id=>!validId(id)||episodeIds.includes(id)) ||
          new Set(activeEpisodeIds).size !== activeEpisodeIds.length) {
        throw new TypeError('Invalid acquisition reservation');
      }
      return transact(() => {
        const request = requestRow.get(requestId);
        if (!request || request.status !== 'held') return held('request_missing');
        const accessHold = requestAccessHold(db, requestId, restricted);
        if (accessHold) return held(accessHold);
        releaseExpiredRequestGroupPacks(db, nowMs);
        if (!selectedExtraReady.get(requestId, nowMs) ||
            readPackOwnedEpisodeIds(db, requestId).some(id => episodeIds.includes(id))) {
          return held('selected_extra_waiting');
        }
        // Exclusions based on another attempt are temporary observations, not
        // ownership proof. Recheck them under the same lock as new claims.
        if (activeEpisodeIds.some(id=>!requestedEpisode.get(requestId,request.anidb_id,id)||
          !busyTarget.get(request.anidb_id,id))) return held('active_claim_changed');
        let digest = digestForCandidate(candidate, request.anidb_id, requestId);
        if (episodeIds.some((id) => !requestedEpisode.get(requestId, request.anidb_id, id))) {
          return held('target_not_requested');
        }
        let existing = candidateRow.get(candidate.indexerId, digest);
        let completedPredecessors = [];
        const preparedNormalized = claimPreparedTorrent && validHash(preparedHash) ? preparedHash.toLowerCase() : null;
        const freshDownloaderAbsence = preparedNormalized && preparedNormalized === absentTorrentHash &&
          validTime(missingEvidenceObservedMs) && missingEvidenceObservedMs <= nowMs &&
          nowMs - missingEvidenceObservedMs <= 30_000 && validTime(absentTorrentObservedMs) &&
          absentTorrentObservedMs >= missingEvidenceObservedMs && absentTorrentObservedMs <= nowMs &&
          nowMs - absentTorrentObservedMs <= 30_000;
        // A proven exclusion in a completed pack does not consume the first
        // acquisition budget of another target. A history for those targets
        // still requires strict availability evidence.
        if (freshDownloaderAbsence &&
            (!existing || existing.request_id !== requestId) && Array.isArray(plannedFiles)) {
          completedPredecessors = findCompletedHashPredecessors({ preparedHash: preparedNormalized,
            request, episodeIds, plannedFiles, existing, absentTorrentObservedMs }) ?? [];
          if (completedPredecessors.length && episodeIds.some(id => availableEpisodeIds.includes(id))) {
            return held('target_already_available');
          }
          if (completedPredecessors.length && evidencePolicy === 'first_time_permissive' &&
              episodeIds.some(id => anyTargetHistory.get(request.anidb_id, id))) completedPredecessors = [];
          if (completedPredecessors.length && existing) {
            digest = createHash('sha256').update(JSON.stringify(['completed-hash-subset-v1', requestId, digest])).digest('hex');
            existing = candidateRow.get(candidate.indexerId, digest);
          }
        }
        let retained = null;
        if (retainedTorrent) {
          if (!preparedNormalized || completedPredecessors.length ||
              !Array.isArray(plannedFiles) || !validTime(missingEvidenceObservedMs) ||
              !validTime(retainedTorrent.observedAtMs) || nowMs-missingEvidenceObservedMs>30_000 ||
              retainedTorrent.observedAtMs<missingEvidenceObservedMs || retainedTorrent.observedAtMs>nowMs ||
              episodeIds.some(id=>availableEpisodeIds.includes(id))) return held('retained_pack_unverified');
          const previous=unfinishedRetainedPack(existing,{requestId,torrentHash:preparedNormalized,episodeIds,plannedFiles});
          if (!previous) {
            retained = inspectRetainedPredecessor({request,preparedHash:preparedNormalized,
              episodeIds,plannedFiles,existing,nowMs});
            const {evidence}=retainedTorrent;
            const expected = retained?.precedingAttempts;
            if (!expected?.length || JSON.stringify(expected)!==JSON.stringify(evidence?.precedingAttempts) ||
                !Number.isSafeInteger(evidence?.addedOn) ||
                (retained.firstAdded===undefined
                  ? (evidence.addedOn*1000<retained.latest.attempt_created_ms-999 ||
                     evidence.addedOn*1000>retained.latest.started_ms+999)
                  : retained.firstAdded!==evidence.addedOn) ||
                (evidencePolicy==='first_time_permissive' &&
                  episodeIds.some(id=>anyTargetHistory.get(request.anidb_id,id)))) return held('retained_pack_unverified');
            completedPredecessors=expected;
            if(existing){
              digest=createHash('sha256').update(JSON.stringify(['completed-hash-subset-v1',requestId,digest])).digest('hex');
              existing=candidateRow.get(candidate.indexerId,digest);
            }
          }
        }
        // Only this transaction can supply the already reserved file scope.
        // It cannot authorize a different owner, hash, target set or plan, and
        // the release gate still checks the current saved manual choice.
        let reservedFiles = [];
        if (existing?.status === 'reserved' && existing.request_id === requestId &&
            existing.anidb_id === request.anidb_id && existing.evidence_policy === evidencePolicy &&
            existing.expected_hash === preparedHash?.toLowerCase()) {
          const claimed = attemptEpisodes.all(existing.id).map(row => row.episode_id);
          const previous = planRows.all(existing.id).map(readPlanFile);
          if (JSON.stringify(claimed) === JSON.stringify([...episodeIds].sort((a,b)=>a-b))) reservedFiles = previous;
          else if (Array.isArray(availableEpisodeIds)) {
            const narrowed = selectMissingFiles(previous,claimed,availableEpisodeIds);
            if (narrowed.state === 'missing_files' &&
                JSON.stringify(narrowed.episodeIds) === JSON.stringify([...episodeIds].sort((a,b)=>a-b))) reservedFiles = narrowed.files;
          }
        }
        const selectionReason = releaseReservationGate(db,requestId,candidate,episodeIds,nowMs,preparedHash,plannedFiles,availableEpisodeIds,activeEpisodeIds,reservedFiles,futureOnlyEvidence);
        if (selectionReason) return held(selectionReason);
        if (existing && findRelease.get(existing.id)) return held('candidate_released');
        if (existing && findRejection.get(existing.id)) return held('candidate_rejected');
        if (existing && findRetirement.get(existing.id)) return held('candidate_retired');
        if (existing && findRecovery.get(existing.id)?.status === 'released') {
          return held('candidate_recovered');
        }
        if (existing?.status === 'reserved' &&
            JSON.stringify(attemptEpisodes.all(existing.id).map(row => row.episode_id)) !==
            JSON.stringify(activeAttemptEpisodes.all(existing.id).map(row => row.episode_id))) {
          return held('active_claim_changed');
        }
        if (existing && existing.request_id===requestId && existing.anidb_id===request.anidb_id &&
            existing.status==='reserved' && existing.evidence_policy===evidencePolicy && !findStart.get(existing.id) &&
            (existing.expected_hash===null || existing.expected_hash===preparedHash?.toLowerCase()) &&
            nowMs>=existing.updated_ms && Array.isArray(availableEpisodeIds) && Array.isArray(plannedFiles)) {
          const claimed=attemptEpisodes.all(existing.id).map(row=>row.episode_id);
          const removed=claimed.filter(id=>!episodeIds.includes(id));
          if (removed.length && removed.every(id=>availableEpisodeIds.includes(id)) && episodeIds.every(id=>claimed.includes(id))) {
            const fresh=canonicalFilePlan(plannedFiles);
            const previous=planRows.all(existing.id).map(readPlanFile);
            const narrowed=previous.length?selectMissingFiles(previous,claimed,availableEpisodeIds):null;
            const selection=selections.getTorrentSelection(existing.id);
            if (JSON.stringify(fresh.targetIds)===JSON.stringify([...episodeIds].sort((a,b)=>a-b)) &&
                (!previous.length || narrowed.state==='missing_files' && JSON.stringify(narrowed.files)===JSON.stringify(fresh.files)) &&
                (!selection || selection.torrentHash===preparedHash?.toLowerCase() && fresh.files.every(file=>selection.files.some(item=>item.name===file.name && item.size===file.size)))) {
              saveNarrowedSelection(existing.id,previous,fresh.files,removed,nowMs,nowMs,selection);
            }
          }
        }
        if (existing) {
          if (existing.request_id !== requestId || existing.anidb_id !== request.anidb_id ||
              existing.evidence_policy !== evidencePolicy ||
              (candidate.siblingEpisodeId && existing.expected_hash && !requiresFilenameProof.get(existing.id)) ||
              JSON.stringify(attemptEpisodes.all(existing.id).map(row => row.episode_id)) !==
              JSON.stringify([...episodeIds].sort((a, b) => a - b))) return held('candidate_claimed');
          if (claimPreparedTorrent && existing.status === 'reserved' && existing.expected_hash === null && validHash(preparedHash)) {
            if (nowMs < existing.updated_ms) return held('time_before_last_transition');
            const hash = preparedHash.toLowerCase();
            if (busyHash.get(hash, existing.id, request.anidb_id, '[]')) return held('candidate_hash_in_use');
            prepareAttempt(existing.id,hash,nowMs,candidate);
          }
          // An explicit re-selection needs the current exact reservation
          // gate before it can renew a receipt for the same unsent attempt.
          if (isProvablyUnsentReservation(db, existing, nowMs) &&
              (existing.expected_hash === null || existing.expected_hash === preparedHash?.toLowerCase()) &&
              !hasReservationPackBinding(db, existing.id)) {
            rememberReleaseChoice(existing.id, requestId, nowMs, true);
          }
          return { state: 'existing', attemptId: existing.id, status: existing.status };
        }
        if (episodeIds.some((id) => replacementAlreadyUsed.get(requestId,
          request.anidb_id, id))) return held('replacement_attempt_exhausted');
        const conflictsByEpisode = episodeIds.map(id => [id, busyTarget.get(request.anidb_id,id)?.attempt_id])
          .filter(([, attempt]) => attempt !== undefined);
        const completedReplacements = [];
        if (evidencePolicy === 'strict' && freshDownloaderAbsence && Array.isArray(absentPredecessorHashes)) {
          for (const [episodeId, attemptId] of conflictsByEpisode) {
            if (availableEpisodeIds.includes(episodeId)) return held('target_already_available');
            const old = replacementClaim(attemptId, request.anidb_id, episodeId, requestId, nowMs);
            if (old?.digest && (episodeIds.length!==1 || !Array.isArray(plannedFiles) ||
                JSON.stringify(canonicalFilePlan(plannedFiles).files)!==old.plan)) return held('replacement_scope_unverified');
            if (old && (!old.approved_hash || old.approved_hash===preparedNormalized) &&
                old.completed_ms <= missingEvidenceObservedMs &&
                (absentPredecessorHashes.includes(old.torrent_hash)) && old.torrent_hash !== preparedNormalized) {
              completedReplacements.push({ episodeId, attemptId, digest:old.digest });
            }
          }
        }
        if(parked) {
          const old=stalls.current(parked,nowMs);
          if(!old || old.state!=='stopping' || old.requestId!==requestId || old.hash===preparedNormalized ||
             completedPredecessors.length || completedReplacements.length || !freshDownloaderAbsence ||
             (evidencePolicy!=='strict' && findAttempt.get(old.attemptId).evidence_policy!=='first_time_permissive') ||
             !Array.isArray(plannedFiles) ||
             JSON.stringify(canonicalFilePlan(plannedFiles).targetIds)!==JSON.stringify(old.episodeIds) ||
             conflictsByEpisode.length!==episodeIds.length || old.episodeIds.length!==episodeIds.length ||
             conflictsByEpisode.some(([eid,aid])=>aid!==old.attemptId||availableEpisodeIds.includes(eid)||
               !old.episodeIds.includes(eid)))return held('stall_predecessor_changed');
        }
        const replaceableEpisodes = new Set(completedReplacements.map(row => row.episodeId));
        const conflicts = [...new Set(conflictsByEpisode.filter(([id]) => !parked && !replaceableEpisodes.has(id))
          .map(([, attempt]) => attempt))];
        const currentUnsent=new Set(conflicts.filter(id=>replaceableUnsent(id,requestId,episodeIds,nowMs) &&
          unsentReplacements.some(r=>r.attemptId===id&&r.revision===unsentRevision(id))));
        // Exempt only proven-unsent predecessors carrying a current snapshot.
        // Sent, ambiguous and historical unknown attempts still spend the
        // one uncertain-send budget, even when their claims are inactive.
        if(evidencePolicy==='first_time_permissive' && episodeIds.some(id=>
          historicalTarget.all(request.anidb_id,id).some(row=>row.attempt_id!==parked?.attemptId && !currentUnsent.has(row.attempt_id))))return held('uncertain_attempt_exhausted');
        if (completedReplacements.length &&
            (!Array.isArray(plannedFiles) || JSON.stringify(canonicalFilePlan(plannedFiles).targetIds) !==
              JSON.stringify([...episodeIds].sort((a,b)=>a-b)))) return held('file_plan_target_mismatch');
        if(conflicts.length){
          if(!validHash(preparedHash)||!Array.isArray(plannedFiles)||currentUnsent.size!==conflicts.length)return held('target_busy');
          const fresh=canonicalFilePlan(plannedFiles);
          if(JSON.stringify(fresh.targetIds)!==JSON.stringify([...episodeIds].sort((a,b)=>a-b)))return held('file_plan_target_mismatch');
          for(const oldId of conflicts){
            const old=findAttempt.get(oldId),plan=planRows.all(oldId).map(readPlanFile);
            const overlap = fresh.files.filter(file=>plan.some(p=>p.name===file.name));
            if(old.expected_hash===preparedHash.toLowerCase()&&plan.length&&
                !sameReleaseFiles(plan.filter(file=>overlap.some(p=>p.name===file.name)),overlap))return held('file_plan_conflict');
          }
        }
        // The downloader observation and this write can be separated by
        // another request. Reserve the exact hash with its targets.
        const normalizedHash = claimPreparedTorrent && validHash(preparedHash) ? preparedHash.toLowerCase() : null;
        if (normalizedHash && busyHash.get(normalizedHash, 0, request.anidb_id, JSON.stringify([...currentUnsent, ...completedPredecessors]))) {
          return held('candidate_hash_in_use');
        }
        if (normalizedHash && awaitsCompatibleSeasonTransfer(db, { requestId, torrentHash: normalizedHash, nowMs })) {
          return held('compatible_transfer_pending');
        }
        const id = Number(insertAttempt.run(allocateDurableId(db, 'acquisition_attempts'), requestId, request.anidb_id, candidate.indexerId,
          digest, evidencePolicy, nowMs, nowMs).lastInsertRowid);
        const preference = db.prepare("PRAGMA table_info(requests)").all().some(c=>c.name==='release_control')
          ? readReleaseControl(db,requestId,nowMs).preference : null;
        const audio = candidate.selectionPolicy?.allowEnglishDub === true ? 'english' :
          preference?.audio === 'dual' ? 'dual' : 'japanese';
        db.prepare('INSERT INTO acquisition_track_policy VALUES (?,?,?)')
          .run(id,audio,Number(candidate.selectionPolicy?.allowUhd===true));
        if (completedPredecessors.length) {
          const base = createHash('sha256').update(canonicalReleaseGuid(candidate.guid, candidate.indexerId)).digest('hex');
          if (retained) insertRetained.run(id,base,retainedTorrent.observedAtMs,JSON.stringify(retainedTorrent.evidence));
          else recordHashReuse.run(id,requestId,candidate.indexerId,base,JSON.stringify(completedPredecessors),absentTorrentObservedMs);
        }
        if(parked){
          stalls.finish(parked,id);
          insertRetirement.run(parked.attemptId,parked.hash,'stalled_download',nowMs);
          deactivateClaims.run(parked.attemptId);
          touchAttempt.run(nowMs,parked.attemptId);
        }
        for(const oldId of conflicts){
          insertRelease.run(oldId,nowMs);deactivateClaims.run(oldId);bonuses.deactivateBonuses(oldId,nowMs);
          db.prepare('INSERT INTO acquisition_unsent_replacements VALUES (?,?,?,?)').run(oldId,id,preparedHash.toLowerCase(),nowMs);
        }
        for (const { episodeId, attemptId, digest } of completedReplacements) {
          if(digest) journalNativeReplacement(id,attemptId,episodeId,digest);
          replacePublishedClaim.run(attemptId, request.anidb_id, episodeId);
          recordPublishedReplacement.run(attemptId, episodeId, id, missingEvidenceObservedMs);
        }
        if (normalizedHash) prepareAttempt(id,normalizedHash,nowMs,candidate);
        for (const episodeId of episodeIds) claimTarget.run(id, request.anidb_id, episodeId);
        rememberReleaseChoice(id,requestId,nowMs);
        return { state: 'reserved', attemptId: id };
      });
    },
    releaseReserved({ attemptId, nowMs }) {
      if (!validId(attemptId) || !validTime(nowMs)) throw new TypeError('Invalid release intent');
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return { state: 'released_pre_dispatch' };
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        if (row.status !== 'reserved' || row.expected_hash !== null || findStart.get(attemptId)) {
          return held('candidate_bound_or_sent');
        }
        insertRelease.run(attemptId, nowMs);
        deactivateClaims.run(attemptId);
        bonuses.deactivateBonuses(attemptId,nowMs);
        return { state: 'released_pre_dispatch' };
      });
    },
    requestPrestartMismatchRetirement({ attemptId, hash, nowMs, satisfiedPack }) {
      if (validId(attemptId) && getRetainedPack(attemptId)) return held('retained_pack_retirement_unsafe');
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid prestart mismatch retirement request');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash ||
            row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        if (row.status !== 'torrent_observed' || findStart.get(attemptId) ||
            findRelease.get(attemptId) || findRejection.get(attemptId) ||
            findRetirement.get(attemptId) || nowMs < row.updated_ms ||
            (handoffTable.get() && db.prepare(
              'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) ||
            (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='completion_checks'").get() &&
              db.prepare('SELECT 1 FROM completion_checks WHERE attempt_id=?').get(attemptId))) {
          return held('prestart_state_changed');
        }
        const existing = findStallIntent.get(attemptId);
        const satisfied = satisfiedPack && hasFreshPackCoverage(row.request_id, satisfiedPack, nowMs, attemptId) &&
          satisfiedPack.checkedMs >= row.updated_ms && getBoundRequestGroupPack(db, row.request_id, attemptId);
        if (satisfiedPack && !satisfied) return held('availability_evidence_stale');
        if (satisfied && (!existing || existing.status === 'requested' && existing.satisfied_checked_ms !== null)) {
          if (!existing) insertStallIntent.run(attemptId, normalizedHash, nowMs, nowMs, 0);
          db.prepare(`UPDATE acquisition_stall_retirement_intents SET satisfied_checked_ms=?,updated_ms=?
            WHERE attempt_id=? AND torrent_hash=? AND status='requested'`)
            .run(satisfiedPack.checkedMs, nowMs, attemptId, normalizedHash);
          return { state: 'retirement_requested' };
        }
        if (existing) return existing.torrent_hash === normalizedHash
          ? { state: existing.status === 'requested'
            ? 'retirement_requested' : 'delete_unknown' }
          : held('torrent_conflict');
        const basis = prestartRetirementBasis(attemptId);
        if (!basis) return held('mismatch_not_recorded');
        insertStallIntent.run(attemptId, normalizedHash, nowMs, nowMs,
          Number(basis === 'owner_unavailable'));
        return { state: 'retirement_requested' };
      });
    },
    beginPrestartMismatchDelete({ attemptId, hash, nowMs, preserveRegistration=false }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid prestart mismatch delete intent');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash ||
            row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        const intent = findStallIntent.get(attemptId);
        if (intent?.torrent_hash !== normalizedHash) {
          return held('retirement_not_requested');
        }
        if (row.status !== 'torrent_observed' || findStart.get(attemptId) ||
            findRetirement.get(attemptId) || nowMs < row.updated_ms ||
            nowMs < intent.updated_ms) return held('prestart_state_changed');
        if (intent.status === 'delete_unknown') {
          return { state: 'delete_unknown', sendNow: false };
        }
        const basis = intent.satisfied_checked_ms !== null && nowMs - intent.satisfied_checked_ms <= 30_000 &&
          intent.satisfied_checked_ms >= row.updated_ms && !requestAccessHold(db, row.request_id, false) &&
          getBoundRequestGroupPack(db, row.request_id, attemptId) ? 'satisfied_pack' : prestartRetirementBasis(attemptId);
        if (!basis || (intent.owner_unavailable && basis !== 'owner_unavailable')) {
          return held('prestart_state_changed');
        }
        if (preserveRegistration || intent.satisfied_checked_ms!==null) {
          if (!preserveRegistration || basis!=='satisfied_pack' || findRelease.get(attemptId) ||
              findRejection.get(attemptId) || getRetainedPack(attemptId) ||
              ['pure_move_intents','handoff_intents','completion_checks','native_completion_checks','pure_move_completion_checks','shoko_rescan_files']
                .some(name=>hasTable(name)&&db.prepare('SELECT 1 FROM '+name+' WHERE attempt_id=?').get(attemptId)))
            return held('prestart_state_changed');
          // All regular targets became available. Preserve the stopped
          // registration and let separately requested extras fall back.
          insertRetirement.run(attemptId,normalizedHash,'policy_reset',nowMs);
          insertPrestartMismatchRetirement.run(attemptId,nowMs);
          cancelStallIntent.run(attemptId,normalizedHash);
          deactivateClaims.run(attemptId);
          bonuses.deactivateBonuses(attemptId,nowMs);
          touchAttempt.run(nowMs,attemptId);
          return {state:'retired_prestart_mismatch'};
        }
        return beginStallDelete.run(nowMs, attemptId, normalizedHash).changes === 1
          ? { state: 'delete_unknown', sendNow: true }
          : held('retirement_conflict');
      });
    },
    // An external coordinator must first prove the exact stopped torrent is
    // absent and its staging leaf empty. This only retires a previously saved
    // wrong-installment attempt that never crossed Negev's start boundary.
    retirePrestartMismatch({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid prestart mismatch retirement');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash ||
            row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        if (findPrestartMismatchRetirement.get(attemptId)) {
          return { state: 'retired_prestart_mismatch' };
        }
        if (row.status !== 'torrent_observed' || findStart.get(attemptId) ||
            findRelease.get(attemptId) || findRejection.get(attemptId) ||
            findRetirement.get(attemptId) ||
            (handoffTable.get() && db.prepare(
              'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) ||
            (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='completion_checks'").get() &&
              db.prepare('SELECT 1 FROM completion_checks WHERE attempt_id=?').get(attemptId))) {
          return held('prestart_state_changed');
        }
        const intent = findStallIntent.get(attemptId);
        const basis = intent?.satisfied_checked_ms != null ? 'satisfied_pack' : intent?.owner_unavailable && orphanRelease(attemptId)
          ? 'operator_release' : prestartRetirementBasis(attemptId);
        if (!basis) return held('mismatch_not_recorded');
        if (intent?.torrent_hash !== normalizedHash ||
            intent.status !== 'delete_unknown') {
          return held('retirement_not_requested');
        }
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        // An admin release says nothing about the file's identity: retire it
        // as a policy reset so the same release can be chosen again later.
        insertRetirement.run(attemptId, normalizedHash,
          basis === 'mismatch' ? 'file_wrong_identity' : 'policy_reset', nowMs);
        insertPrestartMismatchRetirement.run(attemptId, nowMs);
        deactivateClaims.run(attemptId);
        bonuses.deactivateBonuses(attemptId,nowMs);
        touchAttempt.run(nowMs, attemptId);
        return { state: 'retired_prestart_mismatch' };
      });
    },
    // Wrong AniDB identity is a terminal result for this exact candidate.
    // Keep claims active until a separately proved torrent/staging retirement;
    // otherwise a second grab could race with media still on disk.
    recordTerminalRejection({ attemptId, hash, reason, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) ||
          reason !== 'file_wrong_identity' || !validTime(nowMs)) {
        throw new TypeError('Invalid terminal rejection');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return held('candidate_released');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash || row.torrent_hash !== normalizedHash) {
          return held('torrent_conflict');
        }
        if (findRetirement.get(attemptId)) return { state: 'retired_rejected' };
        const existing = findRejection.get(attemptId);
        if (existing) return existing.torrent_hash === normalizedHash &&
          existing.reason === reason
          ? { state: 'rejected_held', reason } : held('rejection_conflict');
        if (row.status !== 'torrent_observed' ||
            findStart.get(attemptId)?.torrent_hash !== normalizedHash) {
          return held('start_intent_missing');
        }
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        if (handoffTable.get() && db.prepare(
          'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        insertRejection.run(attemptId, normalizedHash, reason, nowMs);
        return { state: 'rejected_held', reason };
      });
    },
    // Called only after an authenticated observer has proved that the exact
    // rejected torrent is absent. This ledger transition never touches files.
    retireRejected({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid rejected-torrent retirement');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash || row.torrent_hash !== normalizedHash) {
          return held('torrent_conflict');
        }
        const rejected = findRejection.get(attemptId);
        if (!rejected || rejected.torrent_hash !== normalizedHash) {
          return held('candidate_not_rejected');
        }
        const existing = findRetirement.get(attemptId);
        if (existing) return existing.torrent_hash === normalizedHash
          ? { state: 'retired_rejected' } : held('torrent_conflict');
        if (findRelease.get(attemptId) || nowMs < row.updated_ms ||
            nowMs < rejected.rejected_ms) return held('retirement_conflict');
        if (handoffTable.get() && db.prepare(
          'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        insertRetirement.run(attemptId, normalizedHash, 'file_wrong_identity', nowMs);
        deactivateClaims.run(attemptId);
        bonuses.deactivateBonuses(attemptId,nowMs);
        touchAttempt.run(nowMs, attemptId);
        return { state: 'retired_rejected' };
      });
    },
    requestStalledRetirement() { return held('destructive_retirement_disabled'); },
    getStalledRetirementIntent(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid attempt ID');
      const row = findStallIntent.get(attemptId);
      return row ? { hash: row.torrent_hash, status: row.status } : null;
    },
    getSatisfiedPackRetirement(attemptId) {
      const intent = findStallIntent.get(attemptId);
      return intent?.satisfied_checked_ms != null ? intent.status : null;
    },
    cancelStalledRetirement({ attemptId, hash }) {
      if (!validId(attemptId) || !validHash(hash)) {
        throw new TypeError('Invalid stalled retirement cancellation');
      }
      return transact(() => {
        const row = findStallIntent.get(attemptId);
        if (!row) return { state: 'retirement_cancelled' };
        const normalizedHash = hash.toLowerCase();
        if (row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        if (row.status !== 'requested') return held('delete_already_possible');
        return cancelStallIntent.run(attemptId, normalizedHash).changes === 1
          ? { state: 'retirement_cancelled' } : held('retirement_conflict');
      });
    },
    beginStalledDelete() { return held('destructive_retirement_disabled'); },
    // Only a caller that has proved this exact torrent absent and its staging
    // leaf empty may make this transition. No file or provider action occurs here.
    retireStalled({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid stalled-torrent retirement');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash ||
            row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        const existing = findRetirement.get(attemptId);
        if (existing) return existing.torrent_hash === normalizedHash &&
          existing.reason === 'stalled_download'
          ? { state: 'retired_stalled' } : held('retirement_conflict');
        if (findRelease.get(attemptId) || findRejection.get(attemptId) ||
            row.status !== 'torrent_observed' || nowMs < row.updated_ms) {
          return held('retirement_conflict');
        }
        if (findStart.get(attemptId)?.torrent_hash !== normalizedHash) {
          return held('start_intent_missing');
        }
        const intent = findStallIntent.get(attemptId);
        if (intent?.torrent_hash !== normalizedHash) {
          return held('retirement_not_requested');
        }
        if (intent.status !== 'delete_unknown') return held('delete_intent_missing');
        if (handoffTable.get() && db.prepare(
          'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        if (hasReservationPackBinding(db,attemptId) || getRetainedPack(attemptId) ||
            db.prepare('SELECT 1 FROM acquisition_bonus_files WHERE attempt_id=?').get(attemptId) ||
            ['pure_move_intents','shoko_rescan_files','pure_move_publish_checks',
              'completion_checks','native_completion_checks','pure_move_completion_checks'].some(table =>
                db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
                db.prepare('SELECT 1 FROM '+table+' WHERE attempt_id=?'+
                  (table.endsWith('completion_checks') ? " AND (state IS NULL OR state!='held')" : '')).get(attemptId))) {
          return held('retirement_conflict');
        }
        insertRetirement.run(attemptId, normalizedHash, 'stalled_download', nowMs);
        deactivateClaims.run(attemptId);
        bonuses.deactivateBonuses(attemptId,nowMs);
        touchAttempt.run(nowMs, attemptId);
        return { state: 'retired_stalled' };
      });
    },
    requestMediaRetirement({ attemptId, hash, reason, nowMs }) {
      if (validId(attemptId) && getRetainedPack(attemptId)) return held('retained_pack_retirement_unsafe');
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs) ||
          !['japanese_audio_missing','english_full_subtitles_missing',
            'outside_quality_profile','audio_language_unverified',
            'resolution_unavailable','media_tracks_unverified'].includes(reason)) {
        throw new TypeError('Invalid media retirement request');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash ||
            row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        const existing = findMediaIntent.get(attemptId);
        if (existing) return existing.torrent_hash === normalizedHash &&
          existing.reason === reason
          ? { state: existing.status === 'requested'
            ? 'retirement_requested' : 'delete_unknown' }
          : held('retirement_conflict');
        if (row.status !== 'torrent_observed' ||
            findStart.get(attemptId)?.torrent_hash !== normalizedHash ||
            findRelease.get(attemptId) || findRejection.get(attemptId) ||
            findRetirement.get(attemptId) || findStallIntent.get(attemptId) ||
            nowMs < row.updated_ms) return held('retirement_conflict');
        if (handoffTable.get() && db.prepare(
          'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pure_move_intents'").get() &&
            db.prepare('SELECT 1 FROM pure_move_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        insertMediaIntent.run(attemptId, normalizedHash, reason, nowMs, nowMs);
        return { state: 'retirement_requested' };
      });
    },
    getMediaRetirementIntent(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid attempt ID');
      const row = findMediaIntent.get(attemptId);
      return row ? { hash: row.torrent_hash, reason: row.reason,
        status: row.status } : null;
    },
    beginMediaDelete({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid media delete intent');
      }
      return transact(() => {
        const row = findMediaIntent.get(attemptId);
        const normalizedHash = hash.toLowerCase();
        if (!row) return held('retirement_not_requested');
        if (row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        if (findRetirement.get(attemptId)) return held('already_retired');
        if (row.status === 'delete_unknown') {
          return { state: 'delete_unknown', sendNow: false };
        }
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        return beginMediaDelete.run(nowMs, attemptId, normalizedHash).changes === 1
          ? { state: 'delete_unknown', sendNow: true }
          : held('retirement_conflict');
      });
    },
    // Only an explicit authenticated HTTP 403 response proves the delete was
    // rejected rather than timing out. The caller may then renew and retry.
    resetMediaDeleteAfterRejection({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid media delete rejection');
      }
      return transact(() => {
        const normalizedHash = hash.toLowerCase();
        const intent = findMediaIntent.get(attemptId);
        if (intent?.torrent_hash !== normalizedHash ||
            intent.status !== 'delete_unknown' ||
            findRetirement.get(attemptId) || nowMs < intent.updated_ms) {
          return held('retirement_conflict');
        }
        return resetRejectedMediaDelete.run(nowMs, attemptId,
          normalizedHash).changes === 1
          ? { state: 'retirement_requested' } : held('retirement_conflict');
      });
    },
    retireMedia({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid media retirement');
      }
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash !== normalizedHash ||
            row.torrent_hash !== normalizedHash) return held('torrent_conflict');
        const existing = findRetirement.get(attemptId);
        if (existing) return existing.torrent_hash === normalizedHash &&
          existing.reason === 'media_tracks_unsuitable'
          ? { state: 'retired_media' } : held('retirement_conflict');
        const intent = findMediaIntent.get(attemptId);
        if (!intent || intent.torrent_hash !== normalizedHash) {
          return held('retirement_not_requested');
        }
        if (intent.status !== 'delete_unknown') return held('delete_intent_missing');
        if (row.status !== 'torrent_observed' ||
            findStart.get(attemptId)?.torrent_hash !== normalizedHash ||
            findRelease.get(attemptId) || findRejection.get(attemptId) ||
            nowMs < row.updated_ms || nowMs < intent.updated_ms) {
          return held('retirement_conflict');
        }
        if (handoffTable.get() && db.prepare(
          'SELECT 1 FROM handoff_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pure_move_intents'").get() &&
            db.prepare('SELECT 1 FROM pure_move_intents WHERE attempt_id=?').get(attemptId)) {
          return held('handoff_already_recorded');
        }
        insertRetirement.run(attemptId, normalizedHash,
          'media_tracks_unsuitable', nowMs);
        deactivateClaims.run(attemptId);
        bonuses.deactivateBonuses(attemptId,nowMs);
        touchAttempt.run(nowMs, attemptId);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_request_checks'").get()) {
          db.prepare(`UPDATE acquisition_request_checks SET state='held',
            reason='reconciled_observed_attempts',attempt_id=NULL,
            next_due_ms=?,candidate_offset=0,candidate_fingerprint=NULL
            WHERE request_id=? AND state IS NOT NULL`)
            .run(nowMs, row.request_id);
        }
        return { state: 'retired_media' };
      });
    },
    bindPreparedTorrent({ attemptId, candidate, hash, nowMs }) {
      if (!validId(attemptId) || !validId(candidate?.indexerId) ||
          typeof candidate.guid !== 'string' || !candidate.guid || candidate.guid.length > MAX_RELEASE_GUID_LENGTH ||
          typeof hash !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(hash) ||
          !validTime(nowMs)) throw new TypeError('Invalid prepared torrent');
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return held('candidate_released');
        if (findRejection.get(attemptId)) return held('candidate_rejected');
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        const digest = digestForCandidate(candidate, row.anidb_id, row.request_id);
        if (row.indexer_id !== candidate.indexerId || row.candidate_digest !== digest) {
          return held('candidate_mismatch');
        }
        const normalizedHash = hash.toLowerCase();
        if (row.expected_hash && row.expected_hash !== normalizedHash) return held('torrent_conflict');
        if (busyHash.get(normalizedHash, attemptId, row.anidb_id, reusedPredecessors.get(attemptId)?.preceding_attempts_json ?? '[]')) return held('torrent_claimed');
        if (row.status === 'reserved' && !row.expected_hash) {
          prepareAttempt(attemptId,normalizedHash,nowMs,candidate);
          return { state: 'prepared', expectedHash: normalizedHash };
        }
        if (row.status === 'reserved') return { state: 'prepared', expectedHash: normalizedHash };
        return { state: row.status, expectedHash: normalizedHash };
      });
    },
    reviseUnstartedSelection({ attemptId, hash, expectedPlan, availableEpisodeIds, checkedMs, nowMs, restricted }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs) || !validTime(checkedMs) ||
          !Array.isArray(availableEpisodeIds) || availableEpisodeIds.some(id=>!validId(id)) ||
          new Set(availableEpisodeIds).size!==availableEpisodeIds.length) throw new TypeError('Invalid selection revision');
      const expected = canonicalFilePlan(expectedPlan);
      return transact(() => {
        const row=findAttempt.get(attemptId);
        if (!row || row.status!=='torrent_observed' || row.torrent_hash!==hash.toLowerCase() ||
            findStart.get(attemptId) || findRelease.get(attemptId) || findRejection.get(attemptId) ||
            findRetirement.get(attemptId) || findStallIntent.get(attemptId)) return held('selection_not_revisable');
        if (nowMs<row.updated_ms || nowMs<checkedMs || nowMs-checkedMs>30_000) return held('availability_evidence_stale');
        const request=requestRow.get(row.request_id);
        if (!request || request.status!=='held') return held('request_missing');
        const accessHold=requestAccessHold(db,row.request_id,restricted);
        if (accessHold) return held(accessHold);
        const ids=attemptEpisodes.all(attemptId).map(item=>item.episode_id);
        const stored=planRows.all(attemptId).map(readPlanFile);
        if (JSON.stringify(stored)!==JSON.stringify(expected.files) ||
            JSON.stringify(ids)!==JSON.stringify(expected.targetIds) ||
            availableEpisodeIds.some(id=>!ids.includes(id))) return held('file_plan_changed');
        const remaining=selectMissingFiles(stored,ids,availableEpisodeIds);
        if (remaining.state!=='missing_files') return remaining;
        if (!remaining.excludedFiles.length) return held('file_plan_unchanged');
        const selection=selections.getTorrentSelection(attemptId);
        if (!selection || selection.torrentHash!==hash.toLowerCase() || stored.some(file=>
            !selection.files.some(item=>item.name===file.name && item.size===file.size))) return held('torrent_selection_conflict');
        saveNarrowedSelection(attemptId,stored,remaining.files,remaining.excludedEpisodeIds,checkedMs,nowMs,selection);
        return {state:'selection_revised'};
      });
    },
    recordFilePlan({ attemptId, hash, plannedFiles, nowMs }) {
      if (!validId(attemptId) || !validHash(hash) || !validTime(nowMs)) {
        throw new TypeError('Invalid file plan intent');
      }
      const plan = canonicalFilePlan(plannedFiles);
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return held('candidate_released');
        if (findRejection.get(attemptId)) return held('candidate_rejected');
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        if (row.expected_hash !== hash.toLowerCase()) return held('torrent_conflict');
        const claimed = attemptEpisodes.all(attemptId).map((item) => item.episode_id);
        if (JSON.stringify(claimed) !== JSON.stringify(plan.targetIds)) {
          return held('file_plan_target_mismatch');
        }
        const stored = planRows.all(attemptId).map(readPlanFile);
        if (stored.length) return JSON.stringify(stored) === JSON.stringify(plan.files)
          ? { state: 'planned' } : held('file_plan_conflict');
        if (row.status !== 'reserved') return held('file_plan_missing_after_dispatch');
        // Older versions only accept a target array. They must hold this
        // plan on rollback because they cannot enforce the content digest.
        for (const file of plan.files) insertPlan.run(attemptId, file.name, file.size,
          JSON.stringify(file.registeredEd2k ?
            { episodeIds: file.episodeIds, registeredEd2k: file.registeredEd2k } : file.episodeIds));
        touchAttempt.run(nowMs, attemptId);
        return { state: 'planned' };
      });
    },
    getTrackPolicy(attemptId) {
      const row=db.prepare('SELECT audio,uhd FROM acquisition_track_policy WHERE attempt_id=?').get(attemptId);
      return row && {english:row.audio==='english',dual:row.audio==='dual',allowUhd:!!row.uhd};
    },
    linkedNames(anidbId) {
      if (!validId(anidbId) || !hasTable('shoko_rescan_files')) return [];
      return db.prepare(`SELECT f.file_name FROM acquisition_attempts a
        JOIN shoko_rescan_files f ON f.attempt_id=a.id
        WHERE a.anidb_id=? AND f.status='linked'
          AND EXISTS (SELECT 1 FROM acquisition_target_claims c
            WHERE c.attempt_id=a.id AND c.active=1 AND c.anidb_id=a.anidb_id)
        ORDER BY a.id DESC, f.file_name LIMIT 32`).all(anidbId).map(row=>row.file_name);
    },
    getFilePlan(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid attempt ID');
      if (!findAttempt.get(attemptId)) return null;
      const rows = planRows.all(attemptId);
      if (!rows.length) return null;
      try {
        const files = rows.map(readPlanFile);
        const plan = canonicalFilePlan(files);
        return JSON.stringify(plan.targetIds) === JSON.stringify(
          attemptEpisodes.all(attemptId).map((item) => item.episode_id)) ? plan.files : null;
      } catch { return null; }
    },
    nativeDelivery(attemptId) {
      return db.prepare('SELECT torrent_hash AS hash,save_path AS savePath,download_path AS downloadPath FROM native_deliveries WHERE attempt_id=?').get(attemptId);
    },
    recordNativeCompletion(attemptId, expected, nowMs) {
      return transact(() => {
        const delivery = this.nativeDelivery(attemptId);
        if (!validTime(nowMs) || !delivery || delivery.hash !== expected.hash ||
            delivery.savePath !== expected.savePath || delivery.downloadPath !== expected.downloadPath ||
            findStart.get(attemptId)?.torrent_hash !== delivery.hash ||
            findAttempt.get(attemptId)?.torrent_hash !== delivery.hash ||
            findRelease.get(attemptId) || findRejection.get(attemptId)) return held('ownership_changed');
        db.prepare('INSERT INTO native_completions VALUES (?,?) ON CONFLICT DO NOTHING').run(attemptId,nowMs);
        return {state:'download_complete'};
      });
    },
    beginDispatch({ attemptId, delivery, storage, nowMs, restricted, futureOnlyEvidence }) {
      if (!validId(attemptId) || !validTime(nowMs)) throw new TypeError('Invalid dispatch intent');
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return held('candidate_released');
        if (findRejection.get(attemptId)) return held('candidate_rejected');
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        if (row.status === 'reserved' && !row.expected_hash) return held('torrent_not_prepared');
        if (row.status === 'reserved') {
          if (requestRow.get(row.request_id)?.status !== 'held') return held('request_missing');
          const accessHold = requestAccessHold(db, row.request_id, restricted);
          if (accessHold) return held(accessHold);
          const consentHold = dispatchReleaseHold(row, nowMs, futureOnlyEvidence);
          if (consentHold) return held(consentHold);
          const capacityHold=ops.check(attemptId,storage);
          if(capacityHold)return held(capacityHold);
          return withNativeFence(row,nowMs,delivery,()=>{
            if (delivery?.downloadPath !== undefined) {
              if (delivery.hash !== row.expected_hash || delivery.savePath === delivery.downloadPath)
                return held('storage_path_changed');
              db.prepare('INSERT INTO native_deliveries VALUES (?,?,?,?)').run(
                attemptId, delivery.hash, delivery.savePath, delivery.downloadPath);
            }
            begin.run(nowMs, attemptId);
            return { state: 'dispatch_unknown', sendNow: true };
          });
        }
        return { state: row.status, sendNow: false };
      });
    },
    rejectDispatch({attemptId,candidate,hash,nowMs,httpStatus}={}) {
      if(!validId(attemptId)||!validId(candidate?.indexerId)||typeof candidate?.guid!=='string'||!candidate.guid||
        candidate.guid.length>MAX_RELEASE_GUID_LENGTH||!validHash(hash)||!validTime(nowMs)||httpStatus!==403)throw new TypeError('Invalid definitive dispatch refusal');
      return transact(()=>{
        const row=findAttempt.get(attemptId),prior=findDispatchRefusal.get(attemptId);
        const base=createHash('sha256').update(canonicalReleaseGuid(candidate.guid,candidate.indexerId)).digest('hex');
        if(prior) {
          if(prior.indexer_id!==candidate.indexerId||prior.candidate_base!==base)return held('candidate_conflict');
          return prior.torrent_hash===hash.toLowerCase()?{state:'dispatch_rejected'}:held('torrent_conflict');
        }
        if(!row||row.indexer_id!==candidate.indexerId||row.candidate_digest!==digestForCandidate(candidate, row.anidb_id, row.request_id))return held('candidate_conflict');
        if(row.status!=='dispatch_unknown'||row.torrent_hash!==null||row.expected_hash!==hash.toLowerCase()||findStart.get(attemptId)||findRelease.get(attemptId)||findRejection.get(attemptId))return held('dispatch_not_rejectable');
        if(nowMs<row.updated_ms)return held('time_before_last_transition');
        db.prepare('INSERT INTO acquisition_dispatch_refusals VALUES(?,?,?,?,?,?,403)').run(attemptId,row.anidb_id,row.indexer_id,base,hash.toLowerCase(),nowMs);
        insertRelease.run(attemptId,nowMs);deactivateClaims.run(attemptId);bonuses.deactivateBonuses(attemptId,nowMs);
        return {state:'dispatch_rejected'};
      });
    },
    recordTorrent({ attemptId, hash, nowMs }) {
      if (!validId(attemptId) || typeof hash !== 'string' ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(hash) ||
          !validTime(nowMs)) throw new TypeError('Invalid torrent observation');
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return held('candidate_released');
        if (findRejection.get(attemptId)) return held('candidate_rejected');
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        if (!row.expected_hash || row.expected_hash !== hash.toLowerCase()) return held('torrent_conflict');
        if (row.status === 'torrent_observed') return row.torrent_hash === hash.toLowerCase()
          ? { state: 'torrent_observed' } : held('torrent_conflict');
        if (row.status !== 'dispatch_unknown') return held('dispatch_not_recorded');
        observe.run(hash.toLowerCase(), nowMs, attemptId);
        return { state: 'torrent_observed' };
      });
    },
    beginStart({ attemptId, storage, hash, manifestDigest, nowMs, sendToken = null, restricted, futureOnlyEvidence }) {
      if (!validId(attemptId) || typeof hash !== 'string' ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(hash) ||
          typeof manifestDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(manifestDigest) ||
          !validTime(nowMs)) throw new TypeError('Invalid start intent');
      if(sendToken!==null && (typeof sendToken!=='string'|| !/^[a-f0-9-]{36}$/.test(sendToken))) throw new TypeError('Invalid start token');
      return transact(() => {
        const row = findAttempt.get(attemptId);
        if (!row) return held('attempt_missing');
        if (findRelease.get(attemptId)) return held('candidate_released');
        if (findRejection.get(attemptId)) return held('candidate_rejected');
        if (findStallIntent.get(attemptId)) return held('retirement_requested');
        if (nowMs < row.updated_ms) return held('time_before_last_transition');
        const normalizedHash = hash.toLowerCase();
        const normalizedDigest = manifestDigest.toLowerCase();
        if (row.expected_hash && row.expected_hash !== normalizedHash) return held('torrent_conflict');
        if (row.status !== 'torrent_observed' || row.torrent_hash !== normalizedHash) {
          return held('torrent_not_observed');
        }
        const retained = getRetainedPack(attemptId);
        if (retained && (retained.phase!=='attached' || !retained.pathEvidence)) return held('retained_pack_changed');
        const existing = findStart.get(attemptId);
        if (existing) {
          if (existing.torrent_hash !== normalizedHash) return held('torrent_conflict');
          if (existing.manifest_digest !== normalizedDigest) return held('start_manifest_conflict');
          return { state: existing.status, sendNow: false };
        }
        const accessHold = requestAccessHold(db, row.request_id, restricted);
          if (accessHold) return held(accessHold);
        if (db.prepare('PRAGMA table_info(requests)').all().some(column => column.name === 'release_control')) {
          const control = readReleaseControl(db, row.request_id, nowMs);
          const mismatch=subscriptionHold(row,control);
          if(mismatch)return held(mismatch);
          const episodes = activeAttemptEpisodes.all(attemptId).map(claim => claim.episode_id);
          const consentHold = futureOnlyDispatchHold(control, episodes, futureOnlyEvidence);
          if (consentHold) return held(consentHold);
        }
        const capacityHold=ops.check(attemptId,storage);
        if(capacityHold)return held(capacityHold);
        return withNativeFence(row,nowMs,null,()=>{
          insertStart.run(attemptId, normalizedHash, normalizedDigest, nowMs, nowMs);
          db.prepare('UPDATE acquisition_starts SET send_token=? WHERE attempt_id=?').run(sendToken,attemptId);
          return { state: 'start_unknown', sendNow: true };
        });
      });
    },
    rejectStart({attemptId, hash, manifestDigest, sendToken, nowMs}) {
      if(!validId(attemptId)||!validTime(nowMs)||typeof sendToken!=='string'||!/^[a-f0-9-]{36}$/.test(sendToken)) throw new TypeError('Invalid start rejection');
      return transact(()=>{
        const row=db.prepare("SELECT * FROM acquisition_starts WHERE attempt_id=? AND status='start_unknown' AND send_token=? AND torrent_hash=? AND manifest_digest=?").get(attemptId,sendToken,hash,manifestDigest);
        if(!row||nowMs<row.updated_ms)return held('start_intent_changed');
        db.prepare('INSERT INTO acquisition_start_rejections(send_token,attempt_id,torrent_hash,manifest_digest,rejected_ms,http_status) VALUES(?,?,?,?,?,403)').run(sendToken,attemptId,hash,manifestDigest,nowMs);
        db.prepare('DELETE FROM acquisition_starts WHERE attempt_id=? AND send_token=?').run(attemptId,sendToken);
        return {state:'start_rejected'};
      });
    },
    // Local inspection hint only. A published plan retired under an older
    // policy can have same-file evidence, even under a different listing ID.
    // Only the latest attempt opens inspection. An already inspected peer
    // can also be checked against its immediate predecessor. Neither is a grade.
    previousPackHash({requestId, anidbId, episodeIds, preceding=false, snapshot=false}) {
      if (!validId(requestId) || !validId(anidbId) || !Array.isArray(episodeIds) ||
          episodeIds.length < 2 || episodeIds.length > 8 || !episodeIds.every(validId) ||
          !hasTable('pure_move_intents') || !hasTable('file_availability_proofs')) return null;
      const row = db.prepare(`SELECT id,expected_hash,torrent_hash FROM acquisition_attempts
        WHERE request_id=? AND anidb_id=? ORDER BY id DESC LIMIT 1 OFFSET ?`).get(requestId,anidbId,preceding?1:0);
      const retirement = row && findRetirement.get(row.id);
      if (!row || !validHash(row.torrent_hash) || row.torrent_hash !== row.expected_hash ||
          retirement?.reason !== 'policy_reset' || retirement.torrent_hash !== row.torrent_hash ||
          !db.prepare("SELECT 1 FROM pure_move_intents WHERE attempt_id=? AND torrent_hash=? AND status='published_observed'")
            .get(row.id,row.torrent_hash) ||
          busyHash.get(row.torrent_hash,row.id,anidbId,'[]') ||
          episodeIds.some(id=>busyTarget.get(anidbId,id))) return null;
      const files = this.getFilePlan(row.id);
      const remaining = new Set(episodeIds);
      if (files?.length !== episodeIds.length) return null;
      const witnesses=[];
      for(const file of files) {
        if(file.episodeIds.length!==1 || !remaining.delete(file.episodeIds[0])) return null;
        const witness=this.findPreviouslyVerifiedFile({anidbId,torrentHash:row.torrent_hash,file});
        if(!witness) return null;
        witnesses.push(witness);
      }
      if(!snapshot) return row.torrent_hash;
      const stamp=createHash('sha256').update(JSON.stringify([row,retirement,files,witnesses])).digest('hex');
      return {hash:row.torrent_hash,stamp};
    },
    findPreviouslyVerifiedFile({ anidbId, torrentHash, file } = {}) {
      if (!validId(anidbId) || !validHash(torrentHash)) return null;
      let plan;
      try { plan = canonicalFilePlan([file]).files[0]; } catch { return null; }
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_availability_proofs'").get()) {
        return null;
      }
      // A filename, current availability, or another torrent's proof alone is
      // insufficient. All targets must have been proved against this one file.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pure_move_intents'").get()) {
        return null;
      }
      const rows = db.prepare(`SELECT p.file_id AS fileId,f.file_size AS size,
          m.manifest_json AS manifestJson
        FROM acquisition_attempts a
        JOIN pure_move_intents m ON m.attempt_id=a.id AND m.torrent_hash=a.torrent_hash
          AND m.status IN ('published_observed','publish_unknown')
        JOIN acquisition_file_plans f ON f.attempt_id=a.id
        JOIN file_availability_proofs p ON p.anidb_id=a.anidb_id
          AND p.episode_id IN (SELECT value FROM json_each(COALESCE(json_extract(f.episode_key,'$.episodeIds'),f.episode_key)))
        WHERE a.anidb_id=? AND a.torrent_hash=? AND f.file_name=?
          AND f.file_size=? AND COALESCE(json_extract(f.episode_key,'$.episodeIds'),f.episode_key)=?
          AND p.presentation='exact'
        GROUP BY p.file_id,f.file_size,m.manifest_json
        HAVING COUNT(DISTINCT p.episode_id)=? LIMIT 2`)
        .all(anidbId, torrentHash.toLowerCase(), plan.name, plan.size,
          JSON.stringify(plan.episodeIds), plan.episodeIds.length);
      if (rows.length !== 1) return null;
      try {
        const manifest = JSON.parse(rows[0].manifestJson);
        const physical = manifest.torrentHash === torrentHash.toLowerCase() &&
          manifest.files.find((item) => item.name === plan.name && item.size === plan.size &&
            JSON.stringify([...item.episodeIds].sort((a, b) => a - b)) ===
              JSON.stringify(plan.episodeIds));
        if (!physical || ['dev', 'ino', 'mtimeNs'].some((key) =>
          typeof physical[key] !== 'string' || !/^\d+$/.test(physical[key]))) return null;
        return { fileId: rows[0].fileId, size: rows[0].size, physical: {
          dev: physical.dev, ino: physical.ino, mtimeNs: physical.mtimeNs } };
      } catch { return null; }
    },
    getStart(attemptId, includeTime=false) {
      if (!validId(attemptId)) throw new TypeError('Invalid attempt ID');
      const row = findStart.get(attemptId);
      return row ? { status: row.status, torrentHash: row.torrent_hash,
        manifestDigest: row.manifest_digest, ...(includeTime?{createdMs:row.created_ms}:{}) } : null;
    },
    suggestedSubscription(requestId,available) {
      const rows=db.prepare(`SELECT a.id,l.release_label,p.audio FROM acquisition_attempts a
        LEFT JOIN acquisition_release_labels l ON l.attempt_id=a.id
        LEFT JOIN acquisition_track_policy p ON p.attempt_id=a.id
        JOIN native_completions n ON n.attempt_id=a.id
        WHERE a.request_id=? AND NOT EXISTS(SELECT 1 FROM acquisition_releases r WHERE r.attempt_id=a.id)
        ORDER BY a.id DESC LIMIT 101`).all(requestId);
      if (!rows.length || rows.length>100)return null;
      let suggestion;
      for (const row of rows) {
        if (!row.release_label || hasBlockedReleaseGroup(row.release_label)) return null;
        const ids=activeAttemptEpisodes.all(row.id);
        if (!ids.length || !ids.every(x=>available(x.episode_id)))return null;
        // Preserve the acquisition policy. A listing is not proof of actual tracks.
        const {group,resolution}=releaseFacts(row.release_label);
        const audio=row.audio;
        if (!validPreferredGroup(group) || !resolution || resolution>=2160 || !['japanese','dual'].includes(audio))return null;
        const next={group,audio,resolution};
        if (suggestion && (audio!==suggestion.audio ||
            !matchesSubscription({title:row.release_label},{...suggestion,strict:true})))return null;
        suggestion=next; // Rows are newest first. Keep the first release’s spelling.
      }
      return suggestion;
    },
    readAttemptReleaseTitle(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid attempt ID');
      const choice = db.prepare(`SELECT json_extract(selection_json,'$.candidate.title') AS title
        FROM acquisition_release_choices WHERE attempt_id=?
        UNION ALL SELECT release_label FROM acquisition_release_labels WHERE attempt_id=? LIMIT 1`).get(attemptId,attemptId);
      return typeof choice?.title === 'string' && choice.title.length <= 500 ? choice.title : undefined;
    },
    getAttempt(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid attempt ID');
      const row = findAttempt.get(attemptId);
      const rejection = row ? findRejection.get(attemptId) : null;
      return row ? { id: row.id, requestId: row.request_id, anidbId: row.anidb_id,
        episodeIds: attemptEpisodes.all(attemptId).map((target) => target.episode_id),
        ...(requiresFilenameProof.get(attemptId) ? { requireFilenameProof:true } : {}),
        ...(row.evidence_policy === 'first_time_permissive'
          ? { evidencePolicy: row.evidence_policy } : {}),
        status: findDispatchRefusal.get(attemptId) ? 'dispatch_rejected' : findRelease.get(attemptId) ? 'released_pre_dispatch' :
          findPrestartMismatchRetirement.get(attemptId)
            ? 'retired_prestart_mismatch' :
          findRetirement.get(attemptId)?.reason === 'stalled_download'
            ? 'retired_stalled' :
          findRetirement.get(attemptId)?.reason === 'media_tracks_unsuitable'
            ? 'retired_media' :
            findRetirement.get(attemptId) ? 'retired_rejected' :
            rejection ? 'rejected_held' : row.status,
        expectedHash: row.expected_hash, torrentHash: row.torrent_hash,
        ...(rejection ? { rejectionReason: rejection.reason } : {}) } : null;
    },
    close() { clearInterval(ops.timer);db.close(); },
  };
}

import {PREFLIGHT_PUBLISH_HOLDS} from './stage-hold-policy.mjs';
