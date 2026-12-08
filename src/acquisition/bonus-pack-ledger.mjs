import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { exclusiveSubtitleNames } from './exclusive-subtitle-names.mjs';
import { validRegisteredEd2k } from './registered-single-release.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const held = (reason) => ({ state: 'held', reason });
const kinds = new Set(['ova', 'movie', 'extra', 'special']);
const ranks = { selected: 0, published: 1, identified: 2, playable: 3 };
const statuses = new Set([...Object.keys(ranks), 'attention', 'skipped']);
function canonicalFiles(files) {
  if (!Array.isArray(files) || files.length > 20) throw new TypeError('Invalid bonus plan');
  const names = new Set();
  const targets = new Set();
  return files.map((file) => {
    if (typeof file?.name !== 'string' || file.name.length > 1000 ||
        torrentFileKind(file.name) !== 'video' || !validId(file.size) || file.size > 1024 ** 4 ||
        !validId(file.anidbId) || !Array.isArray(file.episodeIds) ||
        file.episodeIds.length !== 1 || !validId(file.episodeIds[0]) ||
        !kinds.has(file.kind) || file.evidence !== 'shoko_filename_prediction' ||
        (file.registeredEd2k !== undefined && !validRegisteredEd2k(file.registeredEd2k))) {
      throw new TypeError('Invalid bonus file');
    }
    const name = file.name.toLowerCase();
    const target = `${file.anidbId}:${file.episodeIds[0]}`;
    if (names.has(name) || targets.has(target)) throw new TypeError('Duplicate bonus file or target');
    names.add(name); targets.add(target);
    return { name: file.name, size: file.size, anidbId: file.anidbId,
      episodeIds: [file.episodeIds[0]], kind: file.kind, evidence: file.evidence,
      ...(file.registeredEd2k ? { registeredEd2k: file.registeredEd2k } : {}) };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
const canonicalRow = (row) => ({ name: row.file_name, size: row.size,
  anidbId: row.anidb_id, episodeIds: [row.episode_id], kind: row.kind, evidence: row.evidence,
  ...(row.registered_ed2k ? { registeredEd2k: row.registered_ed2k } : {}) });

export function advancedBonusClaimsSql(attemptIdExpression, nowParameter) {
  return `EXISTS (SELECT 1 FROM acquisition_bonus_files b WHERE b.attempt_id=${attemptIdExpression}
    AND (b.status NOT IN ('selected','skipped') OR b.checked_ms>${nowParameter} OR
      b.progress_stage<>0 OR b.shoko_file_id IS NOT NULL))`;
}

export function hasAdvancedBonusClaims(db, attemptId, nowMs) {
  return db.prepare(`SELECT ${advancedBonusClaimsSql('?1', '?2')} AS advanced`).get(attemptId, nowMs).advanced === 1;
}

// Bonuses own independent claims; their lifecycle never changes requested main targets.
export function createBonusPackLedger(db) {
  for (const table of ['requests', 'acquisition_attempts', 'acquisition_starts',
    'acquisition_file_plans', 'acquisition_target_claims']) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
      throw new TypeError('Acquisition ledger must be initialized first');
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_bonus_files (
    attempt_id INTEGER NOT NULL REFERENCES acquisition_attempts(id),
    file_name TEXT NOT NULL CHECK(length(file_name) BETWEEN 1 AND 1000),
    size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 1099511627776),
    anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
    episode_id INTEGER NOT NULL CHECK(episode_id>0),
    kind TEXT NOT NULL CHECK(kind IN ('ova','movie','extra','special')),
    evidence TEXT NOT NULL CHECK(evidence='shoko_filename_prediction'),
    registered_ed2k TEXT CHECK(length(registered_ed2k)=32 AND registered_ed2k NOT GLOB '*[^A-F0-9]*'),
    status TEXT NOT NULL CHECK(status IN ('selected','published','identified','playable','attention','skipped')),
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    shoko_file_id INTEGER CHECK(shoko_file_id>0),
    reason TEXT CHECK(length(reason) BETWEEN 1 AND 500),
    next_check_ms INTEGER NOT NULL CHECK(next_check_ms>=0),
    checked_ms INTEGER NOT NULL CHECK(checked_ms>=0),
    created_ms INTEGER NOT NULL CHECK(created_ms>=0),
    progress_stage INTEGER NOT NULL DEFAULT 0 CHECK(progress_stage BETWEEN 0 AND 3),
    excluded_before_start INTEGER NOT NULL DEFAULT 0 CHECK(excluded_before_start IN (0,1)),
    PRIMARY KEY(attempt_id,file_name),
    CHECK(status NOT IN ('identified','playable') OR shoko_file_id IS NOT NULL),
    CHECK(active=0 OR status NOT IN ('playable','skipped'))
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS active_acquisition_bonus_target
    ON acquisition_bonus_files(anidb_id,episode_id) WHERE active=1;
  CREATE TABLE IF NOT EXISTS acquisition_bonus_plans (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
    torrent_hash TEXT NOT NULL,
    input_json TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_ms INTEGER NOT NULL CHECK(created_ms>=0)
  ) STRICT`);
  if(!db.prepare('PRAGMA table_info(acquisition_bonus_files)').all().some(c=>c.name==='excluded_before_start')) {
    db.exec('ALTER TABLE acquisition_bonus_files ADD COLUMN excluded_before_start INTEGER NOT NULL DEFAULT 0 CHECK(excluded_before_start IN (0,1))');
  }
  if(!db.prepare('PRAGMA table_info(acquisition_bonus_files)').all().some(c=>c.name==='claim_released_ms')) {
    db.exec('ALTER TABLE acquisition_bonus_files ADD COLUMN claim_released_ms INTEGER CHECK(claim_released_ms>=0)');
  }
  if (!db.prepare('PRAGMA table_info(acquisition_bonus_files)').all().some(c => c.name === 'registered_ed2k')) {
    db.exec(`ALTER TABLE acquisition_bonus_files ADD COLUMN registered_ed2k TEXT
      CHECK(length(registered_ed2k)=32 AND registered_ed2k NOT GLOB '*[^A-F0-9]*')`);
  }
  const transaction = (run) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const attempt = db.prepare('SELECT * FROM acquisition_attempts WHERE id=?');
  const rows = db.prepare('SELECT * FROM acquisition_bonus_files WHERE attempt_id=? ORDER BY file_name');
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const terminated = (id) => ['acquisition_retirements', 'acquisition_rejections',
    'acquisition_prestart_mismatch_retirements'].some((table) => hasTable(table) &&
      db.prepare(`SELECT 1 FROM ${table} WHERE attempt_id=?`).get(id));
  const currentPlan=(attemptId)=>{
    const header=db.prepare('SELECT result_json FROM acquisition_bonus_plans WHERE attempt_id=?').get(attemptId);
    if(!header)return null;
    const initial=JSON.parse(header.result_json),all=rows.all(attemptId);
    return {...initial,files:all.filter(f=>!f.excluded_before_start).map(canonicalRow),
      skipped:[...initial.skipped,...all.filter(f=>f.excluded_before_start).map(f=>({name:f.file_name,reason:f.reason}))]};
  };
  const ledger = {
    excludeUnstartedBonuses({attemptId,names,nowMs,requireReserved=false}) {
      if(!validId(attemptId)||!validTime(nowMs)||!Array.isArray(names)||names.length>20||new Set(names).size!==names.length||names.some(n=>typeof n!=='string'||!n))throw new TypeError('Invalid bonus exclusion');
      return transaction(()=>{
        const parent=attempt.get(attemptId);
        if(!parent||!['reserved','dispatch_unknown','torrent_observed'].includes(parent.status)||
            requireReserved&&parent.status!=='reserved'||terminated(attemptId)||
            db.prepare('SELECT 1 FROM acquisition_starts WHERE attempt_id=?').get(attemptId))return held('bonus_exclusion_closed');
        const all=rows.all(attemptId);
        if(names.some(name=>!all.some(row=>row.file_name===name))||all.some(row=>names.includes(row.file_name)&&row.checked_ms>nowMs))return held('bonus_exclusion_conflict');
        const selection=hasTable('acquisition_torrent_selections')
          ?db.prepare('SELECT * FROM acquisition_torrent_selections WHERE attempt_id=?').get(attemptId):null;
        if(selection){
          if(selection.torrent_hash!==parent.expected_hash)return held('torrent_conflict');
          const files=JSON.parse(selection.manifest_json),previous=JSON.parse(selection.excluded_json);
          const retained=[...db.prepare('SELECT file_name name,file_size size FROM acquisition_file_plans WHERE attempt_id=?').all(attemptId),
            ...all.filter(row=>!row.excluded_before_start&&!names.includes(row.file_name)).map(row=>({name:row.file_name,size:row.size}))];
          if(!retained.length||retained.some(file=>!files.some(actual=>actual.name===file.name&&actual.size===file.size)))return held('bonus_exclusion_conflict');
          const retainedNames=retained.map(file=>file.name);
          const excludedVideos=files.filter(file=>torrentFileKind(file.name)==='video'&&!retainedNames.includes(file.name)).map(file=>file.name);
          const excluded=[...new Set([...previous,...excludedVideos,...exclusiveSubtitleNames(files,excludedVideos,retainedNames)])].sort();
          db.prepare('UPDATE acquisition_torrent_selections SET excluded_json=? WHERE attempt_id=?').run(JSON.stringify(excluded),attemptId);
        }
        for(const name of names)db.prepare("UPDATE acquisition_bonus_files SET excluded_before_start=1,status='skipped',active=0,reason='ownership_changed_before_start',checked_ms=?,next_check_ms=? WHERE attempt_id=? AND file_name=?").run(nowMs,nowMs,attemptId,name);
        return {state:'excluded'};
      });
    },
    recordBonusPlan(input) {
      return transaction(() => ledger.recordBonusPlanInTransaction(input));
    },
    recordBonusPlanInTransaction({ attemptId, hash, files, nowMs }) {
      if (!validId(attemptId) || !validTime(nowMs) || typeof hash !== 'string' ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(hash)) throw new TypeError('Invalid bonus plan');
      const canonical = canonicalFiles(files);
      const normalizedHash = hash.toLowerCase();
      const parent = attempt.get(attemptId);
      if (!parent) return held('attempt_missing');
      if (parent.expected_hash !== normalizedHash) return held('torrent_conflict');
      const existing = db.prepare('SELECT * FROM acquisition_bonus_plans WHERE attempt_id=?').get(attemptId);
      if (existing) return existing.torrent_hash === normalizedHash &&
        existing.input_json === JSON.stringify(canonical)
        ? currentPlan(attemptId) : held('bonus_plan_conflict');
      if (parent.status !== 'reserved' || terminated(attemptId) ||
          (hasTable('acquisition_releases') &&
            db.prepare('SELECT 1 FROM acquisition_releases WHERE attempt_id=?').get(attemptId)) ||
          db.prepare('SELECT 1 FROM acquisition_starts WHERE attempt_id=?').get(attemptId)) return held('dispatch_already_begun');
      const main = db.prepare('SELECT * FROM acquisition_file_plans WHERE attempt_id=?').all(attemptId);
      if (!main.length) return held('main_plan_missing');
      const mainNames = new Set(main.map((file) => file.file_name.toLowerCase()));
      const mainIds = new Set(main.flatMap((file) => {
        const targets = JSON.parse(file.episode_key);
        return Array.isArray(targets) ? targets : targets.episodeIds;
      }));
      if (canonical.some((file) => mainNames.has(file.name.toLowerCase()) ||
          (file.anidbId === parent.anidb_id && mainIds.has(file.episodeIds[0])))) return held('main_plan_conflict');
      const selected = [], skipped = [];
      for (const file of canonical) {
        // Expired optional work no longer blocks an explicit request, but a
        // second pack must not silently download the same unresolved bonus.
        const review=db.prepare(`SELECT 1 FROM acquisition_bonus_files WHERE anidb_id=? AND episode_id=?
          AND claim_released_ms IS NOT NULL AND status NOT IN ('playable','skipped') LIMIT 1`).get(file.anidbId,file.episodeIds[0]);
        if(review){skipped.push({name:file.name,reason:'bonus_review_pending'});continue;}
        const busy = db.prepare(`SELECT 1 FROM acquisition_target_claims
          WHERE anidb_id=? AND episode_id=? AND active=1`).get(file.anidbId, file.episodeIds[0]) ||
          db.prepare(`SELECT 1 FROM acquisition_bonus_files WHERE anidb_id=? AND episode_id=? AND active=1`)
            .get(file.anidbId, file.episodeIds[0]);
        if (busy) { skipped.push({ name: file.name, reason: 'target_busy' }); continue; }
        db.prepare(`INSERT INTO acquisition_bonus_files
          (attempt_id,file_name,size,anidb_id,episode_id,kind,evidence,registered_ed2k,status,active,next_check_ms,checked_ms,created_ms)
          VALUES (?,?,?,?,?,?,?,?,'selected',1,?,?,?)`).run(attemptId, file.name, file.size,
            file.anidbId, file.episodeIds[0], file.kind, file.evidence, file.registeredEd2k ?? null, nowMs, nowMs, nowMs);
        selected.push(file);
      }
      const result = { state: 'planned', files: selected, skipped };
      db.prepare('INSERT INTO acquisition_bonus_plans VALUES(?,?,?,?,?)').run(attemptId,
        normalizedHash, JSON.stringify(canonical), JSON.stringify(result), nowMs);
      return result;
    },
    getRecordedBonusPlan(attemptId) {
      if(!validId(attemptId))throw new TypeError('Invalid bonus attempt');
      return currentPlan(attemptId);
    },
    getBonusPlan(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid bonus attempt');
      return rows.all(attemptId).filter(row=>!row.excluded_before_start).map(canonicalRow);
    },
    getExcludedBonusPlan(attemptId) {
      if (!validId(attemptId)) throw new TypeError('Invalid bonus attempt');
      return rows.all(attemptId).filter(row=>row.excluded_before_start).map(canonicalRow);
    },
    listPendingBonuses({ nowMs, limit = 5, after, order = 'due' }) {
      if (!validTime(nowMs) || !validId(limit) || limit > 100 || !['due','identity'].includes(order)||
          after !== undefined && (order==='due'&&!validTime(after?.nextCheckMs) || !validId(after?.attemptId) ||
            typeof after?.name !== 'string' || !after.name || after.name.length > 1000)) throw new TypeError('Invalid bonus check');
      // Releases concern only main targets. A released main may still own pending bonuses.
      const exclusions = ['acquisition_retirements', 'acquisition_rejections',
        'acquisition_prestart_mismatch_retirements'].filter(hasTable)
        .map((table) => `AND NOT EXISTS(SELECT 1 FROM ${table} t WHERE t.attempt_id=b.attempt_id)`).join(' ');
      return db.prepare(`SELECT b.* FROM acquisition_bonus_files b
        JOIN acquisition_attempts a ON a.id=b.attempt_id
        WHERE (b.active=1 OR b.claim_released_ms IS NOT NULL) AND b.status NOT IN ('playable','skipped') AND b.next_check_ms<=?
        ${exclusions} ${after ? order==='identity'?'AND (b.attempt_id,b.file_name)>(?,?)':'AND (b.next_check_ms,b.attempt_id,b.file_name)>(?,?,?)' : ''}
        ORDER BY ${order==='identity'?'b.attempt_id,b.file_name':'b.next_check_ms,b.attempt_id,b.file_name'} LIMIT ?`)
        .all(nowMs,...(after?order==='identity'?[after.attemptId,after.name]:[after.nextCheckMs,after.attemptId,after.name]:[]),limit)
        .map((row) => ({ attemptId: row.attempt_id, ...canonicalRow(row), status: row.status,
          fileId: row.shoko_file_id, reason: row.reason, nextCheckMs: row.next_check_ms,
          checkedMs: row.checked_ms, createdMs: row.created_ms, claimReleasedMs: row.claim_released_ms }));
    },
    recordBonusProgress({ attemptId, name, status, nowMs, fileId, reason, nextCheckMs = nowMs }) {
      if (!validId(attemptId) || typeof name !== 'string' || !name || !statuses.has(status) ||
          !validTime(nowMs) || !validTime(nextCheckMs) || nextCheckMs < nowMs ||
          (fileId !== undefined && !validId(fileId)) ||
          (reason !== undefined && (typeof reason !== 'string' || !reason.length || reason.length > 500))) {
        throw new TypeError('Invalid bonus progress');
      }
      return transaction(() => {
        const row = db.prepare('SELECT * FROM acquisition_bonus_files WHERE attempt_id=? AND file_name=?').get(attemptId, name);
        if (!row) return held('bonus_missing');
        if (nowMs < row.checked_ms) return held('stale_bonus_progress');
        if (row.shoko_file_id !== null && fileId !== undefined && row.shoko_file_id !== fileId) return held('file_identity_conflict');
        if (['identified', 'playable'].includes(status) && !validId(fileId)) return held('file_identity_required');
        if (terminated(attemptId) || row.active === 0 && status !== row.status &&
            (row.claim_released_ms === null || !['attention','identified','playable'].includes(status))) return held('bonus_inactive');
        const stage = ranks[status];
        if (stage !== undefined && (stage < row.progress_stage || stage > row.progress_stage + 1)) return held('invalid_bonus_transition');
        if (row.status === 'skipped' && status !== 'skipped') return held('bonus_inactive');
        const active = ['playable', 'skipped'].includes(status) ? 0 : row.active;
        db.prepare(`UPDATE acquisition_bonus_files SET status=?,active=?,shoko_file_id=?,reason=?,
          next_check_ms=?,checked_ms=?,progress_stage=? WHERE attempt_id=? AND file_name=?`)
          .run(status, active, fileId ?? row.shoko_file_id, reason ?? null,
            nextCheckMs, nowMs, stage ?? row.progress_stage, attemptId, name);
        return { state: status };
      });
    },
    releaseBonusClaimForReview({attemptId,name,publishedMs,nowMs,reason}) {
      if(!validId(attemptId)||typeof name!=='string'||!name||!validTime(publishedMs)||!validTime(nowMs)||
          typeof reason!=='string'||!reason||reason.length>500)throw new TypeError('Invalid bonus review');
      return transaction(()=>{
        const row=db.prepare('SELECT * FROM acquisition_bonus_files WHERE attempt_id=? AND file_name=?').get(attemptId,name);
        if(!row||terminated(attemptId)||['playable','skipped'].includes(row.status)||publishedMs<row.created_ms||
            nowMs<publishedMs+15*60_000||nowMs<row.checked_ms)return held('bonus_review_not_due');
        if(row.claim_released_ms!==null)return {state:'attention',releasedMs:row.claim_released_ms};
        // Selected work is already a user's exact request. A provider delay
        // still calls for review, but the live physical plan keeps ownership.
        if(row.active===1 && hasTable('request_group_extras') && db.prepare(`SELECT 1
          FROM request_group_extras WHERE pack_attempt_id=? AND anidb_id=? AND episode_id=?`)
          .get(attemptId,row.anidb_id,row.episode_id)) {
          db.prepare("UPDATE acquisition_bonus_files SET status='attention',reason=?,checked_ms=?,next_check_ms=? WHERE attempt_id=? AND file_name=?")
            .run(reason,nowMs,nowMs+60_000,attemptId,name);
          return {state:'attention',releasedMs:null};
        }
        db.prepare("UPDATE acquisition_bonus_files SET active=0,status='attention',claim_released_ms=?,reason=?,checked_ms=?,next_check_ms=? WHERE attempt_id=? AND file_name=?")
          .run(nowMs,reason,nowMs,nowMs+3600_000,attemptId,name);
        return {state:'attention',releasedMs:nowMs};
      });
    },
    deactivateBonuses(attemptId, nowMs) {
      if (!validId(attemptId) || !validTime(nowMs)) throw new TypeError('Invalid bonus deactivation');
      // One statement participates in the parent's retirement transaction, or is
      // independently atomic when called alone. Never open a nested transaction.
      const changed = db.prepare(`UPDATE acquisition_bonus_files
        SET active=0,status='skipped',reason='parent_deactivated',checked_ms=?,next_check_ms=?
        WHERE attempt_id=? AND active=1 AND NOT EXISTS (
          SELECT 1 FROM acquisition_bonus_files newer WHERE newer.attempt_id=? AND newer.checked_ms>?
        )`).run(nowMs, nowMs, attemptId, attemptId, nowMs);
      return { state: 'deactivated', changes: changed.changes };
    },
  };
  return ledger;
}

