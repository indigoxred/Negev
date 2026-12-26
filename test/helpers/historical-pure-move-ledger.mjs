// Test-only writer for pre-cutover SQLite fixtures. Never shipped in the application.
import { MAX_TORRENT_FILES } from '../../src/acquisition/torrent-file-limits.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { torrentFileKind } from '../../src/acquisition/evaluate-stopped-manifest.mjs';
import { validRegisteredEd2k } from '../../src/acquisition/registered-single-release.mjs';
import { validPublishedNames } from '../../src/acquisition/published-file-name.mjs';

const held = (reason) => ({ state: 'held', reason });
const HASH = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const digits = (value) => typeof value === 'string' && /^\d+$/.test(value);

function canonical(input) {
  if (!validId(input?.attemptId) || !HASH.test(input?.torrentHash) ||
      !path.isAbsolute(input?.stagingRoot ?? '') ||
      !path.isAbsolute(input?.holdingPath ?? '') ||
      path.basename(input.stagingRoot) !== input.torrentHash ||
      path.basename(input.holdingPath) !==
        `negev-${input.attemptId}-${input.torrentHash.slice(0, 16)}` ||
      !Array.isArray(input.files) || input.files.length < 1 || input.files.length > MAX_TORRENT_FILES) {
    return null;
  }
  const names = new Set();
  const episodes = new Set();
  const files = [];
  for (const file of input.files) {
    const kind = torrentFileKind(file?.name);
    if ((file.scope !== undefined && (file.scope !== 'bonus' || kind !== 'video' || !validId(file.anidbId) || !['ova','movie','special','extra'].includes(file.kind))) || !['video', 'subtitle'].includes(kind) || names.has(file.name.toLowerCase()) ||
        !Number.isSafeInteger(file.size) || file.size < 1 ||
        (file.registeredEd2k !== undefined && (!validRegisteredEd2k(file.registeredEd2k) ||
          kind !== 'video' || file.episodeIds?.length !== 1)) ||
        !digits(file.dev) || !digits(file.ino) || !digits(file.mtimeNs) ||
        (kind === 'video' && (!Array.isArray(file.episodeIds) ||
          file.episodeIds.length < 1 || file.episodeIds.some((id) =>
            !validId(id) || episodes.has(id))))) return null;
    names.add(file.name.toLowerCase());
    if (kind === 'video' && file.scope !== 'bonus') for (const id of file.episodeIds) episodes.add(id);
    files.push({ name: file.name, size: file.size,
      ...(file.publishedName !== undefined ? { publishedName: file.publishedName } : {}),
      ...(file.registeredEd2k ? { registeredEd2k: file.registeredEd2k } : {}),
      ...(file.scope === 'bonus' ? { scope:'bonus',anidbId:file.anidbId,kind:file.kind } : {}),
      ...(kind === 'video' ? { episodeIds: [...file.episodeIds] } : {}),
      dev: file.dev, ino: file.ino, mtimeNs: file.mtimeNs });
  }
  if (episodes.size < 1 || !validPublishedNames(files)) return null;
  files.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const manifest = { attemptId: input.attemptId, torrentHash: input.torrentHash,
    stagingRoot: input.stagingRoot, holdingPath: input.holdingPath, files };
  const digest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  return { manifest, digest, episodes };
}

export function openPureMoveLedger(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('Durable move database path required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    for (const table of ['acquisition_attempts', 'acquisition_starts',
      'acquisition_target_claims']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        throw new TypeError('Acquisition ledger must be initialized first');
      }
    }
  db.exec(`CREATE TABLE IF NOT EXISTS private_recovery_approvals(
    attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,actor_id INTEGER NOT NULL,confirmed_ms INTEGER NOT NULL,
    control TEXT,episode_id INTEGER NOT NULL,PRIMARY KEY(attempt_id,version)) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS private_recovery_choices(
    attempt_id INTEGER NOT NULL, version INTEGER NOT NULL, torrent_hash TEXT NOT NULL,
    PRIMARY KEY(attempt_id,version),
    FOREIGN KEY(attempt_id,version) REFERENCES private_recovery_approvals(attempt_id,version) ON DELETE CASCADE) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS pure_move_intents (
      attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
      torrent_hash TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN
        ('moving','prepared','publish_unknown','published_observed')),
      created_ms INTEGER NOT NULL CHECK(created_ms>=0),
      updated_ms INTEGER NOT NULL CHECK(updated_ms>=created_ms)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS pure_move_content_observations (
      attempt_id INTEGER PRIMARY KEY REFERENCES pure_move_intents(attempt_id),
      manifest_digest TEXT NOT NULL,
      files_json TEXT NOT NULL,
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS pure_move_reconciliations(
      attempt_id INTEGER PRIMARY KEY REFERENCES pure_move_intents(attempt_id) ON DELETE CASCADE,
      check_version INTEGER NOT NULL, original_digest TEXT NOT NULL, original_json TEXT NOT NULL,
      current_digest TEXT NOT NULL, current_json TEXT NOT NULL, ed2k TEXT NOT NULL,
      verified_pieces INTEGER NOT NULL, verified_ms INTEGER NOT NULL) STRICT`);
    installRegistrations(db);
    db.exec(`CREATE TABLE IF NOT EXISTS pure_move_pending_digests (
      attempt_id INTEGER NOT NULL REFERENCES pure_move_intents(attempt_id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      ed2k TEXT NOT NULL,
      PRIMARY KEY (attempt_id,file_name)
    ) STRICT`);
  } catch (error) { db.close(); throw error; }
  const attempt = db.prepare(`SELECT status,torrent_hash,expected_hash,updated_ms
    FROM acquisition_attempts WHERE id=?`);
  const start = db.prepare('SELECT torrent_hash FROM acquisition_starts WHERE attempt_id=?');
  const claims = db.prepare(`SELECT episode_id FROM acquisition_target_claims
    WHERE attempt_id=? AND active=1 ORDER BY episode_id`);
  const registeredPlan = db.prepare(`SELECT file_name, json_extract(episode_key,'$.registeredEd2k') AS registered_ed2k
    FROM acquisition_file_plans WHERE attempt_id=? AND json_type(episode_key)='object'`);
  const hasLegacy = !!db.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND name='handoff_intents'`).get();
  const old = hasLegacy
    ? db.prepare(`SELECT 1 FROM handoff_intents WHERE attempt_id=?`) : null;
  const get = db.prepare(`SELECT torrent_hash AS torrentHash,
    manifest_digest AS manifestDigest,manifest_json AS manifestJson,
    status,created_ms AS createdMs,updated_ms AS updatedMs
    FROM pure_move_intents WHERE attempt_id=?`);
  const insert = db.prepare(`INSERT INTO pure_move_intents
    (attempt_id,torrent_hash,manifest_digest,manifest_json,status,created_ms,updated_ms)
    VALUES (?,?,?,?,'moving',?,?)`);
  const transition = db.prepare(`UPDATE pure_move_intents SET status=?,updated_ms=?
    WHERE attempt_id=? AND status=?`);
  const content = db.prepare(`SELECT manifest_digest AS manifestDigest,
    files_json AS filesJson FROM pure_move_content_observations WHERE attempt_id=?`);
  const insertContent = db.prepare(`INSERT INTO pure_move_content_observations
    (attempt_id,manifest_digest,files_json,observed_ms) VALUES (?,?,?,?)`);
  const pendingDigest = db.prepare(`SELECT ed2k FROM pure_move_pending_digests
    WHERE attempt_id=? AND file_name=? AND fingerprint=?`);
  const saveDigest = db.prepare(`INSERT INTO pure_move_pending_digests
    (attempt_id,file_name,fingerprint,ed2k)
    SELECT ?,?,?,? WHERE EXISTS (SELECT attempt_id FROM pure_move_intents
      WHERE attempt_id=? AND status IN ('prepared','publish_unknown'))
    ON CONFLICT(attempt_id,file_name) DO UPDATE SET fingerprint=excluded.fingerprint,ed2k=excluded.ed2k`);
  const clearDigests = db.prepare('DELETE FROM pure_move_pending_digests WHERE attempt_id=?');
  const transact = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  function scheduleLegacyRelocations(nowMs) {
    if (!validTime(nowMs)) throw new TypeError('Invalid check time');
    return transact(()=>{
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='private_sweep_upgrade'").get()) return 0;
      db.exec(`CREATE TABLE private_sweep_upgrade(
        attempt_id INTEGER PRIMARY KEY REFERENCES pure_move_intents(attempt_id) ON DELETE CASCADE,
        version INTEGER NOT NULL,previous_due_ms INTEGER NOT NULL,scheduled_ms INTEGER NOT NULL) STRICT`);
      db.prepare(`INSERT INTO private_sweep_upgrade
        SELECT p.attempt_id,c.version,c.next_due_ms,? FROM pure_move_intents p
        JOIN pure_move_publish_checks c USING(attempt_id)
        JOIN acquisition_attempts a ON a.id=p.attempt_id
        WHERE p.status='prepared' AND c.state='held' AND c.reason='manifest_changed'
          AND c.next_due_ms>? AND json_array_length(p.manifest_json,'$.files')=1
          AND json_array_length(p.manifest_json,'$.files[0].episodeIds')=1
          AND NOT EXISTS(SELECT 1 FROM acquisition_request_suspensions WHERE request_id=a.request_id)
          AND NOT EXISTS(SELECT 1 FROM private_recovery_approvals WHERE attempt_id=a.id AND version=c.version)`)
        .run(nowMs,nowMs);
      return db.prepare(`UPDATE pure_move_publish_checks SET next_due_ms=?
        WHERE attempt_id IN(SELECT attempt_id FROM private_sweep_upgrade)`).run(nowMs).changes;
    });
  }
  function relocationSnapshot(attemptId) {
    // Only an outstanding single-owner pure publication, with a claimed check.
    return db.prepare(`SELECT p.manifest_digest digest,r.id requestId,r.requester_id owner,
      r.anidb_id anidbId,r.release_control control,u.session_version session,u.adult_allowed adult,
      c.version,t.episode_id episodeId,p.updated_ms updated
      FROM pure_move_intents p JOIN acquisition_attempts a ON a.id=p.attempt_id
      JOIN acquisition_starts s ON s.attempt_id=a.id AND s.torrent_hash=a.torrent_hash
      JOIN requests r ON r.id=a.request_id AND r.anidb_id=a.anidb_id
      JOIN users u ON u.id=r.requester_id AND u.disabled=0
      JOIN acquisition_target_claims t ON t.attempt_id=a.id AND t.active=1 AND t.anidb_id=a.anidb_id
      JOIN pure_move_publish_checks c ON c.attempt_id=a.id
      WHERE a.id=? AND p.status='prepared' AND a.status='torrent_observed'
        AND a.expected_hash=a.torrent_hash AND a.torrent_hash=p.torrent_hash
        AND r.kind='series' AND r.status='held' AND r.cancelled_ms IS NULL
        AND c.state IS NULL AND c.last_reason='manifest_changed'
        AND (SELECT count(*) FROM acquisition_target_claims WHERE attempt_id=a.id)=1
        AND NOT EXISTS(SELECT 1 FROM acquisition_bonus_files WHERE attempt_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM acquisition_request_suspensions WHERE request_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM acquisition_retirements WHERE attempt_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM acquisition_releases WHERE attempt_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM acquisition_rejections WHERE attempt_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM recognition_recoveries WHERE attempt_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM private_recovery_approvals WHERE attempt_id=a.id AND version>=c.version-1)
        AND NOT EXISTS(SELECT 1 FROM acquisition_published_claim_replacements WHERE previous_attempt_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM pure_move_reconciliations WHERE attempt_id=a.id)
        AND EXISTS(SELECT 1 FROM request_targets rt JOIN targets x ON x.id=rt.target_id
          WHERE rt.request_id=r.id AND x.anidb_id=a.anidb_id AND x.episode_id=t.episode_id)
        AND NOT EXISTS(SELECT 1 FROM request_targets rt JOIN targets x ON x.id=rt.target_id
          JOIN requests other ON other.id=rt.request_id WHERE other.id<>r.id AND other.cancelled_ms IS NULL
          AND x.anidb_id=a.anidb_id AND x.episode_id=t.episode_id)
      `).get(attemptId);
  }
  return {
    relocationSnapshot, scheduleLegacyRelocations,
    recordIntent(input) {
      const evidence = canonical(input);
      if (!evidence || !validTime(input.nowMs)) {
        throw new TypeError('Invalid move intent');
      }
      return transact(() => {
        const prior = get.get(input.attemptId);
        if (prior) return prior.manifestDigest === evidence.digest &&
            prior.manifestJson === JSON.stringify(evidence.manifest)
          ? { state: 'recorded' } : held('move_intent_conflict');
        if (old?.get(input.attemptId)) return held('legacy_handoff_exists');
        const a = attempt.get(input.attemptId);
        if (a?.status !== 'torrent_observed' ||
            a.torrent_hash !== input.torrentHash ||
            a.expected_hash !== input.torrentHash ||
            start.get(input.attemptId)?.torrent_hash !== input.torrentHash ||
            input.nowMs < a.updated_ms) return held('start_intent_missing');
        const selectedBonuses = evidence.manifest.files.filter(file=>file.scope==='bonus');
        const columns = db.prepare('PRAGMA table_info(acquisition_bonus_files)').all();
        const bonusDigest = columns.some(column => column.name === 'registered_ed2k') ? 'registered_ed2k' : 'NULL';
        const savedBonuses = columns.length ? db.prepare(`SELECT file_name,size,anidb_id,episode_id,kind,
          ${bonusDigest} AS pinned_digest FROM acquisition_bonus_files WHERE attempt_id=? AND excluded_before_start=0`)
          .all(input.attemptId) : [];
        if (savedBonuses.length !== selectedBonuses.length || selectedBonuses.some(file => !savedBonuses.some(saved =>
          saved.file_name === file.name && saved.size === file.size && saved.anidb_id === file.anidbId &&
          saved.kind === file.kind && file.episodeIds.length === 1 && saved.episode_id === file.episodeIds[0] &&
          saved.pinned_digest === (file.registeredEd2k ?? null)))) return held('bonus_plan_mismatch');
        const expected = claims.all(input.attemptId).map((row) => row.episode_id);
        const registered = registeredPlan.all(input.attemptId);
        const pinnedMain = evidence.manifest.files.filter(file => file.scope !== 'bonus' && file.registeredEd2k);
        if (pinnedMain.length !== registered.length ||
            registered.some(plan => !pinnedMain.some(file =>
              file.name === plan.file_name && file.registeredEd2k === plan.registered_ed2k))) {
          return held('file_plan_mismatch');
        }
        if (expected.length !== evidence.episodes.size ||
            expected.some((id) => !evidence.episodes.has(id))) {
          return held('target_claim_mismatch');
        }
        insert.run(input.attemptId, input.torrentHash, evidence.digest,
          JSON.stringify(evidence.manifest), input.nowMs, input.nowMs);
        return { state: 'recorded' };
      });
    },
    getIntent(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid move attempt');
      const row = get.get(attemptId);
      if (!row) return null;
      const manifest = JSON.parse(row.manifestJson);
      if (canonical(manifest)?.digest !== row.manifestDigest) {
        return { status: 'invalid_manifest' };
      }
      return { status: row.status, manifest,
        manifestDigest: row.manifestDigest, createdMs: row.createdMs,
        updatedMs: row.updatedMs };
    },
    getPendingDigest(attemptId, fileName, fingerprint) {
      const saved = pendingDigest.get(attemptId, fileName, fingerprint)?.ed2k;
      return validRegisteredEd2k(saved) ? saved : undefined;
    },
    savePendingDigest(attemptId, fileName, fingerprint, ed2k) {
      if (!validRegisteredEd2k(ed2k)) throw new TypeError('Invalid pending file digest');
      saveDigest.run(attemptId, fileName, fingerprint, ed2k, attemptId);
    },
    markPrepared({ attemptId, nowMs }) {
      if (!validId(attemptId) || !validTime(nowMs)) throw new TypeError('Invalid move state');
      return transact(() => {
        const row = get.get(attemptId);
        if (!row || nowMs < row.updatedMs) return held('move_intent_missing');
        if (row.status === 'prepared') return { state: 'prepared' };
        return transition.run('prepared', nowMs, attemptId, 'moving').changes === 1
          ? { state: 'prepared' } : held('move_state_conflict');
      });
    },
    beginPublish({ attemptId, nowMs, registrations = [], relocation }) {
      if (!validId(attemptId) || !validTime(nowMs)) throw new TypeError('Invalid publish state');
      return transact(() => {
        const row = get.get(attemptId);
        if (!row || nowMs < row.updatedMs) return held('move_intent_missing');
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_published_claim_replacements'").get() &&
            db.prepare('SELECT 1 FROM acquisition_published_claim_replacements WHERE previous_attempt_id=?').get(attemptId)) {
          return held('private_replaced');
        }
        if (row.status === 'publish_unknown') {
          return { state: 'publish_unknown', sendNow: false };
        }
        if (relocation) {
          const {snapshot,ino,ed2k,pieces}=relocation;
          const old=JSON.parse(row.manifestJson);
          if (!snapshot || snapshot.digest!==row.manifestDigest || canonical(old)?.digest!==snapshot.digest ||
              old.files.length!==1 || old.files[0].episodeIds?.length!==1 ||
              old.files[0].episodeIds[0]!==snapshot.episodeId || old.files[0].scope ||
              old.files[0].ino===ino || !digits(ino) || !validRegisteredEd2k(ed2k) || !validId(pieces) ||
              registrations.length!==1 || registrations[0].ed2k!==ed2k || registrations[0].name!==old.files[0].name ||
              JSON.stringify(snapshot)!==JSON.stringify(relocationSnapshot(attemptId))) return held('move_state_conflict');
          const next=canonical({...old,files:[{...old.files[0],ino}]});
          if (!next || row.status!=='prepared') return held('move_state_conflict');
          // Keep the exact original and new revisions together. Publish intent,
          // the current pointer and provenance all commit or roll back together.
          db.prepare('INSERT INTO pure_move_reconciliations VALUES(?,?,?,?,?,?,?,?,?)')
            .run(attemptId,snapshot.version,row.manifestDigest,row.manifestJson,next.digest,
              JSON.stringify(next.manifest),ed2k,pieces,nowMs);
          db.prepare('UPDATE pure_move_intents SET manifest_json=?,manifest_digest=? WHERE attempt_id=?')
            .run(JSON.stringify(next.manifest),next.digest,attemptId);
          row.manifestDigest=next.digest;
        }
        if (transition.run('publish_unknown', nowMs, attemptId, 'prepared').changes !== 1) {
          if (relocation) throw Error('Reconciliation transaction lost ownership');
          return held('move_state_conflict');
        }
        if (registrations.length) {
          db.prepare('INSERT INTO pure_move_registrations VALUES (?,?,?)')
            .run(attemptId,row.manifestDigest,JSON.stringify(registrations));
        }
        return { state: 'publish_unknown', sendNow: true };
      });
    },
    markPublished({ attemptId, nowMs }) {
      if (!validId(attemptId) || !validTime(nowMs)) throw new TypeError('Invalid publish state');
      return transact(() => {
        const row = get.get(attemptId);
        if (!row || nowMs < row.updatedMs) return held('move_intent_missing');
        if (row.status === 'published_observed') return { state: 'published_observed' };
        if (transition.run('published_observed', nowMs, attemptId, 'publish_unknown').changes !== 1) {
          return held('move_state_conflict');
        }
        clearDigests.run(attemptId);
        return { state: 'published_observed' };
      });
    },
    recordContentPresent({ attemptId, files, nowMs }) {
      if (!validId(attemptId) || !validTime(nowMs) ||
          !Array.isArray(files) || files.length < 1 || files.length > MAX_TORRENT_FILES ||
          files.some((file) => typeof file?.name !== 'string' ||
            !validId(file.fileId) ||
            typeof file.releaseEvidence !== 'string' ||
            !/^[a-z][a-z_]{0,39}$/.test(file.releaseEvidence)) ||
          new Set(files.map((file) => file.name)).size !== files.length ||
          new Set(files.map((file) => file.fileId)).size !== files.length) {
        throw new TypeError('Invalid pure move content observation');
      }
      return transact(() => {
        const row = get.get(attemptId);
        if (row?.status !== 'publish_unknown') return held('publish_intent_missing');
        const manifest = JSON.parse(row.manifestJson);
        if (canonical(manifest)?.digest !== row.manifestDigest ||
            nowMs < row.updatedMs ||
            files.length !== manifest.files.filter((file) => file.episodeIds && file.scope !== 'bonus').length ||
            files.some((file) => !manifest.files.some((expected) =>
              expected.episodeIds && expected.scope !== 'bonus' && expected.name === file.name))) {
          return held('move_evidence_mismatch');
        }
        const prior = content.get(attemptId);
        if (prior && (prior.manifestDigest !== row.manifestDigest ||
            prior.filesJson !== JSON.stringify(files))) {
          return held('content_observation_conflict');
        }
        if (!prior) insertContent.run(attemptId, row.manifestDigest,
          JSON.stringify(files), nowMs);
        return { state: 'content_present', publicationProven: false, files };
      });
    },
    getContentObservation(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid move attempt');
      const row = content.get(attemptId);
      return row ? { state: 'content_present', publicationProven: false,
        files: JSON.parse(row.filesJson) } : null;
    },
    close() { db.close(); },
  };
}

import { installRegistrations } from '../../src/acquisition/publication-registration.mjs';
