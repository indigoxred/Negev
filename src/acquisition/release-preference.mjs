import { retrievalSeason } from './trusted-release-queries.mjs';
import { advertisedSingle, listingEvidence, releaseCoverageHint, normalizeQualityTitle } from '../web/public/release-choice-fields.mjs';
import { hasBlockedReleaseGroup } from './blocked-release-group.mjs';
// Search titles and tracker counts are hints for selection. Missing stream
// tags do not disprove language suitability; Shoko identifies imported files.
const has = (title, expression) => expression.test(title);
export const hasSeasonPackHint = candidate => releaseCoverageHint(candidate?.title).kind === 'advertised_pack';
export const hasSingleEpisodeHint = candidate => releaseCoverageHint(candidate?.title).kind === 'single_episode';

export const hasTargetEpisodeHint = (candidate, number, season) => {
  if (!Number.isSafeInteger(number) || number < 1 || number > 9999) return false;
  const hint=advertisedSingle(candidate?.title);
  return hint?.episodeNumber===number && !hint.ambiguous &&
    (!season || !hint.season || hint.season===season);
};

export function assessRelease(candidate,options) {
  return assessListing(candidate,options).assessment;
}

export function assessListing(candidate,{manual=false}={}) {
  const title = typeof candidate?.title === 'string' ? candidate.title : '';
  const blocked = hasBlockedReleaseGroup(title);
  const evidence=listingEvidence(title,{allowEnglishDub:candidate?.selectionPolicy?.allowEnglishDub===true});
  const {qualityTitle,facts,language}=evidence;
  const seeders = Number.isSafeInteger(candidate?.seeders) ?
    candidate.seeders : -1;
  const dualAudio = language.audio === 'dual';
  const resolution = facts.resolution??0;
  const bluray = has(qualityTitle, /\b(?:bd(?:rip|remux)?|blu[ ._-]*ray|bluray)\b/i);
  const allowUhd = candidate?.selectionPolicy?.allowUhd === true;
  const quality = resolution >= 2160 ? (bluray ? 7 : 6) : bluray && resolution >= 1080 ? 5 :
    resolution >= 1080 ? 4 :
      bluray && resolution >= 720 ? 3 :
        resolution >= 720 ? 2 :
          resolution >= 480 ? 1 : 0;
  const subtitleHint = has(title,
    /\b(?:eng(?:lish)?[ ._-]*subs?|multi[ ._-]*subs?|subbed|subsplease|erai[ ._-]*raws)\b/i);
  const reason=blocked ? 'blocked_release_group' : !language.eligible ? language.reason :
      resolution>=2160 && !allowUhd ? 'outside_quality_profile' :
        seeders < 0 ? 'seeders_unknown' : seeders === 0 ? 'no_reported_seeders' : !manual && seeders<3 ? 'insufficient_seeders' : null;
  const assessment={
    eligible:reason===null,reason,
    quality, resolution, seeders, supplyTier: seeders>=10?3:seeders>=5?2:seeders>=3?1:0, healthyPeers: seeders >= 3,
    trusted: candidate?.trusted === true,
    subtitleHint, dualAudio, trackVerified: false,
  };
  // Listing eligibility only permits inspection. A preference wait still
  // needs the actual episode IDs and its existing persisted deadline.
  return {state:reason?'reject':'inspect',evidence,assessment};
}

// Recognition may break a tie in this tier, never reverse it. Keep the same
// viability/quality policy in initial ordering and final preview selection.
export function compareReleaseSuitability(left, right) {
  return compareSuitability(assessRelease(left),assessRelease(right));
}

function compareSuitability(a,b) {
  if (a.eligible !== b.eligible) return Number(b.eligible) - Number(a.eligible);
  if (a.quality !== b.quality) return b.quality - a.quality;
  if ((a.resolution===1440)!==(b.resolution===1440)) return a.resolution===1440 ? -1 : 1;
  return b.supplyTier - a.supplyTier || Number(!!b.resolution)-Number(!!a.resolution);
}

// Recognition and preferred-group ties cannot lower the resolution merely
// because an indexer reports three peers instead of two. Source differences
// remain eligible for the explicit better-release comparison.
export function compareReleaseRecognitionTier(left, right) {
  const a = assessRelease(left), b = assessRelease(right);
  if (a.eligible !== b.eligible) return Number(b.eligible)-Number(a.eligible);
  return b.resolution-a.resolution || b.supplyTier-a.supplyTier;
}

// A word shared with a different show's title is weak retrieval evidence.
// Boost a leading catalogue title followed by pack metadata. Leave all other
// spellings eligible for the existing file and installment checks.
export function primaryPackTitle(title, { titles, season = 1 }) {
  const words = value => value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const release = words(normalizeQualityTitle(title).replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u, ''));
  return titles.some(value => {
    const name = words(value);
    if (!name.length || !name.every((word,i) => release[i] === word)) return false;
    for (let i=name.length;i<release.length;i++) {
      const explicit=/^s(\d{1,2})(?:e\d+)?$/.exec(release[i])?.[1] ??
        (release[i]==='season' && /^\d{1,2}$/.test(release[i+1]) ? release[i+1] : null);
      if (explicit && Number(explicit)!==season) return false;
    }
    const tag = release[name.length];
    if (!tag) return true;
    if (tag === 'season') return Number(release[name.length+1]) === season;
    if (/^s\d{1,2}$/.test(tag)) return Number(tag.slice(1)) === season;
    return /^(?:batch|complete|dual|multi|bd(?:rip|remux)?|blu(?:ray)?|web(?:rip)?|dvd(?:rip)?|\d{3,4}p|(?:19|20)\d{2}|e?0*1)$/.test(tag);
  });
}

// Keep one slot for the best viable standalone pack on a saturated page.
// Preserve the top result and each indexer's quota. Selection still compares
// quality and supply normally, and every proposal still needs its own plan.
export function retainPrimaryPack(page, ordered, indexerId) {
  const inScope = item => indexerId === undefined || item.indexerId === indexerId;
  const relevant = item => item.primaryTitleHint === true &&
    !hasSingleEpisodeHint(item) && assessRelease(item).eligible;
  const last = page.findLastIndex(inScope);
  if (last <= page.findIndex(inScope)) return;
  // A partial batch for the right title does not represent the full season.
  const full = item => item.fullRangeHint === true && relevant(item);
  if (page.some(item => inScope(item) && full(item))) return;
  const existing = page.find(item => inScope(item) && relevant(item));
  const best = existing ?? ordered.find(relevant);
  if (!best) return;
  const resolution = assessRelease(best).resolution;
  const complete = ordered.find(item => full(item) && assessRelease(item).resolution >= resolution);
  if (existing && !complete) return;
  if (existing === page[last]) {
    const previous = page.findLastIndex((item,i) => i < last && inScope(item));
    if (previous <= page.findIndex(inScope)) return;
    page[previous] = existing;
  }
  page[last] = complete ?? best;
}

// Retrieval hint only. Metainfo must still prove each selected episode.
export function advertisedSeasonRange(title,count,season=1) {
  if (!Number.isSafeInteger(count) || count<2 || count>9999) return false;
  const label=title.replaceAll('_',' ').replace(/^\s*\[[^\]]+\]/,'');
  if (/\bseason\s+0*1\s*[-~]/i.test(label))return false;
  for (const m of label.matchAll(/(?:^|[ .(\[-])(?:S(\d{1,2}))?E?0{0,3}1(?:v\d+)?\s*[-~–]\s*(?:S(\d{1,2}))?E?(\d{1,4})(?:v\d+)?(?=$|[ .+()\[\]])/gi)) {
    if (+m[3]===count && (!m[1]||+m[1]===season) && (!m[2]||+m[2]===season))return true;
  }
  return false;
}

export function listingIdentityOrder(a,b) {
  return a.indexerId-b.indexerId || (a.guid<b.guid?-1:a.guid>b.guid?1:0);
}

// Reorder equal ranks only inside their existing slots. In particular, a
// provider's mixture of different grades is not a new sorting policy.
export function stabilizeListingTies(items,compare) {
  const positions=items.map((_,i)=>i).sort((a,b)=>compare(items[a],items[b]));
  for(let i=0;i<positions.length;){
    let end=i+1;
    while(end<positions.length && compare(items[positions[i]],items[positions[end]])===0)end++;
    if(end>i+1){
      const equal=positions.slice(i,end).map(k=>items[k]).sort(listingIdentityOrder);
      for(let k=i;k<end;k++)items[positions[k]]=equal[k-i];
    }
    i=end;
  }
}

// A provider page can have thousands of comparisons. Parse each listing
// once per sort, without carrying facts into another request or policy.
export function pageComparator(preferSeasonPack) {
  const facts=new Map();
  const read=item=>{
    if (!facts.has(item)) facts.set(item,rankFacts(item,preferSeasonPack));
    return facts.get(item);
  };
  return (left,right)=>compareRanked(left,right,preferSeasonPack,read(left),read(right));
}

function rankFacts(item,preferSeasonPack) {
  const {evidence,assessment:facts}=assessListing(item);
  if (preferSeasonPack) facts.coverage=evidence.coordinates.coverage.kind;
  return facts;
}

export function compareReleases(left, right, { preferSeasonPack = false } = {}) {
  return compareRanked(left,right,preferSeasonPack,rankFacts(left,preferSeasonPack),rankFacts(right,preferSeasonPack));
}

// This is only a listing hint. An absent dual tag proves no track language.
export const compareAudioHint=(a,b)=>Number(a.dualAudio)-Number(b.dualAudio);

function compareRanked(left,right,preferSeasonPack,a,b) {
  if (a.eligible !== b.eligible) return Number(b.eligible) - Number(a.eligible);
  if (preferSeasonPack) {
    const singles=Number(a.coverage==='single_episode')-Number(b.coverage==='single_episode');
    if(singles)return singles;
  }
  // An episode-title hint helps retrieval and ties. It cannot authorize a
  // quality downgrade: metainfo still has to prove the requested episode.
  const suitability = compareSuitability(a,b);
  if (suitability !== 0) return suitability;
  if (preferSeasonPack && !!left.primaryTitleHint!==!!right.primaryTitleHint) return left.primaryTitleHint ? -1 : 1;
  if (preferSeasonPack && !!left.fullRangeHint!==!!right.fullRangeHint) return left.fullRangeHint ? -1 : 1;
  const targeted = Number(right.targetedEpisode === true) - Number(left.targetedEpisode === true);
  if (!preferSeasonPack && targeted) return targeted;
  if(left.titleHintMatch!==right.titleHintMatch) {
    const relevance=Number(right.titleHintMatch===true)-Number(left.titleHintMatch===true);
    if(relevance)return relevance;
  }
  // An advertised Batch label cannot lower the quality tier of a potential
  // complete pack. Metainfo still decides actual episode coverage.
  if (preferSeasonPack) {
    const packs=Number(b.coverage==='advertised_pack')-Number(a.coverage==='advertised_pack');
    if(packs)return packs;
  }
  if (a.trusted !== b.trusted) return Number(b.trusted) - Number(a.trusted);
  if (a.subtitleHint !== b.subtitleHint) {
    return Number(b.subtitleHint) - Number(a.subtitleHint);
  }
  if (a.dualAudio !== b.dualAudio) {
    return compareAudioHint(a,b);
  }
  if (a.seeders !== b.seeders) return b.seeders - a.seeders;
  if (targeted) return targeted;
  return (left.size ?? 0) - (right.size ?? 0);
}

export function coveredSingle(item, covered, season) {
  return !item.targetedEpisode && covered.has(singleHintNumber(item,season));
}

// Only the watch rotation can defer an explicit, already covered coordinate.
// Leave the original label intact for eligibility and for the broad pass.
export function coveredWatchSingle(item, covered, season, names) {
  if (coveredSingle(item, covered, season)) return true;
  if (item.targetedEpisode || !covered.size) return false;
  const match = /^(.+?) +(?:\[(S\d{2}E\d{2,4}(?:v\d+)?)\]|\((S\d{2}E\d{2,4}(?:v\d+)?)\)|(S\d{2}E\d{2,4}(?:v\d+)?) +-)( +(?:\[(?:720|1080)p\]|(?:720|1080)p)(?: +(?:WEB(?:-DL)?|WEBRip|HEVC|x26[45]|H\.26[45]))*)$/i.exec(item.title);
  if (!match) return false;
  const [, prefix, square, round, dash, suffix] = match;
  const name = prefix.replace(/^\[[a-z][a-z0-9]{0,31}\] +/i, '');
  if (/^\[(?:s\d|e\d|season|episode|special|movie|ova|(?:op|ed|ncop|nced|ona|oad|oav|pv|sp)\d|batch|part|vol|cour|extra|bonus)/i.test(prefix) ||
      !names.some(title=>title.toLowerCase()===name.toLowerCase())) return false;
  const coordinate = square || round || dash;
  const normalized = {...item, title:prefix+' '+coordinate+suffix};
  const hint = advertisedSingle(normalized.title);
  return hint?.season === (season || 1) && !hint.ambiguous && coveredSingle(normalized, covered, season);
}

function singleHintNumber(item,season,info) {
  const label = item.title.replaceAll('_', ' ');
  if (!hasSingleEpisodeHint(item) ||
      /\b(?:batch|complete|pack|vol(?:ume)?|ova|ona|oad|special|sp|cour|part|extras?|bonus|movie|film|s00e\d+)\b|[([]\s*\d{1,4}\s*[\])]|[+&~]|(?:\d|E\d+)\s*[-–]\s*\d/i.test(label)) return false;
  const coords = [...label.matchAll(/(?:^|[ ._-])(?:S(\d{1,2}))?E(\d{1,4})(?:v\d+)?(?=$|[ ._\[(])|\s[-–]\s(\d{1,4})(?:v\d+)?(?=$|[ .\[(])/gi)];
  if (coords.length !== 1) return false;
  const [,s,e,n] = coords[0];
  if (s && (!Number(s) || season && Number(s)!==season)) return false;
  if (info) info.season=Number(s) || retrievalSeason(label.slice(0,coords[0].index).trim());
  return Number(e ?? n);
}

// Keep packs and unclear labels intact. Only trade a clearly out-of-scope
// single for a candidate the regular episode planner has yet to inspect.
export function retainResidualSingles(items, ordered, window, titleMatches, indexerId, continuationTitle) {
  if (!window?.missingNumbers?.length || !window.outsideNumbers?.length) return;
  const needed=new Set(window.missingNumbers), outside=new Set(window.outsideNumbers);
  const selected=new Set(items);
  const best=new Map();
  for (const item of ordered) {
    const info={};
    const n=singleHintNumber(item,window.season,info);
    if (!needed.has(n) || info.season && info.season!==window.season ||
        !titleMatches(item) || !assessRelease(item).eligible) continue;
    // An unqualified episode could belong to the previous installment.
    // Reserve the slot for an explicit match when present, keeping the
    // existing quality order within each class.
    if (info.season || !best.has(n)) best.set(n,item);
    if (info.season) needed.delete(n);
    if (!needed.size) break;
  }
  // Preserve distinct representatives of alternative numbering systems. A bare
  // number can overlap an owned local slot. Only the full planner can
  // establish an offset from the verified predecessor and file roster.
  const alternatives=new Map(), local=new Set(window.missingNumbers), redundant=new Set();
  const desired=new Set(best.values());
  if(continuationTitle)for(const item of ordered){
    const pos=continuationTitle('',window.titles,item.title);
    if(!pos || pos.end!==pos.episode || !assessRelease(item).eligible)continue;
    // A Part, Cour, Season or compact Sxx label may correspond to a
    // different installment. Keep at most one per explicit form only
    // for missing local coordinates, without trusting it as evidence.
    const form=local.has(pos.episode)&&pos.season===2?pos.qualifier??'compact':'';
    const key=pos.season+':'+pos.episode+':'+form;
    if(alternatives.has(key)){
      if(outside.has(pos.episode) && !item.targetedEpisode)redundant.add(item);
      continue;
    }
    alternatives.set(key,item);
    if(pos.season!==2||local.has(pos.episode))desired.add(item);
  }
  const keep=new Set([...best.values(),...alternatives.values()]);
  let slot=items.length-1;
  for (const item of desired) {
    if (selected.has(item)) continue;
    while (slot>=0 && ((indexerId!==undefined && items[slot].indexerId!==indexerId) ||
        keep.has(items[slot]) || (!redundant.has(items[slot]) && !coveredSingle(items[slot],outside,window.season)))) slot--;
    if (slot<0) break;
    items[slot--]=item;
  }
}
