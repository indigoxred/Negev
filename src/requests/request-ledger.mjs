import { mixesNumberedEditions } from '../catalogue/episode-editions.mjs';
import { DatabaseSync } from 'node:sqlite';
import { activeRequestOwnerSql, requestAccessHold, uncertainRequestOwnerSql } from '../acquisition/request-owner.mjs';
import { allocateDurableId } from '../runtime/durable-id.mjs';
import { readManualRecovery } from './manual-recovery.mjs';
import { initializeReleaseControl, readReleaseControl, updateReleaseControl, updateReleasePreference } from '../acquisition/release-control.mjs';
import { checkPreferredRelease, getPreferredFallback, closePreferredWaits, getPreferredWait } from '../acquisition/preferred-release.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { hasStatedRegularEpisodes } from '../catalogue/stated-episode-count.mjs';
import { createReleaseDateRecheck } from './release-date-recheck.mjs';
import { cancellableReservations, cancellableReservationsByRequest, cancellableSharedReservation,
  releaseCancelledReservations } from '../acquisition/unsent-reservation.mjs';
import { createRequestGroupLedger, coveringEpisodeRequest, exactActiveGroupRequest, hasLinkedPackForChild, linkedPackForChildSql,
  installRequestGroupSchema, readPackOwnedEpisodeIds } from './request-group-ledger.mjs';

const REASON = 'awaiting_availability_evidence';
const held = (reason) => ({ state: 'held', reason });
function validFullDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function canonicalIntent(intent) {
  if (intent?.state !== 'ready' || !Number.isSafeInteger(intent.anidbId) || intent.anidbId <= 0 ||
      !['series', 'movie'].includes(intent.kind) || typeof intent.monitorFuture !== 'boolean' ||
      (intent.kind === 'movie' && intent.monitorFuture) ||
      !Array.isArray(intent.episodeIds) ||
      (intent.episodeIds.length === 0 &&
        !(intent.kind === 'series' && intent.monitorFuture)) ||
      intent.episodeIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(intent.episodeIds).size !== intent.episodeIds.length ||
      (intent.announcedEpisodeIds !== undefined &&
        (!intent.monitorFuture || !Array.isArray(intent.announcedEpisodeIds) ||
          intent.announcedEpisodeIds.length > 2_000 ||
          intent.announcedEpisodeIds.some(id => !Number.isSafeInteger(id) || id <= 0))) ||
      (intent.restricted !== undefined && typeof intent.restricted !== 'boolean') ||
      (intent.title !== undefined &&
        (typeof intent.title !== 'string' || intent.title.length > 300 ||
          intent.title.trim() !== intent.title || !intent.title ||
          /[\x00-\x1f\x7f]/.test(intent.title)))) {
    throw new TypeError('Invalid exact request intent');
  }
  const episodeIds = [...intent.episodeIds].sort((a, b) => a - b);
  return { anidbId: intent.anidbId, kind: intent.kind, title: intent.title ?? null,
    monitorFuture: intent.monitorFuture, episodeIds, episodeKey: episodeIds.join(','),
    announcedEpisodeIds: intent.announcedEpisodeIds ?? [], restricted: intent.restricted };
}

// Request history and acquisition targets are distinct. This ledger never
// dispatches a torrent, deletes a request or asserts that media is available.
export function openRequestLedger(dbPath, { independentExtraRequests = false } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') {
    throw new TypeError('A durable request database path is required');
  }
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY,
      requester_id INTEGER NOT NULL CHECK(requester_id > 0),
      request_key TEXT NOT NULL,
      command_key TEXT,
      title TEXT,
      anidb_id INTEGER NOT NULL CHECK(anidb_id > 0),
      kind TEXT NOT NULL CHECK(kind IN ('series','movie')),
      episode_key TEXT NOT NULL,
      monitor_future INTEGER NOT NULL CHECK(monitor_future IN (0,1)),
      watch_closed INTEGER NOT NULL DEFAULT 0 CHECK(watch_closed IN (0,1)),
      cancelled_ms INTEGER CHECK(cancelled_ms >= 0),
      eligible_after_ms INTEGER CHECK(eligible_after_ms >= 0),
      created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
      status TEXT NOT NULL CHECK(status = 'held'),
      reason TEXT NOT NULL,
      UNIQUE(requester_id,request_key)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(requests)').all()
      .some((column) => column.name === 'command_key')) {
      db.exec('ALTER TABLE requests ADD COLUMN command_key TEXT');
    }
    if (!db.prepare('PRAGMA table_info(requests)').all()
      .some((column) => column.name === 'watch_closed')) {
      db.exec('ALTER TABLE requests ADD COLUMN watch_closed INTEGER NOT NULL DEFAULT 0 CHECK(watch_closed IN (0,1))');
    }
    if (!db.prepare('PRAGMA table_info(requests)').all()
      .some((column) => column.name === 'title')) {
      db.exec('ALTER TABLE requests ADD COLUMN title TEXT');
    }
    if (!db.prepare('PRAGMA table_info(requests)').all()
      .some((column) => column.name === 'cancelled_ms')) {
      db.exec('ALTER TABLE requests ADD COLUMN cancelled_ms INTEGER CHECK(cancelled_ms >= 0)');
    }
    if (!db.prepare('PRAGMA table_info(requests)').all()
      .some((column) => column.name === 'eligible_after_ms')) {
      db.exec('ALTER TABLE requests ADD COLUMN eligible_after_ms INTEGER CHECK(eligible_after_ms >= 0)');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS targets (
      id INTEGER PRIMARY KEY,
      anidb_id INTEGER NOT NULL CHECK(anidb_id > 0),
      episode_id INTEGER NOT NULL CHECK(episode_id > 0),
      status TEXT NOT NULL CHECK(status = 'held'),
      reason TEXT NOT NULL,
      UNIQUE(anidb_id,episode_id)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS request_targets (
      request_id INTEGER NOT NULL REFERENCES requests(id),
      target_id INTEGER NOT NULL REFERENCES targets(id),
      PRIMARY KEY(request_id,target_id)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS airing_poll_cursor (
      id INTEGER PRIMARY KEY CHECK(id=1),
      after_id INTEGER NOT NULL CHECK(after_id>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS rss_watch_timing (
      request_id INTEGER PRIMARY KEY REFERENCES requests(id),
      next_metadata_ms INTEGER NOT NULL CHECK(next_metadata_ms>=0),
      feed_interval_ms INTEGER NOT NULL CHECK(feed_interval_ms>0),
      rush_until_ms INTEGER NOT NULL DEFAULT 0 CHECK(rush_until_ms>=0)
    ) STRICT`);
    db.exec('INSERT INTO airing_poll_cursor(id,after_id) VALUES (1,0) ON CONFLICT(id) DO NOTHING');
    db.exec('PRAGMA foreign_keys=ON');
    installRequestGroupSchema(db);
    if (independentExtraRequests) {
      // Each selected item already has its own request and release control.
      // Leave all bound transfers and their original selection receipts intact.
      db.exec("UPDATE request_groups SET pack_state='fallback' WHERE pack_state='searching'");
    }
  } catch (error) { db.close(); throw error; }

  function choiceNotice(id) {
    const control = readReleaseControl(db,id,Date.now());
    return control.mode==='manual' && control.phase==='selecting' ? {manualChoiceRequired:true} : {};
  }
  const findRequest = db.prepare(`SELECT id,anidb_id,kind,episode_key,monitor_future,command_key,cancelled_ms,eligible_after_ms,NULL AS alias_episode
    FROM requests WHERE requester_id=?1 AND request_key=?2
    UNION ALL SELECT r.id,r.anidb_id,r.kind,COALESCE(a.episode_key,CAST(a.episode_id AS TEXT),r.episode_key),CASE WHEN a.episode_id IS NULL AND a.episode_key IS NULL THEN r.monitor_future ELSE 0 END,a.command_key,r.cancelled_ms,r.eligible_after_ms,COALESCE(a.episode_key,CAST(a.episode_id AS TEXT))
    FROM request_group_request_aliases a JOIN requests r ON r.id=a.request_id
    WHERE a.requester_id=?1 AND a.request_key=?2 AND r.requester_id=?1`);
  const saveGroupRequestAlias = db.prepare(`INSERT INTO request_group_request_aliases
    (requester_id,request_key,command_key,request_id,episode_id,episode_key) VALUES (?,?,?,?,?,?)`);
  initializeReleaseControl(db);
  const activeWatch = db.prepare(`SELECT id FROM requests
    WHERE requester_id=? AND anidb_id=? AND kind='series' AND monitor_future=1
      AND watch_closed=0 AND cancelled_ms IS NULL ORDER BY id LIMIT 1`);
  const closedWatches = db.prepare(`SELECT id FROM requests
    WHERE requester_id=? AND anidb_id=? AND kind='series' AND monitor_future=1
      AND watch_closed=1 AND cancelled_ms IS NULL ORDER BY id DESC`);
  const otherActiveWatch = db.prepare(`SELECT 1 FROM requests
    WHERE anidb_id=? AND requester_id<>? AND kind='series' AND monitor_future=1
      AND watch_closed=0 AND cancelled_ms IS NULL LIMIT 1`);
  const manualPauseQuery = () => db.prepare(`SELECT count(*) AS watches, sum(coalesce(m.paused,0)) AS paused
    FROM requests r LEFT JOIN request_monitoring m ON m.request_id=r.id
    WHERE r.anidb_id=? AND r.monitor_future=1 AND r.kind='series'
      AND r.watch_closed=0 AND r.cancelled_ms IS NULL`);
  const otherWatchPaused = (requesterId,anidbId,restricted) => {
    if (typeof restricted === 'boolean') {
      const watches = db.prepare(`SELECT id FROM requests WHERE anidb_id=? AND requester_id<>?
        AND kind='series' AND monitor_future=1 AND watch_closed=0 AND cancelled_ms IS NULL`).all(anidbId,requesterId);
      return watches.length > 0 && watches.every(watch=>requestAccessHold(db,watch.id,restricted)!==null);
    }
    return Boolean(otherActiveWatch.get(anidbId,requesterId)) &&
      !db.prepare(`SELECT 1 FROM requests r WHERE r.anidb_id=? AND r.requester_id<>?
      AND r.kind='series' AND r.monitor_future=1 AND r.watch_closed=0 AND r.cancelled_ms IS NULL
      AND ${activeRequestOwnerSql(db,'r.id')} LIMIT 1`).get(anidbId,requesterId);
  };
  const insertRequest = db.prepare(`INSERT INTO requests
    (id,requester_id,request_key,command_key,title,anidb_id,kind,episode_key,monitor_future,eligible_after_ms,created_ms,status,reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'held',?)`);
  const insertTarget = db.prepare(`INSERT INTO targets(anidb_id,episode_id,status,reason)
    VALUES (?,?,'held',?) ON CONFLICT(anidb_id,episode_id) DO NOTHING`);
  const findTarget = db.prepare('SELECT id FROM targets WHERE anidb_id=? AND episode_id=?');
  const insertLink = db.prepare('INSERT INTO request_targets(request_id,target_id) VALUES (?,?)');
  const findLinks = db.prepare(`SELECT t.id,t.episode_id FROM targets t
    JOIN request_targets rt ON rt.target_id=t.id WHERE rt.request_id=? ORDER BY t.episode_id`);
  const aliasTargets = (id, key) => {
    const selected=key ? new Set(key.split(',').map(Number)) : null;
    return findLinks.all(id).filter(t=>!selected || selected.has(t.episode_id)).map(t=>t.id);
  };
  const get = db.prepare(`SELECT id,requester_id,title,anidb_id,kind,monitor_future,watch_closed,cancelled_ms,eligible_after_ms,created_ms,status,reason
    FROM requests WHERE id=?`);
  const listPageRows = ({ view, scope, requesterId, beforeId, limit }) => {
    const viewFilter = view === 'watching' ? 'AND r.monitor_future=1 AND r.watch_closed=0 AND r.cancelled_ms IS NULL'
      : view === 'history' ? 'AND (r.monitor_future=0 OR r.watch_closed=1 OR r.cancelled_ms IS NOT NULL)' : '';
    const uncertain = uncertainRequestOwnerSql(db, 'r');
    const owners = scope === 'mine' ? 'AND r.requester_id=? AND NOT ' + uncertain : '';
    return db.prepare(`SELECT r.*, ${uncertain} AS uncertain,
      (SELECT json_group_array(episode_id) FROM (
        SELECT t.episode_id FROM request_targets rt JOIN targets t ON t.id=rt.target_id
        WHERE rt.request_id=r.id ORDER BY t.episode_id)) AS episode_ids,
      CASE WHEN r.cancelled_ms IS NOT NULL OR ${uncertain} THEN 0
        ELSE NOT ${linkedPackForChildSql(db, 'r.id')} END AS can_cancel
      FROM requests r WHERE r.id<? ${owners} ${viewFilter} ORDER BY r.id DESC LIMIT ?`)
      .all(beforeId, ...(scope === 'mine' ? [requesterId] : []), limit + 1);
  };
  const presentRequest = (row, episodeIds, uncertain, canCancel) => ({
    id: row.id, requesterId: uncertain ? null : row.requester_id, anidbId: row.anidb_id,
    ...(uncertain ? { ownershipUncertain: true } : {}),
    ...(row.title === null ? {} : { title: row.title }),
    kind: row.kind, monitorFuture: Boolean(row.monitor_future),
    watchClosed: Boolean(row.watch_closed), canCancel, episodeIds,
    status: row.cancelled_ms === null ? row.status : 'cancelled',
    ...(row.eligible_after_ms === null ? {} : { eligibleAfterMs: row.eligible_after_ms }),
    reason: row.reason, createdMs: row.created_ms,
  });
  const ownershipUncertain = requestId => Boolean(db.prepare(`SELECT 1 FROM requests r
    WHERE r.id=? AND ${uncertainRequestOwnerSql(db, 'r')}`).get(requestId));
  const findCompletedWatch = ({ requesterId, anidbId, episodeIds }) => {
    for (const { id } of closedWatches.all(requesterId, anidbId)) {
      if (ownershipUncertain(id)) continue;
      const links = findLinks.all(id);
      const covered = new Set(links.map(link => link.episode_id));
      if (covered.size && episodeIds.every(episodeId => covered.has(episodeId))) {
        return { state: 'held', reason: 'watch_already_completed', requestId: id,
          targetIds: links.map(link => link.id), created: false };
      }
    }
    return null;
  };
  const countRequests = db.prepare('SELECT COUNT(*) AS count FROM requests');
  const countTargets = db.prepare('SELECT COUNT(*) AS count FROM targets');
  db.exec(`CREATE TABLE IF NOT EXISTS request_monitoring(
    request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
    paused INTEGER NOT NULL CHECK(paused IN (0,1)), revision INTEGER NOT NULL, cutoff TEXT
  ) STRICT`);
  const manualCounts = manualPauseQuery();
  const allManuallyPaused = id => {
    const {watches,paused} = manualCounts.get(id);
    return watches > 0 && watches === paused;
  };
  const monitoring=db.prepare('SELECT paused,revision,cutoff FROM request_monitoring WHERE request_id=?');
  const watchRow = db.prepare('SELECT anidb_id,kind,monitor_future,watch_closed,cancelled_ms FROM requests WHERE id=?');
  const closeWatch = db.prepare('UPDATE requests SET watch_closed=1 WHERE id=? AND watch_closed=0');
  const activeWatchScope = `FROM requests r
    LEFT JOIN rss_watch_timing wt ON wt.request_id=r.id
    WHERE r.monitor_future=1 AND r.watch_closed=0 AND r.cancelled_ms IS NULL
      AND NOT EXISTS(SELECT 1 FROM request_monitoring m WHERE m.request_id=r.id AND m.paused=1)`;
  const activeAirings = db.prepare(`SELECT r.id,r.anidb_id,r.requester_id ${activeWatchScope}
    AND r.id>? AND COALESCE(wt.next_metadata_ms,0)<=? ORDER BY r.id LIMIT ?`);
  const lastAiringInCycle = db.prepare(`SELECT MAX(wt.next_metadata_ms) AS due ${activeWatchScope}
    AND wt.next_metadata_ms>? AND wt.next_metadata_ms<=?`);
  const exactActiveAiring = db.prepare(`SELECT id,anidb_id,requester_id FROM requests
    WHERE id=? AND monitor_future=1 AND watch_closed=0 AND cancelled_ms IS NULL
      AND NOT EXISTS(SELECT 1 FROM request_monitoring m WHERE m.request_id=requests.id AND m.paused=1)`);
  const recordWatchTiming = db.prepare(`INSERT INTO rss_watch_timing
    (request_id,next_metadata_ms,feed_interval_ms) VALUES (?,?,?)
    ON CONFLICT(request_id) DO UPDATE SET
      next_metadata_ms=CASE WHEN rss_watch_timing.rush_until_ms>? THEN
        MIN(excluded.next_metadata_ms,?+3600000)
        ELSE excluded.next_metadata_ms END,
      feed_interval_ms=excluded.feed_interval_ms`);
  const cancelRow = db.prepare('SELECT requester_id,cancelled_ms FROM requests WHERE id=?');
  const cancel = db.prepare('UPDATE requests SET cancelled_ms=? WHERE id=? AND requester_id=? AND cancelled_ms IS NULL');
  const canReleaseReservations = requestId => cancellableReservations(db, requestId, Number.MAX_SAFE_INTEGER) !== null;
  const readAiringCursor = db.prepare('SELECT after_id FROM airing_poll_cursor WHERE id=1');
  const updateAiringCursor = db.prepare('UPDATE airing_poll_cursor SET after_id=? WHERE id=1 AND after_id=?');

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

  function submitRequest({ requesterId, requestKey, commandKey = null, intent, nowMs,
    releaseMode = 'auto', initialReleaseControl = null, eligibleAfterMs = null,
    reuseActiveEpisode = false }, includeUngroupedReuse = false) {
    if (!['auto','manual','auto_review'].includes(releaseMode)) throw new TypeError('Invalid release mode');
    if (!Number.isSafeInteger(requesterId) || requesterId <= 0 ||
        typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestKey) ||
        !Number.isSafeInteger(nowMs) || nowMs < 0 ||
        (eligibleAfterMs !== null && (!Number.isSafeInteger(eligibleAfterMs) || eligibleAfterMs < 0)) ||
        (commandKey !== null && (typeof commandKey !== 'string' || commandKey.length > 20_000))) {
      throw new TypeError('Invalid requester or time');
    }
    const item = canonicalIntent(intent);
    const existing = findRequest.get(requesterId, requestKey);
    if (existing) {
      if (ownershipUncertain(existing.id)) return held('idempotency_key_conflict');
      if (existing.cancelled_ms !== null) return held('request_cancelled');
      if (existing.command_key !== commandKey ||
          existing.anidb_id !== item.anidbId || existing.kind !== item.kind ||
          existing.episode_key !== item.episodeKey ||
          existing.monitor_future !== Number(item.monitorFuture)) {
        return { state: 'held', reason: 'idempotency_key_conflict' };
      }
      return { state: 'held', reason: REASON, requestId: existing.id,
        ...(existing.alias_episode ? choiceNotice(existing.id) : {}),
        ...(existing.eligible_after_ms === null ? {} : { eligibleAfterMs: existing.eligible_after_ms }),
        targetIds: aliasTargets(existing.id,existing.alias_episode), created: false };
    }
    const reuseExact = reuseActiveEpisode === true && item.kind === 'series' &&
      !item.monitorFuture && item.episodeIds.length > 0;
    const groupRequestId = exactActiveGroupRequest(db, requesterId, item,
      includeUngroupedReuse || reuseExact || item.kind === 'movie') ??
      (reuseExact ? coveringEpisodeRequest(db,requesterId,item.anidbId,item.episodeIds) : null);
    if (groupRequestId !== null) {
      if (initialReleaseControl !== null) return held('request_exists_open_saved');
      saveGroupRequestAlias.run(requesterId, requestKey, commandKey, groupRequestId,
        reuseExact && item.episodeIds.length===1 ? item.episodeIds[0] : null,
        reuseExact && item.episodeIds.length>1 ? item.episodeKey : null);
      const savedDue = db.prepare('SELECT eligible_after_ms FROM requests WHERE id = ?')
        .get(groupRequestId).eligible_after_ms;
      return { state: 'held', reason: REASON, requestId: groupRequestId,
        ...(reuseExact ? choiceNotice(groupRequestId) : {}),
        ...(savedDue === null ? {} : { eligibleAfterMs: savedDue }),
        targetIds: aliasTargets(groupRequestId,reuseExact?item.episodeKey:null), created: false };
    }
    if (item.kind === 'series' && item.monitorFuture) {
      const watch = activeWatch.get(requesterId, item.anidbId);
      if (watch) return { state: 'held', reason: 'already_monitored',
        requestId: watch.id,
        targetIds: findLinks.all(watch.id).map((row) => row.id), created: false };
      if (otherActiveWatch.get(item.anidbId, requesterId)) {
        if (allManuallyPaused(item.anidbId)) return held('watch_manually_paused');
        return held(otherWatchPaused(requesterId,item.anidbId,item.restricted)?'watch_paused_elsewhere':'already_monitored_elsewhere');
      }
      const completed = findCompletedWatch({ requesterId, anidbId: item.anidbId,
        episodeIds: [...item.episodeIds, ...item.announcedEpisodeIds] });
      if (completed) return completed;
    }
    const requestId = Number(insertRequest.run(allocateDurableId(db, 'requests'), requesterId, requestKey, commandKey, item.title, item.anidbId,
      item.kind, item.episodeKey, Number(item.monitorFuture), eligibleAfterMs, nowMs, REASON).lastInsertRowid);
    const targetIds = [];
    const manualWatchOnly = releaseMode === 'manual' && item.monitorFuture && item.episodeIds.length === 0;
    if (initialReleaseControl === null && releaseMode !== 'auto' && (item.episodeIds.length || manualWatchOnly)) {
      db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(JSON.stringify({
        mode:releaseMode==='manual'?'manual':'auto',phase:manualWatchOnly?'consumed':'selecting',revision:1,
        ...(releaseMode==='auto_review'?{expiresMs:nowMs+300_000}:{}) }),requestId);
    }
    if (initialReleaseControl !== null) {
      if (initialReleaseControl.selection?.preview?.episodeIds.some(id => !item.episodeIds.includes(id))) throw new TypeError('Selection target changed');
      const savedControl = updateReleaseControl(db, requestId, 0, initialReleaseControl, nowMs);
      if (savedControl.state !== 'updated') throw new TypeError('Invalid initial release selection');
    }
    for (const episodeId of item.episodeIds) {
      insertTarget.run(item.anidbId, episodeId, REASON);
      const targetId = findTarget.get(item.anidbId, episodeId).id;
      insertLink.run(requestId, targetId);
      targetIds.push(targetId);
    }
    return { state: 'held', reason: REASON, requestId, targetIds, created: true,
      ...(eligibleAfterMs === null ? {} : { eligibleAfterMs }) };
  }

  return {
    ...createRequestGroupLedger(db, transact, submitRequest, (id, desired, nowMs) => {
      const current = readReleaseControl(db, id, nowMs);
      if (current.mode === desired || current.selection || current.proposal ||
          current.futureOnlyOptedInOn || findLinks.all(id).length !== 1) return current.mode;
      const hasAttempts = db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_attempts'").get() &&
        db.prepare('SELECT 1 FROM acquisition_attempts WHERE request_id=? LIMIT 1').get(id);
      if (hasAttempts) return current.mode;
      const next = updateReleaseControl(db, id, current.revision,
        { mode: desired, phase: desired === 'manual' ? 'selecting' : 'consumed' }, nowMs);
      return next.state === 'updated' ? next.control.mode : current.mode;
    }),
    ...createReleaseDateRecheck(db, transact),
    cancelRequest({ requesterId, requestId, nowMs }) {
      if (![requesterId, requestId].every((id) => Number.isSafeInteger(id) && id > 0) ||
          !Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new TypeError('Invalid cancellation');
      }
      return transact(() => {
        const row = cancelRow.get(requestId);
        if (!row || row.requester_id !== requesterId || ownershipUncertain(requestId)) return held('request_not_found');
        if (row.cancelled_ms !== null) return { state: 'cancelled', requestId };
        const linked = hasLinkedPackForChild(db, requestId);
        const shared = linked && cancellableSharedReservation(db, requestId, requesterId, nowMs);
        if (linked && !shared) return held('acquisition_started');
        const reservations = cancellableReservations(db, requestId, nowMs);
        if (reservations === null) return held('acquisition_started');
        if (shared) releaseCancelledReservations(db, shared.requestId, [shared], nowMs);
        releaseCancelledReservations(db, requestId, reservations, nowMs);
        cancel.run(nowMs, requestId, requesterId);
        return { state: 'cancelled', requestId };
      });
    },
    listRequests({ requesterId, beforeId = Number.MAX_SAFE_INTEGER, limit = 20,
      view = 'all', scope = 'mine' }) {
      if (!Number.isSafeInteger(requesterId) || requesterId < 1 ||
          !Number.isSafeInteger(beforeId) || beforeId < 1 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
          !['all', 'watching', 'history'].includes(view) ||
          !['mine', 'all'].includes(scope)) {
        throw new TypeError('Invalid request history page');
      }
      const rows = listPageRows({ view, scope, requesterId, beforeId, limit });
      const visible = rows.slice(0, limit);
      if (visible.length === 0) return { items: [], nextBeforeId: null };
      const cancellable = new Set(visible.filter(row => row.can_cancel ||
        (!row.uncertain && row.cancelled_ms === null &&
          cancellableSharedReservation(db, row.id, row.requester_id, Number.MAX_SAFE_INTEGER))).map(row => row.id));
      const plans = cancellableReservationsByRequest(db, [...cancellable], Number.MAX_SAFE_INTEGER);
      const items = visible.map(row => presentRequest(row, JSON.parse(row.episode_ids),
        Boolean(row.uncertain), cancellable.has(row.id) && plans.get(row.id) !== null));
      return { items, nextBeforeId: rows.length > limit ? items.at(-1).id : null };
    },
    getAiringCursor() { return readAiringCursor.get().after_id; },
    advanceAiringCursor({ expectedAfterId, nextAfterId }) {
      if (![expectedAfterId, nextAfterId].every((id) => Number.isSafeInteger(id) && id >= 0) ||
          (nextAfterId !== 0 && nextAfterId <= expectedAfterId)) {
        throw new TypeError('Invalid airing cursor advancement');
      }
      return transact(() => updateAiringCursor.run(nextAfterId, expectedAfterId).changes === 1
        ? { state: 'advanced', afterId: nextAfterId }
        : held('stale_cursor'));
    },
    lastAiringInCycleMs(start, end) { return lastAiringInCycle.get(start, end).due; },
    listActiveAirings({ afterId = 0, limit = 20,
      requestId = null, nowMs = Date.now() } = {}) {
      if (!Number.isSafeInteger(afterId) || afterId < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
          !Number.isSafeInteger(nowMs) || nowMs < 0 ||
          (requestId !== null && (!Number.isSafeInteger(requestId) || requestId < 1))) {
        throw new TypeError('Invalid airing watch page');
      }
      // An authorized RSS follow-up can reread exactly one active watch even
      // when an earlier encoder notification just advanced its normal deadline.
      if (requestId !== null && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_request_suspensions'").get() &&
          db.prepare('SELECT 1 FROM acquisition_request_suspensions WHERE request_id=?').get(requestId)) return [];
      const rows = requestId === null ? activeAirings.all(afterId, nowMs, limit) :
        exactActiveAiring.all(requestId);
      return rows.map((row) => ({
        requestId: row.id, anidbId: row.anidb_id, requesterId: row.requester_id }));
    },
    recordAiringTiming({ requestId, nextMetadataMs, feedIntervalMs, emptyWatchRevision,
      nowMs = Date.now() } = {}) {
      if (![requestId, nextMetadataMs, feedIntervalMs, nowMs].every((value) =>
        Number.isSafeInteger(value) && value >= 0) || requestId < 1 ||
        feedIntervalMs < 3_600_000 || feedIntervalMs > 86_400_000 ||
        nextMetadataMs < nowMs) throw new TypeError('Invalid Airing timing');
      return transact(() => {
        if(emptyWatchRevision!==undefined && (!exactActiveAiring.get(requestId) ||
            this.monitoring(requestId).revision!==emptyWatchRevision || findLinks.get(requestId)))
          return held('watch_changed');
        return recordWatchTiming.run(requestId,nextMetadataMs,feedIntervalMs,nowMs,nowMs).changes === 1
          ? { state: 'recorded' } : held('watch_timing_unavailable');
      });
    },
    // The original submission episode_key is immutable for idempotency.
    // Later aired episodes are appended as shared targets in one transaction.
    ownTargets(requesterId, anidbId) {
      if (![requesterId,anidbId].every(id=>Number.isSafeInteger(id)&&id>0)) return [];
      return db.prepare(`SELECT t.episode_id AS episodeId, MAX(r.id) AS requestId
        FROM requests r JOIN request_targets rt ON rt.request_id=r.id
        JOIN targets t ON t.id=rt.target_id
        WHERE r.requester_id=? AND r.anidb_id=? AND t.anidb_id=r.anidb_id
        AND r.cancelled_ms IS NULL AND NOT ${uncertainRequestOwnerSql(db,'r')}
        GROUP BY t.episode_id`).all(requesterId,anidbId);
    },
    scheduledTargets(userId){
      const rows=db.prepare(`SELECT DISTINCT t.anidb_id,t.episode_id FROM requests r
        JOIN request_targets rt ON rt.request_id=r.id JOIN targets t ON t.id=rt.target_id
        WHERE r.requester_id=? AND r.cancelled_ms IS NULL AND NOT ${uncertainRequestOwnerSql(db,'r')}`).all(userId);
      return new Set(rows.map(row=>row.anidb_id+':'+row.episode_id));
    },
    monitoring(requestId){return monitoring.get(requestId)??{paused:0,revision:0,cutoff:null}},
    setMonitoring({requestId,requesterId,revision,action,today}){
      if(!validFullDate(today)||!['pause','resume','catch-up'].includes(action))return held('invalid_choice');
      return transact(()=>{
        const row=get.get(requestId),prior=this.monitoring(requestId);
        if(!row||row.requester_id!==requesterId||row.cancelled_ms!==null||!row.monitor_future||
           row.watch_closed||row.status!=='held'||prior.revision!==revision||
           (action==='pause'&&prior.paused)||(action==='resume'&&!prior.paused)||
           (action==='catch-up'&&!prior.paused&&!prior.cutoff))return held('watch_changed');
        const paused=action==='pause';
        db.prepare('INSERT OR REPLACE INTO request_monitoring VALUES(?,?,?,?)')
          .run(requestId,Number(paused),revision+1,paused?prior.cutoff:action==='resume'?today:null);
        // Revisit the owner's scope on the next ordinary page, even when
        // the previous empty schedule had a distant metadata deadline.
        if(!paused)db.prepare('UPDATE rss_watch_timing SET next_metadata_ms=0 WHERE request_id=?').run(requestId);
        return {state:paused?'paused':'watching'};
      });
    },
    advanceAiring({ requestId, detail, releaseState, today }) {
      if (!Number.isSafeInteger(requestId) || requestId <= 0 ||
          !validFullDate(today) ||
          !['airing', 'completed'].includes(releaseState)) {
        throw new TypeError('Invalid airing observation');
      }
      return transact(() => {
        const watch = watchRow.get(requestId);
        if (!watch) return held('request_missing');
        if (watch.monitor_future !== 1 || watch.kind !== 'series') return held('not_airing_request');
        if (watch.watch_closed === 1 || watch.cancelled_ms !== null) return held('watch_closed');
        if (!isCompleteAniDbDetail(detail, watch.anidb_id,
          { allowEmptySeries: true }) || detail.kind !== 'series' ||
            detail.episodes.length > 2_000) {
          return held('detail_incomplete');
        }
        const regular = detail.episodes.filter((episode) => episode.type === 'Episode');
        const byId = new Map(regular.map((episode) => [episode.id, episode]));
        const linked = findLinks.all(requestId).map((row) => row.episode_id);
        if (linked.some((id) => !byId.has(id))) return held('catalogue_regression');
        const linkedIds = new Set(linked);
        const pending = regular.filter((episode) => !linkedIds.has(episode.id));
        const {paused,cutoff}=this.monitoring(requestId);
        // A missing date cannot establish either side of a resume cutoff.
        const outstanding=pending.filter(e=>!cutoff||!validFullDate(e.airDate)||e.airDate>cutoff);
        const eligible = releaseState === 'completed' ? outstanding : outstanding.filter((episode) =>
          validFullDate(episode.airDate) &&
          episode.airDate <= today);
        const selected = paused?[]:eligible.filter(e=>!cutoff||validFullDate(e.airDate)&&e.airDate>cutoff).slice(0,25);
        if (mixesNumberedEditions(detail,[...linked,...selected.map(e=>e.id)])) return held('invalid_episode_selection');
        const addedEpisodeIds = [];
        for (const episode of selected) {
          insertTarget.run(watch.anidb_id, episode.id, REASON);
          insertLink.run(requestId, findTarget.get(watch.anidb_id, episode.id).id);
          addedEpisodeIds.push(episode.id);
        }
        // An end date can arrive before AniDB lists the final episode. Keep
        // polling until the detail includes its stated regular-episode count.
        const watchClosed = !paused && releaseState === 'completed' &&
          hasStatedRegularEpisodes(detail) && selected.length === outstanding.length;
        if (watchClosed) closeWatch.run(requestId);
        return { state: 'advanced', addedEpisodeIds: addedEpisodeIds.sort((a, b) => a - b),
          deferredEpisodeIds: outstanding.filter((episode) => !selected.includes(episode))
            .map((episode) => episode.id).sort((a, b) => a - b), watchClosed };
      });
    },
    findSubmission({ requesterId, requestKey, commandKey }) {
      if (!Number.isSafeInteger(requesterId) || requesterId <= 0 ||
          typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestKey) ||
          typeof commandKey !== 'string' || commandKey.length > 20_000) {
        throw new TypeError('Invalid submission lookup');
      }
      const existing = findRequest.get(requesterId, requestKey);
      if (!existing) return null;
      if (ownershipUncertain(existing.id)) return held('idempotency_key_conflict');
      if (existing.cancelled_ms !== null) return held('request_cancelled');
      if (existing.command_key !== commandKey) {
        // Before scoped receipts an ordinary season saved the three-field
        // command. Only acknowledge a matching saved series in Auto mode.
        // Never create a new choice or rewrite its historical command.
        const raw = db.prepare('SELECT release_control FROM requests WHERE id=?').get(existing.id)?.release_control;
        const review = commandKey===JSON.stringify([existing.anidb_id,'installment',null,'series','auto_review']);
        if (existing.kind!=='series' ||
            existing.command_key!==JSON.stringify([existing.anidb_id,'installment',null]) ||
            (!review && commandKey!==JSON.stringify([existing.anidb_id,'installment',null,'series','auto'])) ||
            (raw!==null && (!review || JSON.parse(raw)?.mode!=='auto')))
          return held('idempotency_key_conflict');
      }
      return { state: 'held', reason: REASON, requestId: existing.id,
        ...(existing.alias_episode ? choiceNotice(existing.id) : {}),
        ...(existing.eligible_after_ms === null ? {} : { eligibleAfterMs: existing.eligible_after_ms }),
        targetIds: aliasTargets(existing.id,existing.alias_episode), created: false };
    },
    findActiveWatch({ requesterId, anidbId }) {
      if (![requesterId, anidbId].every((id) => Number.isSafeInteger(id) && id > 0)) {
        throw new TypeError('Invalid active watch lookup');
      }
      return activeWatch.get(requesterId, anidbId)?.id ?? null;
    },
    allManuallyPaused,
    findOtherPausedWatch({requesterId,anidbId,restricted}) {
      if (![requesterId,anidbId].every(id=>Number.isSafeInteger(id)&&id>0)) throw new TypeError('Invalid watch lookup');
      return otherWatchPaused(requesterId,anidbId,restricted);
    },
    findOtherActiveWatch({ requesterId, anidbId }) {
      if (![requesterId, anidbId].every((id) => Number.isSafeInteger(id) && id > 0)) {
        throw new TypeError('Invalid active watch lookup');
      }
      return Boolean(otherActiveWatch.get(anidbId, requesterId));
    },
    findCompletedWatch,
    submit(input) { return transact(() => submitRequest(input)); },
    getRequest(requestId) {
      if (!Number.isSafeInteger(requestId) || requestId <= 0) throw new TypeError('Invalid request ID');
      const row = get.get(requestId);
      const uncertain = row?.watch_closed === 1 && ownershipUncertain(requestId);
      const canCancel = row?.cancelled_ms === null && !uncertain &&
        (!hasLinkedPackForChild(db, requestId) || Boolean(cancellableSharedReservation(db, requestId, row.requester_id, Number.MAX_SAFE_INTEGER))) &&
        canReleaseReservations(requestId);
      if (!row) return null;
      const episodeIds = findLinks.all(row.id).map(link => link.episode_id);
      const request = presentRequest(row, episodeIds, uncertain, canCancel);
      if (episodeIds.length > 1 && db.prepare(`SELECT 1 FROM request_group_extras e
        JOIN request_groups g ON g.id=e.group_id
        WHERE e.request_id=? AND ((e.anidb_id<>g.anidb_id AND e.kind IN ('ova','ona')) OR
          (e.anidb_id=g.anidb_id AND e.kind='special'))
        GROUP BY e.group_id HAVING COUNT(*)=? LIMIT 1`).get(requestId, episodeIds.length)) {
        request.linkedExtraWork = true;
        request.packOwnedEpisodeIds = readPackOwnedEpisodeIds(db, requestId);
      }
      return request;
    },
    manualRecovery(id,nowMs=Date.now()) { return readManualRecovery(db,id,nowMs); },
    getReleaseControl(id,nowMs=Date.now()) { return readReleaseControl(db,id,nowMs); },
    updateReleasePreference(id,revision,preference,nowMs=Date.now()) {
      return transact(()=>updateReleasePreference(db,id,revision,preference,nowMs));
    },
    // By default take accepted hints now. Returning 'defer' lets discovery
    // consume the exact hint at inspection, never as dispatch authority.
    takeFeedCandidates(requestId,nowMs,accept=()=>true) {
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='rss_release_wakes'").get())return [];
      return transact(()=>{
        const rows=db.prepare(`SELECT w.rowid,w.indexer_id,w.guid_hash,w.title,w.observed_ms,w.candidate_json
          FROM rss_release_wakes w JOIN requests r ON r.id=w.request_id
          WHERE r.id=? AND r.monitor_future=1 AND r.cancelled_ms IS NULL AND
          w.candidate_json IS NOT NULL AND w.observed_ms BETWEEN ? AND ?
          ORDER BY w.observed_ms DESC,w.rowid DESC LIMIT 8`).all(requestId,nowMs-3600000,nowMs);
        const consume=db.prepare(`UPDATE rss_release_wakes SET candidate_json=NULL WHERE rowid=?
          AND request_id=? AND indexer_id=? AND guid_hash=? AND observed_ms=?
          AND title=? AND candidate_json=? AND observed_ms BETWEEN ? AND ?
          AND EXISTS (SELECT 1 FROM requests WHERE id=? AND monitor_future=1 AND cancelled_ms IS NULL)`);
        return rows.flatMap(row=>{
          const candidate={...JSON.parse(row.candidate_json),guid:'rss:'+row.guid_hash,indexerId:row.indexer_id,
            title:row.title,protocol:'torrent',evidence:'unverified'};
          const claim=at=>Number.isSafeInteger(at) && at>=nowMs &&
            consume.run(row.rowid,requestId,row.indexer_id,row.guid_hash,row.observed_ms,
              row.title,row.candidate_json,at-3600000,at,requestId).changes===1;
          const decision=accept(candidate,claim);
          if(!decision || (decision!=='defer' && !claim(nowMs)))return [];
          return [candidate];
        });
      });
    },
    checkPreferredRelease(input) {
      return transact(()=>checkPreferredRelease(db,readReleaseControl(db,input.requestId,input.nowMs).preference,input));
    },
    getPreferredFallback(id,episodeIds,nowMs,includePending=false) {return getPreferredFallback(db,id,episodeIds,nowMs,includePending);},
    closePreferredWaits(id,episodeIds,nowMs) {return transact(()=>closePreferredWaits(db,id,episodeIds,nowMs));},
    getPreferredWait(id,nowMs=Date.now()) {return getPreferredWait(db,id,readReleaseControl(db,id,nowMs).preference?.group,nowMs);},
    consumeReleaseChoice(id,revision) {
      return transact(()=>{
        const current=readReleaseControl(db,id,0);
        if(current.revision!==revision||current.phase!=='chosen') return false;
        return db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(
          JSON.stringify(current.resumeAuto === true
            ? {mode:'auto',phase:'consumed',revision:revision+1,preference:current.preference}
            : {...current,phase:'consumed',revision:revision+1}),id).changes===1;
      });
    },
    updateReleaseControl(id,revision,next,nowMs=Date.now()) {
      return transact(()=>updateReleaseControl(db,id,revision,next,nowMs));
    },
    countRequests() { return countRequests.get().count; },
    countTargets() { return countTargets.get().count; },
    close() { db.close(); },
  };
}
