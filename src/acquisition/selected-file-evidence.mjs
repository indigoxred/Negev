import { titledEpisode } from './titled-episode.mjs';
import { inferReleaseState, parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { competingTag } from './continuous-cour.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { episodeNumbers } from './plan-torrent-targets.mjs';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import {releaseSeasons} from './related-installment-guard.mjs';
import { assessListing } from './release-preference.mjs';
import { catalogueSeasonHints, namedSeason, searchSeason } from './trusted-release-queries.mjs';
import { technicalGroup, listingCoordinates, fractionalEpisode, memberResolution, releaseLanguageSuitability, releaseFacts } from '../web/public/release-choice-fields.mjs';

// A filename prediction repeats the member label. It cannot settle a
// disagreement with the listing about two distinct local regular episodes.
const rangeTail = /^\s*(?:[-–—~+&,]|\bto\b)\s*(?:ep?)?\d{1,4}\b/i;

// Veto only. A repeated copy of the same explicit local coordinate still
// asserts one episode. Never use these spellings to build a file mapping.
function comparableCoordinate(text) {
  const stem = text.normalize('NFKC').replace(/\.(?:mkv|mp4|m4v|avi|webm|ts)$/i, '');
  const tags = [...stem.matchAll(/(?<![\p{L}\d])(?:s(?:eason[ ._-]+)?(\d{1,2})[ ._-]*e(?:p(?:isode)?)?[ ._-]*(\d{1,4})|(\d{1,2})[x×](\d{1,3}))(?:v\d{1,2})?(?![\p{L}\d])/giu)];
  if (!tags.length || fractionalEpisode(stem)) return null;
  const season = Number(tags[0][1] ?? tags[0][3]), episode = Number(tags[0][2] ?? tags[0][4]);
  let result = '', from = 0;
  for (const tag of tags) {
    if (Number(tag[1] ?? tag[3]) !== season || Number(tag[2] ?? tag[4]) !== episode) return null;
    let start = tag.index, end = start + tag[0].length;
    if ((stem[start-1] === '[' && stem[end] === ']') || (stem[start-1] === '(' && stem[end] === ')')) {
      if (!stem.slice(0,start-1).trim()) return null;
      start--;
      end++;
    }
    const joined = start !== from && !/[ ._-]/.test(stem[start-1]);
    if (joined) {
      // Allow a joined technical field only after title text. A leading
      // group chain is not evidence of the advertised episode.
      const before = stem.slice(0,start);
      const field = /(?:\[([^[\]]{1,64})\]|\(([^()]{1,64})\))$/.exec(before);
      const prefix = field ?? /(?:^|[ ._-])(?:360|480|576|720|1080|1440|2160|4320)p$/i.exec(before);
      if (!prefix || (field && !technicalGroup(field[1] ?? field[2])) ||
          !/[\p{L}\d]/u.test(before.slice(0,prefix.index).replace(/\[[^[\]]*\]|\([^()]*\)/g,''))) return null;
    }
    if (end < stem.length && !/[ ._-]/.test(stem[end]) &&
        !/^(?:\[[^[\]]{1,64}\]|\([^()]{1,64}\))/.test(stem.slice(end))) return null;
    if (rangeTail.test(stem.slice(end))) return null;
    result += stem.slice(from,start) + (from ? ' ' : (joined ? ' S' : 'S')+season+'E'+episode+' ');
    from = end;
  }
  result += stem.slice(from);
  // An isolated repeat can corroborate the explicit number, never supply it.
  result = result.replace(/\[E(\d{1,4})(?:v\d{1,2})?\]|\(E(\d{1,4})(?:v\d{1,2})?\)/gi,
    (label,a,b) => Number(a ?? b) === episode ? ' ' : label);
  // Treat bracketed ranges like parenthesized ranges for this veto only.
  const labels = listingCoordinates(result.replaceAll('[','(').replaceAll(']',')'));
  if (labels.coverage.kind !== 'single_episode') return null;
  const hint = labels.single;
  if (!hint || hint.ambiguous || hint.episodeNumber !== episode || hint.season !== season) return null;
  return singleCoordinate(result);
}

function singleCoordinate(text) {
  const stem = text.normalize('NFKC').replace(/\.(?:mkv|mp4|m4v|avi|webm|ts)$/i, '');
  const parsed = episodeNumbers(stem + '.mkv');
  if (parsed?.type !== 'Episode' || parsed.numbers.length !== 1) return null;
  const coordinates = [...stem.matchAll(/(?<![\p{L}\d])s(\d{1,2})e(\d{1,4})(?:v\d{1,2})?(?![\p{L}\d])/giu)];
  if (coordinates.length !== 1 || !Number(coordinates[0][1]) ||
      Number(coordinates[0][2]) !== parsed.numbers[0]) return null;
  const tail = stem.slice(coordinates[0].index + coordinates[0][0].length);
  if (rangeTail.test(tail) ||
      /\b(?:batch|complete|collection|part\s*\d+|cour\s*\d+)\b/i.test(stem)) return null;
  return { season:Number(coordinates[0][1]), episode:parsed.numbers[0] };
}

export function conflictingSingleEpisode(detail, title, plan, files) {
  if (detail?.kind !== 'series' || !title || plan?.length !== 1 ||
      plan[0].episodeIds?.length !== 1 || files?.filter(f=>torrentFileKind(f.name)==='video').length !== 1) return false;
  const listing = singleCoordinate(title) ?? comparableCoordinate(title);
  const name = plan[0].name.split('/').at(-1);
  const member = singleCoordinate(name) ?? comparableCoordinate(name);
  if (!listing || listing.season !== member?.season || listing.episode === member.episode) return false;
  const local = number => detail.episodes.filter(e=>e.type==='Episode' && e.number===number);
  const advertised = local(listing.episode), selected = local(member.episode);
  return advertised.length === 1 && selected.length === 1 && advertised[0].id !== selected[0].id &&
    selected[0].id === plan[0].episodeIds[0];
}

const key = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const coordinate = /(?:^|[ .[(\-])(?:s(\d{1,2})[ .-]*e\d{1,4}|(\d{1,2})[x\u00d7]\d{1,3}|(?:chapter|episode|ep|e)[ .-]*\d{1,4}|-\s*\d{1,3})(?:v\d+)?(?=$|[ .)\]\-])/i;
const seasonSuffix = /[ .-]+(?:season[ .]*(\d+|i{1,3}|iv|v)|s(\d+)|(\d+)(?:st|nd|rd|th)[ .]+season)$/i;
function suffixNumber(text) {
  const m = seasonSuffix.exec(text);
  if (!m) return null;
  return /^i|^v/i.test(m[1]??'') ? ['','i','ii','iii','iv','v'].indexOf(m[1].toLowerCase()) : Number(m[1]??m[2]??m[3]);
}
const base = s => s.replace(seasonSuffix,'');
const year = /[ .([]+((?:19|20)\d{2})[)\]]?$/;

// Compare explicit numbered film titles only within the same named stem.
// A decimal is not a year, an episode offset, or evidence of file identity.
function filmEdition(text) {
  const clean=text.normalize('NFKC').replace(/^(?:\s*\[[^\]]+\]\s*)+/,'');
  const m=/^(.+?)[ .:_-]+(\d{1,2}\.\d{1,3}(?:\+\d{1,2}\.\d{1,3})*)(?:v\d{1,2})?(?=$|[ .:_\[(\]-])/iu.exec(clean);
  if(!m || !/\p{L}/u.test(m[1]) || /\b(?:aac|ac3|eac3|ddp?|audio|dts|flac|opus|web|bd|\d{3,4}p)\b/i.test(m[1]))return null;
  // Revisions within a numbered film neither authorize nor disqualify
  // a candidate. Preserve compound installment numbers as a whole.
  return {stem:key(m[1]),parts:m[2].split('+').map(x=>Number(x.split('.')[0])).join('+')};
}
function filmConflict(titles,text) {
  const file=filmEdition(text);
  if(!file)return false;
  const known=titles.map(filmEdition).filter(x=>x?.stem===file.stem);
  return known.length>0 && !known.some(x=>x.parts===file.parts);
}

// Only selected video names from the descriptor, never a read of local media.
// Ranking only after preflight. Neither the parent directory, the group
// tag nor text after an episode number can supply the series title.
export function hasSeriesBasenames({identityTitle,files}){
  const title=key(identityTitle);
  return title.length>=2 && Array.isArray(files) && files.length>0 && files.every(file=>{
    if(typeof file?.name!=='string')return false;
    const name=file.name.split(/[\\/]/).pop().replaceAll('_',' ').replace(/^(?:\s*\[[^\]]+\]\s*)+/,'');
    const match=coordinate.exec(name);
    return match && key(name.slice(0,match.index))===title;
  });
}

// Read only a balanced, self-contained season marker. The qualifier
// belongs to the tag, never to the series name or episode text outside it.
const seasonQualifier=/\s+(?:-\s+)?(?:complete|\((?:complete|(?:19|20)\d{2})\)|\[(?:complete|(?:19|20)\d{2})\])(?=[)\]]?$)/;
function* wrappedSeasons(text) {
  for(const tag of text.matchAll(/([([])([^\[\]()]{1,64}(?:\((?:complete|(?:19|20)\d{2})\)|\[(?:complete|(?:19|20)\d{2})\])?)([)\]])/gi)){
    if(tag[3] !== (tag[1]==='[' ? ']' : ')'))continue;
    const token=tag[2].trim().toLowerCase();
    const stem=token.replace(seasonQualifier,'').replace(seasonQualifier,'');
    const phrase=namedSeason(stem);
    const ordinal=/^([1-9]\d?)(?:st|nd|rd|th)[ ._-]+season$/.exec(stem);
    if(ordinal)yield {tag,season:Number(ordinal[1]),word:true};
    const numeric=/^(?:s(?:eason[ ._-]*)?(\d{1,2})(?:e\d{1,4})?|(\d{1,2})[x×]\d{1,3})(?:v\d+)?$/.exec(token);
    if(phrase&&!phrase.stem)yield {tag,season:phrase.season,word:true};
    else if(numeric)yield {tag,season:Number(numeric[1]??numeric[2]),word:false};
  }
}

// Same-ID season aliases may be longer than the official title and absent
// from the short search list. Use them only as negative evidence for local
// regular coordinates. Independently verified partitions have their own map.
function webSeasonConflict(label,titles,seasons) {
  if(typeof label!=='string' || seasons.size!==1)return false;
  const normalize=s=>s.normalize('NFKC').toLowerCase().trim();
  const names=titles.filter(t=>typeof t==='string' && t.trim()).map(normalize);
  const raw=normalize(label);
  let text=raw.replace(/^\[[^\]]+\]\s+/,'');
  for(;;){
    if(names.includes(raw) || names.includes(text))return false;
    const base=names.filter(n=>text.startsWith(n+' ')).sort((a,b)=>b.length-a.length)[0];
    if(!base)return false;
    const rest=text.slice(base.length).trim();
    // A phrase inside an episode caption is not a season marker. Only a
    // whole wrapped tag may follow a single episode here.
    const match=/^\[?\d{2,3}\s*[-~–]\s*\d{2,3}\]?\s+(.+)$/.exec(rest) ??
      /^(.+?)\s+\[?\d{2,3}\s*[-~–]\s*\d{2,3}\]?$/.exec(rest) ??
      /^-\s*\d{2,3}\s+(\[[^\]]+\]|\([^)]+\))$/.exec(rest);
    if(match){
      const tag=match[1].replace(/^(?:\[([^\]]+)\]|\(([^)]+)\))$/,(_,a,b)=>a??b);
      const phrase=namedSeason(tag);
      const number=/^(?:season\s+(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)$/.exec(tag);
      const season=phrase && !phrase.stem ? phrase.season : Number(number?.[1]??number?.[2]);
      if(season)return !seasons.has(season);
    }
    const previous=text.replace(/\s+\[[^\]]+\]$/,'');
    if(previous===text)return false;
    text=previous;
  }
}

// A separate pack label can follow a spelled-out season, even with an
// intervening numeric season. Never extract a season from episode prose.
function opposedBatchSeason(label,titles,seasons){
  if(typeof label!=='string')return false;
  const text=label.normalize('NFKC').toLowerCase().trim().replace(/^\[[^\]]+\]\s*/, '');
  const batch=/^(.+?)\s+(?:[-\u2013\u2014]\s+)?(?:s(\d{1,2})\s+)?(?:\[(?:(?:complete )?batch|complete)\]|(?:complete\s+)?batch|complete|\[?\d{1,4}\s*[-~\u2013]\s*\d{1,4}\]?)(?=\s|$)/.exec(text);
  if(!batch)return false;
  const phrase=namedSeason(batch[1]);
  if(!phrase?.stem)return false;
  // Two explicit, incompatible coordinates refute each other even when
  // the catalogue does not name a season. Neither can grant admission.
  const opposed=batch[2] && Number(batch[2])!==phrase.season;
  if(!opposed && (seasons.size!==1 || seasons.has(phrase.season)))return false;
  const stem=key(phrase.stem),marker=key(batch[1]),full=key(text);
  const names=titles.filter(t=>typeof t==='string').map(t=>key(t.replace(year,'')));
  return names.includes(stem) && !names.some(name=>name.startsWith(marker) && full.startsWith(name));
}

export function contradictsCatalogueSeason(detail, aliases, source, label, files, hints, rootName, related) {
  if (!['TV','TV Series','Web'].includes(detail?.format) ||
      !files.some(f=>f.episodeIds?.some(id=>detail.episodes?.some(e=>e.id===id&&e.type==='Episode')))) return false;
  const seasons=hints??catalogueSeasonHints(detail,aliases,source);
  if(opposedBatchSeason(label,[detail.title,...aliases],seasons))return true;
  if(detail.format==='Web')return webSeasonConflict(label,[detail.title,...aliases],seasons);
  if(seasons.size)return conflictingSeasonMarkers(detail,aliases,source,label,files,seasons,rootName);
  // An unnumbered original with a same-title numbered sequel can still
  // contradict its own explicit S01 coordinate. Never infer an offset or
  // promote an unnumbered title from a relationship alone.
  if(related?.state!=='related_titles' || related.anidbId!==detail.anidbId ||
     !Array.isArray(related.items) || related.items.some(row=>/^prequel$/i.test(row?.relation)))return false;
  const sequels=related.items.filter(row=>/^sequel$/i.test(row?.relation) &&
    Number.isSafeInteger(row.anidbId) && row.anidbId>0 && row.anidbId!==detail.anidbId)
    .map(row=>row.title);
  if(!sequels.length)return false;
  const other=catalogueSeasonHints(detail,aliases,{aliases:()=>sequels});
  if(other.size!==1||other.has(1))return false;
  const names=new Set([detail.title,...aliases].map(key));
  return [label,...files.map(file=>file.name.split(/[\\/]/).pop())].some(value=>{
    if(typeof value!=='string')return false;
    const text=value.normalize('NFKC');
    for(const {tag,season} of wrappedSeasons(text)){
      if(!other.has(season))continue;
      const before=text.slice(0,tag.index).replace(/^\s*\[[^\]]+\]\s*/,'');
      if(/(?:^|[^\p{L}\p{N}])(?:s(?:eason)?[ ._-]*0?1(?:[ ._-]*e\d{1,4})?|0?1[x×]\d{1,3})(?:v\d+)?(?![\p{L}\p{N}])/iu.test(before) &&
         !names.has(key(text.slice(0,tag.index+tag[0].length))))return true;
    }
    return false;
  });
}

// A veto only. Delivery intent has no authority over episode types or identity.
export function conflictingSeasonMarkers(detail,aliases,source,label,files,hints,rootName){
  const trusted=[detail.title,...aliases].filter(t=>typeof t==='string');
  const seasons=hints??catalogueSeasonHints(detail,aliases,source);
  if(!seasons.size)return false;
  const names=new Set(trusted.flatMap(t=>[key(t),key(t.replace(year,''))]));
  const conflict=n=>seasons.size!==1||!seasons.has(n);
  // Only whole external markers are evidence. Never rewrite words inside
  // an episode title, infer the requested season or supply an offset.
  const wordConflict=value=>{
    if(typeof value!=='string')return false;
    const raw=value.normalize('NFKC').toLowerCase().trim();
    let title=raw.replace(/^\[[^\]]+\]\s+/,'');
    if(names.has(key(raw)))return false;
    // Examine the whole marker before peeling off trailing technical tags.
    // A terminal year can be inside the marker, as in [First Season (2025)].
    for(;;){
      if(names.has(key(title)))return false;
      // Complete and a year may qualify the season inside the same wrapper.
      let stem=title;
      for(let i=0;i<2;i++){
        stem=stem.replace(seasonQualifier,'');
        if(names.has(key(stem)))return false;
      }
      const phrase=namedSeason(stem);
      if(phrase && (!phrase.stem||names.has(key(phrase.stem))))return conflict(phrase.season);
      const previous=title.replace(/\s*\[[^\]]+\]$/,'').trim();
      if(!previous || previous===title)return false;
      title=previous;
    }
  };
  if(wordConflict(label)||wordConflict(rootName)||files.some(file=>
      file.name.split(/[\\/]/).slice(0,-1).some(wordConflict)))return true;
  // A descriptor root may name a collection including extras. Only a
  // standalone contradictory label for the same work vetoes a whole season.
  if(rootName && files.length>1 && detail.complete && detail.nextPage==null){
    const roster=detail.episodes.filter(e=>e.type==='Episode');
    const selected=new Set(files.flatMap(f=>f.episodeIds));
    const root=rootName.normalize('NFKC').trim();
    if(roster.length===detail.episodeCount && roster.length===selected.size &&
       roster.every(e=>selected.has(e.id)) && !names.has(key(root))){
      let token=root;
      for(const gap of root.matchAll(/\s+-\s+/g)){
        if(names.has(key(root.slice(0,gap.index))))token=root.slice(gap.index+gap[0].length);
      }
      const unwrapped=/^(?:\[([^\[\]]+)\]|\(([^()]+)\))$/.exec(token);
      const single=(unwrapped?.[1]??unwrapped?.[2]??token)
        .replace(/(^|\s+-\s+)(\d{1,2})[x\u00d7](\d{1,3})(v\d+)?$/iu,'$1S$2E$3$4');
      const marker=/^(?:S(?:\d{1,2})[ ._-]*)?(?:E(\d{1,4})|(?:PV|NCOP|NCED|OVA|OAV|OAD|SP|Special|Trailer)\d*)(?:v\d+)?$/i.exec(single);
      if(marker &&
          (!marker[1] || !roster.some(e=>e.number===Number(marker[1]))))return true;
    }
  }
  const labels=[label,rootName,...files.flatMap(file=>file.name.split(/[\\/]/))];
  return labels.some(value=>{
    if(typeof value!=='string')return false;
    const text=value.normalize('NFKC');
    // A whole season tag after an explicit coordinate is additional
    // evidence. Leave leading groups and ordinary episode text alone.
    for(const {tag,season,word} of wrappedSeasons(text)){
      if(!word || !conflict(season))continue;
      const before=text.slice(0,tag.index);
      if(/(?:^|[^\p{L}\p{N}])(?:s(?:eason)?[ ._-]*\d{1,2}(?:[ ._-]*e\d{1,4})?|\d{1,2}[x×]\d{1,3})(?:v\d+)?(?![\p{L}\p{N}])/iu.test(before) &&
         !names.has(key(text.slice(0,tag.index+tag[0].length))))return true;
    }
    // The planner may infer a number from the end of a filename. Keep
    // the season prefix binding regardless of suffix grammar or separators.
    for(const match of text.matchAll(/(?<![\p{L}\p{N}])s(?:eason(?=\d))?[ ._-]*(\d{1,3})(?=$|[^\p{L}\p{N}]|[a-z]+\d)/giu))
      if(conflict(Number(match[1])))return true;
    for(const match of text.matchAll(/(?<![\p{L}\p{N}])(\d{1,2})[x\u00d7]\d{1,3}(?:v\d+)?(?![\p{L}\p{N}]|\.\d)/giu))
      if(conflict(Number(match[1])))return true;
    return releaseSeasons(text,trusted).some(conflict);
  });
}

const registrySingleCaption = /^[^[\]]+ s01e\d{1,3}(?: \[(?:720p|1080p|2160p)(?: WEB-DL)?\])?$/i;

export const allowsRegistrySingleCaption = title =>
  typeof title === 'string' && registrySingleCaption.test(title) && singleCoordinate(title)?.episode > 0;

// Derive this shape from the saved plan, independently of today's catalogue.
// It can require a recheck, but can never establish an episode identity.
export function unnumberedRegistryShape(request, title, files) {
  if (request.kind!=='series' || request.monitorFuture || request.episodeIds.length<2 ||
      files?.length!==1 || !title || episodeNumbers(files[0].name)?.type!=='Unnumbered') return;
  const member=/^([^/\\[\]]+) \[[a-f0-9]{8}\]\.mkv$/i.exec(files[0].name);
  const listing=/^([^[\]]+) s01e(\d{1,3})(?: \[[^\]]+\])*$/i.exec(title);
  return member && listing ? {member,listing} : undefined;
}

// A fully named unnumbered single may nominate one registry check.
// Undefined means another mapping, null means the shape lost its evidence.
export function unnumberedRegistryTarget(request, detail, related, title, files) {
  const shape=unnumberedRegistryShape(request,title,files);
  if(!shape)return;
  const {member,listing}=shape;
  if (!isCompleteAniDbDetail(detail,request.anidbId)) return null;
  // Do not let a second coordinate or an installment tag hide in the quality field.
  if (!registrySingleCaption.test(title)) return null;
  if (!['TV','TV Series'].includes(detail.format) || detail.episodes.some(e=>
      e.type==='Special' && request.episodeIds.includes(e.id))) return;
  if (!singleCoordinate(title) || related?.state!=='related_titles' || related.anidbId!==detail.anidbId ||
      !Array.isArray(related.items) || related.items.length || (related.indirectInstallments??[]).length) return null;
  const normalize=t=>t.normalize('NFKC').toLowerCase().replace(/:(?=\s)/g,'');
  if (normalize(detail.title)!==normalize(member[1]) || normalize(detail.title)!==normalize(listing[1])) return null;
  const targets=detail.episodes.filter(e=>e.type==='Episode' && e.number===Number(listing[2]));
  return targets.length===1 && !targets[0].editionAlias ? targets[0].id : null;
}

const subtitle = /\(([^(),:]+:\s+([^(),:]+))(?:,\s*(?:dual-audio|multi-subs))*\)\s*$/i;
const standard = text => /[ ._-]s01e\d{1,3}(?:[ ._-]+(?:\d{3,4}p|AMZN|NF|WEB-DL|DUAL|(?:DDP|AAC)\d\.\d|H\.26[45]))*\s*$/i.test(text);
export function contractedCaption(title) {
  const full = typeof title==='string' && title.match(subtitle);
  if (!full || !standard(title.slice(0,full.index))) return false;
  const label=title.replace(/^\s*\[[^\]]+\]\s*/,'').split(/[ ._-]+s01e\d/i)[0]
    .replace(/[ ._-]+/g,' ').toLowerCase();
  return /^[\p{L}\d]{2,} and [\p{L}\d]{2,}$/u.test(label) &&
    label.replace(' and ',' & ')===full[2].toLowerCase();
}

// A literal streamed member repeats the complete listing minus its trailing
// translated title. This is title evidence only, never a file registration.
export function streamedCaption(title) {
  if(!contractedCaption(title) || title.length>500 || /[\x00-\x1f\x7f]|[=/]/.test(title))return;
  const match=/^\[([a-z]{3,24}(?:v\d+)?)\] ([\p{L}]{3,}) and ([\p{L}]{3,}) S01E(\d{2}) (1080p (?:AMZN|NF) WEB-DL DUAL (?:DDP|AAC)\d\.\d H\.264) \(([^(),:]+): ([^(),:]+), Dual-Audio, Multi-Subs\)$/iu.exec(title);
  if(!match)return;
  const [,group,left,right,episode,tech,prefix,suffix]=match;
  const expected=left+'.and.'+right+'.S01E'+episode+'.'+tech.replaceAll(' ','.')+'.MSubs-'+group+'.mkv';
  if(!Number(episode) || competingTag(group) || suffix!==left+' & '+right)return;
  return {expected,episode:Number(episode),title:prefix+': '+suffix,suffix};
}

export function streamedSubtitle(title,files) {
  if(files?.length!==1)return;
  const titled=titledEpisode(title,files);
  if(titled)return titled;
  const anchor=streamedCaption(title);
  if(anchor && files[0].name===anchor.expected)return anchor;
}

export function confirmsSubtitle(anchor,request,detail,related,aliases,files,today) {
  if(!anchor || request?.kind!=='series' || request.monitorFuture || request.linkedExtraWork ||
     !isCompleteAniDbDetail(detail,request.anidbId) || !['TV','TV Series'].includes(detail.format) ||
     detail.kind!=='series' || !parsePartialDate(detail.airDate,true) || !parsePartialDate(detail.endDate,true) ||
     inferReleaseState({...detail,today}).state!=='completed' || !Array.isArray(aliases) || related?.state!=='related_titles' ||
     related.anidbId!==request.anidbId || !Array.isArray(related.items) || related.items.length ||
     (related.indirectInstallments!==undefined && (!Array.isArray(related.indirectInstallments) ||
      related.indirectInstallments.length)) || files[0].episodeIds?.length!==1)return false;
  const titles=aliases.filter(t=>typeof t==='string' && t.split(':').length===2 &&
    t.endsWith(': '+anchor.suffix) && key(t.split(':')[0]).length>=4);
  if(!titles.includes(anchor.title) || !titles.includes(detail.title) ||
     new Set(titles.map(t=>key(t.split(':')[0]))).size<2)return false;
  const regular=detail.episodes.filter(e=>e.type==='Episode').sort((a,b)=>a.number-b.number);
  if(regular.length!==detail.episodeCount || regular.length<2 || regular.length>30 ||
     regular.some((e,i)=>e.number!==i+1 || e.editionAlias || !parsePartialDate(e.airDate,true) ||
       e.airDate<detail.airDate || e.airDate>detail.endDate || i>0 && e.airDate<regular[i-1].airDate))return false;
  const id=regular[anchor.episode-1]?.id;
  return Boolean(id && id===files[0].episodeIds[0] && request.episodeIds.includes(id));
}

// Match a single standalone conjunction between the complete listing and
// member stems. Never fold alternate words or use a filename guess as proof.
export function registeredConjunction(detail, related, title, files, aliases=[], probe=false) {
  if (files.length!==1 || !title || (!probe && !files[0].registeredEd2k)) return;
  const file=files[0], name=file.name.split(/[\\/]/).at(-1);
  const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/:(?=\s)/g,'').replace(/[ ._-]+/g,' ').trim();
  const stem=text=>normalize(text.replace(/^\s*\[[^\]]+\]\s*/,'')
    .split(/[ ._-]+s\d{1,2}e\d/i)[0]);
  const label=stem(title), member=stem(name);
  const opposite=text=>text.includes(' & ')?text.replace(' & ',' and '):text.replace(' and ',' & ');
  // A short stem shared by the listing and file may nominate one registration
  // only when the listing also contains the complete trusted colon title.
  const full=label===member && /^[\p{L}\d]{2,} and [\p{L}\d]{2,}$/u.test(member) &&
    title.match(subtitle);
  if (!full && (probe || label===member || opposite(label)!==member)) return;
  // A member already matching a trusted name uses the existing identity checks.
  if ([detail?.title,...aliases].some(t=>key(t)===key(member))) return;
  const local=singleCoordinate(name), listing=singleCoordinate(title);
  const episode=detail?.episodes?.find(e=>e.id===file.episodeIds?.[0]);
  // With a shared short label, allow only the regular coordinate and
  // technical tags between the stem, checksum and trusted full title.
  const checksum=full && /\s\[[0-9a-f]{8}\]\.mkv$/i.exec(name);
  const matches=full ? local?.season===1 && file.name===name &&
    isCompleteAniDbDetail(detail,detail?.anidbId) && ['TV','TV Series'].includes(detail.format) &&
    detail.episodes.filter(e=>e.type==='Episode' && e.number===local.episode).length===1 &&
    normalize(full[2])===opposite(member) &&
    [detail?.title,...aliases].some(t=>t && t.toLowerCase()===full[1].toLowerCase()) &&
    contractedCaption(title) && ![title,name].some(text=>{
      const group=/^\s*\[([^\]]+)\]/.exec(text);
      return group && competingTag(group[1]);
    }) &&
    checksum && standard(name.slice(0,checksum.index))
    : detail && label===normalize(detail.title);
  return Boolean(detail && matches && local && listing &&
    local.season===listing.season && local.episode===listing.episode &&
    file.episodeIds?.length===1 && episode?.type==='Episode' && !episode.editionAlias &&
    episode.number===local.episode && related?.state==='related_titles' &&
    related.anidbId===detail.anidbId && Array.isArray(related.items) && !related.items.length &&
    !(related.indirectInstallments??[]).length);
}

// Recheck the selected video labels even when an earlier build approved
// the listing. Never infer a manual language choice from the filename.
export function selectedLanguageConflict(title,files,english) {
  const options={allowEnglishDub:english===true};
  const listing=releaseLanguageSuitability(title,options);
  if(!listing.eligible)return listing.reason;
  for(const file of files){
    const name=file.name.split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,5}$/i,'');
    const language=releaseLanguageSuitability(name,options);
    if(!language.eligible)return language.reason;
  }
}

export function outsideQualityProfile(title,files,allowUhd) {
  const listed=releaseFacts(title??'').resolution;
  return allowUhd!==true && listed>=2160 || files.some(file=>{
    const height=memberResolution(file?.name);
    return height>=2160 && allowUhd!==true || Boolean(height && listed && height!==listed);
  });
}

// These vetoes need only the original listing, requested kind, selected
// names and explicit track and quality consent. A pass cannot establish identity,
// ownership, or permission to start. Recompute on each durable boundary.
export function selectedReleasePolicy(kind,title,files,english,allowUhd) {
  const language=selectedLanguageConflict(title,files,english);
  if(language)return {state:'reject',reason:language};
  if(outsideQualityProfile(title,files,allowUhd))
    return {state:'reject',reason:'outside_quality_profile'};
  if(kind==='series'&&(fractionalEpisode(title)||files.some(file=>fractionalEpisode(file.name))))
    return {state:'reject',reason:'ambiguous_episode_numbering'};
  return {state:'pass'};
}

// Episode captions after the coordinate are not alternate show titles.
export function selectedFileConflict({ streamed=false, registeredSingle=false, detail, aliases, releaseQueries, candidate, files, partition, related, rootName, onTitleConflict }) {
  function mismatch(code){
    try{onTitleConflict?.(code)}catch{}
    return 'release_title_mismatch';
  }
  if (!streamed && titledEpisode(candidate.title,files)) return mismatch(6);
  const catalogueNames=releaseQueries?.aliases?.(detail.anidbId) ?? [];
  const hints=catalogueSeasonHints(detail,aliases,{aliases:()=>catalogueNames});
  if ((!partition || partition.localSeason) && contradictsCatalogueSeason(detail,aliases,releaseQueries,candidate.title,files,hints,rootName,related)) return 'related_installment_mismatch';
  if(outsideQualityProfile(candidate.title,files,candidate.selectionPolicy?.allowUhd))return 'outside_quality_profile';
  const {evidence}=assessListing(candidate);
  const source=evidence.facts.source;
  const tv = ['TV','TV Series'].includes(detail.format);
  if (!tv && registeredConjunction(detail,related,candidate.title,files,aliases,true)===false) return mismatch(6);
  const season = tv && (searchSeason(detail,aliases,releaseQueries) || (hints.size===1&&[...hints][0]) || suffixNumber(detail.title) ||
    searchSeason({...detail,title:detail.title.replace(/ stage$/i,' Season')},
      aliases.map(t=>t.replace(/ stage$/i,' Season')),{}));
  const titles = [detail.title, ...aliases, ...catalogueNames]
    .filter(t=>typeof t==='string' && t.trim());
  const relatives = new Set(related?.items?.map(item=>key(item.title)));
  const relativeStems = new Set((related?.items ?? [])
    .filter(item=>item.anidbId!==detail.anidbId)
    .flatMap(item=>[item.title,...(Array.isArray(item.aliases)?item.aliases:[])])
    .filter(value=>typeof value==='string').map(value=>key(value.trim().replace(year,''))));
  const names = new Set(titles.map(key));
  const stated = Number(/(?:^|[ ._-])(?:S|Season[ ._-]*)(\d{1,2})(?=E\d|$|[ ._\]-])/i.exec(candidate.title)?.[1]);
  const stems = new Set(titles.map(t => key(base(t.replace(year,'')))));
  const aired = Number((detail.airDate??detail.startDate)?.slice?.(0,4));
  for (const file of files) {
    const name = file.name.split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,5}$/i,'').replaceAll('_',' ');
    const language = releaseLanguageSuitability(name,{allowEnglishDub:candidate.selectionPolicy?.allowEnglishDub===true});
    if (!language.eligible) return language.reason;
    const fileSource = releaseFacts(name).source;
    if (source && fileSource && source!==fileSource) return mismatch(4);
    if(detail.kind==='movie' && (filmConflict(titles,name)||filmConflict(titles,candidate.title)))
      return 'related_installment_mismatch';
    if (!tv) continue;
    const match = coordinate.exec(name) ?? /(?:^|[ .-])(\d{2,3})(?:v\d+)?(?=$|[ .(\[-])/i.exec(name);
    if (match?.length===2 && !detail.episodes?.some(e=>e.number===Number(match[1]) && file.episodeIds?.includes(e.id))) continue;
    if (!match) continue;
    const explicit = match.length===2 ? 0 : Number(match[1] ?? match[2]);
    if (!partition && match.length!==2 && (match[1]??match[2])!==undefined && explicit===0) return 'related_installment_mismatch';
    if (!partition && explicit && explicit !== (season || stated || 1)) return 'related_installment_mismatch';
    const prefix = name.slice(0,match.index).replace(/^(?:\s*\[[^\]]+\]\s*)+/,'')
      .replace(/[\s.-]+$/,'');
    if (!prefix || names.has(key(prefix))) continue;
    const date = year.exec(prefix);
    if (date && aired && Number(date[1])!==aired && !season) return mismatch(5);
    const stem = prefix.replace(year,'').trim();
    if (!stem || names.has(key(stem)) || explicit===season && stems.has(key(stem))) continue;
    // Unknown numeric labels, codec tags and bracketed metadata are neutral.
    // A validated cour plan already checked season/cour coordinates and
    // family ancestry. Only compare the show portion here.
    let plain = stem.replace(/\[[^\]]*\]/g,'').trim();
    if (partition) plain = plain.replace(/[ .-]+(?:(?:part|cour)[ .-]*\d+|\d+(?:st|nd|rd|th) cour)$/i,'');
    const normalized = key(plain);
    const suffix = suffixNumber(plain);
    const installment = explicit || suffix;
    if (!partition && suffix!==null && (suffix===0 || suffix!==(season || stated || 1))) return 'related_installment_mismatch';
    const linked = installment && (installment===(season || stated || 1) || partition);
    if (linked && stems.has(key(base(plain)))) continue;
    if (partition?.verifiedStems?.some(t=>key(t)===normalized)) continue;
    if (relatives.has(normalized) && !linked) return 'related_installment_mismatch';
    // Allow a contiguous descriptive abbreviation of the requested title,
    // never a longer title that merely starts with the requested name.
    const short = key(base(plain));
    // The default first-season coordinate cannot turn an exact related
    // title into an abbreviation of a different work.
    if (!partition && installment===1 && relativeStems.has(short) && !stems.has(short))
      return 'related_installment_mismatch';
    if (short.length>=6 && (!suffix || linked) &&
        (linked || /[ .-]/.test(plain)) && [...stems].some(t=>t.includes(short))) continue;

    if (streamed && !partition && explicit===1) continue;
    if (registeredSingle && !partition && explicit && registeredConjunction(detail, related, candidate.title, files, aliases)) continue;
    if (/\p{L}{2}/u.test(plain) && !names.has(key(plain)) &&
        !/^(?:BD|WEB|DVD|\d+p|x26[45])$/i.test(plain)) return mismatch(6);
  }
  return null;
}
