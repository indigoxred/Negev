import { createHash } from 'node:crypto';
import { allocateDurableId } from '../runtime/durable-id.mjs';
import { activeRequestOwnerSql, requestAccessHold, uncertainRequestOwnerSql } from '../acquisition/request-owner.mjs';
import { currentRequestCompletionSql } from './request-check-scope.mjs';

const PACK_WINDOW_MS = 10 * 60_000;
const validId = value => Number.isSafeInteger(value) && value > 0;
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const validText = (value, max) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const validMode = mode => mode === 'auto' || mode === 'manual';
const held = reason => ({ state: 'held', reason });
const hasTable = (db, name) => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

export function installRequestGroupSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS request_groups (
    id INTEGER PRIMARY KEY,
    owner_user_id INTEGER NOT NULL CHECK(owner_user_id>0),
    request_key TEXT NOT NULL,
    command_key TEXT NOT NULL,
    anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
    parent_request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
    parent_mode TEXT NOT NULL CHECK(parent_mode IN ('auto','manual')),
    residual_mode TEXT NOT NULL CHECK(residual_mode IN ('auto','manual')),
    pack_anchor INTEGER NOT NULL CHECK(pack_anchor IN (0,1)),
    pack_state TEXT NOT NULL CHECK(pack_state IN ('searching','fallback','bound')),
    deadline_ms INTEGER NOT NULL CHECK(deadline_ms>=created_ms),
    created_ms INTEGER NOT NULL CHECK(created_ms>=0),
    UNIQUE(owner_user_id,request_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS request_groups_parent ON request_groups(parent_request_id,pack_state);
  CREATE TABLE IF NOT EXISTS request_group_extras (
    group_id INTEGER NOT NULL REFERENCES request_groups(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK(position>=0),
    key TEXT NOT NULL,
    anidb_id INTEGER NOT NULL CHECK(anidb_id>0),
    episode_id INTEGER NOT NULL CHECK(episode_id>0),
    title TEXT NOT NULL,
    label TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('special','ova','ona','movie')),
    target_kind TEXT NOT NULL CHECK(target_kind IN ('series','movie')),
    mode TEXT NOT NULL CHECK(mode IN ('auto','manual')),
    availability TEXT NOT NULL CHECK(availability IN ('missing','upcoming','available','in_progress','pending_verification')),
    eligible_after_ms INTEGER CHECK(eligible_after_ms>=0),
    request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
    pack_eligible INTEGER NOT NULL CHECK(pack_eligible IN (0,1)),
    pack_attempt_id INTEGER CHECK(pack_attempt_id>0),
    PRIMARY KEY(group_id,position),
    UNIQUE(group_id,key),
    UNIQUE(group_id,anidb_id,episode_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS request_group_extras_request ON request_group_extras(request_id);
  CREATE INDEX IF NOT EXISTS request_group_extras_attempt ON
    request_group_extras(pack_attempt_id,anidb_id,episode_id) WHERE pack_attempt_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS request_group_extras_target ON request_group_extras(anidb_id,episode_id);
  CREATE TABLE IF NOT EXISTS request_group_request_aliases (
    requester_id INTEGER NOT NULL CHECK(requester_id>0),
    request_key TEXT NOT NULL,
    command_key TEXT,
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    PRIMARY KEY(requester_id,request_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS request_group_request_aliases_request ON request_group_request_aliases(request_id);
  `);
  if (!db.prepare('PRAGMA table_info(request_group_request_aliases)').all().some(c=>c.name==='episode_id'))
    db.exec('ALTER TABLE request_group_request_aliases ADD COLUMN episode_id INTEGER');
  if (!db.prepare('PRAGMA table_info(request_group_request_aliases)').all().some(c=>c.name==='episode_key'))
    db.exec('ALTER TABLE request_group_request_aliases ADD COLUMN episode_key TEXT');
  if (!db.prepare('PRAGMA table_info(request_groups)').all().some(column => column.name === 'independent')) {
    db.exec('ALTER TABLE request_groups ADD COLUMN independent INTEGER NOT NULL DEFAULT 0 CHECK(independent IN (0,1))');
  }
}

function unfinishedRequestSql(db) {
  return db.prepare('PRAGMA table_info(acquisition_request_checks)').all()
    .some(column => column.name === 'scan_targets_json')
    ? `NOT EXISTS (SELECT 1 FROM acquisition_request_checks c WHERE c.request_id=r.id
        AND (r.monitor_future=0 OR r.watch_closed=1) AND ${currentRequestCompletionSql})` : '1';
}

// A verified pack copy fulfilled this exact child. A later submission can
// request a missing copy again without reactivating the historical child.
function fulfilledPackChildSql(db, requestAlias, targetId = null) {
  const proof = `EXISTS (SELECT 1 FROM request_group_extras fulfilled
    WHERE fulfilled.request_id=${requestAlias}.id AND fulfilled.anidb_id=${requestAlias}.anidb_id
      AND fulfilled.episode_id=${targetId ?? 't.episode_id'} AND fulfilled.pack_attempt_id IS NOT NULL
      AND ${packBonusStatusSql(db, 'fulfilled', 'playable')})`;
  return targetId !== null ? proof : `(${requestAlias}.episode_key<>'' AND NOT EXISTS (SELECT 1 FROM request_targets rt JOIN targets t ON t.id=rt.target_id
    WHERE rt.request_id=${requestAlias}.id AND NOT ${proof}))`;
}

// Compare current membership, not the original submission key. A watch can
// append several episodes and close in the same poll.
export function coveringEpisodeRequest(db, requesterId, anidbId, episodeIds) {
  if (episodeIds.length === 1) return activeEpisodeRequest(db,requesterId,anidbId,episodeIds[0]);
  return db.prepare(`SELECT r.id FROM requests r JOIN request_targets rt ON rt.request_id=r.id
    JOIN targets t ON t.id=rt.target_id AND t.anidb_id=r.anidb_id
    WHERE r.requester_id=? AND r.anidb_id=? AND r.kind='series'
      AND r.cancelled_ms IS NULL AND r.status='held'
      AND t.episode_id IN (SELECT value FROM json_each(?))
      AND ${unfinishedRequestSql(db)} AND NOT ${uncertainRequestOwnerSql(db,'r')}
      AND NOT ${fulfilledPackChildSql(db,'r')}
    GROUP BY r.id HAVING count(*)=? ORDER BY r.id LIMIT 1`)
    .get(requesterId,anidbId,JSON.stringify(episodeIds),episodeIds.length)?.id??null;
}

export function activeEpisodeRequest(db, requesterId, anidbId, episodeId) {
  return db.prepare(`SELECT r.id FROM requests r JOIN request_targets rt ON rt.request_id=r.id
    JOIN targets t ON t.id=rt.target_id
    WHERE r.requester_id=? AND r.anidb_id=? AND r.kind='series' AND t.anidb_id=r.anidb_id
    AND t.episode_id=? AND r.cancelled_ms IS NULL AND r.status='held'
    AND ${unfinishedRequestSql(db)} AND NOT ${uncertainRequestOwnerSql(db,'r')}
    AND NOT ${fulfilledPackChildSql(db,'r')}
    ORDER BY r.id LIMIT 1`).get(requesterId,anidbId,episodeId)?.id??null;
}

export function exactActiveGroupRequest(db, requesterId, { anidbId, kind, episodeKey, monitorFuture },
  includeUngrouped = false) {
  return db.prepare(`SELECT r.id FROM requests r WHERE r.requester_id=? AND r.anidb_id=? AND r.kind=?
    AND r.episode_key=? AND r.monitor_future=? AND r.cancelled_ms IS NULL
    AND ${unfinishedRequestSql(db)} AND NOT ${uncertainRequestOwnerSql(db, 'r')}
    AND NOT ${fulfilledPackChildSql(db, 'r')}
    AND (? OR EXISTS (SELECT 1 FROM request_groups g WHERE g.parent_request_id=r.id)
      OR EXISTS (SELECT 1 FROM request_group_extras ge WHERE ge.request_id=r.id AND ge.pack_eligible=1))
    ORDER BY r.id LIMIT 1`).get(requesterId, anidbId, kind, episodeKey, Number(monitorFuture),
      Number(includeUngrouped))?.id ?? null;
}

export function createRequestGroupLedger(db, transact, submitRequest, reconcileExtraMode) {
  const find = db.prepare('SELECT * FROM request_groups WHERE owner_user_id=? AND request_key=?');
  const get = db.prepare('SELECT * FROM request_groups WHERE owner_user_id=? AND id=?');
  const list = db.prepare(`SELECT * FROM request_groups WHERE owner_user_id=? AND id<?
    ORDER BY id DESC LIMIT ?`);
  const extrasFor = db.prepare('SELECT * FROM request_group_extras WHERE group_id=? ORDER BY position');
  const saveGroup = db.prepare(`INSERT INTO request_groups
    (id,owner_user_id,request_key,command_key,anidb_id,parent_request_id,parent_mode,residual_mode,
      pack_anchor,pack_state,deadline_ms,created_ms,independent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const saveExtra = db.prepare(`INSERT INTO request_group_extras
    (group_id,position,key,anidb_id,episode_id,title,label,kind,target_kind,mode,availability,
      eligible_after_ms,request_id,pack_eligible) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

  function receipt(row) {
    if (!row) return null;
    const savedBonuses = hasTable(db, 'acquisition_bonus_files') ? db.prepare(
      'SELECT status FROM acquisition_bonus_files WHERE attempt_id=? AND anidb_id=? AND episode_id=?') : null;
    const childAttempts = hasTable(db, 'acquisition_target_claims') ? db.prepare(`SELECT 1
      FROM acquisition_attempts a JOIN acquisition_target_claims c ON c.attempt_id=a.id
      WHERE a.request_id=? AND c.anidb_id=? AND c.episode_id=? AND c.active=1
        AND a.status IN ('dispatch_unknown','torrent_observed') LIMIT 1`) : null;
    const extras = extrasFor.all(row.id).map(extra => {
      const packStatus = extra.pack_attempt_id !== null
        ? savedBonuses?.get(extra.pack_attempt_id, extra.anidb_id, extra.episode_id)?.status ?? null : null;
      const availability = packStatus === 'playable' ? 'available' :
        extra.pack_attempt_id !== null && packStatus !== 'skipped' ? 'pending_verification' :
          extra.availability;
      return { key: extra.key, anidbId: extra.anidb_id, episodeId: extra.episode_id,
        title: extra.title, label: extra.label, kind: extra.kind, targetKind: extra.target_kind,
        mode: extra.mode, availability, eligibleAfterMs: extra.eligible_after_ms,
        requestId: extra.request_id, packEligible: extra.pack_eligible === 1,
        childAcquisitionStarted: extra.request_id !== null &&
          Boolean(childAttempts?.get(extra.request_id, extra.anidb_id, extra.episode_id)),
        packAttemptId: extra.pack_attempt_id, packStatus };
    });
    return { id: row.id, ownerUserId: row.owner_user_id, anidbId: row.anidb_id,
      parentRequestId: row.parent_request_id, parentMode: row.parent_mode, residualMode: row.residual_mode,
      packAnchor: row.pack_anchor === 1, packState: row.pack_state,
      commandHash: row.command_key, createdMs: row.created_ms, extras };
  }

  function exactOwnedRequest(ownerUserId, anidbId, kind, episodeId) {
    const row = db.prepare(`SELECT r.id FROM requests r WHERE r.requester_id=? AND r.anidb_id=? AND r.kind=?
      AND r.cancelled_ms IS NULL AND (r.watch_closed=0 OR r.monitor_future=0)
      AND ${unfinishedRequestSql(db)} AND NOT ${uncertainRequestOwnerSql(db, 'r')}
      AND EXISTS (SELECT 1 FROM request_targets rt JOIN targets t ON t.id=rt.target_id
        WHERE rt.request_id=r.id AND t.anidb_id=r.anidb_id AND t.episode_id=?
          AND NOT ${fulfilledPackChildSql(db, 'r', 't.episode_id')})
      ORDER BY r.id LIMIT 1`).get(ownerUserId, anidbId, kind, episodeId);
    return row?.id ?? null;
  }

  class GroupHeld extends Error {}

  return {
    submitGroup({ ownerUserId, requestKey, commandKey, anidbId, parent = null, existingParentId = null,
      extras, residualMode = 'auto', parentMode = parent?.releaseMode ?? 'auto',
      allowPack = true, nowMs } = {}) {
      if (!validId(ownerUserId) || !validId(anidbId) || !validKey(requestKey) ||
          !validText(commandKey, 20_000) || !validTime(nowMs + PACK_WINDOW_MS) || !validTime(nowMs) ||
          !validMode(residualMode) || !validMode(parentMode) || typeof allowPack !== 'boolean' ||
          !Array.isArray(extras) ||
          extras.length === 0 || extras.length > 50 ||
          (existingParentId !== null && (!validId(existingParentId) || parent !== null)) ||
          (parent !== null && (parent.intent?.anidbId !== anidbId || parent.intent?.kind !== 'series'))) {
        throw new TypeError('Invalid request group');
      }
      const selected = extras.map(item => {
        const { key, anidbId: titleId, episodeId, title, label, kind, request = null,
          targetKind = request?.intent?.kind ?? (kind === 'movie' ? 'movie' : 'series'),
          availability, mode = residualMode, eligibleAfterMs = null, existingOnly = false, workKey = null } = item ?? {};
        if (!validKey(key) || !validId(titleId) || !validId(episodeId) || !validText(title, 300) ||
            !validText(label, 300) || !['special', 'ova', 'ona', 'movie'].includes(kind) ||
            !['series', 'movie'].includes(targetKind) || !validMode(mode) ||
            !['missing', 'upcoming', 'available', 'in_progress', 'pending_verification'].includes(availability) ||
            (eligibleAfterMs !== null && !validTime(eligibleAfterMs)) || typeof existingOnly !== 'boolean' ||
            (workKey !== null && (!validText(workKey, 160) || targetKind !== 'series')) ||
            (request !== null && (existingOnly || request.intent?.anidbId !== titleId ||
              request.intent?.kind !== targetKind || request.intent?.monitorFuture !== false ||
              request.intent?.episodeIds?.length !== 1 || request.intent.episodeIds[0] !== episodeId)) ||
            (titleId === anidbId && parent?.intent?.episodeIds?.includes(episodeId))) {
          throw new TypeError('Invalid selected extra');
        }
        return { key, anidbId: titleId, episodeId, title, label, kind, targetKind, request,
          availability, mode, eligibleAfterMs, existingOnly, workKey };
      });
      if (new Set(selected.map(item => item.key)).size !== selected.length ||
          new Set(selected.map(item => `${item.anidbId}:${item.episodeId}`)).size !== selected.length) {
        throw new TypeError('Duplicate selected extra');
      }
      const command = createHash('sha256').update(commandKey).digest('hex');
      const save = (member, memberKey, releaseMode) => submitRequest({
        ...member, requestKey: member.requestKey ??
          `group_${createHash('sha256').update(`${requestKey}:${memberKey}`).digest('hex').slice(0, 58)}`,
        requesterId: ownerUserId, nowMs, releaseMode,
      }, memberKey === 'parent');
      try {
        return transact(() => {
          const userColumns = db.prepare('PRAGMA table_info(users)').all();
          if (userColumns.length && !db.prepare('SELECT 1 FROM users WHERE id=? AND disabled=0').get(ownerUserId)) {
            throw new GroupHeld('account_access_changed');
          }
          const previous = find.get(ownerUserId, requestKey);
          if (previous) return previous.command_key === command
            ? { state: 'submitted', created: false, group: receipt(previous) } : held('idempotency_key_conflict');
          const anchor = parent === null ? null : save(parent, 'parent', parentMode);
          if (anchor && !anchor.requestId) throw new GroupHeld(anchor.reason);
          if (anchor) {
            const reason = requestAccessHold(db, anchor.requestId, parent.intent.restricted);
            if (reason) throw new GroupHeld(reason);
          }
          if (existingParentId !== null && !db.prepare(`SELECT 1 FROM requests r
            WHERE id=? AND requester_id=? AND anidb_id=? AND kind='series' AND cancelled_ms IS NULL
              AND NOT ${uncertainRequestOwnerSql(db, 'r')}`).get(existingParentId, ownerUserId, anidbId)) {
            throw new GroupHeld('request_not_found');
          }
          const previousRequests = new Map(selected.map(extra => [extra.key,
            extra.existingOnly || (extra.request && extra.request.requestKey === undefined)
              ? exactOwnedRequest(ownerUserId, extra.anidbId, extra.targetKind, extra.episodeId) : null]));
          const workRequests = new Map();
          const candidates = selected.filter(extra => extra.workKey && extra.request &&
            !extra.request.requestKey && !previousRequests.get(extra.key) &&
            extra.availability === 'missing' && extra.eligibleAfterMs === null);
          const works = Map.groupBy(candidates, extra =>
            JSON.stringify([extra.anidbId, extra.workKey, extra.mode]));
          for (const [key, episodes] of works) {
            if (episodes.length < 2) continue;
            const { request, mode } = episodes[0];
            const episodeIds = episodes.map(extra => extra.episodeId).sort((a, b) => a - b);
            const intent = { ...request.intent, episodeIds };
            const child = save({ ...request, intent,
              commandKey: JSON.stringify([intent.anidbId, 'episodes', episodeIds]) }, `work:${key}`, mode);
            if (!child.requestId) throw new GroupHeld(child.reason);
            for (const extra of episodes) workRequests.set(extra.key, child);
          }
          const members = selected.map(extra => {
            const prior = previousRequests.get(extra.key);
            const child = workRequests.get(extra.key) ??
              (prior === null && extra.request ? save(extra.request, `extra:${extra.key}`, extra.mode) : null);
            if (child && !child.requestId) throw new GroupHeld(child.reason);
            if (child) {
              const reason = requestAccessHold(db, child.requestId, extra.request.intent.restricted);
              if (reason) throw new GroupHeld(reason);
            }
            const mode = !allowPack && prior && extra.request
              ? reconcileExtraMode(prior, extra.mode, nowMs) : extra.mode;
            return { ...extra, mode, requestId: prior ?? child?.requestId ?? null, packEligible: child?.created === true };
          });
          const needsPack = allowPack && anchor?.created && parent.intent.episodeIds.length > 0 && members.some(extra => extra.packEligible &&
            extra.availability !== 'pending_verification' &&
            (extra.eligibleAfterMs === null || extra.eligibleAfterMs <= nowMs));
          const id = allocateDurableId(db, 'request_groups');
          saveGroup.run(id, ownerUserId, requestKey, command, anidbId, anchor?.requestId ?? existingParentId,
            parentMode, residualMode, Number(anchor?.created === true), needsPack ? 'searching' : 'fallback',
            allowPack ? nowMs + PACK_WINDOW_MS : nowMs, nowMs, Number(!allowPack));
          members.forEach((extra, index) => saveExtra.run(id, index, extra.key, extra.anidbId, extra.episodeId,
            extra.title, extra.label, extra.kind, extra.targetKind, extra.mode, extra.availability,
            extra.eligibleAfterMs, extra.requestId, Number(extra.packEligible)));
          return { state: 'submitted', created: true, group: receipt(get.get(ownerUserId, id)) };
        });
      } catch (error) {
        if (error instanceof GroupHeld) return held(error.message);
        throw error;
      }
    },
    getRequestGroup(ownerUserId, id) {
      if (!validId(ownerUserId) || !validId(id)) throw new TypeError('Invalid request group lookup');
      return receipt(get.get(ownerUserId, id));
    },
    findRequestGroup(ownerUserId, requestKey) {
      if (!validId(ownerUserId) || !validKey(requestKey)) throw new TypeError('Invalid request group lookup');
      return receipt(find.get(ownerUserId, requestKey));
    },
    listRequestGroups({ ownerUserId, beforeId = Number.MAX_SAFE_INTEGER, limit = 20 } = {}) {
      if (!validId(ownerUserId) || !validId(beforeId) || !validId(limit) || limit > 50) {
        throw new TypeError('Invalid request group page');
      }
      const rows = list.all(ownerUserId, beforeId, limit + 1);
      const items = rows.slice(0, limit).map(receipt);
      return { items, nextBeforeId: rows.length > limit ? items.at(-1).id : null };
    },
  };
}

export function releaseExpiredRequestGroupPacks(db, nowMs) {
  db.prepare(`UPDATE request_groups SET pack_state='fallback' WHERE pack_state='searching'
    AND NOT EXISTS (SELECT 1 FROM requests p WHERE p.id=parent_request_id AND p.cancelled_ms IS NULL
      AND NOT (json_extract(p.release_control,'$.mode') IS 'manual'
        AND json_extract(p.release_control,'$.phase') IS 'consumed')
      AND (deadline_ms>? OR json_extract(p.release_control,'$.mode')='manual'))`).run(nowMs);
}

function packBonusStatusSql(db, extraAlias, status) {
  if (!hasTable(db, 'acquisition_bonus_files')) return '0';
  return `EXISTS (SELECT 1 FROM acquisition_bonus_files gb WHERE gb.attempt_id=${extraAlias}.pack_attempt_id
    AND gb.anidb_id=${extraAlias}.anidb_id AND gb.episode_id=${extraAlias}.episode_id AND gb.status='${status}')`;
}

function settledPackBonusSql(db, extraAlias) {
  return packBonusStatusSql(db, extraAlias, 'skipped');
}

const boundExtraSql = (db, alias) =>
  `(${alias}.pack_attempt_id IS NOT NULL AND NOT ${settledPackBonusSql(db, alias)})`;

export function linkedPackForChildSql(db, requestIdExpression) {
  return `EXISTS (SELECT 1 FROM request_group_extras ge WHERE ge.request_id=${requestIdExpression}
    AND ${boundExtraSql(db, 'ge')})`;
}

export function readPackOwnedEpisodeIds(db, requestId) {
  return db.prepare(`SELECT DISTINCT ge.episode_id FROM request_group_extras ge
    WHERE ge.request_id=? AND ${boundExtraSql(db, 'ge')} ORDER BY ge.episode_id`)
    .all(requestId).map(row => row.episode_id);
}
export function hasLinkedPackForChild(db, requestId) {
  return db.prepare(`SELECT ${linkedPackForChildSql(db, '?')} AS linked`).get(requestId).linked === 1;
}

export function hasBoundSharedChoiceForChild(db, requestId) {
  return Boolean(db.prepare(`SELECT 1 FROM request_group_extras e JOIN request_groups g ON g.id=e.group_id
    WHERE e.request_id=? AND e.mode='manual' AND g.pack_state='bound'
      AND (g.parent_request_id IS NULL OR g.independent=1)
      AND ${boundExtraSql(db, 'e')} AND NOT ${packBonusStatusSql(db, 'e', 'playable')} LIMIT 1`).get(requestId));
}

export function hasSelectedPackExtras(db, attemptId) {
  return Boolean(db.prepare(`SELECT 1 FROM request_group_extras ge WHERE ge.pack_attempt_id=?
    AND NOT ${settledPackBonusSql(db, 'ge')} LIMIT 1`).get(attemptId));
}

export function hasSharedPackBinding(db, attemptId) {
  return Boolean(db.prepare(`SELECT 1 FROM request_group_extras e JOIN request_groups g ON g.id=e.group_id
    WHERE e.pack_attempt_id=? AND (g.parent_request_id IS NULL OR g.independent=1)
      AND g.pack_state='bound' LIMIT 1`).get(attemptId));
}

export function isSelectedPackAnchor(db, requestId) {
  if (!validId(requestId)) throw new TypeError('Invalid selected pack anchor');
  return Boolean(db.prepare(`SELECT 1 FROM request_groups WHERE parent_request_id=?1 AND pack_anchor=1
    UNION ALL SELECT 1 FROM request_group_extras e JOIN acquisition_attempts a ON a.id=e.pack_attempt_id
    JOIN request_groups g ON g.id=e.group_id WHERE a.request_id=?1 AND g.parent_request_id IS NULL
      AND g.pack_state='bound' LIMIT 1`).get(requestId));
}

export function getSelectedExtraTargets(db, { requestId, attemptId = null, episodeIds = null } = {}) {
  if (!validId(requestId) || (attemptId !== null && !validId(attemptId)) ||
      (episodeIds !== null && (!Array.isArray(episodeIds) || !episodeIds.every(validId)))) {
    throw new TypeError('Invalid selected extra target scope');
  }
  return db.prepare(`SELECT DISTINCT ge.anidb_id AS anidbId,ge.episode_id AS episodeId
    FROM request_group_extras ge JOIN request_groups g ON g.id=ge.group_id
    WHERE (ge.pack_eligible=1 AND ge.request_id=?1 AND
      (?3 IS NULL OR ge.episode_id IN (SELECT value FROM json_each(?3)))) OR (ge.pack_attempt_id=?2
      AND (g.parent_request_id=?1 OR g.parent_request_id IS NULL) AND EXISTS (SELECT 1 FROM acquisition_attempts a
        WHERE a.id=?2 AND a.request_id=?1) AND NOT ${settledPackBonusSql(db, 'ge')})
    ORDER BY ge.anidb_id,ge.episode_id`).all(requestId, attemptId, episodeIds === null ? null : JSON.stringify(episodeIds))
    .map(({ anidbId, episodeId }) => ({ anidbId, episodeId }));
}

// This predicate runs for both an ordinary tick and priority wakes. Manually
// selected residuals need a saved choice (or an explicit switch to Auto).
export function selectedExtraReadySql(db, requestAlias, nowParam = '?') {
  return `NOT EXISTS (SELECT 1 FROM request_group_extras ge JOIN request_groups gg ON gg.id=ge.group_id
    WHERE ge.request_id=${requestAlias}.id AND ge.pack_eligible=1 AND (
      ge.eligible_after_ms>${nowParam} OR
      (gg.pack_state='searching' AND ge.availability<>'pending_verification') OR
      (${boundExtraSql(db, 'ge')} AND NOT EXISTS (SELECT 1 FROM request_group_extras open
        WHERE open.request_id=ge.request_id AND open.group_id=ge.group_id AND NOT ${boundExtraSql(db, 'open')})) OR
      (ge.mode='manual' AND json_extract(${requestAlias}.release_control,'$.mode')='manual'
        AND json_extract(${requestAlias}.release_control,'$.phase')='selecting')))`;
}

function packReceipt(group, extras, additions) {
  return { groupId: group.id, requestId: group.parent_request_id, ownerUserId: group.owner_user_id,
    packState: group.pack_state, ...additions,
    extras: extras.map(extra => ({ key: extra.key, groupId: extra.group_id, anidbId: extra.anidb_id,
      episodeId: extra.episode_id, title: extra.title, label: extra.label, kind: extra.kind,
      targetKind: extra.target_kind, mode: extra.mode, requestId: extra.request_id,
      eligibleAfterMs: extra.eligible_after_ms, ...(extra.choice ? { choice: extra.choice } : {}) })) };
}

function readSharedChoice(row, torrentHash, singleFile = true) {
  const control = row?.release_control && JSON.parse(row.release_control);
  const preview = control?.selection?.preview;
  if (control?.mode !== 'manual' || control.phase !== 'chosen' || !torrentHash ||
      preview?.torrentHash !== torrentHash) return null;
  if (!singleFile) return { preview };
  if (preview.files?.length !== 1 ||
      preview.episodeIds?.length !== 1 || preview.files[0].episodeIds?.length !== 1 ||
      preview.files[0].episodeIds[0] !== preview.episodeIds[0]) return null;
  return { file: preview.files[0] };
}

export function matchesSharedChoice(choice, file) {
  return choice === undefined || (choice.file.name === file.name && choice.file.size === file.size &&
    (!choice.file.registeredEd2k || choice.file.registeredEd2k === file.registeredEd2k));
}

// Same-owner Specials may share a registered descriptor before dispatch.
// A Manual participant must have saved a matching exact release choice.
export function getSharedExtraPack(db, requestId, nowMs, attemptId = null, torrentHash = null) {
  if (!validId(requestId) || !validTime(nowMs) || attemptId !== null && !validId(attemptId)) {
    throw new TypeError('Invalid shared pack scope');
  }
  const selectedMode = readSharedChoice(db.prepare('SELECT release_control FROM requests WHERE id=?').get(requestId), torrentHash, false);
  const manual = selectedMode !== null;
  const groups = db.prepare(`SELECT g.* FROM request_groups g
    WHERE g.pack_state IN ('fallback','bound') AND
      ((?2=1 AND g.parent_request_id=?1 AND g.independent=1) OR
        (g.parent_request_id IS NULL AND g.pack_anchor=0 AND EXISTS (
          SELECT 1 FROM request_group_extras e WHERE e.group_id=g.id AND e.request_id=?1 AND
            e.pack_eligible=1 AND e.pack_attempt_id IS NULL AND e.kind='special' AND e.anidb_id=g.anidb_id)))
    LIMIT 2`).all(requestId, Number(manual));
  if (groups.length !== 1) return null;
  const [group] = groups;
  const season = group.parent_request_id === requestId;
  const rows = db.prepare(`SELECT e.*,r.release_control FROM request_group_extras e JOIN requests r ON r.id=e.request_id
    WHERE (e.group_id=?1 OR EXISTS (
      SELECT 1 FROM request_groups candidateGroup WHERE candidateGroup.id=e.group_id
        AND candidateGroup.owner_user_id=?4 AND candidateGroup.anidb_id=?2
        AND candidateGroup.parent_request_id IS NULL AND candidateGroup.pack_anchor=0
        AND candidateGroup.pack_state IN ('fallback','bound')))
      AND e.anidb_id=?2 AND e.kind='special' AND (?7='manual' OR e.mode='auto')
      AND e.pack_eligible=1 AND e.availability='missing' AND e.pack_attempt_id IS NULL
      AND (e.eligible_after_ms IS NULL OR e.eligible_after_ms<=?3)
      AND r.anidb_id=e.anidb_id AND r.requester_id=?4 AND r.kind='series'
      AND r.status='held' AND r.cancelled_ms IS NULL AND r.monitor_future=0 AND r.watch_closed=0
      AND ((?7='manual' AND json_extract(r.release_control,'$.mode')='manual'
          AND json_extract(r.release_control,'$.phase')='chosen'
          AND json_extract(r.release_control,'$.selection.preview.torrentHash')=?8)
        OR (?7='auto' AND (r.release_control IS NULL OR (json_extract(r.release_control,'$.mode')='auto'
        AND json_extract(r.release_control,'$.phase')='consumed'
        AND json_extract(r.release_control,'$.selection') IS NULL
        AND json_extract(r.release_control,'$.preference') IS NULL
        AND json_extract(r.release_control,'$.futureOnlyExcludedEpisodeIds') IS NULL))))
      AND ${activeRequestOwnerSql(db, 'r.id')}
      AND (SELECT count(*) FROM request_targets j WHERE j.request_id=r.id)=1
      AND EXISTS (SELECT 1 FROM request_targets j JOIN targets t ON t.id=j.target_id
        WHERE j.request_id=r.id AND t.anidb_id=e.anidb_id AND t.episode_id=e.episode_id)
      AND NOT EXISTS (SELECT 1 FROM acquisition_attempts a WHERE a.request_id=r.id
        AND NOT (r.id=?5 AND a.id IS ?6)
        AND NOT (a.status='reserved' AND a.torrent_hash IS NULL AND EXISTS (
          SELECT 1 FROM acquisition_releases released JOIN acquisition_request_cancellation_releases cancelled
            ON cancelled.attempt_id=released.attempt_id WHERE released.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
          AND NOT EXISTS (SELECT 1 FROM acquisition_bonus_files b WHERE b.attempt_id=a.id AND b.active=1)))
    ORDER BY (r.id=?5) DESC, (e.group_id=?1) DESC, e.group_id,e.position LIMIT 4`).all(group.id, group.anidb_id, nowMs, group.owner_user_id, requestId, attemptId, manual ? 'manual' : 'auto', torrentHash);
  const compatible = manual ? rows.flatMap(row => {
    const choice = readSharedChoice(row, torrentHash);
    return choice && choice.file.episodeIds[0] === row.episode_id ? [{ ...row, choice }] : [];
  }) : rows;
  if (compatible.length < (season ? 1 : 2) || compatible.length > 4 ||
      (!season && !compatible.some(row => row.request_id === requestId)) ||
      new Set(compatible.map(row => row.request_id)).size !== compatible.length ||
      new Set(compatible.map(row => row.key)).size !== compatible.length) return null;
  const others = compatible.filter(row => row.request_id !== requestId);
  const sameReceipt = others.filter(row => row.group_id === group.id);
  const transferGroup = sameReceipt.length ? group :
    db.prepare('SELECT * FROM request_groups WHERE id=? AND owner_user_id=?').get(others[0].group_id, group.owner_user_id);
  if (!transferGroup) return null;
  return packReceipt(transferGroup, others,
    { requestId, packState: 'searching', shared: true, season });
}

// Prefer the season as carrier when both exact Manual choices already exist.
// The window only arbitrates a common hash and never waits for an extras search.
export function awaitsCompatibleSeasonTransfer(db, { requestId, torrentHash, nowMs }) {
  const child = db.prepare(`SELECT g.parent_request_id, p.release_control AS parent, r.release_control AS child
    FROM request_group_extras e JOIN request_groups g ON g.id=e.group_id
    JOIN requests p ON p.id=g.parent_request_id JOIN requests r ON r.id=e.request_id
    WHERE e.request_id=? AND g.independent=1 AND g.pack_state='fallback'
      AND e.kind='special' AND e.anidb_id=g.anidb_id AND e.pack_attempt_id IS NULL
      AND r.requester_id=g.owner_user_id AND p.requester_id=g.owner_user_id
      AND p.status='held' AND p.cancelled_ms IS NULL AND p.watch_closed=0
      AND ${activeRequestOwnerSql(db, 'p.id')} LIMIT 1`).get(requestId);
  if (!child) return false;
  const choices = [JSON.parse(child.parent), JSON.parse(child.child)];
  if (choices.some(choice => !choice || choice.mode !== 'manual' || choice.phase !== 'chosen' ||
      choice.selection?.preview?.torrentHash !== torrentHash)) return false;
  const times = choices.map(choice => choice.chosenAtMs).filter(validTime);
  const lastChoice = Math.max(...times);
  if (lastChoice > nowMs || nowMs - lastChoice >= 120_000) return false;
  return getSharedExtraPack(db, child.parent_request_id, nowMs, null, torrentHash)?.extras
    .some(extra => extra.requestId === requestId) === true;
}

export function getRequestGroupPack(db, requestId, nowMs) {
  if (!validId(requestId) || !validTime(nowMs)) throw new TypeError('Invalid request group pack scope');
  const group = db.prepare(`SELECT g.*, json_extract(p.release_control,'$.mode') AS actual_mode
    FROM request_groups g JOIN requests p ON p.id=g.parent_request_id
    WHERE g.parent_request_id=? AND p.cancelled_ms IS NULL AND g.pack_state='searching'
      AND NOT (json_extract(p.release_control,'$.mode') IS 'manual'
        AND json_extract(p.release_control,'$.phase') IS 'consumed')
      AND (g.deadline_ms>? OR json_extract(p.release_control,'$.mode')='manual')
      AND ${activeRequestOwnerSql(db, 'p.id')}`).get(requestId, nowMs);
  if (!group) return null;
  const extras = db.prepare(`SELECT e.* FROM request_group_extras e JOIN requests c ON c.id=e.request_id
    WHERE e.group_id=? AND e.pack_eligible=1 AND e.availability<>'pending_verification'
      AND c.cancelled_ms IS NULL AND c.requester_id=?
      AND (e.eligible_after_ms IS NULL OR e.eligible_after_ms<=?) AND e.pack_attempt_id IS NULL
    ORDER BY e.position`).all(group.id, group.owner_user_id, nowMs);
  const manual = group.actual_mode === 'manual';
  return packReceipt(group, extras, { deadlineMs: manual ? null : group.deadline_ms,
    parentMode: manual ? 'manual' : 'auto' });
}

export function boundRequestGroupPackSql(db, requestIdExpression, attemptIdExpression, columns = 'g.*') {
  return `SELECT ${columns} FROM request_groups g JOIN requests p ON p.id=${requestIdExpression}
    WHERE (p.id=g.parent_request_id OR (g.parent_request_id IS NULL AND EXISTS (
      SELECT 1 FROM acquisition_attempts a WHERE a.id=${attemptIdExpression} AND a.request_id=p.id)))
      AND p.requester_id=g.owner_user_id AND p.cancelled_ms IS NULL AND g.pack_state='bound'
      AND ${activeRequestOwnerSql(db, 'p.id')}
      AND EXISTS (SELECT 1 FROM request_group_extras e
        WHERE e.group_id=g.id AND e.pack_attempt_id=${attemptIdExpression})
    ORDER BY (g.parent_request_id IS NULL),g.id`;
}

export function getBoundRequestGroupPack(db, requestId, attemptId, { includeEmpty = false } = {}) {
  const group = db.prepare(boundRequestGroupPackSql(db, '?1', '?2')).get(requestId, attemptId);
  if (!group) return null;
  const extras = db.prepare(`SELECT e.* FROM request_group_extras e JOIN acquisition_bonus_files b
    ON b.attempt_id=e.pack_attempt_id AND b.anidb_id=e.anidb_id AND b.episode_id=e.episode_id
    WHERE e.group_id IN (${boundRequestGroupPackSql(db, '?1', '?2', 'g.id')})
      AND e.pack_attempt_id=?2 AND b.excluded_before_start=0 AND b.status<>'skipped'
    ORDER BY e.group_id,e.position`).all(requestId, attemptId);
  return extras.length || includeEmpty ? packReceipt(group, extras, { requestId, attemptId, deadlineMs: null,
    ...(group.parent_request_id === null || group.independent === 1
      ? { shared: true, season: group.parent_request_id !== null } : {}) }) : null;
}

// The acquisition ledger calls this only while atomically releasing a
// demonstrably unsent pack. Child requests cannot start during reopening.
export function reopenBoundRequestGroupPack(db, { requestId, groupId, attemptId, nowMs, fallback = false }) {
  const groups = db.prepare(boundRequestGroupPackSql(db, '?1', '?2', 'g.id,g.parent_request_id,g.independent')).all(requestId, attemptId);
  if (!validTime(nowMs + PACK_WINDOW_MS) || !groups.some(group => group.id === groupId)) return false;
  const clear = db.prepare('UPDATE request_group_extras SET pack_attempt_id=NULL WHERE group_id=? AND pack_attempt_id=?');
  const reopen = db.prepare(`UPDATE request_groups SET pack_state=CASE WHEN EXISTS (SELECT 1 FROM request_group_extras
    WHERE group_id=?1 AND pack_attempt_id IS NOT NULL) THEN 'bound' ELSE ?2 END, deadline_ms=?3 WHERE id=?1`);
  for (const group of groups) {
    clear.run(group.id, attemptId);
    const independent = fallback || group.independent === 1 || group.parent_request_id === null;
    reopen.run(group.id, independent ? 'fallback' : 'searching', independent ? nowMs : nowMs + PACK_WINDOW_MS);
  }
  return true;
}

export function fallbackRequestGroupPack(db, { requestId, groupId, nowMs }) {
  if (!validId(requestId) || !validId(groupId) || !validTime(nowMs)) {
    throw new TypeError('Invalid request group fallback');
  }
  const saved = db.prepare(`UPDATE request_groups SET pack_state='fallback'
    WHERE id=? AND parent_request_id=? AND pack_state='searching' AND created_ms<=?
      AND NOT EXISTS (SELECT 1 FROM requests p WHERE p.id=parent_request_id AND p.cancelled_ms IS NULL
        AND json_extract(p.release_control,'$.mode')='manual'
        AND json_extract(p.release_control,'$.phase')='selecting')`)
    .run(groupId, requestId, nowMs);
  if (saved.changes === 1) return { state: 'fallback' };
  return db.prepare(`SELECT 1 FROM request_groups WHERE id=? AND parent_request_id=?
    AND pack_state='fallback'`).get(groupId, requestId)
    ? { state: 'fallback' } : held('selected_extra_group_changed');
}

// Called inside the same IMMEDIATE transaction that journals the selected
// torrent and its exact, exclusive bonus claims. Abort that transaction if
// the group changed since preflight or if the bonus journal is incomplete.
export function bindSelectedGroupPack(db, { requestId, groupId, attemptId, bonusFiles, expectedKeys, nowMs, shared = false }) {
  if (![requestId, groupId, attemptId].every(validId) || !validTime(nowMs) || !Array.isArray(bonusFiles) ||
      !Array.isArray(expectedKeys) || !expectedKeys.every(validKey) ||
      new Set(expectedKeys).size !== expectedKeys.length) {
    throw new TypeError('Invalid request group selection');
  }
  const attempt = db.prepare('SELECT request_id,status,expected_hash FROM acquisition_attempts WHERE id=?').get(attemptId);
  if (attempt?.request_id !== requestId || attempt.status !== 'reserved') return held('selected_extra_group_changed');
  const current = shared ? getSharedExtraPack(db, requestId, nowMs, attemptId, attempt.expected_hash) : getRequestGroupPack(db, requestId, nowMs);
  const found = current ?? getBoundRequestGroupPack(db, requestId, attemptId);
  const group = shared && found ? { ...found, extras: found.extras.filter(extra => expectedKeys.includes(extra.key)) } : found;
  if (group?.groupId !== groupId || group.extras.length !== expectedKeys.length ||
      group.extras.some(extra => !expectedKeys.includes(extra.key))) return held('selected_extra_group_changed');
  const getBonus = db.prepare(`SELECT 1 FROM acquisition_bonus_files
    WHERE attempt_id=? AND file_name=? AND anidb_id=? AND episode_id=? AND active=1 AND status='selected'`);
  const linked = group.extras.filter(extra => bonusFiles.some(file => file.anidbId === extra.anidbId &&
    file.episodeIds?.length === 1 && file.episodeIds[0] === extra.episodeId && matchesSharedChoice(extra.choice, file) &&
    getBonus.get(attemptId, file.name, extra.anidbId, extra.episodeId)));
  if (shared && linked.length !== group.extras.length) return held('selected_extra_group_changed');
  if (!current) return linked.length === group.extras.length
    ? { state: 'pack_bound', coveredCount: linked.length } : held('selected_extra_group_changed');
  const attach = db.prepare(`UPDATE request_group_extras SET pack_attempt_id=?,mode=? WHERE group_id=? AND key=?`);
  const setState = db.prepare("UPDATE request_groups SET pack_state=? WHERE id=?");
  for (const extra of linked) {
    attach.run(attemptId, extra.choice ? 'manual' : extra.mode, extra.groupId, extra.key);
    setState.run('bound', extra.groupId);
  }
  if (!linked.length) setState.run('fallback', groupId);
  return { state: 'pack_bound', coveredCount: linked.length };
}
