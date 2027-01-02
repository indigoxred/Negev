import { correctionSeasonQueries } from './trusted-release-queries.mjs';
import { MAX_LISTING_RETRY_MS } from './release-candidate-limits.mjs';
import { broadcastSearchEnd } from './absolute-numbering-scope.mjs';
import { createReadDeadline } from './read-deadline.mjs';
import {createHash} from 'node:crypto';
import {retainContinuation,continuationTitle} from './continuous-cour.mjs';
import {matchesPreferredGroup,matchesSubscription,validReleasePreference} from './preferred-release.mjs';
import {advertisedSingle,releaseCoverageHint,releaseFacts} from '../web/public/release-choice-fields.mjs';
import { matchesTrustedReleaseTitle } from './plan-torrent-targets.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { seasonRules } from './season-rules.mjs';
export {seasonRules};
import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { readLargeExactEpisode } from '../requests/story-extras.mjs';
import { catalogueSeasonHints, namedBatchSeason, retrievalSeason, searchSeason, courHints, trustedReleaseQueries, trustedTargetedQueries, trustedPackQueries, seasonSearchHints, trustedIdentityTitles, trustedExtraRetrievalQueries, trustedResidualEpisodeQuery,
  trustedSingleLetterTitle } from './trusted-release-queries.mjs';
import { singleLetterEpisodeNumber } from './single-letter-release.mjs';
import { stabilizeListingTies, pageComparator, coveredSingle, coveredWatchSingle, retainResidualSingles, advertisedSeasonRange, assessRelease, hasTargetEpisodeHint, hasSingleEpisodeHint, compareReleases, primaryPackTitle, retainPrimaryPack } from './release-preference.mjs';
import { matchesReleaseFilters, validReleaseFilters } from '../web/public/release-choice-fields.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/request-candidate-discovery');

// This joins a saved exact request to a current Shoko title before searching.
// Neither a title nor a Prowlarr hit proves the release's AniDB file identity.
export function createRequestCandidateDiscovery({ readRequest, loadDetail, readEpisode,
  searchReleases, readRelatedTitles, takeFeedCandidates, readSubscription, releaseQueries = async () => [], recordDecision, readCandidateCheck,
  now = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  if (typeof readRequest !== 'function' || typeof loadDetail !== 'function' ||
      typeof searchReleases !== 'function' || typeof releaseQueries !== 'function' ||
      typeof pause !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid request discovery configuration');
  }
  const queryCache = new Map();
  // Retain only ranked, successful season windows, never file evidence,
  // empty responses, RSS, interactive choices or interrupted searches.
  const windows = new Map();
  // A previous empty sweep can trade a duplicate batch spelling for a
  // catalogue coordinate. This memo never supplies file or folder evidence.
  const orders = new Map();
  const stamp = (request, detail, aliases) => JSON.stringify([request.anidbId,
    detail.title,aliases,detail.airDate,detail.endDate,detail.episodeCount,
    detail.episodes.map(e=>[e.id,e.number,e.type,e.airDate])]);
  const ownerScope=request=>JSON.stringify([request.id,request.episodeIds]);
  function absoluteQuery(request,detail,aliases) {
    const row=orders.get(request.anidbId);
    if(row?.scopes.has(ownerScope(request)) && now()>=row.at && now()<row.until && row.key===stamp(request,detail,aliases))return row.query;
  }
  async function ending(request,detail,aliases,targets,afterGapSearch) {
    const id=request.anidbId;
    const current=detail.episodes.filter(e=>e.type==='Episode').sort((a,b)=>a.number-b.number);
    if(!current.length || current.length!==detail.episodeCount || current.some((e,i)=>e.number!==i+1) ||
       !targets.includes(current.at(-1).id) || targets.length>2 ||
       targets.some(t=>!request.episodeIds.includes(t)||!current.some(e=>e.id===t))) return;
    const key=stamp(request,detail,aliases), prev=orders.get(id), at=now();
    const scope=ownerScope(request);
    if(prev && at>=prev.at && at<prev.until) {
      if(prev.key!==key || (!afterGapSearch && !prev.scopes.has(scope)))return;
      await prev.pending;
      if(orders.get(id)!==prev || !targets.every(t=>prev.exact?.has(t)))return;
      if(prev.scopes.size<32)prev.scopes.add(scope);
      return absoluteQuery(request,detail,aliases);
    }
    if(!afterGapSearch || typeof readRelatedTitles?.broadcast!=='function' || orders.size>=32&&!prev &&
       ![...orders.values()].some(r=>r.until<=at))return;
    for(const [aid,r] of orders)if(at>=r.until)orders.delete(aid);
    const row={key,scopes:new Set([scope]),at,until:at+6*3600_000};
    orders.set(id,row);
    const budget=createReadDeadline(4000);
    // A local reader denial or transport failure must not suppress the
    // next ordinary sweep. No timer or immediate retry is scheduled.
    const retryLater=()=>{row.until=at+15*60_000;};
    const read=async fn=>{
      if(orders.get(id)!==row)return;
      try {
        const value=await budget.read(fn);
        if(value==null || ['busy','unavailable'].includes(value.state))retryLater();
        return value;
      } catch { retryLater(); }
    };
    row.dependencies=new Set([id]);
    row.pending=(async()=>{
      const related=await read(signal=>readRelatedTitles({anidbId:id,signal,includeIndirect:false}));
      if(related?.state!=='related_titles'||related.anidbId!==id)return;
      const prior=related.items.filter(i=>i.relation==='Prequel');
      if(prior.length!==1 || prior[0].anidbId===id)return;
      row.dependencies.add(prior[0].anidbId);
      const base=detail.title.replace(/ \(\d{4}\)$/,'');
      const stem=base.replace(/\.$/,'');
      if(stem.length<5 || stem.length>110 || /[\x00-\x1f\x7f]/.test(stem) || !/\p{L}/u.test(stem) ||
          prior[0].title.replace(/ \(\d{4}\)$/,'')!==base || prior[0].title===detail.title)return;
      const exactDates=new Set(), priorIds=new Set();
      const end=await broadcastSearchEnd({detail,current,exactDates,priorIds,prior:prior[0].anidbId,requested:targets,
        read:path=>{
          const anime=path.match(/^Series\/AniDB\/(\d+)\//);
          if(anime)row.dependencies.add(Number(anime[1]));
          return read(()=>readRelatedTitles.broadcast(path));
        }});
      if(end && !budget.expired && orders.get(id)===row){
        row.query=stem+' '+end;
        row.exact=exactDates;
        row.priorIds=[...priorIds];
      }
    })().catch(()=>{});
    await row.pending;
    return absoluteQuery(request,detail,aliases);
  }
  const active = new Map();
  const discover = async (input,onCatalogueTitle) => {
    const { requestId, interactive=false, query=null, resultOffset=0, filters=null } = input;
    if (filters !== null && (!interactive || !validReleaseFilters(filters))) return held('invalid_release_filters');
    if(!Number.isSafeInteger(resultOffset)||resultOffset<0||resultOffset>150||(!interactive&&resultOffset!==0))return held('invalid_request');
    if (typeof interactive !== 'boolean' || (query !== null && (!interactive ||
        typeof query !== 'string' || query.trim().length<2 || query.length>120 ||
        /[\x00-\x1f\x7f]/.test(query)))) return held('invalid_request');
    if (!Number.isSafeInteger(requestId) || requestId <= 0) return held('invalid_request');
    let request;
    try { request = readRequest(requestId); } catch (error) { return heldAfter(error, 'request_unavailable'); }
    if (!request) return held('request_missing');
    if (request.id !== requestId || request.status !== 'held' ||
        !Number.isSafeInteger(request.anidbId) || request.anidbId <= 0 ||
        !['series', 'movie'].includes(request.kind) ||
        !Array.isArray(request.episodeIds) || request.episodeIds.length === 0 ||
        request.episodeIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      return held('request_unavailable');
    }
    const id = request.anidbId;
    const group = active.get(id) ?? { readers:0, pending:new Map() };
    active.set(id,group);
    group.readers++;
    try { return await run(input,request,group,onCatalogueTitle); }
    finally {
      if (--group.readers===0 && active.get(id)===group) active.delete(id);
    }
  };
  const run = async ({ requestId, afterGapSearch=false, sweepTargets, pendingWatch, watchProgress, idleWindow, searchTargetEpisodeId = null,
    searchTargetEpisodeIds = null, interactive = false, query = null, resultOffset = 0, filters = null,
    coveredEpisodeIds = [], delegateSeason = false, recheckAuto = false, refineResidual = false, candidateRound = 0, candidateWindow = null, recoveryAttempt = null, correction = null }, request, group, onCatalogueTitle) => {
    const { anidbId } = request;
    let first, exact;
    if (!request.monitorFuture && request.kind === 'series' && request.episodeIds.length === 1) {
      try {
        first = await loadDetail({ anidbId, page: 1, editionEpisodeIds:request.episodeIds });
        exact = await readLargeExactEpisode({ anidbId, episodeId: request.episodeIds[0], first, readEpisode });
      } catch { return held('detail_unavailable'); }
    }
    const detail = exact ?? await collectAniDbDetail({ anidbId,
      loadPage: input => input.page === 1 && first ? first : loadDetail({...input,editionEpisodeIds:request.episodeIds}) });
    if (detail.state === 'busy') return held('metadata_reader_busy');
    if (detail.state !== 'details') return held('detail_unavailable');
    if (detail.kind !== request.kind) return held('identity_changed');
    if (typeof detail.restricted !== 'boolean') return held('restricted_or_unverified');
    // A restart can change the resolved title without a hydration signal.
    onCatalogueTitle?.(detail.title);
    const episodeIds = new Set(detail.episodes.map((episode) => episode.id));
    if (request.episodeIds.some((id) => !episodeIds.has(id))) return held('target_missing');
    if (searchTargetEpisodeIds !== null &&
        (!Array.isArray(searchTargetEpisodeIds) ||
          searchTargetEpisodeIds.length < 1 || searchTargetEpisodeIds.length > 10 ||
          new Set(searchTargetEpisodeIds).size !== searchTargetEpisodeIds.length)) {
      return held('invalid_request');
    }
    const releaseState = exact && !first.endDate ? 'airing' : inferReleaseState({
      today: new Date(now()).toISOString().slice(0, 10), ...detail,
    }).state;
    const completed = request.kind==='series'&&releaseState==='completed';
    let target = null;
    if (searchTargetEpisodeId !== null) {
      target = detail.episodes.find((episode) => episode.id === searchTargetEpisodeId);
      if (request.kind !== 'series' ||
          !request.episodeIds.includes(searchTargetEpisodeId) ||
          !['Episode','Special'].includes(target?.type) ||
          !Number.isSafeInteger(target.number) || target.number < 1) {
        return held('invalid_request');
      }
    }
    let aliases;
    try { aliases = await releaseQueries({ anidbId: request.anidbId }); }
    catch { /* Canonical queries still support ordinary discovery. */ }
    const titleQueries = trustedReleaseQueries(detail.title, aliases);
    const shortTitle = request.kind === 'series' ? trustedSingleLetterTitle(detail.title, aliases) : null;
    const completedSeries=interactive&&completed&&!shortTitle;
    const packsOnly=filters!==null&&(filters.packsOnly??(request.episodeIds.length>1));
    const seasonPolicy=seasonRules(request,detail,releaseState,new Date(now()).toISOString().slice(0,10));
    if (interactive && delegateSeason && seasonPolicy) return {state:'candidates', requestId, anidbId:request.anidbId, items:[], seasonPolicy, releaseState};
    const automaticPacks = !interactive && completed && !shortTitle && (seasonPolicy!==null || request.episodeIds.length > 1);
    // Indexers can return current TV episodes mentioning an OVA before the
    // exact standalone listing. Reuse the bounded pack window for this search.
    const standaloneStory = !interactive && !request.monitorFuture &&
      request.kind === 'series' && request.episodeIds.length === 1 &&
      ['OVA', 'Web'].includes(detail.format);
    const extendedWindow = automaticPacks || standaloneStory;
    const searchLimit = interactive ? 200 : extendedWindow ? 50 : 25;
    const matches=item=>(filters===null||matchesReleaseFilters(item,filters))&&
      !(completedSeries&&packsOnly&&hasSingleEpisodeHint(item));
    const targets = exact ? detail.episodes : (interactive || releaseState !== 'completed' || shortTitle) && searchTargetEpisodeIds
      ? searchTargetEpisodeIds.map((id) => detail.episodes.find((episode) =>
        episode.id === id)) : target ? [target] : shortTitle
        ? detail.episodes.filter(episode => episode.type === 'Episode' && request.episodeIds.includes(episode.id)).slice(0, 10)
        : [];
    if (targets.some((episode) => request.kind !== 'series' ||
        !episode || !request.episodeIds.includes(episode.id) ||
        !['Episode','Special'].includes(episode.type) ||
        !Number.isSafeInteger(episode.number) || episode.number < 1)) {
      return held('invalid_request');
    }
    // A Special number is not a regular episode coordinate. Retrieve explicit
    // Specials through bounded trusted title aliases; exact metainfo/type
    // mapping remains mandatory before submission.
    const season = searchSeason(detail,aliases,releaseQueries);
    const regular=seasonPolicy && automaticPacks ? detail.episodes.filter(e=>e.type==='Episode') : [];
    const count=detail.episodeCount??regular.length;
    const residual=automaticPacks && !request.monitorFuture && !request.linkedExtraWork && !recoveryAttempt &&
      Array.isArray(sweepTargets) && sweepTargets.length && sweepTargets.length<request.episodeIds.length &&
      ['TV','TV Series'].includes(detail.format) ? {
        missingNumbers:regular.filter(e=>sweepTargets.includes(e.id)).map(e=>e.number),
        outsideNumbers:regular.filter(e=>request.episodeIds.includes(e.id)&&!sweepTargets.includes(e.id)).map(e=>e.number)
      } : null;
    const packWindow=regular.length && count===regular.length && new Set(regular.map(e=>e.number)).size===count &&
      regular.every(e=>Number.isSafeInteger(e.number)&&e.number>0&&e.number<=count)
      ? {count,season:season??1,...residual,titles:trustedIdentityTitles(detail.title,aliases)} : null;
    const queryTargets = targets.filter(episode => episode.type === 'Episode');
    const preference=!interactive && request.monitorFuture && !request.linkedExtraWork
      ? readSubscription?.(requestId) : null;
    const subscribedTarget=preference?.strict && !recoveryAttempt && !shortTitle &&
       request.episodeIds.every(id=>id===target?.id || coveredEpisodeIds.includes(id)) &&
       target?.type==='Episode' && titleQueries.length && queryTargets.length===1;
    if(subscribedTarget && takeFeedCandidates && ['airing','completed'].includes(releaseState)){
      const seasons=catalogueSeasonHints(detail,aliases??[],releaseQueries);
      const feedSeason=season || (detail.format==='Web' && retrievalSeason(detail.title,aliases)) || 1;
      // A target-bound feed item needs the same trusted query as an ordinary
      // episode hit at preflight. Keep the stored proxy as its actual locator.
      const [feedQuery]=trustedTargetedQueries(detail.title,aliases,target.number,season);
      const relevant=item=>{
        const coord=/\bS(\d{1,2})E\d/i.exec(item.title.replaceAll('_',' '));
        const resolution=releaseFacts(item.title).resolution;
        return matchesSubscription(item,preference) && item.seeders>=3 &&
          (preference.resolution || resolution===1080) && (!coord || +coord[1]===feedSeason) &&
          hasTargetEpisodeHint(item,target.number,feedSeason) && hasSingleEpisodeHint(item) &&
          matchesTrustedReleaseTitle(item.title,...trustedIdentityTitles(detail.title,aliases)) &&
          matchesReleaseFilters(item,{audio:preference.audio==='japanese'?'japanese_dual':preference.audio,quality:'all'}) &&
          assessRelease(item).eligible;
      };
      // Disagreement is different from an unnumbered title. Fall back to
      // ordinary discovery without consuming the stored descriptor.
      const consistent=!seasons.size || (seasons.size===1 && seasons.has(feedSeason));
      // Eight hints can outnumber the preview budget. Consume each only
      // when the worker actually reaches it, in the worker's current order.
      const claims=new Map();
      const feedKey=item=>item.indexerId+':'+item.guid;
      const select=(item,claim)=>{
        if(!relevant(item))return false;
        if(!claim)return true;
        claims.set(feedKey(item),claim);
        return 'defer';
      };
      const hints=feedQuery && consistent ? takeFeedCandidates(requestId,select).filter(relevant) : [];
      if(hints.length)return {state:'candidates',requestId,anidbId,exhaustive:false,releaseState,
        ...(claims.size?{claimFeedCandidate:item=>claims.get(feedKey(item))?.(now())}:{}),
        items:hints.map(item=>({...item,targetedEpisode:true,targetEpisodeId:target.id,sourceQuery:feedQuery}))};
    }
    const targetByQuery = new Map();
    for (const episode of queryTargets) {
      for (const query of trustedTargetedQueries(detail.title, aliases,
        episode.number, season)) targetByQuery.set(query, episode);
    }
    const targeted = [...targetByQuery.keys()];
    // One canonical query per missing episode first, then broad aliases and
    // remaining targeted aliases. Never multiply ten episodes by every alias.
    const canonicalTargets = queryTargets.map(episode =>
      trustedTargetedQueries(detail.title, aliases, episode.number, season)[0]).filter(Boolean);
    const primaryAliases = target ? targeted.filter(query =>
      targetByQuery.get(query)?.id === target.id) : [];
    const extras = shortTitle ? [] : trustedExtraRetrievalQueries(detail, request, aliases);
    const originalQueries = [...new Set([...extras.slice(0, 3), ...targeted,
      ...titleQueries, ...extras.slice(3)])];
    let queries = originalQueries.length <= 16 ? originalQueries :
      [...new Set([...canonicalTargets, ...titleQueries,
        ...extras, ...primaryAliases, ...targeted])].slice(0, 16);
    const recoveryNumbers=interactive && searchTargetEpisodeIds && queryTargets.length ?
      queryTargets.map(episode=>episode.number):null;
    if(recoveryNumbers && !query && !shortTitle && !packsOnly)
      queries=[...new Set([...canonicalTargets.slice(0,3),...titleQueries,...queries])];
    const interactiveTruncated=interactive&&!query&&queries.length>4;
    if(interactive) {
      if(query) {
        const phrase=query.trim();
        if (shortTitle && !targetByQuery.has(phrase)) return held('untrusted_release_query');
        // Same-ID names are retrieval hints only. Keep the user's extra terms
        // (group, quality, etc.) while trying official alternate spellings.
        const year=/\s+\(((?:19|20)\d{2})\)$/.exec(detail.title)?.[1];
        const names=[...new Set(titleQueries.map(name=>name.replace(/\s+\((?:19|20)\d{2}\)$/,'')))];
        const escape=value=>value.replace(/[.*+?^{}$()|[\]\\]/g,'\\$&');
        let matched=null;
        for(const name of [...names].sort((a,b)=>b.length-a.length)) {
          const pattern=new RegExp('(^|\\s)'+escape(name)+'(?=\\s|$)','iu');
          if(pattern.test(phrase)){matched={pattern};break;}
        }
        queries=[phrase];
        if(matched) for(const name of names) {
          let alternative=phrase.replace(matched.pattern,(_,space)=>space+name);
          if(year) alternative=alternative.replace(new RegExp('\\s+\\(?'+year+'\\)?(?=\\s|$)'),'');
          if(alternative.length>=2&&alternative.length<=120&&!queries.some(q=>q.toLocaleLowerCase('en')===alternative.toLocaleLowerCase('en')))queries.push(alternative);
          if(queries.length===4)break;
        }
      } else queries=queries.slice(0,4);
    }
    // A broad provider window can fill with individual episodes before older
    // packs appear. Supplement each bounded alias for both interactive modes,
    // preserving refinements and the existing per-query pacing/cache.
    if(completedSeries&&(filters===null||packsOnly)) {
      const batchQueries=queries.filter(value=>!/\bbatch\b/i.test(value))
        .map(value=>`${value} batch`).filter(value=>value.length<=120);
      queries=[...new Set([...queries,...batchQueries])].slice(0,8);
    }
    if (queries.length === 0) return held('query_too_long');
    if (automaticPacks && !subscribedTarget) queries=[...new Set([
      ...trustedPackQueries(detail.title, aliases), ...queries])].slice(0,16);
    if(automaticPacks && packWindow && !preference?.strict && !request.monitorFuture &&
        request.episodeIds.length>1) {
      // Keep the original canonical searches, spending spare alias slots
      // on season-specific retrieval when the window is already crowded.
      const hints=seasonSearchHints(detail);
      const seen=new Set();
      const distinct=q=>!seen.has(q.toLowerCase()) && seen.add(q.toLowerCase());
      const base=queries.filter(distinct);
      const extra=hints.filter(distinct);
      const priority=new Set([detail.title,detail.title+' batch',...canonicalTargets]);
      while(base.length+extra.length>16){
        const drop=base.findLastIndex(q=>!priority.has(q));
        if(drop<0)break;
        base.splice(drop,1);
      }
      queries=[...base,...extra].slice(0,16);
    }
    if(!interactive && request.monitorFuture && !shortTitle){
      const hints=courHints(detail.title,aliases);
      queries=[...new Set([...queries.slice(0,16-hints.length),...hints,...queries])].slice(0,16);
    }
    const refinement = refineResidual && automaticPacks && !request.monitorFuture &&
      target?.type === 'Episode' ?
      trustedResidualEpisodeQuery(detail.title, aliases, target.number) : null;
    if (refinement) {
      targetByQuery.set(refinement, target);
      queries = [...queries.filter(query => query !== refinement).slice(0, 15), refinement];
    }
    // For a single outstanding subscription, search its episode aliases before broad catch-up.
    if (subscribedTarget) queries=[...new Set([...primaryAliases,...queries])].slice(0,16);
    let broadcastRange;
    let scope = automaticPacks && !request.monitorFuture && !request.linkedExtraWork &&
      !recoveryAttempt && !preference && Array.isArray(sweepTargets) && sweepTargets.length
      ? JSON.stringify([anidbId,request.episodeIds,sweepTargets,detail.title,aliases,
        seasonPolicy,packWindow,refinement,releaseState,detail.episodes.map(e=>[e.id,e.type,e.number])])
      : null;
    if (active.get(anidbId)!==group) return held('release_search_incomplete');
    if(scope && completed && !request.preview && ['TV','TV Series'].includes(detail.format) &&
       Array.isArray(aliases) && aliases.includes(detail.title) && detail.title.endsWith(' ('+detail.airDate?.slice(0,4)+')') &&
       queries.includes(detail.title+' batch') && queries.includes(detail.title.replace(/ \(\d{4}\)$/,'')+' batch')){
      const term=await ending(request,detail,aliases,sweepTargets,afterGapSearch);
      if(active.get(anidbId)!==group)return held('release_search_incomplete');
      if(term && !queries.includes(term)){
        queries=queries.map(q=>q===detail.title+' batch'?term:q);
        scope+=JSON.stringify(term);
        broadcastRange={term,count:detail.episodeCount,priorIds:orders.get(anidbId)?.priorIds};
      }
    }
    const correctionHash=scope && !interactive && completed && sweepTargets.length===1 &&
      correction?.episodeId===sweepTargets[0] && request.episodeIds.includes(correction.episodeId) &&
      typeof correction.hash==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(correction.hash)
      ? correction.hash : null;
    if(correctionHash){
      const hints=correctionSeasonQueries(detail,aliases,releaseQueries);
      queries=[...new Set([...queries,...hints])].slice(0,16);
      scope+=JSON.stringify(['correction',correctionHash,hints]);
    }
    const scopeKey=scope && createHash('sha256').update(scope).digest('hex');
    const continuing=scopeKey && Array.isArray(candidateWindow) && candidateWindow[0]===scopeKey;
    if(continuing)scope+=JSON.stringify(candidateWindow);
    const includeRemaining=!!scopeKey && !interactive && request.episodeIds.length>1;
    const targetedWatch=!interactive && !request.preview && request.monitorFuture && !request.watchClosed &&
      !shortTitle && !recoveryAttempt && !request.linkedExtraWork && !recheckAuto &&
      (!preference || validReleasePreference(preference) && queryTargets.length===1) &&
      releaseState==='airing' && searchLimit===25 && queryTargets.length>0 &&
      Number.isSafeInteger(candidateRound) && candidateRound>=0;
    let watchTail=false,watchTruncated=false,retainedPages=1;
    const savedWindow = windows.get(requestId);
    if(scope && savedWindow?.scope===scope && savedWindow.at<=now() && savedWindow.until>now()){
      const found=structuredClone(savedWindow.found);
      try{recordDecision?.({requestId,stage:'search',outcome:'season_window_reused',
        details:[0,0,found.items.length,found.items.length,found.items.length]})}catch{}
      // Do not use the old download proxy as evidence of current supply.
      // Submission re-queries the exact source and checks identity and peers.
      return {...found,refreshFinalist:true};
    }
    if(scope)windows.delete(requestId);
    const buckets = [];
    let mayMention,packEnd,overflowScope,watchMatch,matchBroad,matchWatchPack,viableWatchHint,watchAlternate,watchAlternateKey,watchPair;
    const watchLeads=[],broadRows=[],laterBroad=new Set();
    // A title-only result can supplement a regular coordinate that this
    // sweep already searches explicitly. Never extend the requested scope.
    const queried=new Set(queries.map(query=>targetByQuery.get(query)?.id).filter(Boolean));
    if(targetedWatch && ['Web','TV','TV Series'].includes(detail.format) &&
        targets.length===queryTargets.length && queryTargets.length<=10 &&
        queryTargets.every(e=>!e.editionAlias && queried.has(e.id) && !coveredEpisodeIds.includes(e.id)) &&
        request.episodeIds.every(id=>queried.has(id) || coveredEpisodeIds.includes(id))){
      const names=trustedIdentityTitles(detail.title,aliases);
      const wanted=new Set(queryTargets.map(e=>e.number));
      // Keep existing eligible leads, including singles without explicit
      // season labels. An unrelated or ineligible prefix hit is no substitute.
      const watchSeason=season || retrievalSeason(detail.title,aliases) || 1;
      viableWatchHint=item=>{
        const hint=advertisedSingle(item.title);
        return (!hint?.season || hint.season===watchSeason) &&
          matchesTrustedReleaseTitle(item.title,...names) && assessRelease(item).eligible;
      };
      const sameSeason=item=>{
        const hint=advertisedSingle(item.title);
        return hint?.season===watchSeason && !hint.ambiguous && wanted.has(hint.episodeNumber) &&
          hasSingleEpisodeHint(item) && viableWatchHint(item);
      };
      if(!preference && queryTargets.length===1 && request.episodeIds.length>1 && coveredEpisodeIds.length)watchMatch=sameSeason;
      // A season-free scalar can be inspected after the fair prefix. It
      // cannot claim the spare slot reserved for an explicit matching season.
      matchBroad=item=>{
        if(preference){
          if(!matchesSubscription(item,preference) || !matchesPreferredGroup(item,preference.group))return false;
          const audio=preference.audio==='japanese'?'japanese_dual':preference.audio;
          if(!matchesReleaseFilters(item,{quality:'all',audio}))return false;
          if(audio==='english')item={...item,selectionPolicy:{allowEnglishDub:true}};
        }
        const hint=advertisedSingle(item.title);
        return hint && !hint.ambiguous && wanted.has(hint.episodeNumber) &&
          hasSingleEpisodeHint(item) && viableWatchHint(item);
      };
      // A series-only response can also contain the only usable batch.
      // Nominate it for a later inspection, never for a single-episode slot.
      const last=Math.max(...wanted);
      const range=title=>advertisedSeasonRange(title,last,watchSeason) ||
        (packEnd && advertisedSeasonRange(title,packEnd,watchSeason));
      // Use the same coordinates before projecting oversized replies.
      // Bare numbers in a season, group or audio tag do not identify a gap.
      mayMention=title=>wanted.has(advertisedSingle(title)?.episodeNumber) ||
        (!!matchWatchPack && (/\b(?:batch|complete)\b/i.test(title) || (/[-~\u2013]/.test(title) && range(title))));
      if(!preference && !correction && request.episodeIds.length>1 && coveredEpisodeIds.length &&
          queryTargets.every(e=>e.type==='Episode')){
        const requested=new Set(request.episodeIds);
        const roster=detail.episodes.filter(e=>e.type==='Episode' && requested.has(e.id)).sort((a,b)=>a.number-b.number);
        if(roster.length>last && roster.length===request.episodeIds.length &&
            roster.every((e,i)=>!e.editionAlias && e.number===i+1)){
          packEnd=roster.length;
        }
        matchWatchPack=item=>releaseCoverageHint(item.title).kind==='advertised_pack' &&
          (range(item.title) || /\b(?:batch|complete)\b/i.test(item.title)) &&
          viableWatchHint(item) && (primaryPackTitle(item.title,{titles:names,season:watchSeason}) ||
            matchingNamedBatch(item.title));
        function matchingNamedBatch(title){
          const marker=namedBatchSeason(title,names);
          return marker?.season===watchSeason && !marker.conflicting;
        }
      }
      if(!correction)overflowScope=JSON.stringify([names,watchSeason,[...wanted],!!matchWatchPack,!!watchMatch,preference,packEnd]);
    }
    const prefixKeys=new Set();
    const refinedKeys = new Set();
    const rawKeys=new Set(),matchingKeys=new Set();
    let manualLimited=false;
    const listingKey=item=>interactive
      ? createHash('sha256').update(item.indexerId+':'+item.guid).digest('base64url').slice(0,22)
      : item.indexerId+':'+item.guid;
    // Same digest as candidate decisions. Never used to deduplicate or select.
    const windowKey=automaticPacks && !request.preview && recordDecision ? item=>
      createHash('sha256').update(JSON.stringify([item.indexerId,item.guid])).digest().readUIntBE(0,6) : null;
    const firstCut=new Set(),passed=new Set();
    let clipped=false;
    let successful = 0;
    let oldestQueryMs = Infinity;
    const failedQueries = [];
    let refinementFailed = false;
    function reportQuery(queryText, outcome, details) {
      if (request.preview || query) return;
      try {
        recordDecision?.({ requestId, stage: 'query', candidate: { guid: queryText },
          outcome, details });
      } catch { /* Diagnostics cannot change a search outcome. */ }
    }
    const recovering = Number.isSafeInteger(recoveryAttempt) && recoveryAttempt > 0;
    // The primary hint rotates inside a fixed selection. Each query cache
    // key still includes the exact query, episode number and result limit.
    const hint = recovering && searchTargetEpisodeIds?.includes(searchTargetEpisodeId)
      ? null : searchTargetEpisodeId;
    const watchKey=!interactive && !request.preview && (request.monitorFuture || recovering || automaticPacks) ?
      JSON.stringify([requestId,recoveryAttempt,request.episodeIds,hint,searchTargetEpisodeIds]) : null;
    const defaultMovieSearch=interactive && !request.preview && request.kind==='movie' && filters===null && !query;
    const emptyBuckets=[];
    let cooldown;
    for (const [index, query] of queries.entries()) {
      let result;
      const queryTarget = targetByQuery.get(query);
      const keyFor = limit=>JSON.stringify([anidbId,query,queryTarget?.number??null,queryTarget?season:null,limit,automaticPacks,packWindow,preference?.strict?preference:null]);
      const broad=!queryTarget && !!matchBroad;
      const keepTail=targetedWatch && (preference ? !!matchBroad : !!queryTarget || broad);
      // A preferred title query has different spare-lead criteria from
      // ordinary discovery. Never share those nominations across profiles.
      const cacheKey=keyFor(searchLimit)+(broad && preference?'|preferred':keepTail && !broad?'|watch':includeRemaining?'|remaining':'');
      const overflow=broad && overflowScope;
      const pendingKey=keepTail?cacheKey+'|'+candidateRound+(overflow||''):cacheKey;
      const matchesQuery = item => matches(item) && (!shortTitle ||
        singleLetterEpisodeNumber(item.title, shortTitle) === queryTarget?.number);
      const manualKey=interactive && filters!==null ? JSON.stringify([cacheKey,'manual',
        filters.quality,filters.audio,completedSeries&&packsOnly,shortTitle]) : null;
      // Only an uncapped provider response is independent of which single
      // episodes occupied reserved slots. Rerank it for this exact request
      // without extending the lifetime or reusing any past authorization.
      const completeKey=scope && packWindow ? JSON.stringify(['complete-season',requestId,anidbId,
        request.episodeIds,query,queryTarget?.number??null,searchLimit,packWindow.titles,packWindow.count,packWindow.season]) : null;
      let saved=queryCache.get(cacheKey);
      if(saved?.result.retainedPages>1 && saved.overflow!==overflow)saved=null;
      if(broad && saved?.result.items.length>=searchLimit && !saved.broad)saved=null;
      if(keepTail && saved?.result.retainedPages>1 && saved.round!==candidateRound)saved=null;
      if(manualKey && (!saved || saved.until<=now() || saved.result.items.length>=searchLimit))saved=queryCache.get(manualKey);
      if(completeKey && (!saved || saved.until<=now())) saved=queryCache.get(completeKey);
      // The Auto picker immediately hands a film to the same worker.
      // Share only a fresh, nonempty page smaller than the worker window.
      // Never slice a crowded ranking or extend the original expiry.
      if (!interactive && !recovering && !request.preview && request.kind==='movie' &&
          !request.monitorFuture && searchLimit===25 && (!saved || saved.until<=now())) {
        const prior=queryCache.get(keyFor(200));
        if (prior?.filmRequest===requestId && prior.anidbId===anidbId &&
            prior.result.items.length>0 && prior.result.items.length<searchLimit &&
            now()-prior.queriedMs<20_000) saved=prior;
      }
      // A watch or empty-transfer retry can revisit the same search window.
      // Share a negative only inside its normal five-minute listing lifetime.
      const cached = saved && saved.queriedMs<=now() && saved.until > now() &&
        (saved.result.items.length || (watchKey && saved.watchKey===watchKey) ||
          now()-saved.queriedMs<20_000);
      let queriedMs, joined=false;
      try {
        if (cached) {
          result = saved.result;
          queriedMs = saved.queriedMs;
        }
        else if(cooldown?.retryAtMs>now())result={...cooldown,deferred:true};
        else {
          // Share only simultaneous ordinary provider lookups. Each caller
          // still filters, ranks, verifies and records its own evidence.
          const share = !interactive && !request.preview && !recovering;
          const other = share && group.pending.get(pendingKey);
          if (other) {
            joined=true;
            ({result,queriedMs}=await other);
          } else {
            const read = (async () => {
              if (index > 0) await pause(1_000);
              if (active.get(anidbId)!==group) return {};
              return { queriedMs:now(), result:await searchReleases({ query, ...(includeRemaining?{includeRemaining}:{}), ...(windowKey?{windowKey}:{}),
                ...(keepTail?{includeRemaining:true,remainingRound:candidateRound}:{}),
                ...(overflow?{mayMention,watchOverflow:(item,{mirror=false}={})=>mirror ? !!watchMatch?.(item) : matchBroad(item)||matchWatchPack?.(item)}:{}),
                ...(broad?{watchMatch:watchMatch??matchBroad}:{}),
                ...(manualKey?{manualWindow:{key:listingKey,matches:matchesQuery}}:{}),
                ...(automaticPacks?{preferSeasonPack:true,packWindow}:{}),
                ...(preference?.strict?{subscription:preference}:{}),
                ...(interactive || extendedWindow ? { limit: searchLimit } : {}),
                ...(queryTarget && season ? {targetSeason:season} : {}),
                targetEpisodeNumber: queryTarget?.number ?? null }) };
            })();
            if (share) group.pending.set(pendingKey,read);
            try { ({result,queriedMs}=await read); }
            finally { if (share) group.pending.delete(pendingKey); }
          }
        }
      }
      catch {
        if (active.get(anidbId)!==group) return held('release_search_incomplete');
        if (query === refinement) refinementFailed = true;
        else failedQueries.push(query);
        reportQuery(query, 'provider_unavailable', [searchLimit,0,0,0,3,...(joined?[1]:[])]);
        continue;
      }
      if (active.get(anidbId)!==group) return held('release_search_incomplete');
      const autoPage=!recoveryNumbers && !preference?.strict &&
        (interactive ? delegateSeason && filters===null : recheckAuto);
      const page=autoPage && result?.autoItems ? result.autoItems : result?.items;
      const extra=includeRemaining || keepTail ? result?.remainingItems??[] : [];
      const all=Array.isArray(page) && page.length===result?.items?.length && Array.isArray(extra) && extra.length<=200-searchLimit &&
        (!extra.length || result.items.length===searchLimit) ? page.concat(extra) : null;
      if (result?.state !== 'candidates' || !all ||
          result.items.length > (interactive?200:50) || all.some((item) =>
            typeof item?.guid !== 'string' || !item.guid ||
            typeof item.title !== 'string' || !item.title || item.evidence !== 'unverified')) {
        if (query === refinement) refinementFailed = true;
        else failedQueries.push(query);
        if(result?.retryAtMs>now())cooldown=result;
        // Keep cache-hit slot zero. Failure kind 1 HTTP, 2 timeout, 3 other,
        // 4 deferred locally, 5 transport. An optional sixth field marks
        // another request's in-flight read. Keep its original failure kind.
        reportQuery(query, 'provider_unavailable', [searchLimit,result?.status??0,0,
          result?.retryAfterMs??0,result?.deferred?4:result?.status?1:result?.timeout?2:result?.transportFailure?5:3,
          ...(joined?[1]:[])]);
        continue;
      }
      // Preserve the original subscription prefix. A saved profile may only
      // continue to matching singles after that prefix, including when the
      // episode query and the title query both return the same listing.
      const later=broad || !!preference && keepTail;
      const rows=later?page:all;
      if(later)for(const item of extra)broadRows.push({...item,sourceQuery:query,targetedEpisode:true,
        ...(queryTarget?{targetEpisodeId:queryTarget.id}:{})});
      if(overflow && result.omitted)for(const veto of result.omitted)broadRows.push(veto);
      reportQuery(query, 'candidates', [searchLimit, all.length, Number(Boolean(cached)), Number(joined),
        ...(keepTail && result.retainedPages>1?[result.retainedPages]:[])]);
      if(!later && keepTail && extra.length)watchTail=true;
      if(keepTail && Number.isSafeInteger(result.retainedPages) && result.retainedPages>1){
        watchTruncated=true;
        if(later && candidateRound%result.retainedPages)
          for(const row of extra)laterBroad.add(listingKey(row));
        // A broad page of unrelated hits alone cannot justify a short retry.
        // The durable round still advances on the ordinary watch schedule.
        if(!later || (overflow && result.pendingWatchTail===true) ||
          extra.some((item,i)=>i<extra.length-(result.omitted?.length??0) && item.proxyUrl && matchBroad(item)))
          retainedPages=Math.max(retainedPages,result.retainedPages);
      }
      successful++;
      if(windowKey){
        if(result.cut?.truncated || (!Array.isArray(result.cut?.keys) && result.items.length>=searchLimit))clipped=true;
        for(const key of Array.isArray(result.cut?.keys)?result.cut.keys:[])firstCut.add(key);
        for(const item of rows)passed.add(windowKey(item));
      }
      oldestQueryMs = Math.min(oldestQueryMs, queriedMs);
      if(manualKey && result.manualCut){
        manualLimited ||= result.manualCut.limited;
        for(const key of result.manualCut.rejected)rawKeys.add(key);
        for(const key of result.manualCut.matching){rawKeys.add(key);matchingKeys.add(key);}
      }
      if(includeRemaining)for(const item of result.items.filter(matchesQuery))prefixKeys.add(item.indexerId+':'+item.guid);
      if (query === refinement) for (const item of result.items.filter(matchesQuery)) {
        refinedKeys.add(`${item.indexerId}:${item.guid}`);
      }
      for(const item of rows){const key=listingKey(item);rawKeys.add(key);if(matchesQuery(item))matchingKeys.add(key);}
      if(!queryTarget && watchMatch && !watchLeads.length && rows.length===searchLimit &&
          Array.isArray(result.watchLeads)){
        for(const lead of result.watchLeads.slice(0,3)){
          if(lead?.proxyUrl && lead.evidence==='unverified' && watchMatch(lead))
            watchLeads.push({...lead,sourceQuery:query,targetedEpisode:true});
        }
      }
      const reusable=completeKey && result.underLimit===true && result.items.length>0 && result.items.length<searchLimit;
      if(!cached && !joined)queryCache.set(manualKey && (result.manualCut || result.items.length>=searchLimit) ? manualKey : reusable?completeKey:cacheKey,{result,anidbId:request.anidbId,queriedMs,
        round:candidateRound,broad,overflow,filmRequest:defaultMovieSearch ? requestId : null,
        until:now()+(result.items.length?300_000:20_000)});
      if(!result.items.length && watchKey && !joined)emptyBuckets.push(queryCache.get(cacheKey));
      while (queryCache.size > 64) queryCache.delete(queryCache.keys().next().value);
      // Preserve which bucket answered the exact missing-episode query. This
      // is ordering evidence only; stopped metainfo and identity checks still
      // decide whether a candidate can be submitted.
      buckets.push(rows.filter(matchesQuery).map((item) => ({ ...item,
        ...(interactive&&filters!==null?{selectionPolicy:{allowUhd:true,allowEnglishDub:filters.audio==='english'}}:{}),
        ...(!interactive || extras.includes(query) ? { sourceQuery: query } : {}),
        ...(queryTargets.some((episode) => hasTargetEpisodeHint(item,episode.number,season)) ?
          { targetedEpisode: true } : {}),
        ...(queryTarget ? {
          ...(shortTitle ? { targetedEpisode: true } : !hasTargetEpisodeHint(item,queryTarget.number,season) ?
            { targetedEpisode: false } : {}),
          targetEpisodeId: queryTarget.id } : {}) })));
    }
    function reportSearch(outcome, itemCount) {
      if (request.preview) return;
      try {
        const details=[queries.length, successful, rawKeys.size, matchingKeys.size, itemCount];
        if (!interactive && request.monitorFuture && recordDecision && itemCount) {
          // Diagnostic hints only. Never treat a label as proof of episode identity.
          const ids=new Set(searchTargetEpisodeIds ?? (target ? [target.id] : []));
          const pool=[...bestByCandidate.values()];
          details.push(candidateRound);
          for(const episode of detail.episodes.filter(e=>ids.has(e.id)&&e.type==='Episode').slice(0,10)){
            const matches=item=>hasTargetEpisodeHint(item,episode.number,season);
            details.push(episode.id,episode.number,pool.filter(matches).length,items.filter(matches).length);
          }
        }
        recordDecision?.({ requestId, stage: 'search', outcome, details });
      } catch { /* Diagnostics cannot change a search outcome. */ }
    }
    if (successful === 0) {
      reportSearch('release_search_unavailable', 0);
      const at=now();
      if(cooldown?.retryAtMs>at+300_000)return {...held('release_search_unavailable'),
        retryAtMs:Math.min(at+MAX_LISTING_RETRY_MS,cooldown.retryAtMs)};
      return held('release_search_unavailable');
    }
    // A wholly empty search can release unsent reservations. Keep its
    // short lifetime. Only extend empty aliases in a populated, complete
    // watch or season sweep, without sliding expiry on each continuation.
    if(matchingKeys.size && watchKey && successful===queries.length){
      for(const entry of emptyBuckets){
        entry.watchKey=watchKey;
        entry.until=entry.queriedMs+300_000;
      }
    }
    // A disagreement still removes the shared hash hint. Retain at most
    // two distinct v1 claims for this exact indexer/GUID as vetoes only.
    // Neither can nominate a mirror, establish ownership or raise its rank.
    function foldHash(prior,row,best){
      if(prior.infoHash===row.infoHash && !prior.v1Checks)return best;
      const checks=new Set(prior.v1Checks);
      for(const hash of [prior.infoHash,row.infoHash]){
        if(typeof hash==='string' && /^[a-f0-9]{40}$/i.test(hash))checks.add(hash.toLowerCase());
      }
      return {...best,infoHash:undefined,...(checks.size?{v1Checks:[...checks].slice(0,2).sort()}:{})};
    }
    // Aggregate before applying the cap: a later bucket can correct evidence
    // even when its copy would fall outside the first 50 visible releases.
    const bestByCandidate = new Map();
    const evidenceRank = (item) => item.targetedEpisode === true
      ? item.targetEpisodeId !== undefined ? 3 : 2
      : item.targetedEpisode === false ? 0 : 1;
    for (const bucket of buckets) for (const item of bucket) {
      const key = `${item.indexerId}:${item.guid}`;
      const prior = bestByCandidate.get(key);
      const preferred=!prior || evidenceRank(item)>evidenceRank(prior)?item:prior;
      const best=prior ? foldHash(prior,item,preferred) : preferred;
      // Alias order is relevance evidence only. Conflicting swarm estimates
      // must never let a higher count mask a below-floor observation.
      if(prior && prior.seeders!==item.seeders){
        const seeders=[prior.seeders,item.seeders].every(Number.isSafeInteger)
          ? Math.min(prior.seeders,item.seeders):null;
        bestByCandidate.set(key,{...best,seeders});
      }else bestByCandidate.set(key,best);
    }
    // The broad page and spare nomination keep their original slots. Beyond
    // that page, keep matching singles ahead of batch nominations.
    // Conflicting supply must still constrain a
    // copy already observed through a more specific query.
    const broadCandidates=new Map(),packKeys=new Set();
    // Keep at most one additional nomination per advertised hash. An
    // ordinary hit still owns its slot. A conflicting title or size cannot
    // supply an alternate, even through a later broad alias.
    const advertised=new Map(),watchMirrors=new Map();
    if(broadRows.length)for(const bucket of buckets)for(const row of bucket){
      if(!row.infoHash)continue;
      // Zero or missing supply cannot permit inspection. Another indexer can
      // still qualify its own copy with fresh supply and the same metadata.
      const empty=(row.seeders===0 || row.seeders==null) && row.proxyUrl && !advertised.has(row.infoHash);
      advertised.set(row.infoHash,empty?{row,emptyPrefix:true}:null);
    }
    for(const row of broadRows){
      if(!row.infoHash)continue;
      const group=advertised.get(row.infoHash);
      if(group===null)continue;
      if(!group)advertised.set(row.infoHash,{row});
      else if(group.row.title!==row.title || group.row.size!==row.size ||
        group.emptyPrefix && group.row.indexerId===row.indexerId)advertised.set(row.infoHash,null);
      else if(listingKey(group.row)!==listingKey(row))group.shared=true;
    }
    for(const row of broadRows){
      const key=listingKey(row);
      const prior=bestByCandidate.get(key);
      if(prior){
        const folded=foldHash(prior,row,prior);
        bestByCandidate.set(key,folded);
        if(prior.seeders!==row.seeders)folded.seeders=[prior.seeders,row.seeders].every(Number.isSafeInteger)
          ?Math.min(prior.seeders,row.seeders):null;
        continue;
      }
      const held=broadCandidates.get(key);
      const single=row.proxyUrl && matchBroad(row);
      const pack=row.proxyUrl && !single && matchWatchPack?.(row);
      if(held===null || held && (held.title!==row.title || held.size!==row.size ||
         held.infoHash!==row.infoHash || held.sourceQuery===row.sourceQuery) ||
         !row.proxyUrl || row.infoHash && advertised.get(row.infoHash)===null || !single && !pack){
        broadCandidates.set(key,null);
      }else if(!held || held.seeders>row.seeders){
        if(pack){
          delete row.targetedEpisode;
          packKeys.add(key);
        }
        broadCandidates.set(key,row);
      }
    }
    for(const [key,row] of broadCandidates){
      const group=row?.infoHash && advertised.get(row.infoHash);
      if(!group?.shared)continue;
      if(group.leader && compareReleases(group.leader,row)<=0){
        broadCandidates.set(key,null);
        continue;
      }
      if(group.leader){
        broadCandidates.set(listingKey(group.leader),null);
        watchMirrors.delete(listingKey(group.leader));
      }
      group.leader=row;
      watchMirrors.set(key,row.infoHash);
    }
    // A numbered title can be returned by both a regular-target query and
    // an untargeted title query (including Specials with the same number).
    // Keep that independent broad hit; the stopped files decide their type.
    for (const bucket of buckets) for (const item of bucket) {
      if (item.targetEpisodeId !== undefined || !item.sourceQuery) continue;
      const key = item.indexerId + ':' + item.guid;
      const best = bestByCandidate.get(key);
      if (best?.targetEpisodeId !== undefined && best.broadSourceQuery === undefined) {
        bestByCandidate.set(key, { ...best, broadSourceQuery: item.sourceQuery });
      }
    }
    let items = [];
    const seenCandidates = new Set();
    // Each source gets a chance before the 50-item cap. An older exact
    // episode hit must not displace every same-title alias result.
    // Retain the same window throughout a scan. Rotate only on an exhausted
    // automatic watch, using the existing bounded in-memory query results.
    const rotate=!interactive && request.monitorFuture && !request.linkedExtraWork &&
      Number.isSafeInteger(candidateRound) && candidateRound>=0 && bestByCandidate.size>50;
    const combinedLimit=interactive?200:rotate?bestByCandidate.size:50;
    for (let position = 0; position < combinedLimit && items.length < combinedLimit; position++) {
      let any = false;
      for (const bucket of buckets) {
        const item = bucket[position];
        if (!item) continue;
        any = true;
        const key = `${item.indexerId}:${item.guid}`;
        if (seenCandidates.has(key)) continue;
        seenCandidates.add(key);
        items.push(bestByCandidate.get(key));
        if (items.length === combinedLimit) break;
      }
      if (!any) break;
    }
    let remainingWindow,preferredPrefix,drainedWatchWindow;
    if(completed) {
      const identityTitles=trustedIdentityTitles(detail.title,aliases);
      // Retrieval relevance only. A group sharing the show's name must not
      // evict real title hits; every survivor still needs exact file checks.
      const ranked=[...bestByCandidate.values()].map(item=>{
        const suffix=/-([A-Za-z][A-Za-z0-9._]{1,59})(?=\s*(?:\(|$))/.exec(item.title);
        // Only remove a suffix that could itself supply the title match.
        // A hyphenated anime title is not automatically a release group.
        const hintTitle=suffix&&matchesTrustedReleaseTitle(suffix[1],...identityTitles)
          ?item.title.slice(0,suffix.index)+item.title.slice(suffix.index+suffix[0].length)
          :item.title;
        const titleHintMatch=matchesTrustedReleaseTitle(hintTitle,...identityTitles);
        return {...item,titleHintMatch,
          ...(packWindow && titleHintMatch && primaryPackTitle(hintTitle,packWindow)?{primaryTitleHint:true}:{}),
          ...(packWindow && titleHintMatch && advertisedSeasonRange(item.title,count,packWindow.season)?{fullRangeHint:true}:{})};
      })
        .sort((a,b)=>Number(matchesSubscription(b,preference))-Number(matchesSubscription(a,preference))||Number(b.titleHintMatch)-Number(a.titleHintMatch)||
          compareReleases(a,b,{preferSeasonPack:true}) ||
          (scope && (includeRemaining?prefixKeys.size:bestByCandidate.size)>combinedLimit ? a.indexerId-b.indexerId ||
            (a.guid<b.guid?-1:a.guid>b.guid?1:0) : 0));
      // Extra rows must not displace a fair first-window result. Still fold
      // conflicting seed counts and hashes across every copy above.
      const ordered=includeRemaining?ranked.filter(item=>prefixKeys.has(item.indexerId+':'+item.guid)):ranked;
      items = ordered.slice(0, combinedLimit);
      if (packWindow && !preference?.strict && ordered.length > combinedLimit && !refinedKeys.size) {
        retainPrimaryPack(items, ordered);
      }
      if(!preference?.strict && !refinedKeys.size && !rotate && ordered.length>50){
        const window=packWindow??{titles:identityTitles,count:detail.episodes.filter(e=>e.type==='Episode').length};
        const first=items.slice(0,50);
        retainContinuation(first,ordered,window);
        const retained=new Set(first);
        items=[...first,...ordered.filter(item=>!retained.has(item))].slice(0,combinedLimit);
      }
      if (refinedKeys.size) {
        const added = ordered.slice(combinedLimit).filter(item => item.titleHintMatch && assessRelease(item).eligible &&
          refinedKeys.has(`${item.indexerId}:${item.guid}`)).slice(0, 2);
        if (added.length) items = [...items.slice(0, combinedLimit - added.length), ...added];
      }
      if (scope && ordered.length>combinedLimit)
        retainResidualSingles(items,ordered,packWindow,item=>item.titleHintMatch,undefined,continuationTitle);
      // Resume by identity, not by the current rank. A seed-count change
      // can move a previously unseen listing into the old first window.
      // Only current provider answers can supply a candidate or its URL.
      if(scopeKey && !interactive && request.episodeIds.length>1){
        const key=item=>createHash('sha256').update(JSON.stringify([
          item.indexerId,item.guid,item.title,item.size,item.infoHash])).digest('hex');
        let remaining=[],resumed=false;
        if(continuing){
          const current=new Map(ranked.map(item=>[key(item),item]));
          const available=candidateWindow.slice(1).filter(id=>current.has(id));
          if(available.length){
            resumed=true;
            items=available.slice(0,combinedLimit).map(id=>current.get(id));
            remaining=available.slice(combinedLimit);
          }
        }
        // Only a current correction can use the overflow of this same
        // answer to put its one permitted hash inside the first window.
        // Work from folded evidence and leave any displaced row in the tail.
        if(correctionHash && !resumed){
          // A false advertisement must not hide a second genuine mirror.
          // Keep mirrors together across turns in this bounded window.
          const matches=[];
          for(const item of ranked){
            if(String(item.infoHash).toLowerCase()===correctionHash && assessRelease(item).eligible)
              matches.push(item);
            if(matches.length===combinedLimit)break;
          }
          if(matches.length)items=[...matches,...items.filter(item=>!matches.includes(item))].slice(0,combinedLimit);
        }
        // A completely replaced pool starts a fresh sweep. A vanished
        // continuation is not evidence that the current search was empty.
        if(!resumed && ranked.length>items.length){
          const first=new Set(items);
          remaining=ranked.filter(item=>!first.has(item)).map(key);
        }
        if(remaining.length>800)clipped=true;
        if(remaining.length)remainingWindow=[scopeKey,...remaining.slice(0,800)];
      }
    }
    // An explicit regular single can turn up under another query in this
    // same complete sweep. Keep the source and exact-query mismatch intact.
    if(matchBroad && !preference && queryTargets.length>1 && !failedQueries.length &&
        coveredEpisodeIds.length && !refinementFailed && retainedPages===1 && !watchTruncated){
      for(const item of bestByCandidate.values()){
        if(!item.targetEpisodeId || item.targetedEpisode!==false || item.broadSourceQuery || !item.proxyUrl ||
            !hasSingleEpisodeHint(item) || !viableWatchHint(item))continue;
        const hint=advertisedSingle(item.title);
        if(!hint?.season || hint.ambiguous)continue;
        const hits=queryTargets.filter(e=>hint.episodeNumber===e.number && hasTargetEpisodeHint(item,e.number,season));
        if(hits.length===1 && hits[0].id!==item.targetEpisodeId)item.siblingEpisodeId=hits[0].id;
      }
    }
    let pages = 1;
    if (rotate) {
      // Reserve a few slots for the best relevant results across the entire
      // in-memory pool. Rotate the remainder, including ambiguous spellings,
      // so repeatedly rejected hits cannot starve the rest of the catalogue.
      const priority = [];
      if (queryTargets.length) {
        const rank = item => {
          if (!assessRelease(item).eligible) return 0;
          const coord = /\bS(\d{1,2})E(\d{1,4})\b/i.exec(item.title);
          if (season && coord && Number(coord[1]) !== season) return 0;
          if (completed && seasonPolicy && item.titleHintMatch && !hasSingleEpisodeHint(item)) return 3;
          if (!item.targetedEpisode) return 0;
          return season && coord ? 2 : 1;
        };
        const relevant = items.map(item=>({item,score:rank(item)})).filter(x=>x.score);
        relevant.sort((a,b)=>b.score-a.score || compareReleases(a.item,b.item,{preferSeasonPack:completed}) || a.item.indexerId-b.item.indexerId || (a.item.guid<b.item.guid?-1:a.item.guid>b.item.guid?1:0));
        priority.push(...relevant.slice(0,4).map(x=>x.item));
      }
      // Query order changes when a different missing episode leads the next
      // pass. Page by stable provider identity instead of bucket position.
      const rest = items.filter(item=>!priority.includes(item))
        .sort((a,b)=>a.indexerId-b.indexerId || (a.guid<b.guid ? -1 : a.guid>b.guid ? 1 : 0));
      if(!completed && !preference?.strict && queryTargets.length>1 && !recovering){
        // Keep the strongest per-episode hint in the first window. Partition
        // before paging so no skipped spelling or pack vanishes on rotation.
        const titles=trustedIdentityTitles(detail.title,aliases);
        const representatives=new Map();
        for(const item of rest){
          if(!assessRelease(item).eligible || !hasSingleEpisodeHint(item) ||
            !matchesTrustedReleaseTitle(item.title,...titles))continue;
          const coord=/\bS(\d{1,2})E\d+/i.exec(item.title);
          if(season && coord && Number(coord[1])!==season)continue;
          const hits=queryTargets.filter(e=>hasTargetEpisodeHint(item,e.number,season));
          if(hits.length!==1)continue;
          if(priority.some(leading=>hasTargetEpisodeHint(leading,hits[0].number,season)))continue;
          const id=hits[0].id, prior=representatives.get(id);
          if(!prior || compareReleases(item,prior)<0)representatives.set(id,item);
        }
        const keep=new Set(representatives.values());
        rest.sort((a,b)=>Number(keep.has(b))-Number(keep.has(a)));
      }
      const width = 50-priority.length;
      pages = Math.ceil(rest.length/width);
      const start = (candidateRound % pages)*width;
      items = [...priority,...rest.slice(start,start+width)];
    }
    // Fill a spare slot only after rotation. Never displace an existing
    // candidate or open another page, even on a cached broad response.
    if(watchLeads.length && !failedQueries.length && items.length<50){
      // Only a current, exact negative predating this response can move
      // the spare nomination. Never remove a regular result or reuse a grant.
      const refuted=candidate=>{
        const prior=readCandidateCheck?.({request,candidate,beforeMs:oldestQueryMs});
        return prior?.state==='held' && prior.reason==='shoko_preview_wrong_identity';
      };
      const rivals=buckets.flat().filter(item=>item.targetedEpisode && viableWatchHint(item));
      if(!rivals.length || (rivals.length===1 && watchMatch(rivals[0]))){
        const distinct=item=>!rawKeys.has(listingKey(item)) && broadCandidates.get(listingKey(item))!==null &&
          !buckets.some(rows=>rows.some(other=>other.infoHash && other.infoHash===item.infoHash));
        const first=watchLeads[0];
        // A fallback already waiting its turn belongs to this sweep only.
        // Rebuild it from this response even if the original negative has
        // expired. Neither a rejection nor a preview is extended by this ID.
        const cursorId=item=>createHash('sha256').update(JSON.stringify([
          'watch-alternate-v1',requestId,anidbId,request.title,detail.title,
          request.episodeIds,queryTargets[0].id,queryTargets[0].number,candidateRound,
          item.indexerId,item.guid,item.sourceQuery,item.title,item.size,item.infoHash
        ])).digest('hex');
        const pending=pendingWatch && watchLeads.find(item=>distinct(item) && cursorId(item)===pendingWatch);
        let lead=pending;
        if(!lead && distinct(first) && (!rivals.length || refuted(rivals[0]))){
          if(!rivals.length)lead=first;
          if(rivals.length || watchLeads.length>1)
            lead=watchLeads.find(item=>distinct(item) && !refuted(item)) ?? lead;
        }
        if(lead){
          if(pending || rivals.length || lead!==first){
            watchAlternate=lead;
            watchAlternateKey=cursorId(lead);
          }
          const key=listingKey(lead);
          bestByCandidate.set(key,lead);
          items.push(lead);
          rawKeys.add(key);
          matchingKeys.add(key);
        }
        // A second unverified hint can use a spare slot only after the
        // leading offer proves to be a completed, already covered single.
        if(!watchAlternate && items.length<50 && !pendingWatch){
          const primary=rivals.length?bestByCandidate.get(listingKey(rivals[0])):lead;
          const follower=rivals.length?first:watchLeads[1];
          if(primary && items.includes(primary) && watchMatch(primary) &&
             follower && distinct(follower) && !refuted(follower))
            watchPair={primary,follower,key:cursorId(follower)};
        }
      }
    }
    const watchSearch = !interactive && !recoveryAttempt && request.monitorFuture && !request.linkedExtraWork &&
      coveredEpisodeIds.length && targets.length === queryTargets.length && queryTargets.length;
    const focusedWatch = watchSearch && Math.floor(candidateRound/pages)%8 !== 7;
    // Web series may reuse an exact inspected single only. Keep every Web
    // caption in the normal rotation, including apparent earlier episodes.
    let regularWebWatch = false;
    if (watchSearch && detail.format==='Web' && request.kind==='series' && request.episodeIds.length>1) {
      const regular = new Set(detail.episodes.filter(e=>e.type==='Episode' && !e.editionAlias &&
        Number.isSafeInteger(e.number) && e.number>0).map(e=>e.id));
      regularWebWatch = request.episodeIds.every(id=>regular.has(id));
    }
    const tvWatch = watchSearch && ['TV','TV Series'].includes(detail.format);
    let defer;
    if (focusedWatch && tvWatch) {
      const first = Math.min(...queryTargets.map(e=>e.number));
      const verified = new Set(coveredEpisodeIds);
      const covered = new Set(detail.episodes.filter(e=>e.type==='Episode' && e.number<first &&
        verified.has(e.id)).map(e=>e.number));
      const names = trustedIdentityTitles(detail.title, aliases);
      defer=item=>coveredWatchSingle(item, covered, season, names);
    }
    let skippedWindows=0, freshWindowMs, exactFinal=false;
    const watchWindow=targetedWatch && (watchTail || broadCandidates.size || candidateWindow);
    const key=watchWindow && createHash('sha256').update(JSON.stringify(['airing-v1',requestId,
      stamp(request,detail,aliases),request.episodeIds,coveredEpisodeIds,
      queryTargets.map(e=>e.id),queries,season,candidateRound,...(preference?[preference]:[])])).digest('hex');
    // Segmented sweeps use [scope, ...completed, separator, ...pending].
    // The scope records whether a displaced segment has already been
    // appended. Only opaque digests survive. Every use requires live rows.
    const segmentKey=watchWindow && createHash('sha256').update('segment:'+key).digest('hex');
    const filledKey=watchWindow && createHash('sha256').update('filled:'+key).digest('hex');
    // The deferred portion contains only exact pair identities. Never replay
    // the ordinary prefix when a queued second source disappears.
    const mirrorScope=watchMatch && watchWindow && createHash('sha256').update('mirrors:'+key).digest('hex');
    const boundary=mirrorScope && candidateWindow ? candidateWindow.indexOf(mirrorScope,1) : -1;
    const queued=boundary>0 ? candidateWindow.slice(boundary+1) : [];
    if(boundary>0)candidateWindow=candidateWindow.slice(0,boundary);
    const filled=watchWindow && candidateWindow?.[0]===filledKey;
    const split=watchWindow && (filled || candidateWindow?.[0]===segmentKey) ? candidateWindow.indexOf(key,1) : -1;
    const done=split>0 ? new Set(candidateWindow.slice(1,split)) : new Set();
    const identity=item=>createHash('sha256').update(JSON.stringify([item.indexerId,item.guid,
      item.title,item.size,item.infoHash])).digest('hex');
    // An unread pair does not share evidence. Keep each side bound to its
    // own source, listing and query through a partial inspection page.
    const slot=(item,primary=false)=>createHash('sha256').update(JSON.stringify(
      ['watch-probe',key,primary,identity(item),item.sourceQuery])).digest('hex');
    let recovered;
    const disputedKey=(first,second,query)=>createHash('sha256').update(JSON.stringify([
      'watch-conflict',key,first,second,query])).digest('hex');
    if(split>0 && failedQueries.length){
      // A partial answer must not replay the completed prefix or spend
      // the continuation. Preserve the ordinary incomplete-search retry.
      items=items.filter(item=>!done.has(identity(item)));
    }
    if(watchWindow && !failedQueries.length){
      for(const [id,item] of broadCandidates){
        if(!item || bestByCandidate.has(id))continue;
        bestByCandidate.set(id,item);
        rawKeys.add(id);
        matchingKeys.add(id);
      }
      const current=new Map(),fresh=new Map(),packs=new Map();
      // On a new broad segment, visit the newly exposed exact leads before
      // replaying the unchanged tail of a shorter, overlapping target query.
      // Preserve the first window and any already saved continuation.
      for(const [listing,item] of bestByCandidate){
        if(preference && broadCandidates.get(listing)!==item)continue;
        const id=identity(item);
        if(packKeys.has(listing))packs.set(id,item);
        else if(laterBroad.has(listing) && broadCandidates.get(listing)===item)fresh.set(id,item);
        else current.set(id,item);
      }
      const pool=fresh.size?new Map([...fresh,...current]):current;
      for(const [id,item] of packs)if(!pool.has(id))pool.set(id,item);
      const saved=split>0 ? candidateWindow.slice(split+1) :
        candidateWindow?.[0]===key ? candidateWindow.slice(1) : [];
      const pending=saved.filter(id=>pool.has(id));
      // If a disputed primary leaves this page, its previously hidden peer
      // may now qualify in the ordinary pool. Fill only the vacated slot.
      if(watchMatch && watchProgress?.size && !preference && !request.watchClosed &&
          !refinementFailed && !watchTruncated && boundary<0 && split<0 &&
          retainedPages===1 && !fresh.size && successful===queries.length &&
          pool.size<=450 && saved.length===pending.length+1 && saved.length<=450){
        const hole=saved.slice(0,50).findIndex(id=>!pool.has(id));
        if(hole>=0){
          const previous=new Set(saved);
          for(const [id,item] of pool){
            if(previous.has(id) || !item.infoHash || !item.proxyUrl || item.v1Checks ||
                item.targetEpisodeId!==undefined || !item.sourceQuery)continue;
            const token=disputedKey(saved[hole],id,item.sourceQuery);
            const current=createHash('sha256').update('refill:'+token).digest('hex');
            if((watchProgress.has(token)||watchProgress.has(current)) && watchMatch(item)){
              pending.splice(hole,0,id);
              recovered={item,current};
              watchMirrors.set(listingKey(item),item.infoHash);
              break;
            }
          }
        }
      }
      if((watchMatch || (matchBroad && queryTargets.length>1 && coveredEpisodeIds.length)) &&
          !preference && !request.watchClosed && !refinementFailed && !watchTruncated &&
          (boundary<0 || queued.length===1) && split<0 && candidateWindow?.[0]===key && retainedPages===1 && !fresh.size &&
          pending.length>=49 && pending.length===saved.length && pending.length<=450 &&
          new Set(pending).size===pending.length && successful===queries.length){
        if(pending.length>50)freshWindowMs=oldestQueryMs;
        else if(boundary<0)exactFinal=true;
      }
      // If the second listing is now ordinary, only its saved inspection
      // position can survive. The current descriptor must still qualify.
      if(!recovered && watchMatch && watchProgress?.size && !preference && !request.watchClosed &&
          !refinementFailed && !watchTruncated && boundary<0 && split<0 &&
          retainedPages===1 && !fresh.size && successful===queries.length && pool.size<=450 &&
          saved.length===pending.length && saved.length>0 && saved.length<=48){
        const previous=new Set(saved);
        for(const [id,item] of pool){
          if(previous.has(id) || !item.infoHash || !item.proxyUrl || item.v1Checks ||
              item.targetEpisodeId!==undefined || !item.sourceQuery)continue;
          const current=slot(item);
          if(watchProgress.has(current) && watchMatch(item)){
            pending.push(id);
            recovered={item,current,probe:queryTargets[0].id};
            watchMirrors.set(listingKey(item),item.infoHash);
            break;
          }
        }
      }
      let extended=filled;
      if(split>0 && !filled){
        // Earlier withdrawals can expose an offer from the next segment.
        // Fill only vacancies, once, after the original pending identities.
        const known=new Set(candidateWindow);
        const vacancies=candidateWindow.slice(1).filter(id=>id!==key && !pool.has(id)).length;
        const additions=[...pool.keys()].filter(id=>!known.has(id)).slice(0,Math.min(50,vacancies));
        extended=additions.length>0;
        pending.push(...additions);
      }
      if(defer && idleWindow && watchMatch && !preference && !pendingWatch && !request.watchClosed &&
          !refinementFailed && !watchTruncated && boundary<0 && split<0 &&
          candidateWindow?.[0]===key && retainedPages===1 && !fresh.size &&
          pending.length>50 && pending.length===saved.length && pending.length<=450 &&
          new Set(pending).size===pending.length){
        // A fully deferred page never gets an inspection. Only eliminate
        // empty intermediate pages in front of a single viable final lead.
        const left=(pending.length-1)%50+1;
        const tail=pending.slice(-left).filter(id=>!defer(pool.get(id)));
        if(tail.length===1 && watchMatch(pool.get(tail[0])) &&
           pending.slice(0,-left).every(id=>defer(pool.get(id))) && idleWindow()){
          skippedWindows=(pending.length-left)/50;
          pending.splice(0,pending.length-left);
        }
      }
      let width=50;
      const initial=saved.length===800 ? new Set(items) : null;
      const resuming=pending.length || split>0 || boundary>0;
      if(resuming){
        drainedWatchWindow=!pending.length;
        // Retain this response's ordinary candidates only for an expired
        // fallback recheck. Never merge the two inspection budgets.
        if(preference && !preference.strict)preferredPrefix=items;
        if(fresh.has(pending[0]))width=Math.min(width,fresh.size);
        items=pending.slice(0,width).map(id=>pool.get(id));
        watchAlternate=watchAlternateKey=watchPair=undefined;
      }
      // Listings from a different missing episode's search are a last resort.
      // Keep aligned work ahead of them across the saved windows too.
      if(!resuming && !fresh.size && pool.size<=800 && retainedPages===1 &&
          [...pool.values()].some(item=>item.siblingEpisodeId)){
        const siblings=[...pool].filter(([,item])=>item.siblingEpisodeId);
        for(const [id,item] of siblings){pool.delete(id);pool.set(id,item);}
        const ordinary=items.filter(item=>!item.siblingEpisodeId);
        if(ordinary.length && ordinary.length<items.length && pool.size>items.length)items=ordinary;
      }
      const first=new Set(items);
      const remaining=resuming ? pending.slice(width) : [...pool.keys()].filter(id=>!first.has(pool.get(id)));
      // Refill only slots vacated by a complete saved page. The first
      // 800 identities keep their order. While 800 or more remain,
      // reserve one vacated slot for a membership digest so the
      // next refill cannot cycle through a rearranged prefix.
      if(saved.length===800 && pending.length>=799 && width===50 &&
          boundary<0 && split<0 && retainedPages===1 && !watchTruncated &&
          !refinementFailed && !fresh.size && successful===queries.length &&
          !preference && !request.watchClosed && pool.size>800){
        const tail=[...pool.keys()].filter(id=>!initial.has(pool.get(id)));
        // A seed change can reorder current results. Keep the saved
        // order, and verify membership on each side of the cursor.
        const queued=new Set(pending);
        const start=pending.length===800 ? 0 : tail.findIndex(id=>queued.has(id));
        const stamp=(used,left)=>createHash('sha256').update(JSON.stringify(
          ['tail',key,used.slice().sort(),left.slice().sort()])).digest('hex');
        const used=tail.slice(0,start),left=tail.slice(start);
        if(start>=0 && start%50===0 && queued.size===pending.length &&
            (pending.length===800 || saved[0]===stamp(used,left)) &&
            pending.every(id=>!initial.has(pool.get(id)))){
          const unseen=left.filter(id=>!queued.has(id));
          const more=remaining.length+unseen.length>=800;
          if(more)remaining.unshift(stamp([...used,...pending.slice(0,width)],[...remaining,...unseen]));
          remaining.push(...unseen.slice(0,800-remaining.length));
          if(more)watchTruncated=true;
        }
      }
      if(remaining.length>800)watchTruncated=true;
      if(remaining.length){
        remainingWindow=[key,...remaining.slice(0,800)];
        if(split>0 || (!saved.length && retainedPages>1 && (candidateRound+1)%retainedPages)){
          for(const [id,item] of pool)if(first.has(item))done.add(id);
          if(done.size+remainingWindow.length<=800)
            remainingWindow=[extended?filledKey:segmentKey,...done,...remainingWindow];
        }
      }
    }
    // Only an independently returned, unambiguous second source can
    // follow a mismatching v1 listing. Leave all ordinary slots intact.
    // Keep ordinary pacing only when the separate fallback can still
    // be reconstructed exactly. Never accelerate its own final replay.
    const verify=boundary>0 && Number.isSafeInteger(freshWindowMs);
    let matchedFallback=false;
    const additionalMirrors=[],overflowMirrors=new Map();
    const replay=boundary>0 && !items.length ? new Set(queued.slice(0,50)) : null;
    if(boundary>0 && failedQueries.length)items=[];
    if(boundary>0 && !failedQueries.length){
      // Keep deferred work behind every ordinary window. Rebuild each
      // group of at most 50 once, including when all its rows disappeared.
      const tail=replay ? queued.slice(50) : queued;
      const ordinary=remainingWindow??[key];
      if(tail.length && ordinary.length+1+tail.length<=801)
        remainingWindow=[...ordinary,mirrorScope,...tail];
    }
    if(watchMatch && !watchPair && !watchAlternate && !failedQueries.length &&
       mirrorScope && broadRows.length){
      const pairs=new Map(), counts=new Map();
      const prefix=new Set(buckets.flat());
      for(const row of [...prefix,...broadRows]){
        const id=listingKey(row);
        counts.set(id,(counts.get(id)??0)+1);
        if(!row.infoHash)continue;
        if(!pairs.has(row.infoHash))pairs.set(row.infoHash,[]);
        pairs.get(row.infoHash).push(row);
      }
      const active=verify?new Set(items):null;
      for(const primary of replay || verify ? bestByCandidate.values() : items){
        const rows=pairs.get(primary.infoHash);
        if(rows?.length!==2 || !/^[a-f0-9]{40}$/.test(primary.infoHash) ||
           counts.get(listingKey(primary))!==1 || !watchMatch(primary))continue;
        const follower=rows.find(row=>row.indexerId!==primary.indexerId);
        if(!follower || !follower.proxyUrl || follower.guid===primary.guid ||
           counts.get(listingKey(follower))!==1 ||
           bestByCandidate.has(listingKey(follower)) || !watchMatch(follower))continue;
        const fullPrefix=pages>1 && prefix.has(primary) && (replay || verify || items.length>=50);
        const same=!fullPrefix && follower.title===primary.title && follower.size===primary.size &&
          follower.sourceQuery===primary.sourceQuery;
        // An ordinary result can falsely advertise a separate broad listing's digest.
        // The secondary is usable only after this primary actually failed v1 verification.
        if(!same && (!(tvWatch||regularWebWatch) || request.watchClosed || refinementFailed ||
            watchTruncated || primary.broadSourceQuery!==undefined ||
            follower.targetEpisodeId!==undefined || (follower.sourceQuery===primary.sourceQuery && !prefix.has(primary)) ||
            !broadRows.includes(follower) || !primary.proxyUrl || primary.v1Checks ||
            follower.v1Checks || (primary.targetEpisodeId!==undefined && primary.targetEpisodeId!==queryTargets[0]?.id)))continue;
        const id=!same && primary.sourceQuery===follower.sourceQuery
          ? disputedKey(identity(primary),identity(follower),follower.sourceQuery)
          : createHash('sha256').update(JSON.stringify(['mirror-v1',key,
            listingKey(primary),listingKey(follower),primary.sourceQuery,primary.title,
            primary.size,primary.infoHash,...(same?[]:[follower.sourceQuery,follower.title,
              follower.size,primary.targetEpisodeId])])).digest('hex');
        if(verify && !same && queued[0]===id)matchedFallback=true;
        if(verify && !active.has(primary))continue;
        if(replay){
          if(replay.has(id)){
            items.push(follower);
            watchMirrors.set(listingKey(follower),primary.infoHash);
            if(items.length===50)break;
          }
          continue;
        }
        if(!same || items.length+(watchPair?1:0)+additionalMirrors.length>=50){
          if(!same || pages===1)overflowMirrors.set(primary,id);
          continue;
        }
        const pair={primary,follower,key:id,mirror:true};
        if(!watchPair)watchPair=pair;
        else additionalMirrors.push(pair);
        watchMirrors.set(listingKey(follower),primary.infoHash);
      }
      // Two disputed tail rows outside the ordinary pool may consume the
      // last two vacant slots. Distinct searches and sources are required.
      // Neither row is usable on the strength of its advertisement.
      const pendingPair=boundary>1 && !replay && queued.length<=48 &&
        remainingWindow?.length===queued.length+2 && remainingWindow[1]===mirrorScope;
      if(!watchPair && !overflowMirrors.size && (!remainingWindow || pendingPair) && !recovered &&
          (tvWatch || regularWebWatch) && !request.watchClosed && !watchTruncated &&
          !refinementFailed && !preference && split<0 && retainedPages===1 &&
          (boundary<0 || pendingPair || (boundary===1 && replay && items.length<=48)) &&
          candidateWindow?.[0]===key && successful===queries.length){
        // Preserve the ordinary page and any previously earned mirror slots.
        // At most one residual page, counting both sources of each dispute.
        let capacity=50-(replay ? items.length : queued.length);
        for(const [hash,rows] of pairs){
          if(rows.length!==2 || advertised.get(hash)!==null || !/^[a-f0-9]{40}$/.test(hash) ||
             rows[0].sourceQuery===rows[1].sourceQuery || rows[0].guid===rows[1].guid ||
             rows[0].indexerId===rows[1].indexerId ||
             rows.some(r=>!r.sourceQuery || r.targetEpisodeId!==undefined ||
               !r.proxyUrl || r.v1Checks || counts.get(listingKey(r))!==1 ||
               !watchMatch(r) ||
               (!replay && (prefix.has(r) || bestByCandidate.has(listingKey(r))))))continue;
          const [primary,follower]=[...rows].sort(compareReleases);
          if(replay || pendingPair || watchPair || items.length>48){
            // Bind both independent listings to the current search scope.
            if(capacity<2)break;
            const token=createHash('sha256').update(JSON.stringify(
              ['unread-pair',...rows.map(item=>slot(item)).sort()])).digest('hex');
            if(replay){
              if(!replay.has(token))continue;
              capacity-=2;
            }else{
              remainingWindow??=[key,mirrorScope];
              remainingWindow.push(token);
              // Only the last full or one-short ordinary page can
              // leave one complete pair waiting solely for capacity.
              if(exactFinal)freshWindowMs=oldestQueryMs;
              capacity-=2;
              continue;
            }
          }
          const probe={primary,follower,key:slot(follower),primaryKey:slot(primary,true),mirror:true,probe:queryTargets[0].id};
          if(!watchPair)watchPair=probe;
          else additionalMirrors.push(probe);
          items.push(primary);
          watchMirrors.set(listingKey(follower),hash);
        }
      }
    }
    if(verify && !matchedFallback)freshWindowMs=undefined;
    // Auto only sees the first 50 of the bounded interactive pool. Resolve
    // ties in place so different ranks keep their original positions.
    if(interactive && delegateSeason && filters===null && !recoveryNumbers && items.length>50){
      stabilizeListingTies(items,pageComparator(completed));
    }
    if(recoveryNumbers)items.sort((a,b)=>Number(b.targetedEpisode===true)-Number(a.targetedEpisode===true));
    const retry = failedQueries.length && Number.isSafeInteger(cooldown?.retryAtMs) &&
      cooldown.retryAtMs>now() ? {retryAtMs:Math.min(now()+MAX_LISTING_RETRY_MS,cooldown.retryAtMs)} : {};
    if (items.length === 0 && (failedQueries.length > 0 || refinementFailed)) {
      reportSearch('release_search_incomplete', 0);
      return {...held('release_search_incomplete'),...retry};
    }
    if(windowKey){
      try{
        const visible=items.slice(resultOffset,resultOffset+50).map(windowKey);
        const matched=new Set([...bestByCandidate.values()].map(windowKey));
        const groups=[[...firstCut].filter(k=>!passed.has(k)),[...passed].filter(k=>!matched.has(k)),
          [...matched].filter(k=>!visible.includes(k)),visible];
        // One receipt per assembled window. Preserve the selected page first,
        // expose count truncation, and never infer absence from a partial read.
        const lengths=groups.map(g=>g.length);
        const keys=groups.flat().slice(-256);
        recordDecision({requestId,stage:'window',outcome:'season_candidates',
          details:[Number(clipped||refinementFailed||failedQueries.length>0||lengths.reduce((a,b)=>a+b,0)>256),...lengths,...keys]});
      }catch{ /* Diagnostics cannot change search results. */ }
    }
    reportSearch(failedQueries.length ? 'release_search_incomplete' :
      items.length ? 'candidates' : 'bounded_empty', items.length);
    // Prowlarr reports aggregate candidate rows, not a full inventory or
    // per-indexer success. This receipt only describes the bounded queries
    // that all returned valid responses and found no eligible candidates.
    const emptyQuerySinceMs = !interactive && !shortTitle && items.length === 0 &&
      successful === queries.length && Array.isArray(aliases) && Number.isSafeInteger(oldestQueryMs)
      ? oldestQueryMs : undefined;
    // Keep the unfiltered page boundaries and empty-search evidence. One
    // complete rotation in eight still checks misleading or reused labels.
    let deferredSingles;
    if(defer)deferredSingles=new Set(items.filter(defer));
    // Preserve every listing for fallback, including mislabeled episodes.
    const outside = scope && ['TV','TV Series'].includes(detail.format)
      ? new Set(detail.episodes.filter(e=>e.type==='Episode' && request.episodeIds.includes(e.id) &&
        !sweepTargets.includes(e.id)).map(e=>e.number)) : null;
    const found = { state: 'candidates', requestId, anidbId: request.anidbId,
      ...(skippedWindows?{skippedWindows}:{}),
      ...(remainingWindow && Number.isSafeInteger(freshWindowMs)?{freshWindowMs,exactFinal}:{}),
      ...(drainedWatchWindow?{drainedWatchWindow}:{}),
      ...(preferredPrefix?{preferredPrefix}:{}),
      ...(recovered?{recovered}:{}),
      ...(watchPair?{watchPair}:{}),
      ...(overflowMirrors.size?{overflowMirrors,mirrorScope,mirrorWindowKey:key,mirrorTarget:pages>1?queryTargets[0].id:undefined}:{}),
      ...(additionalMirrors.length?{additionalMirrors}:{}),
      ...(watchMirrors.size?{watchMirrors}:{}),
      ...(watchAlternate?{watchAlternate,watchAlternateKey}:{}),
      ...(recoveryNumbers?{recoveryNumbers}:{}),
      ...(remainingWindow?{remainingWindow}:{}),
      ...(watchTruncated?{remainingTruncated:true}:{}),
      // Use the longest answer's bounded cycle. Combining different page
      // counts with OR could keep a failed watch on short retries forever.
      ...(retainedPages>1 && (candidateRound+1)%retainedPages ? {nextWatchSegment:true}:{}),
      ...(broadcastRange?{broadcastRange}:{}),
      ...(outside?.size ? {laterSingles:items.filter(item=>coveredSingle(item,outside,season))} : {}),
      ...(deferredSingles?.size ? {deferredSingles} : {}),
      ...((tvWatch || regularWebWatch) && !request.watchClosed && pages===1 && !failedQueries.length &&
        queryTargets.length===1 ? (focusedWatch ? {focusedWatchTarget:queryTargets[0].id}
          : {broadWatchTarget:queryTargets[0].id}) : {}),
      ...(seasonPolicy?{seasonPolicy}:{}),
      ...(shortTitle ? { standaloneEpisodesOnly: true } : {}),
      ...(emptyQuerySinceMs === undefined ? {} : { emptyQuerySinceMs }),
      ...(interactiveTruncated || manualLimited || (interactive && bestByCandidate.size>combinedLimit)?{searchIncomplete:true}:{}),
      items:items.slice(resultOffset,resultOffset+50), exhaustive: false,
      ...(interactive?{filteredOut:rawKeys.size-matchingKeys.size,nextOffset:items.length>resultOffset+50&&resultOffset<150?resultOffset+50:null}:{}),
      ...(failedQueries.length > 0 ? {
        searchIncomplete: true, failedQueries, ...retry } : {}),
      ...(releaseState === 'unknown' ? {} : { releaseState }) };
    if(scope && found.items.length && !found.searchIncomplete && Number.isFinite(oldestQueryMs)){
      windows.set(requestId,{scope,at:now(),found:structuredClone(found),until:oldestQueryMs+20*60_000});
      while(windows.size>32)windows.delete(windows.keys().next().value);
    }
    return found;
  };
  discover.forgetSweep=id=>windows.delete(id);
  discover.absoluteQuery=absoluteQuery;
  discover.invalidateTitle = (anidbId) => {
    for(const [id,row] of orders)if(row.dependencies.has(anidbId))orders.delete(id);
    active.delete(anidbId);
    for(const [id,row] of windows)if(row.found.anidbId===anidbId)windows.delete(id);
    for (const [key, value] of queryCache) {
      if (value.anidbId === anidbId) queryCache.delete(key);
    }
  };
  return discover;
}
