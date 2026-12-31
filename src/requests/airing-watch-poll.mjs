import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { airingCheckCadence } from './airing-check-cadence.mjs';

const held = (reason) => ({ state: 'held', reason });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const watchPageLimit = 50;
const watchCatalogueLimit = watchPageLimit * 100;

// One paced, read-only catalogue poll for a bounded page of durable Airing
// watches. Only the request ledger changes targets or schedules.
export async function pollAiringWatches({ ledger, loadDetail, loadPage, today,
  afterId = 0, limit = 3, intervalMs = 1_000, requestId = null,
  expectedEpisodeNumbers = [], hydrateMetadata = null, nowMs = Date.now(),
  adultAllowed = null, recordDecision = null, retryDenied = null } = {}) {
  if (typeof ledger?.listActiveAirings !== 'function' ||
      typeof ledger?.advanceAiring !== 'function' ||
      (typeof loadPage !== 'function' && typeof loadDetail !== 'function') ||
      (requestId !== null && !validId(requestId)) ||
      !Array.isArray(expectedEpisodeNumbers) || expectedEpisodeNumbers.length > 32 ||
      expectedEpisodeNumbers.some(n => !validId(n) || n > 9999) ||
      (hydrateMetadata !== null && typeof hydrateMetadata !== 'function') ||
      (adultAllowed !== null && typeof adultAllowed !== 'function') ||
      !Number.isSafeInteger(afterId) || afterId < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 10 ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 10_000 ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      typeof today !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    throw new TypeError('Invalid Airing poll configuration');
  }
  if (requestId !== null) { afterId=requestId-1; limit=1; }
  const page = ledger.listActiveAirings({ afterId, limit, nowMs,
    ...(requestId === null ? {} : {requestId}) });
  const watches = requestId === null || !Array.isArray(page) ? page :
    page.filter(watch => watch.requestId === requestId);
  if (!Array.isArray(watches) || watches.length > limit ||
      watches.some((item, index) => !validId(item?.requestId) ||
        item.requestId <= (index === 0 ? afterId : watches[index - 1].requestId) ||
        !validId(item.anidbId))) return held('invalid_watch_page');
  // A mixed-cycle retry is a single ordinary due read, never an RSS override.
  // Do not substitute a different watch or repeat any previously spent read.
  if (retryDenied && (afterId || requestId !== null || nowMs < retryDenied.checkedMs ||
      watches.length !== 1 || watches[0].requestId !== retryDenied.requestId ||
      watches[0].anidbId !== retryDenied.anidbId ||
      ledger.monitoring?.(retryDenied.requestId)?.revision !== retryDenied.revision)) {
    return {state:'page',results:[],nextAfterId:null};
  }
  const results = [];
  const detailCache = new Map();
  const deniedTitles=new Set();
  let deniedRevision;
  const read = typeof loadPage === 'function' ? ({ anidbId }) => collectAniDbDetail({
    anidbId, maxPages: watchPageLimit,
    async loadPage(input) {
      const page = await loadPage(input);
      if(input.page===1 && page?.state==='busy')deniedTitles.add(anidbId);
      return page?.total > watchCatalogueLimit ? { state: 'unavailable' } : page;
    },
  }) : loadDetail;
  let reads = 0;
  for (const watch of watches) {
    const revision=ledger.monitoring?.(watch.requestId)?.revision;
    const paused = () => ledger.monitoring?.(watch.requestId)?.paused === 1;
    let detail;
    if (detailCache.has(watch.anidbId)) detail = detailCache.get(watch.anidbId);
    else {
      if (reads > 0 && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      if (paused()) { results.push({...watch,...held('watch_paused')}); continue; }
      reads++;
      try { detail = await read({ anidbId: watch.anidbId }); }
      catch { detail = { state: 'unavailable' }; }
      detailCache.set(watch.anidbId, detail);
    }
    if (deniedTitles.has(watch.anidbId)) deniedRevision = revision;
    if (paused()) { results.push({...watch,...held('watch_paused')}); continue; }
    if (!isCompleteAniDbDetail(detail, watch.anidbId, { allowEmptySeries: true }) ||
        detail.kind !== 'series' ||
        detail.episodes.length > watchCatalogueLimit) {
      results.push({ ...watch, ...held('detail_incomplete') });
      continue;
    }
    // Preserve complete roster evidence while keeping file and acquisition
    // limits based only on regular episodes, not trailers, credits or specials.
    const regular = detail.episodes.filter(episode => episode.type === 'Episode');
    if (regular.length > 2_000) {
      results.push({ ...watch, ...held('detail_incomplete') });
      continue;
    }
    detail = { ...detail, episodes: regular, total: regular.length };
    const missingNumber = expectedEpisodeNumbers.find(number => !detail.episodes.some(
      episode => episode.type === 'Episode' && Number(episode.number) === number));
    if (missingNumber !== undefined) {
      try { await hydrateMetadata?.({anidbId:watch.anidbId,missingEpisodeNumber:missingNumber}); }
      catch { /* Retain the durable watch deadline for later provider recovery. */ }
      results.push({...watch,...held('episode_metadata_pending')});
      continue;
    }
    if (expectedEpisodeNumbers.length && hydrateMetadata) {
      try { await hydrateMetadata({anidbId:watch.anidbId,
        missingEpisodeNumber:expectedEpisodeNumbers[0]}); }
      catch { /* Existing complete metadata still permits the ordinary watch advance. */ }
    }
    if (typeof detail.restricted !== 'boolean') {
      results.push({ ...watch, ...held('restricted_or_unverified') });
      continue;
    }
    // A watch keeps adding episodes in the background, so it must re-check the
    // owner's 18+ access each time, as a new request would. Access can be
    // turned off, or a title reclassified, after the watch was saved.
    if (detail.restricted && adultAllowed) {
      let allowed = false;
      try { allowed = await adultAllowed({ requesterId: watch.requesterId }) === true; }
      catch { allowed = false; }
      if (!allowed) {
        results.push({ ...watch, ...held('adult_access_disabled') });
        continue;
      }
    }
    const release = inferReleaseState({ today, kind: detail.kind,
      airDate: detail.airDate, endDate: detail.endDate,
      episodeCount: detail.episodeCount, episodes: detail.episodes });
    if (!['airing', 'upcoming', 'completed'].includes(release.state)) {
      // A complete zero-count schedule can legitimately have no dates.
      // Pace only the next routine read. No target or release state is inferred.
      if(requestId===null && Number.isSafeInteger(revision) && detail.total===0 &&
          detail.episodeCount===0 && detail.airDate===null && detail.endDate===null &&
          typeof ledger.recordAiringTiming==='function'){
        const cadence=airingCheckCadence({today,state:'upcoming',airDate:null});
        try{
          ledger.recordAiringTiming({requestId:watch.requestId,nowMs,emptyWatchRevision:revision,
            nextMetadataMs:nowMs+cadence.metadataMs,feedIntervalMs:cadence.feedMs});
        }catch{ /* Keep the unknown hold and current deadline on failure. */ }
      }
      results.push({ ...watch, ...held('release_state_unknown') });
      continue;
    }
    // AniDB episode-count inference may say Completed before a series has an
    // explicit end date. Continue adding aired episodes, but leave watch open.
    const completionUnconfirmed = release.state === 'completed' && detail.endDate == null;
    const state = completionUnconfirmed || release.state === 'upcoming'
      ? 'airing' : release.state;
    let advanced;
    try {
      advanced = ledger.advanceAiring({ requestId: watch.requestId,
        detail, releaseState: state, today });
    } catch {
      results.push({ ...watch, ...held('watch_write_unavailable') });
      continue;
    }
    if (advanced?.state === 'advanced' && !advanced.watchClosed &&
        typeof ledger.recordAiringTiming === 'function') {
      const cadence = airingCheckCadence({ today, state:
        release.state === 'upcoming' ? 'upcoming' : 'airing',
      airDate: detail.airDate, episodes: detail.episodes });
      try {
        ledger.recordAiringTiming({ requestId: watch.requestId, nowMs,
          nextMetadataMs: nowMs + cadence.metadataMs,
          feedIntervalMs: cadence.feedMs });
      } catch {
        results.push({ ...watch, ...held('watch_timing_unavailable') });
        continue;
      }
    }
    results.push({ ...watch, ...advanced,
      ...(completionUnconfirmed ? { reason: 'completion_unconfirmed' } : {}) });
  }
  // Routine polls do not enqueue a new request when a catalogue read fails.
  // Retain the latest hold only. Provider text and account fields stay out.
  if(requestId===null && recordDecision)for(const row of results){
    if(row.state!=='held')continue;
    let outcome=row.reason;
    if(outcome==='detail_incomplete'){
      const state=detailCache.get(row.anidbId)?.state;
      if(state==='busy' && typeof loadPage==='function')outcome=deniedTitles.has(row.anidbId)?'first_busy':'later_busy';
      else if(['unavailable','invalid_detail_evidence','partial_detail','detail_pending'].includes(state))outcome=state;
    }
    try{recordDecision({requestId:row.requestId,stage:'watch',outcome})}
    catch{ /* Retention cannot affect a watch or its cadence. */ }
  }
  const denied = results.filter(row=>row.reason==='detail_incomplete' && deniedTitles.has(row.anidbId));
  const mixed = !retryDenied && requestId===null && afterId===0 && watches.length<limit &&
    Number.isSafeInteger(deniedRevision) && denied.length===1 && results.length>1 && results.every(row=>row===denied[0] || row.state==='advanced');
  return { state: 'page', results,
    ...(mixed ? {retryDenied:{requestId:denied[0].requestId,anidbId:denied[0].anidbId,checkedMs:nowMs,revision:deniedRevision}} : {}),
    ...(requestId===null && afterId>0 && !watches.length ? {emptyAtMs:nowMs} : {}),
    ...(requestId===null && reads>0 && reads===deniedTitles.size &&
      results.every(row=>row.reason==='detail_incomplete') ? {allReadsDenied:true} : {}),
    nextAfterId: watches.length === limit ? watches.at(-1).requestId : null };
}
