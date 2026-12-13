import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import {createHmac,randomBytes} from 'node:crypto';

const MAP_URL = 'https://animap.id/api/v1/map';
const ANIDB_URL = 'https://animap.id/api/anidb/';
// AniMap's map is currently about 10 MB on the wire, but gzip expands to
// about 52 MB. Bound the decoded stream, which is what JSON.parse receives.
const MAX_MAP_BYTES = 60_000_000;
const MAX_DETAIL_BYTES = 128_000;
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const seasons = new Set(['WINTER', 'SPRING', 'SUMMER', 'FALL']);
const browseSeasons = new Set(['ALL', ...seasons]);
const seasonOrder = new Map(['WINTER', 'SPRING', 'SUMMER', 'FALL'].map((value, index) => [value, index]));
const kinds = new Set(['all', 'series', 'movies']);
const statuses = new Set(['all', 'ongoing', 'released']);
const sorts = new Set(['newest', 'oldest', 'title_asc', 'title_desc',
  'next_episode', 'score_desc', 'popular_desc']);
const validTag = (value) => typeof value === 'string' &&
  (value === '' || /^[a-z0-9][a-z0-9 -]{0,39}$/i.test(value));
const validTags = (value) => typeof value === 'string' && value.length <= 200 &&
  (value === '' || value.split(',').length <= 5 &&
    value.split(',').every((tag) => validTag(tag) && tag !== ''));
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (value) => typeof value === 'string' &&
  datePattern.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

async function parseMap(response) {
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('Invalid seasonal map stream');
  }
  const declared = response.headers?.get?.('content-length');
  if (declared !== null && declared !== undefined &&
      (!/^\d+$/.test(declared) || Number(declared) > MAX_MAP_BYTES)) {
    await cancelResponseBody(response);
    throw new TypeError('Seasonal map too large');
  }
  const groups = new Map();
  let sourceDate = null;
  let count = 0;
  const addEntry = (entry) => {
    const year = entry?.animeSeason?.year;
    const season = entry?.animeSeason?.season;
    if (!Number.isSafeInteger(year) || year < 1900 || year > 2100 ||
        !seasons.has(season) || !Array.isArray(entry.sources) ||
        entry.sources.length > 100 || typeof entry.title !== 'string' ||
        !entry.title.trim() || entry.title.length > 300) return;
    const ids = entry.sources.map((source) =>
      /^https:\/\/anidb\.net\/anime\/([1-9]\d*)$/.exec(source)?.[1])
      .filter(Boolean).map(Number);
    if (ids.length !== 1 || !validId(ids[0])) return;
    const malIds = entry.sources.map((source) =>
      /^https:\/\/myanimelist\.net\/anime\/([1-9]\d*)$/.exec(source)?.[1])
      .filter(Boolean).map(Number);
    const key = `${year}-${season}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ anidbId: ids[0],
      malId: malIds.length === 1 && validId(malIds[0]) ? malIds[0] : null,
      title: entry.title.trim(),
      type: typeof entry.type === 'string' ? entry.type.toUpperCase() : '',
      tags: Array.isArray(entry.tags) && entry.tags.length <= 100
        ? entry.tags.filter((tag) => validTag(tag) && tag !== '')
          .map((tag) => tag.trim().toLowerCase()) : [],
      releaseStatus: typeof entry.status === 'string' && entry.status.length <= 80
        ? entry.status : null });
  };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let phase = 'prefix';
  let prefix = '';
  let object = '';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  const accept = (char) => {
    if (phase === 'prefix') {
      prefix += char;
      if (prefix.length > 10_000) throw new TypeError('Seasonal map header too large');
      if (/"data"\s*:\s*\[$/.test(prefix)) {
        const header = JSON.parse(`${prefix}]}`);
        if (!validDate(header?.lastUpdate)) {
          throw new TypeError('Invalid seasonal map date');
        }
        sourceDate = header.lastUpdate;
        phase = 'between';
      }
      return;
    }
    if (phase === 'between' || phase === 'expectObject') {
      if (/\s/.test(char)) return;
      if (char === '{') {
        phase = 'object'; object = '{'; depth = 1;
        quoted = false; escaped = false;
      } else if (char === ']' && phase === 'between') phase = 'afterArray';
      else throw new TypeError('Invalid seasonal map entry');
      return;
    }
    if (phase === 'object') {
      object += char;
      if (object.length > 128_000) throw new TypeError('Seasonal map entry too large');
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{') depth++;
      else if (char === '}') {
        depth--;
        if (depth === 0) {
          if (++count > 100_000) throw new TypeError('Too many seasonal entries');
          addEntry(JSON.parse(object));
          object = '';
          phase = 'afterObject';
        }
      }
      return;
    }
    if (phase === 'afterObject') {
      if (/\s/.test(char)) return;
      if (char === ',') phase = 'expectObject';
      else if (char === ']') phase = 'afterArray';
      else throw new TypeError('Invalid seasonal map separator');
      return;
    }
    if (phase === 'afterArray') {
      if (/\s/.test(char)) return;
      if (char === '}') phase = 'done';
      else throw new TypeError('Invalid seasonal map ending');
      return;
    }
    if (!/\s/.test(char)) throw new TypeError('Invalid trailing seasonal data');
  };
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_MAP_BYTES) throw new TypeError('Seasonal map too large');
    for (const char of decoder.decode(chunk, { stream: true })) accept(char);
  }
  for (const char of decoder.decode()) accept(char);
  if (phase !== 'done') throw new TypeError('Incomplete seasonal map');
  for (const [key, entries] of groups) {
    const seen = new Set();
    const duplicate = new Set();
    for (const entry of entries) {
      if (seen.has(entry.anidbId)) duplicate.add(entry.anidbId);
      seen.add(entry.anidbId);
    }
    groups.set(key, entries.filter((entry) => !duplicate.has(entry.anidbId))
      .sort((a, b) => a.title.localeCompare(b.title) || a.anidbId - b.anidbId));
  }
  const seenArchiveIds = new Set();
  const allEntries = [...groups.entries()]
    .sort(([left], [right]) => {
      const [leftYear, leftSeason] = left.split('-');
      const [rightYear, rightSeason] = right.split('-');
      return Number(rightYear) - Number(leftYear) ||
        seasonOrder.get(rightSeason) - seasonOrder.get(leftSeason);
    })
    .flatMap(([key, entries]) => {
      const [year, season] = key.split('-');
      return entries.map((entry) => ({ ...entry, year: Number(year), season }));
    }).filter((entry) => {
      if (seenArchiveIds.has(entry.anidbId)) return false;
      seenArchiveIds.add(entry.anidbId);
      return true;
    });
  return { sourceDate, groups, allEntries };
}

// Presentation data only. The acquisition and availability pipelines do not
// consume this reader or treat a seasonal map as proof of an exact file.
export function createSeasonalCatalogue({ fetchImpl = fetch, now = Date.now,
  readSchedule = null,
  scoreCache = null,
  rankings = null,
  snapshotStore = null,
  cacheMs = 24 * 60 * 60_000, staleMs = 7 * 24 * 60 * 60_000,
  timeoutMs = 12_000, detailTimeoutMs = 2_500,
  detailBudgetMs = 4_000,
  scheduleWaitMs = 2_000 } = {}) {
  if (typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      readSchedule !== null && typeof readSchedule !== 'function' ||
      scoreCache !== null && (typeof scoreCache.prime !== 'function' ||
        typeof scoreCache.get !== 'function') ||
      rankings !== null && typeof rankings.read !== 'function' ||
      ![cacheMs, staleMs, timeoutMs, detailTimeoutMs, detailBudgetMs, scheduleWaitMs].every((value) =>
        Number.isSafeInteger(value) && value > 0) || staleMs <= cacheMs ||
      staleMs > 14 * 24 * 60 * 60_000 || timeoutMs > 60_000 ||
      detailTimeoutMs > timeoutMs || detailBudgetMs > 60_000 || scheduleWaitMs > 5_000) {
    throw new TypeError('Invalid seasonal catalogue configuration');
  }
  let restored = null;
  const revisionKey = randomBytes(32);
  try { restored = snapshotStore?.load() ?? null; } catch { /* Optional cache. */ }
  const bootMs = now();
  if (!Number.isSafeInteger(bootMs) || restored?.checkedMs > bootMs ||
      restored?.checkedMs + staleMs <= bootMs) restored = null;
  let cached = restored?.map ?? null;
  let chineseIds = new Set(cached?.allEntries.filter((entry) =>
    entry.tags.includes('chinese production')).map((entry) => entry.anidbId));
  let checkedMs = restored?.checkedMs ?? null;
  let attemptedMs = null;
  let pendingMap = null;
  let snapshotPending = false;
  let snapshotAttemptMs = null;
  const detailCache = new Map();
  const saveSnapshot = (time) => {
    if (!snapshotStore || !cached) return;
    snapshotAttemptMs = time;
    try {
      snapshotStore.save({ checkedMs, map: cached });
      snapshotPending = false;
    } catch { snapshotPending = true; }
  };
  const options = (waitMs = timeoutMs, signal) => ({ method: 'GET', redirect: 'manual',
    headers: { Accept: 'application/json' }, signal: signal
      ? AbortSignal.any([signal,AbortSignal.timeout(waitMs)]) : AbortSignal.timeout(waitMs) });
  async function timelySchedule() {
    if (!readSchedule) return null;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(readSchedule).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), scheduleWaitMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  async function loadMap(time) {
    if (snapshotPending && snapshotAttemptMs + 60_000 <= time) {
      saveSnapshot(time);
    }
    if (cached && checkedMs + cacheMs > time) return 'ready';
    if (pendingMap) {
      try { await pendingMap; return 'ready'; }
      catch { return cached && checkedMs + staleMs > time ? 'stale' : 'unavailable'; }
    }
    if (attemptedMs === null || attemptedMs + 60_000 <= time) {
      if (!pendingMap) {
        attemptedMs = time;
        pendingMap = (async () => {
          const response = await fetchImpl(MAP_URL, options());
          if (response.status !== 200) await cancelResponseBody(response);
          if (response.status !== 200) throw new Error('Seasonal map unavailable');
          const parsed = await parseMap(response);
          cached = parsed;
          chineseIds = new Set(parsed.allEntries.filter((entry) =>
            entry.tags.includes('chinese production')).map((entry) => entry.anidbId));
          checkedMs = time;
          saveSnapshot(time);
        })().finally(() => { pendingMap = null; });
      }
      try { await pendingMap; return 'ready'; }
      catch { /* Preserve a visibly stale observation only. */ }
    }
    return cached && checkedMs + staleMs > time ? 'stale' : 'unavailable';
  }
  const cachedDetail = (id,time) => {
    const saved = detailCache.get(id);
    if (saved && saved.checkedMs +
        (saved.value.kind === 'unknown' ? 10 * 60_000 : cacheMs) > time) {
      return saved.value;
    }
    return null;
  };
  async function detail(id, time, signal) {
    const saved=cachedDetail(id,time);if(saved)return saved;
    try {
      const response = await fetchImpl(`${ANIDB_URL}${id}`,
        options(detailTimeoutMs,signal));
      if(signal?.aborted){await cancelResponseBody(response);return {kind:'unknown'};}
      if (response.status !== 200) await cancelResponseBody(response);
      if (response.status !== 200) return { kind: 'unknown' };
      const data = await readBoundedJson(response, MAX_DETAIL_BYTES);
      if(signal?.aborted)return {kind:'unknown'};
      if (data?.anidb_id !== id || typeof data.restricted !== 'boolean') {
        return { kind: 'unknown' };
      }
      const value = typeof data.title === 'string' && data.title.trim() &&
        data.title.length <= 300 && typeof data.type === 'string' &&
        data.type.length <= 80
          ? { kind: 'verified', title: data.title.trim(), type: data.type,
            adult: data.restricted,
            ...(typeof data.title_english === 'string' &&
              data.title_english.trim().length <= 500 &&
              !/[\u0000-\u001f<>]/.test(data.title_english)
              ? { englishTitle: data.title_english.trim() } : {}) }
          : { kind: 'unknown' };
      detailCache.set(id, { value, checkedMs: time });
      while (detailCache.size > 1_000) detailCache.delete(detailCache.keys().next().value);
      return value;
    } catch { return { kind: 'unknown' }; }
  }
  let knownSnapshot, byId;
  return { libraryFormats() {
    if (!byId || knownSnapshot!==cached) {
      knownSnapshot=cached;
      byId=new Map((cached?.allEntries??[]).map(entry=>[entry.anidbId,entry]));
    }
    return byId;
  }, isChineseProduction(anidbId) {
    return chineseIds.has(anidbId);
  }, hasVerifiedTitle(anidbId) {
    return cachedDetail(anidbId, now())?.kind === 'verified';
  }, async read({ year, season, after = 0, limit = 12,
    kind = 'all', tag = '', status = 'all', sort = 'newest',
    eligibleIds, eligibleTitle, revision } = {}) {
    if (!Number.isSafeInteger(year) || year !== 0 && (year < 1900 || year > 2100) ||
        !browseSeasons.has(season) || !Number.isSafeInteger(after) || after < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 20 ||
        !kinds.has(kind) || !validTags(tag) || !statuses.has(status) ||
        (eligibleIds !== undefined && (!(eligibleIds instanceof Set) ||
          [...eligibleIds].some((id) => !validId(id)))) ||
        (eligibleTitle !== undefined && typeof eligibleTitle !== 'function') ||
        !sorts.has(sort) || revision !== undefined &&
          (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision))) {
      throw new TypeError('Invalid season page');
    }
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0) return { state: 'unavailable' };
    // Read the weekly schedule beside the catalogue map so the first Airing
    // page does not pay for two sequential network requests.
    const wantsRank = rankings && (status === 'ongoing' ||
      sort === 'score_desc' || sort === 'popular_desc');
    const [mapState, schedule, rankResult] = await Promise.all([loadMap(time),
      sort === 'next_episode' ? timelySchedule() : null,
      wantsRank ? rankings.read(status === 'ongoing' ? 'ongoing' : 'all')
        .catch(() => ({ state: 'unavailable' })) : null]);
    if (mapState === 'unavailable') return { state: 'unavailable' };
    const availableYears=[...new Set([...cached.groups.entries()].filter(([,entries])=>entries.length)
      .map(([key])=>Number(key.split('-')[0])))].sort((a,b)=>b-a);
    const seasonEntries = year === 0 || season === 'ALL'
      ? cached.allEntries.filter((entry) =>
        (year === 0 || entry.year === year) &&
        (season === 'ALL' || entry.season === season))
      : cached.groups.get(`${year}-${season}`) ?? [];
    const matchesStatus=entry=>status==='all'||(status==='ongoing' ? entry.releaseStatus==='ONGOING' : ['FINISHED','ONGOING','RELEASING'].includes(entry.releaseStatus));
    const tagEntries=seasonEntries.filter(matchesStatus);
    const availableTags = [...new Set(tagEntries.flatMap((entry) => entry.tags))]
      .sort((a, b) => a.localeCompare(b));
    const selectedTags = tag ? tag.split(',').map((value) => value.trim().toLowerCase()) : [];
    const entries = seasonEntries
      .filter((entry) => matchesStatus(entry) &&
        (eligibleIds === undefined || eligibleIds.has(entry.anidbId)) &&
        (eligibleTitle === undefined || eligibleTitle(entry.anidbId)) &&
        (kind === 'all' || (kind === 'movies'
        ? entry.type === 'MOVIE'
        : ['TV', 'OVA', 'ONA', 'SPECIAL'].includes(entry.type))) &&
        selectedTags.every((selected) => entry.tags.includes(selected)));
    let orderState;
    let scorePending = false;
    let rankedByMal = null;
    let ratingByMal = null;
    let resultCheckedMs = null;
    if (wantsRank && ['ready', 'stale'].includes(rankResult?.state)) {
      resultCheckedMs = rankResult.checkedMs;
      ratingByMal = new Map();
      for (const item of [...rankResult.score, ...rankResult.popular]) {
        if (!ratingByMal.has(item.malId)) ratingByMal.set(item.malId, item);
      }
    }
    if (rankings && (sort === 'score_desc' || sort === 'popular_desc')) {
      const result = rankResult;
      const list = result?.[sort === 'score_desc' ? 'score' : 'popular'];
      if (['ready', 'stale'].includes(result?.state) && Array.isArray(list)) {
        resultCheckedMs = result.checkedMs;
        rankedByMal = new Map(list.map((item) => [item.malId, item]));
        entries.sort((a, b) =>
          (rankedByMal.get(a.malId)?.rank ?? Infinity) -
          (rankedByMal.get(b.malId)?.rank ?? Infinity));
        orderState = result.state === 'stale' ? 'anilist_stale'
          : sort === 'score_desc' ? 'anilist_score' : 'anilist_popular';
      } else orderState = 'anilist_unavailable';
    } else if (!wantsRank && scoreCache && (status === 'ongoing' ||
        sort === 'score_desc' || sort === 'popular_desc')) {
      const eligible = entries.filter((entry) => entry.malId !== null)
        .map(({ anidbId, malId }) => ({ anidbId, malId }));
      // The ongoing set is small enough to refresh as a whole. Historical
      // Browse can contain thousands of titles, so warm only the visible
      // fallback page; rating sorts use known snapshots without blocking.
      const scope = status === 'ongoing' ? eligible : eligible.slice(after, after + limit);
      const scoreProgress = scoreCache.prime(scope);
      scorePending = !scoreProgress.ready;
      if (sort === 'score_desc' || sort === 'popular_desc') {
        const metric = sort === 'score_desc' ? 'score' : 'members';
        const snapshots = new Map(eligible.map(({ anidbId, malId }) =>
          [anidbId, scoreCache.get(anidbId, malId)]));
        const anyEvidence = eligible.some(({ anidbId }) =>
          typeof snapshots.get(anidbId)?.[metric] === 'number');
        orderState = status !== 'ongoing' && anyEvidence ? 'score_partial'
          : !scoreProgress.ready ? 'score_loading'
          : !anyEvidence ? 'score_unavailable'
          : sort === 'score_desc' ? 'score' : 'popularity';
        if (['score', 'popularity', 'score_partial'].includes(orderState)) entries.sort((a, b) => {
          const left = snapshots.get(a.anidbId);
          const right = snapshots.get(b.anidbId);
          const leftValue = typeof left?.[metric] === 'number'
            ? left[metric] : -1;
          const rightValue = typeof right?.[metric] === 'number'
            ? right[metric] : -1;
          return rightValue - leftValue || a.title.localeCompare(b.title) ||
            a.anidbId - b.anidbId;
        });
      }
    } else if (sort === 'score_desc' || sort === 'popular_desc') {
      orderState = 'score_unavailable';
    }
    if (sort === 'next_episode') {
      const today = new Date(time).toISOString().slice(0, 10);
      const dates = new Map();
      if (['ready', 'stale'].includes(schedule?.state) &&
          Array.isArray(schedule.items)) {
        for (const item of schedule.items) {
          if (validId(item?.anidbId) && validDate(item?.scheduledDate)) {
            dates.set(item.anidbId, item.scheduledDate);
          }
        }
      }
      orderState = dates.size ? 'schedule' : 'fallback';
      if (dates.size) entries.sort((a, b) => {
        const left = dates.get(a.anidbId);
        const right = dates.get(b.anidbId);
        const group = (date) => !date ? 2 : date >= today ? 0 : 1;
        const delta = group(left) - group(right);
        if (delta) return delta;
        if (left && right && left !== right) {
          return group(left) === 1 ? right.localeCompare(left)
            : left.localeCompare(right);
        }
        return b.year - a.year ||
          seasonOrder.get(b.season) - seasonOrder.get(a.season) ||
          a.title.localeCompare(b.title) || a.anidbId - b.anidbId;
      });
    }
    if (sort === 'oldest') entries.sort((a, b) =>
      (a.year ?? year) - (b.year ?? year) ||
      (seasonOrder.get(a.season ?? season) ?? 0) -
        (seasonOrder.get(b.season ?? season) ?? 0) ||
      a.title.localeCompare(b.title) || a.anidbId - b.anidbId);
    if (sort === 'title_asc' || sort === 'title_desc') {
      const direction = sort === 'title_desc' ? -1 : 1;
      entries.sort((a, b) => direction * a.title.localeCompare(b.title) ||
        a.anidbId - b.anidbId);
    }
    // Offset continuation is safe only within the same ordered identity set.
    // A keyed opaque digest does not expose IDs filtered out by account policy.
    const catalogueRevision = createHmac('sha256',revisionKey).update(JSON.stringify({
      year,season,kind,tag,status,sort,ids:entries.map(entry=>entry.anidbId)
    })).digest('hex');
    if(after>0 && revision !== undefined && revision !== catalogueRevision)return {state:'changed'};
    const page = entries.slice(after, after + limit);
    if (scoreCache && status !== 'ongoing' &&
        sort !== 'score_desc' && sort !== 'popular_desc') {
      scorePending = !scoreCache.prime(page.filter((entry) => entry.malId !== null)
        .map(({ anidbId, malId }) => ({ anidbId, malId }))).ready;
    }
    const found = [];
    // A cold18-card page must not wait through five separate2.5s outages.
    // The shared deadline only withholds unchecked metadata; it proves no absence.
    const detailSignal=AbortSignal.timeout(detailBudgetMs);
    let expire;
    const expired=new Promise(resolve=>{expire=()=>resolve(null);detailSignal.addEventListener('abort',expire,{once:true});});
    try {
      for (let offset = 0; offset < page.length; offset += 4) {
        const group=detailSignal.aborted?null:await Promise.race([
          Promise.all(page.slice(offset, offset + 4).map(async entry=>({entry,
            verification:await detail(entry.anidbId,time,detailSignal)}))),expired]);
        if(group===null){found.push(...page.slice(offset).map(entry=>({entry,
          verification:cachedDetail(entry.anidbId,time)??{kind:'unknown'}})));break;}
        found.push(...group);
      }
    }finally{detailSignal.removeEventListener('abort',expire);}
    const partial = found.some(({ verification }) => verification.kind === 'unknown');
    const items = found.filter(({ verification }) => verification.kind === 'verified')
      .map(({ entry, verification }) => {
        const ranked = ratingByMal?.get(entry.malId) ?? rankedByMal?.get(entry.malId);
        const snapshot = !wantsRank && scoreCache && entry.malId !== null
          ? scoreCache.get(entry.anidbId, entry.malId) : null;
        return { anidbId: entry.anidbId,
          title: verification.title, type: verification.type,
          ...(verification.englishTitle
            ? { englishTitle: verification.englishTitle } : {}),
          releaseStatus: entry.releaseStatus, adult: verification.adult,
          year:entry.year??year,season:entry.season??season,
          chineseProduction: entry.tags.includes('chinese production'),
          ...(ranked ? { rating: { source: 'anilist', score: ranked.score,
            votes: null, members: ranked.members, checkedMs: resultCheckedMs } } : {}),
          ...(['rated', 'unrated'].includes(snapshot?.state)
            ? { rating: { score: snapshot.score, votes: snapshot.votes,
              members: snapshot.members, checkedMs: snapshot.checkedMs } } : {}) };
      });
    return { state: mapState === 'stale' ? 'stale' : partial ? 'partial' : 'ready',
      year, season, sourceDate: cached.sourceDate, items, availableTags, availableYears, catalogueRevision,
      total: entries.length,
      ...(orderState ? { orderState } : {}),
      ...(scorePending ? { scorePending: true } : {}),
      nextAfter: after + limit < entries.length ? after + limit : null };
  } };
}
