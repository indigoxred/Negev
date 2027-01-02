import {retainContinuation,continuationTitle} from './continuous-cour.mjs';
import { readBoundedJson, cancelResponseBody } from '../http/bounded-response.mjs';
import { MAX_LISTING_RETRY_MS, MAX_RELEASE_GUID_LENGTH, MAX_PROWLARR_ROWS_PER_INDEXER } from './release-candidate-limits.mjs';
import { isTrustedProxy } from './prowlarr-torrent-bytes.mjs';
import { matchesSubscription } from './preferred-release.mjs';
import { matchesTrustedReleaseTitle } from './plan-torrent-targets.mjs';
import { stabilizeListingTies, retainResidualSingles, advertisedSeasonRange, compareReleases, pageComparator, hasTargetEpisodeHint, primaryPackTitle, retainPrimaryPack } from './release-preference.mjs';

// Prowlarr GET /api/v1/search only. A release is a search candidate, not
// evidence that its video is registered in AniDB or safe to import.
export async function searchReleaseCandidates({
  baseUrl, apiKey, query, indexerIds, trustedIndexerIds = [],
  categories = [], limit = 25, extended = false,
  targetEpisodeNumber = null, targetSeason, subscription, packWindow, preferSeasonPack=false,
  includeProxyUrl = false, includeRemaining = false, remainingRound = 0, windowKey, manualWindow, watchMatch, watchOverflow, mayMention,
  fetchImpl = fetch, timeoutMs = 20_000,
}) {
  const term = typeof query === 'string' ? query.trim() : '';
  const validIds = (ids, max) => Array.isArray(ids) && ids.length <= max &&
    ids.every((id) => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length;
  if (term.length < 2 || term.length > 120 || !validIds(indexerIds, 20) ||
      indexerIds.length === 0 || !validIds(trustedIndexerIds, 20) ||
      trustedIndexerIds.some((id) => !indexerIds.includes(id)) ||
      !validIds(categories, 20) ||
      typeof extended!=='boolean'||!Number.isSafeInteger(limit) || limit < 1 || limit > (extended?200:50) ||
      (targetEpisodeNumber !== null && (!Number.isSafeInteger(targetEpisodeNumber) ||
        targetEpisodeNumber < 1 || targetEpisodeNumber > 9999))) {
    return { state: 'invalid_query' };
  }
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Prowlarr URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || typeof apiKey !== 'string' || !apiKey ||
      typeof includeProxyUrl !== 'boolean' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError('Invalid Prowlarr search configuration');
  }

  if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base.pathname)) {
    throw new TypeError('Invalid Prowlarr URL base');
  }
  const url = new URL(`${base.pathname}api/v1/search`, base);
  url.searchParams.set('query', term);
  url.searchParams.set('type', 'search');
  url.searchParams.set('limit', String(limit));
  for (const id of indexerIds) url.searchParams.append('indexerIds', String(id));
  for (const id of categories) url.searchParams.append('categories', String(id));

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) {
      await cancelResponseBody(response);
      const status=response.status;
      if(!Number.isInteger(status)||status<300||status>599)return {state:'unavailable'};
      const value=response.headers?.get?.('retry-after')?.trim();
      const delay=/^\d{1,12}$/.test(value)?Number(value)*1000:
        /^[A-Za-z]{3}, .{20,30} GMT$/.test(value)?Date.parse(value)-Date.now():0;
      return {state:'unavailable',status,
        ...([429,503].includes(status)&&delay>0?{retryAfterMs:Math.min(delay,MAX_LISTING_RETRY_MS)}:{})};
    }
    const data = await readBoundedJson(response, 2_000_000);
    if (!Array.isArray(data) || data.length > MAX_PROWLARR_ROWS_PER_INDEXER * indexerIds.length || data.some((item) =>
      typeof item?.guid !== 'string' || !item.guid || item.guid.length > MAX_RELEASE_GUID_LENGTH ||
      !indexerIds.includes(item.indexerId) || typeof item.title !== 'string' ||
      !item.title.trim() || item.title.length > 500 ||
      !Number.isSafeInteger(item.size) || item.size <= 0 ||
      !['torrent', 'usenet'].includes(item.protocol) ||
      (item.seeders != null && (!Number.isSafeInteger(item.seeders) || item.seeders < 0)))) {
      return { state: 'unavailable' };
    }
    // Prowlarr's limit is applied per indexer. Its aggregate can contain a
    // full page from one indexer before any row from the next one.
    const rowCounts = new Map(indexerIds.map(id=>[id,0]));
    const byIndexer = new Map(indexerIds.map((id) => [id, []]));
    for (const item of data) {
      const count=rowCounts.get(item.indexerId)+1;
      if(count>MAX_PROWLARR_ROWS_PER_INDEXER)return {state:'unavailable'};
      rowCounts.set(item.indexerId,count);
      if (item.protocol !== 'torrent') continue;
      // Ranking annotations must never come from untrusted provider fields.
      delete item.fullRangeHint;
      delete item.primaryTitleHint;
      delete item.titleHintMatch;
      delete item.selectionPolicy;
      delete item.targetedEpisode;
      item.trusted=trustedIndexerIds.includes(item.indexerId);
      if (packWindow && primaryPackTitle(item.title,packWindow)) item.primaryTitleHint=true;
      if (packWindow && advertisedSeasonRange(item.title,packWindow.count,packWindow.season) &&
          matchesTrustedReleaseTitle(item.title,...packWindow.titles)) item.fullRangeHint=true;
      byIndexer.get(item.indexerId).push(item);
    }
    // Prowlarr can return a valid exact episode below its first page of
    // unrelated hits. Promote exact coordinates before the local page cap;
    // the later metainfo, Shoko identity and track checks still decide safety.
    if (targetEpisodeNumber !== null || subscription?.strict || preferSeasonPack) {
      for (const bucket of byIndexer.values()) {
        const compare=pageComparator(preferSeasonPack);
        const targeted=targetEpisodeNumber!==null && !packWindow
          ? new Set(bucket.filter(item=>hasTargetEpisodeHint(item,targetEpisodeNumber,targetSeason))) : null;
        bucket.sort((left, right) => {
          if(subscription?.strict){
            const exact=Number(matchesSubscription(right,subscription))-Number(matchesSubscription(left,subscription));
            if(exact)return exact;
          }
          if(!targeted)return compare(left,right);
          const a = targeted.has(left);
          const b = targeted.has(right);
          if (a !== b) return Number(b) - Number(a);
          return a ? compare(left,right) : 0;
        });
      }
    }
    // Only a crowded Manual search needs filter-specific caching. Validate the
    // complete response first. Apply the same local predicate as discovery,
    // then take turns among sources that still have distinct matching rows.
    let manualCut;
    if (manualWindow && extended && limit===200 && data.length>limit) {
      const rejected=new Set(),matching=new Set();
      let inconsistent=false;
      for(const [id,bucket] of byIndexer){
        const unique=new Map();
        for(const row of bucket){
          const key=manualWindow.key(row);
          if(!manualWindow.matches(row)){rejected.add(key);continue;}
          matching.add(key);
          const prior=unique.get(row.guid);
          if(!prior){unique.set(row.guid,row);continue;}
          if(prior.size!==row.size || prior.title!==row.title){inconsistent=true;continue;}
          if(prior.infoHash!==row.infoHash)delete prior.infoHash;
          if(prior.seeders!==row.seeders)prior.seeders=[prior.seeders,row.seeders].every(Number.isSafeInteger)
            ? Math.min(prior.seeders,row.seeders):null;
        }
        byIndexer.set(id,[...unique.values()]);
      }
      // Count the same listing once across aliases. Do not retain excluded
      // URLs, titles or provider payloads in the bounded query cache.
      manualCut={rejected:[...rejected],matching:[...matching],limited:inconsistent||matching.size>limit};
    }
    const selected = [];
    for (let position = 0; selected.length < limit; position++) {
      let added = false;
      for (const id of indexerIds) {
        const item = byIndexer.get(id)[position];
        if (!item) continue;
        selected.push(item);
        added = true;
        if (selected.length === limit) break;
      }
      if (!added) break;
    }
    if (packWindow && preferSeasonPack && !subscription?.strict && selected.length === limit) {
      for (const [id, bucket] of byIndexer) {
        retainPrimaryPack(selected,bucket,id);
        retainContinuation(selected,bucket,packWindow,id);
        retainResidualSingles(selected,bucket,packWindow,item=>matchesTrustedReleaseTitle(item.title,...packWindow.titles),id,continuationTitle);
      }
    }
    // A single answer can already contain a full page from several sources.
    // Keep the fair, promoted prefix. Retain a bounded round-robin tail for
    // complete seasons and scoped watches, with identical field checks.
    // No offset or extra HTTP request, no additional inspection authority.
    const retained=selected.slice();
    const watchTail=includeRemaining===true && includeProxyUrl && limit===25 &&
      (targetEpisodeNumber!==null || typeof watchMatch==='function') &&
      !preferSeasonPack && !manualWindow && (!subscription || subscription.strict===true) && !extended &&
      Number.isSafeInteger(remainingRound) && remainingRound>=0;
    let retainedPages=1;
    if(watchTail && selected.length===limit){
      // Keep the first fair page stable. Beyond capacity, advance through
      // bounded slices of this response on successive exhausted sweeps.
      const total=[...byIndexer.values()].reduce((sum,rows)=>sum+rows.length,0);
      const width=200-limit;
      retainedPages=Math.max(1,Math.ceil((total-limit)/width));
      let skip=limit+(remainingRound%retainedPages)*width;
      outer:for(let p=0;p<MAX_PROWLARR_ROWS_PER_INDEXER && retained.length<200;p++){
        let more=false;
        for(const bucket of byIndexer.values()){
          if(!bucket[p])continue;
          more=true;
          if(skip>0){skip--;continue;}
          retained.push(bucket[p]);
          if(retained.length===200)break outer;
        }
        if(!more)break;
      }
    }else if(includeRemaining===true && limit===50 && preferSeasonPack && !extended &&
       !subscription && selected.length===limit){
      const chosen=new Set(selected);
      for(let p=0;p<200 && retained.length<200;p++){
        for(const bucket of byIndexer.values()){
          const row=bucket[p];
          if(row && !chosen.has(row))retained.push(row);
          if(retained.length===200)break;
        }
      }
    }
    // Keep only diagnostic prefixes of already validated torrent identities.
    // A later query may still retain the same listing.
    let cut;
    if(windowKey && selected.length===limit){
      try{
        const kept=new Set(retained),keys=new Set();
        let truncated=false;
        outer:for(const bucket of byIndexer.values())for(const item of bucket){
          if(kept.has(item))continue;
          if(keys.size===256){truncated=true;break outer}
          keys.add(windowKey(item));
        }
        cut={keys:[...keys],truncated};
      }catch{cut={keys:[],truncated:true}}
    }
    const project=item => ({
        ...(includeProxyUrl && typeof item.infoHash==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(item.infoHash)
          ? {infoHash:item.infoHash.toLowerCase()} : {}),
        guid: item.guid, indexerId: item.indexerId, title: item.title,
        size: item.size, protocol: item.protocol,
        seeders: item.seeders ?? null, evidence: 'unverified',
        ...(typeof item.indexer === 'string' ? {indexer:item.indexer.slice(0,120)} : {}),
        ...(trustedIndexerIds.includes(item.indexerId) ? { trusted: true } : {}),
        ...(includeProxyUrl && isTrustedProxy(item.downloadUrl ?? item.magnetUrl,
          base, apiKey, item.indexerId) ?
          { proxyUrl: item.downloadUrl ?? item.magnetUrl } : {}),
      });
    const projected=retained.map(project);
    // Only compact a normal, bounded series response. The fair prefix
    // and every usable member of this round's slice keep their order.
    // For oversized replies, scan just the current validated titles for
    // possible coordinates. Abandon the entire projection if more than
    // 300 later rows need full checks. Never promote a partial sample.
    const omitted=[];
    let pendingWatchTail=false;
    const segment=remainingRound%retainedPages;
    const small=data.length<=500;
    let scans=0;
    projection:if(watchTail && segment+1<retainedPages && targetEpisodeNumber===null &&
        typeof watchOverflow==='function' && (small || typeof mayMention==='function')){
      const keys=new Set(),hashes=new Set(),duplicates=new Set(),hashCounts=new Map();
      const key=row=>row.indexerId+':'+row.guid;
      for(const bucket of byIndexer.values())for(const row of bucket){
        const id=key(row),hash=typeof row.infoHash==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(row.infoHash) && row.infoHash.toLowerCase();
        if(keys.has(id))duplicates.add(id);
        keys.add(id);
        if(hash){
          if(hashes.has(hash))duplicates.add(hash);
          hashes.add(hash);
          hashCounts.set(hash,(hashCounts.get(hash)??0)+1);
        }
      }
      const spare=[];
      for(let i=projected.length-1;i>=limit && spare.length<limit;i--){
        const row=projected[i];
        if(!duplicates.has(key(row)) && !duplicates.has(row.infoHash) && !watchOverflow(row))spare.push(i);
      }
      // Visit only the portion after this round. An older segment may
      // already have been exhausted before a restart or supply change.
      let skip=limit+(segment+1)*(200-limit);
      const extra=[],laterPairs=new Map();
      outer:for(let pos=0;;pos++){
        let more=false;
        for(const bucket of byIndexer.values()){
          const row=bucket[pos];
          if(!row)continue;
          more=true;
          if(skip>0){skip--;continue;}
          if(duplicates.has(key(row)))continue;
          if(!small){
            if(!mayMention(row.title))continue;
            if(++scans>300)break projection;
          }
          const item=project(row);
          if(!item.proxyUrl)continue;
          if(duplicates.has(item.infoHash)){
            if(!laterPairs.has(item.infoHash))laterPairs.set(item.infoHash,[]);
            laterPairs.get(item.infoHash).push(item);
            continue;
          }
          if(!watchOverflow(item))continue;
          // A partial promotion would replay the same leads on the next
          // slice. Keep this segment intact and signal ordinary rotation.
          if(extra.length===spare.length){pendingWatchTail=true;break outer;}
          extra.push(item);
        }
        if(!more)break;
      }
      if(!pendingWatchTail){
        // Keep one exact two-source lead together, after ordinary leads.
        // If it would split the set, use the same untouched segment as
        // any other overflow. Never replace an earlier stronger source.
        if(!subscription && watchMatch)for(const [hash,later] of laterPairs){
          if(hash.length!==40 || hashCounts.get(hash)!==2)continue;
          const current=projected.filter(item=>item.infoHash===hash);
          const pair=[...current,...later];
          if(pair.length!==2)continue;
          const [a,b]=pair;
          if(a.guid===b.guid || a.indexerId===b.indexerId || a.size!==b.size || a.title!==b.title ||
            pair.some(item=>!item.proxyUrl || duplicates.has(key(item)) || !watchMatch(item) || !watchOverflow(item,{mirror:true})))continue;
          if(compareReleases(a,b)>0 || extra.length+later.length>spare.length){
            extra.length=0;
            pendingWatchTail=true;
          }else extra.push(...later);
          break;
        }
        for(const i of spare.slice(0,extra.length)){
          const [{indexerId,guid,infoHash,seeders}]=projected.splice(i,1);
          // Preserve supply and conflict vetoes across aliases.
          omitted.push({indexerId,guid,infoHash,seeders});
        }
        projected.push(...extra);
      }
    }
    // A broad query can already contain the missing single beyond its fair
    // prefix. Keep a short list for one spare slot, never another page.
    const watchLeads=[];
    if(typeof watchMatch==='function' && targetEpisodeNumber===null && includeProxyUrl &&
        !manualWindow && !subscription && !preferSeasonPack && !extended && limit===25 &&
        selected.length===limit && data.length>limit){
      const kept=new Set(selected);
      let scanned=0;
      outer:for(let pos=0;pos<MAX_PROWLARR_ROWS_PER_INDEXER;pos++){
        let more=false;
        for(const bucket of byIndexer.values()){
          const row=bucket[pos];
          if(!row)continue;
          if(++scanned>200)break outer;
          more=true;
          if(kept.has(row))continue;
          const item=project(row);
          if(!item.proxyUrl || !watchMatch(item))continue;
          if(bucket.some(other=>other!==row && other.guid===row.guid))continue;
          if(item.infoHash && watchLeads.some(x=>x.infoHash===item.infoHash))continue;
          watchLeads.push(item);
          if(watchLeads.length===3)break outer;
        }
        if(!more)break;
      }
    }
    // Preserve the original page for Manual and ordinary searches sharing
    // the same cache. Explicit Auto may use a different equal-rank subset
    // from this very response, with exactly the same slots per source.
    let autoItems;
    if(includeProxyUrl && !manualWindow && !subscription && !preferSeasonPack &&
       selected.length===limit && data.length>limit){
      const slots=new Map();
      for(const item of selected)slots.set(item.indexerId,(slots.get(item.indexerId)??0)+1);
      for(const [id,count] of slots){
        const bucket=byIndexer.get(id);
        if(bucket.length<=count)continue;
        const compare=pageComparator(false);
        const target=targetEpisodeNumber===null?null:
          new Set(bucket.filter(row=>hasTargetEpisodeHint(row,targetEpisodeNumber,targetSeason)));
        stabilizeListingTies(bucket,(a,b)=>(target && Number(target.has(b))-Number(target.has(a)))||compare(a,b));
      }
      const used=new Map();
      const stable=selected.map(item=>{
        const pos=used.get(item.indexerId)??0;
        used.set(item.indexerId,pos+1);
        return byIndexer.get(item.indexerId)[pos];
      });
      if(stable.some((item,i)=>item!==selected[i]))autoItems=stable.map(project);
    }
    return {
      state: 'candidates',
      ...(autoItems?{autoItems}:{}),
      ...(pendingWatchTail?{pendingWatchTail}:{}),
      ...(omitted.length?{omitted}:{}),
      ...(watchLeads.length?{watchLeads}:{}),
      ...(cut?{cut}:{}),
      ...(manualCut?{manualCut}:{}),
      ...(packWindow && data.length<limit ? {underLimit:true} : {}),
      items: projected.slice(0,selected.length),
      ...(retainedPages>1 ? {retainedPages} : {}),
      ...(projected.length>selected.length?{remainingItems:projected.slice(selected.length)}:{}),
      ...(data.length === 0 ? { exhaustive: false } : {}),
    };
  } catch (error) {
    return { state: 'unavailable', ...(error?.name==='TimeoutError'?{timeout:true}:
      !response?{transportFailure:true}:{}) };
  }
}
