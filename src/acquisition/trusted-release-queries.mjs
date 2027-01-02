import {torrentFileKind} from './evaluate-stopped-manifest.mjs';
import { numberedSpecialWorks } from '../catalogue/numbered-special-works.mjs';

const withoutCatalogueYear = title => typeof title === 'string' ? title.replace(/\s+\((?:19|20)\d{2}\)$/, '') : null;

// Only the current AniDB detail and same-ID title source may supply these
// search terms. A browser-provided release query is never trusted directly.
export function trustedReleaseQueries(title, aliases = []) {
  const queries = [];
  const seen = new Set();
  const maxQueries = 4;
  for (const value of [title, withoutCatalogueYear(title),
    ...(Array.isArray(aliases) ? aliases.slice(0, 10) : [])]) {
    if (typeof value !== 'string') continue;
    const full = value.trim();
    // AniDB can give a unique main title followed by a long subtitle. Use
    // that named main title when the full title cannot fit Prowlarr's query
    // limit. Independent title, episode, and file checks still gate a grab.
    const long = full.length > 120;
    const main = long ? full.split(/[:：]/u, 1)[0].trim() : full;
    const query = !long || (main !== full && main.length >= 16 &&
      main.split(/\s+/u).length >= 3) ? main : null;
    if (query !== null && ([...query].length < 2 || query.length > 120 ||
        /[\x00-\x1f\x7f]/.test(query))) continue;
    // Prowlarr treats punctuation in a long AniDB main title literally for
    // some indexers. Search its distinctive leading words as a second same-ID
    // retrieval hint; torrent files still need exact identity validation.
    const words = long ? (query ?? full).match(/[\p{L}\p{N}]+/gu) ?? [] : [];
    const plainPrefix = words.slice(0, 3).join(' ');
    for (const candidate of [...(query ? [query] : []),
      ...(words.length >= 4 && plainPrefix.length >= 16 &&
        plainPrefix.length <= 120 ? [plainPrefix] : [])]) {
      const key = candidate.toLocaleLowerCase('en');
      if (seen.has(key)) continue;
      seen.add(key);
      queries.push(candidate);
      if (queries.length === maxQueries) return queries;
    }
  }
  // Long official names can fit the provider limit while differing from
  // indexer spelling in later words. Reuse only spare slots for retrieval;
  // these prefixes never become trustedIdentityTitles or bypass exact preview.
  for (const value of [title, ...(Array.isArray(aliases) ? aliases.slice(0, 10) : [])]) {
    if (queries.length === maxQueries) break;
    if (typeof value !== 'string' || value.length < 60) continue;
    const words = value.match(/[\p{L}\p{N}]+/gu) ?? [];
    const prefix = words.slice(0, 3).join(' ');
    const key = prefix.toLocaleLowerCase('en');
    if (words.length < 8 || prefix.length < 16 || prefix.length > 120 || seen.has(key)) continue;
    queries.push(prefix);
    seen.add(key);
  }
  // Reuse spare query slots only after retaining the existing same-ID names.
  for (const query of [...queries]) {
    const neutral=query.replace(/[:：]/gu,' ').replace(/\s+/gu,' ').trim();
    const key=neutral.toLocaleLowerCase('en');
    if(neutral!==query&&!seen.has(key)) {
      queries.push(neutral);seen.add(key);
      if(queries.length===maxQueries)break;
    }
  }
  return queries;
}

// Search prefixes retrieve candidates; they are not evidence that a release
// belongs to the AniDB title. Only the main title or same-ID official names
// may establish the provisional file-planning identity.
// Retrieval only. Removing a catalogue cour qualifier never establishes identity.
export function courHints(title,aliases) {
  const suffix=/\s+\((?:19|20)\d{2} [1-4] Cour\)$/iu;
  return trustedReleaseQueries(title,aliases).filter(q=>suffix.test(q))
    .map(q=>q.replace(suffix,'')).filter(q=>q.length>=12 && /\S+\s+\S+/u.test(q)).slice(0,2);
}

// These extra canonical searches only retrieve candidates. Use a real
// complete sequence and never infer a count or year from an indexer.
export function seasonSearchHints(detail) {
  const title=trustedReleaseQueries(detail.title)[0];
  if(!title || title!==detail.title || !['TV','TV Series'].includes(detail.format))return [];
  const rows=detail.episodes.filter(e=>e.type==='Episode'), n=rows.length;
  if(n<2 || n>9999 || (detail.episodeCount??n)!==n ||
    new Set(rows.map(e=>e.number)).size!==n ||
    rows.some(e=>!Number.isSafeInteger(e.number)||e.number<1||e.number>n))return [];
  const last=String(n).padStart(2,'0');
  const year=/^(?:19|20)\d{2}\b/.exec(detail.airDate)?.[0];
  return [year&&!title.includes(year)?title+' '+year:null,title+' 01-'+last,title+' '+last]
    .filter(q=>q && q.length<=120);
}

export function trustedPackQueries(title, aliases = [], { saved = false } = {}) {
  const queries = trustedReleaseQueries(title, aliases);
  const batches = queries.map(query => `${query} batch`)
    .filter(query => query.length <= 120);
  // A bare installment number can be swallowed by fuzzy indexer searches.
  // Spell it out for retrieval while preserving the original identity names.
  const canonical = queries[0] === title ? title : '';
  const numbered = /^(.+[^\s]) ([2-9]|[1-9]\d)$/u.exec(canonical);
  // Validate previously saved retrieval strings without emitting them on new searches.
  if (saved && canonical && !/\d|\b(?:season|part|volume|episode|final)\b/iu.test(withoutCatalogueYear(canonical))) {
    const names = [...new Set(trustedIdentityTitles(title,aliases).map(withoutCatalogueYear)
      .filter(name=>name && !/\d|\b(?:season|part|volume|episode|final)\b/iu.test(name)))];
    return [...names.slice(0,2).flatMap(name=>[name+' Season 1',name+' S01'])
      .filter(q=>q.length<=120),...batches];
  }
  if (!numbered || !/\p{L}/u.test(numbered[1]) ||
      /\b(?:season|part|volume|episode)$/iu.test(numbered[1])) return batches;
  const precise = `${numbered[1]} Season ${numbered[2]}`;
  return precise.length <= 120 && !queries.includes(precise) ? [precise, ...batches] : batches;
}

// These phrases retrieve candidates. They do not establish file identity.
export function trustedExtraRetrievalQueries(detail, request, aliases) {
  const [title] = trustedIdentityTitles(detail.title, aliases);
  if (!title || detail.kind !== 'series') return [];
  const { episodeIds } = request;
  const special = episodeIds.length === 1 && detail.episodes.find(episode =>
    episode.id === episodeIds[0] && episode.type === 'Special');
  const base = title.replace(/\s+\((?:19|20)\d{2}\)$/, '').split(/[:：]/u, 1)[0].trim();
  const meaningfulName = special && typeof special.title === 'string' &&
    !/^(?:episode|special|ova|ona)\s*\w{0,5}$/iu.test(special.title.trim());
  let work;
  if (request.linkedExtraWork === true && detail.complete === true && episodeIds.length > 1) {
    const works = numberedSpecialWorks(detail.episodes);
    const first = works.get(episodeIds[0]);
    if (first && episodeIds.every(id => works.get(id) === first)) work = first;
  }
  const formatHints = ['OVA', 'OAD'].includes(detail.format) ? ['OVA', 'OAD'] :
    detail.format === 'ONA' || detail.format === 'Web' && request.linkedExtraWork === true ? ['ONA'] : [];
  const hints = special ? [
    ...(meaningfulName ? [`${base} ${special.title.trim()}`] : []),
    `${base} Special`, `${base} Picture Drama`, `${base} SP${String(special.number).padStart(2, '0')}`,
  ] : work ? [`${base} ${work.title.split(/[:：]/u).at(-1).trim()}`, `${work.title} ${work.format}`] :
    formatHints.filter(format => !base.toUpperCase().match(/[A-Z]+/g)?.includes(format))
    .map(format => `${base} ${format}`);
  return [...new Set(hints)].filter(query => base.length >= 2 && query.length <= 120 &&
    !/[\x00-\x1f\x7f]/.test(query));
}

export function trustedIdentityTitles(title, aliases = []) {
  const source = [title, typeof title === 'string' ?
    title.replace(/\s+\((?:19|20)\d{2}\)$/, '') : null,
  ...(Array.isArray(aliases) ? aliases.slice(0, 10) : [])];
  const names = new Set();
  for (const value of source) {
    if (typeof value !== 'string') continue;
    const full = value.trim();
    const name = full.length > 120 ? full.split(/[:：]/u, 1)[0].trim() : full;
    if ([...name].length >= 2 && name.length <= 120 &&
        !/[\x00-\x1f\x7f]/.test(name)) names.add(name);
  }
  return trustedReleaseQueries(title, aliases).filter((query) => names.has(query));
}

// A missing-episode search is derived only from the current same-ID title
// source and an AniDB episode number. Preserve it through preflight and
// submission so a broad title page cannot make an older hit disappear.
export function trustedTargetedQuery(title, aliases, episodeNumber) {
  return trustedTargetedQueries(title, aliases, episodeNumber)[0] ?? null;
}

export function singleLetterTitle(title) {
  const value = typeof title === 'string' ? title.trim() : '';
  return /^\p{L}$/u.test(value) ? value : null;
}

export function trustedSingleLetterTitle(title, aliases) {
  const short = singleLetterTitle(title);
  return short && Array.isArray(aliases) && !aliases.some(value =>
    typeof value === 'string' && [...value.trim()].length > 1) ? short : null;
}

// A search coordinate is never an identity alias. Years, cours and parts do
// not identify seasons. Use only consistent same-title evidence.
export function retrievalSeason(title, aliases, linkedNames = []) {
  const ordinals = ['first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth'];
  const explicit = new Set();
  for (const value of [title,...(aliases ?? []).slice(0,10)]) {
    if (typeof value !== 'string') continue;
    const m = /\s+(?:(?:season\s*|s)0?([1-9]\d?)|(\d{1,2})(?:st|nd|rd|th) season|([a-z]+) season)$/i.exec(withoutCatalogueYear(value));
    const n = m && (Number(m[1] ?? m[2]) || ordinals.indexOf(m[3]?.toLowerCase())+1);
    if (n) explicit.add(n);
  }
  if (explicit.size) return explicit.size===1 ? [...explicit][0] : null;
  const seasons = new Set(), numbers = new Set();
  for (const name of linkedNames) {
    const m = /(?:^|[ ._-])S(\d{1,2})E(\d{1,4})(?=$|[ ._\-[\(])/i.exec(name);
    if (!m || !Number(m[1]) || !Number(m[2])) continue;
    seasons.add(Number(m[1]));
    numbers.add(Number(m[2]));
  }
  return seasons.size===1 && numbers.size>=2 ? [...seasons][0] : null;
}

export function searchSeason(detail,aliases,source) {
  if (!['TV','TV Series'].includes(detail.format)) return undefined;
  try { return retrievalSeason(detail.title, aliases, source.linkedNames?.(detail.anidbId)); }
  catch { return retrievalSeason(detail.title,aliases); }
}

export function trustedTargetedQueries(title, aliases, episodeNumber, season=retrievalSeason(title,aliases)) {
  if (!Number.isSafeInteger(episodeNumber) || episodeNumber < 1 ||
      episodeNumber > 9_999) return [];
  const suffix = ` ${String(episodeNumber).padStart(2, '0')}`;
  const queries = trustedReleaseQueries(title, aliases);
  const short = trustedSingleLetterTitle(title, aliases);
  const hints = [];
  if (season && !short) {
    for (const name of queries) {
      const base = withoutCatalogueYear(name).replace(/\s+(?:(?:season\s*|s)\d{1,2}|(?:\d{1,2}(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth) season)$/i,'');
      if (/\b(?:part|cour)\b/i.test(base)) continue;
      const query = base+' S'+String(season).padStart(2,'0')+'E'+suffix.trim();
      if (query.length<=120 && !hints.includes(query)) hints.push(query);
      if (hints.length===2) break;
    }
  }
  return [...hints,...(short && !queries.length ? [short] : queries).map((query) => `${query}${suffix}`)
    .filter((query) => query.length <= 120).slice(0, 4)];
}

export function trustedResidualEpisodeQuery(title, aliases, episodeNumber) {
  const targeted = trustedTargetedQueries(withoutCatalogueYear(title), aliases, episodeNumber, null)
    .find(query => query.length <= 116);
  return targeted && !trustedSingleLetterTitle(title, aliases) ? `${targeted} DVD` : null;
}

// An incidental word match can retrieve a pack, but cannot identify a
// different catalogue title. Only apply this to regular TV plans with a pack or episode label.
// Full catalogue aliases are evidence about explicit season markers only.
// Never emit these aliases as extra searches or derive a season from a year.
const seasonWords=['one','two','three','four','five','six','seven','eight','nine','ten'];
const seasonOrdinals=['first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth'];
const seasonRomans=['i','ii','iii','iv','v','vi','vii','viii','ix','x'];

// A word or Roman ordinal is only a season marker on a corroborated stem.
// Keep raw title matching separate, including literal titles such as First Season.
export function namedSeason(value) {
  const m=/^(?:(.*?)\s+(?:-\s+)?)?[([]?(?:season[ ._-]+([a-z]+)|([a-z]+)[ ._-]+season)[)\]]?$/.exec(value);
  if (!m) return null;
  const season=1+(m[2]?Math.max(seasonWords.indexOf(m[2]),seasonRomans.indexOf(m[2])):seasonOrdinals.indexOf(m[3]));
  return season ? {stem:m[1]??'',season} : null;
}

// A separate pack label can follow a spelled-out season, even with an
// intervening numeric season. Never extract a season from episode prose.
export function namedBatchSeason(label,titles){
  const key=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  if(typeof label!=='string')return;
  const text=label.normalize('NFKC').toLowerCase().trim().replace(/^\[[^\]]+\]\s*/, '');
  const batch=/^(.+?)\s+(?:[-\u2013\u2014]\s+)?(?:s(\d{1,2})\s+)?(?:\[(?:(?:complete )?batch|complete)\]|(?:complete\s+)?batch|complete|\[?\d{1,4}\s*[-~\u2013]\s*\d{1,4}\]?)(?=\s|$)/.exec(text);
  if(!batch)return;
  const phrase=namedSeason(batch[1]);
  if(!phrase?.stem)return;
  const stem=key(phrase.stem),marker=key(batch[1]),full=key(text);
  const names=titles.filter(t=>typeof t==='string').map(t=>key(withoutCatalogueYear(t)));
  if(!names.includes(stem) || names.some(name=>name.startsWith(marker) && full.startsWith(name)))return;
  return {season:phrase.season,conflicting:Boolean(batch[2] && Number(batch[2])!==phrase.season)};
}

export function catalogueSeasonHints(detail,aliases,source) {
  const names=[detail.title,...aliases].filter(t=>typeof t==='string');
  const stem=name=>name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  const clean=name=>name.normalize('NFKC').trim().toLowerCase().replace(/\s+(?:\((?:19|20)\d{2}\)|\[(?:19|20)\d{2}\])$/,'');
  const bases=new Set(names.map(t=>stem(clean(t))).filter(Boolean));
  const hints=new Set();
  for(const raw of [...names,...(source?.aliases?.(detail.anidbId)??[])]){
    if(typeof raw!=='string')continue;
    const original=clean(raw);
    const name=original.replace(/\s+(?:\(([^()[\]]+)\)|\[([^()[\]]+)\])$/,(_,round,square)=>' '+(round??square).trim());
    const m=/^(.+?)[ ._-]+(?:(?:season[ ._-]*|s)0?([1-9]\d?)|([1-9]\d?)(?:st|nd|rd|th)[ ._-]+season)$/.exec(name);
    if(m&&((name===original&&names.includes(raw))||bases.has(stem(m[1]))))hints.add(Number(m[2]??m[3]));
    const marker=/[()[\]]$/.test(name)?null:namedSeason(name);
    if(marker && bases.has(stem(marker.stem)))hints.add(marker.season);
  }
  return hints;
}

// An archive may display the dated English name while the same-ID dump
// uses a dated romanized main title. Plan a clearly numbered TV season
// provisionally. This is neither a new query nor verified identity.
export function datedSeasonPlanTitle(request,detail,aliases,source,label) {
  if(request.kind!=='series'||request.monitorFuture||request.episodeIds.length<2)return;
  if(!['TV Series','TV'].includes(detail.format)||
     typeof label!=='string'||!Array.isArray(aliases)||!aliases.includes(detail.title))return;
  const year=/ \(((?:19|20)\d{2})\)$/.exec(detail.title)?.[0];
  const main=aliases[0];
  if(!year||typeof main!=='string'||main===detail.title||!main.endsWith(year)||
     !trustedIdentityTitles(detail.title,aliases).includes(main))return;
  const stem=withoutCatalogueYear(main);
  const key=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  if(key(stem).length<6)return;
  const caption=label.replace(/^\s*\[[^\]]+\]\s*/,'').replace(/(?:\s*\[[^\]]+\])+\s*$/,'').trim();
  const match=/^(.+?)[ ._-]+(?:\((?:season[ ._-]+|s)(\d{1,2})\)|(?:season[ ._-]+|s)(\d{1,2}))$/i.exec(caption);
  const season=Number(match?.[2]??match?.[3]);
  if(!match||season<2||key(match[1])!==key(stem))return;
  const hints=catalogueSeasonHints(detail,aliases,source);
  if(hints.size===1 && hints.has(season) &&
      catalogueSeasonHints({...detail,title:main},[main],source).has(season))return stem;
}

// A pack can shrink to a single selected file after ownership filtering.
// Keep the same title tokens as the full pack when the dash is a range,
// never using that range to assign a file to an episode.
function residualRange(title,allowed,detail,files,sourceFiles) {
  if(files.length!==1 || files[0].episodeIds.length!==1)return false;
  const plain=title.replace(/\[(\d{2,3}\s*-\s*\d{2,3})\](?=\s|$)/,'$1');
  const range=/^(.+?)\s+(\d{2,3})\s*-\s*(\d{2,3})(?=\s|$)/.exec(plain);
  if(!range || range[2].length!==range[3].length ||
      !allowed.some(name=>name.toLowerCase()===range[1].toLowerCase()))return false;
  const first=Number(range[2]),last=Number(range[3]);
  if(first<1 || first>=last || last-first>=detail.episodes.length)return false;
  const regular=detail.episodes.filter(e=>e.type==='Episode' && !e.editionAlias &&
    e.number>=first && e.number<=last);
  if(regular.length!==last-first+1 || new Set(regular.map(e=>e.number)).size!==regular.length ||
      !regular.some(e=>e.id===files[0].episodeIds[0]))return false;
  const suffix=plain.slice(range[0].length).trim();
  if(suffix && !/^(?:[\[\]()\s._-]|(?:\d{3,4}p|WEB(?:-DL)?|BluRay|BD|HEVC|AVC|(?:8|10|12)bit|x26[45])\b)+$/i.test(suffix))return false;
  if(!sourceFiles)return false;
  const videos=sourceFiles.filter(f=>torrentFileKind(f.name)==='video');
  if(videos.length!==regular.length || !videos.some(f=>f.name===files[0].name))return false;
  const remaining=new Set(regular.map(e=>e.number));
  for(const video of videos){
    const member=/^(.+?)\s+-\s+(\d{2,3})\.[a-z0-9]+$/i.exec(video.name.split('/').pop());
    if(!member || member[1].toLowerCase()!==range[1].toLowerCase() ||
        !remaining.delete(Number(member[2])))return false;
  }
  return true;
}

export function packTitleConflict(detail,aliases,source,label,files,sourceFiles) {
  if (!['TV','TV Series'].includes(detail.format) || !files?.length ||
      !files.every(f=>f.episodeIds.every(id=>detail.episodes.some(e=>e.id===id&&e.type==='Episode'))))return false;
  const allowed=trustedIdentityTitles(detail.title,aliases);
  const hints=catalogueSeasonHints(detail,aliases,source);
  const season=searchSeason(detail,aliases,source)??(hints.size===1?[...hints][0]:1);
  const words=s=>s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
  const title=label.replace(/^\s*\[[^\]]+\]\s*/,'');
  // A subtitle after the episode number is not part of the show name.
  // Keep Sxx so that a conflicting season still fails the check below.
  const coordinate=/(?:^|[\s._-])(?:(s\d{1,2})e|e(?:p(?:isode)?)?[\s._-]*|-\s*)(\d{1,4})(?:v\d+)?\b(?!\s*[-~–]\s*\d)/i.exec(title);
  const bare= /(?:^|[\s._-])(\d{2,3})(?:v\d+)?\b(?!\s*[-~–]\s*(?:\d|bit))/i.exec(title);
  const numbered=coordinate ?? (bare && !/season[ ._-]*$/i.test(title.slice(0,bare.index)) &&
    detail.episodes.some(e=>e.number===Number(bare[1]) && files[0].episodeIds.includes(e.id)) ? bare : null);
  const stem=numbered && files.length===1 && !residualRange(title,allowed,detail,files,sourceFiles)
    ? title.slice(0,numbered.index)+' '+(coordinate?.[1]??'') : title;
  const tokens=words(stem.replace(/\b\d{1,4}\s*[-~–]\s*\d{1,4}\b/g,' batch '));
  const marker=/^(?:complete|batch|season|s\d{1,2}(?:e\d+)?|bd(?:rip|remux)?|blu|bluray|web|webrip|dvd|dual|multi|subbed|dubbed|remux|hevc|av1|flac|aac|eng|jpn|cr|nf|netflix|amzn|x26[45]|h26[45]|(?:bd|web|dvd)?\d{3,4}p|\d{1,4}|e\d+)$/;
  const pack=files.length>1 || /\b(?:batch|complete|season\s*\d+|s\d{1,2})\b|\d+\s*[-~–]\s*\d+/i.test(label);
  if(!pack && !numbered)return false;
  let incidental=false;
  for(const value of allowed){
    const name=words(value);
    if(!name.length)continue;
    for(let i=0;i<=tokens.length-name.length;i++){
      if(!name.every((w,j)=>w===tokens[i+j]))continue;
      incidental=true;
      if(i && !tokens.slice(0,i).every(t=>marker.test(t)))continue;
      const rest=tokens.slice(i+name.length);
      // Parse whole metadata phrases. Brackets alone do not make an
      // arbitrary subtitle or conflicting season a release attribute.
      const trailing=rest.join(' ').replace(/^(?:(?:amazon prime video|japanese audio|english subs?|h 26[45]|(?:19|20)\d{2}|(?:8|10|12) ?bit|hi10p|ac3|sub|subs|jp|tv)(?: |$))+/,'');
      // The season comparison below validates the complete ordinal.
      const next=trailing.replace(/^(?:\d{1,2}(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth) season(?: |$)/,'').split(' ')[0];
      if(next && !marker.test(next) && !/^(?:episodes?|ep)\d{0,4}$/.test(next))continue;
      if (/^\d+$/.test(next) && Number(next)>1 && Number(next)<100)continue;
      if(rest.some((token,j)=>{
        const number=/^s(\d{1,2})(?:e\d+)?$/.exec(token)?.[1];
        if (number) return Number(number)!==season;
        if (token!=='season') return false;
        const ordinal=/^(\d{1,2})(?:st|nd|rd|th)$/.exec(rest[j-1])?.[1];
        if (ordinal) return Number(ordinal)!==season;
        const word=['first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth'].indexOf(rest[j-1])+1;
        if (word) return word!==season;
        if (/^\d{1,2}$/.test(rest[j+1])) return Number(rest[j+1])!==season;
        if (/^[ivxl]+$/.test(rest[j+1])) return ['i','ii','iii','iv','v','vi','vii','viii','ix','x'].indexOf(rest[j+1])+1!==season;
        return false;
      }))continue;
      return false;
    }
  }
  return incidental;
}

// An approved correction can use a catalogue spelling outside the two
// display names. Never derive these aliases from the listing or a file.
export function correctionSeasonQueries(detail,aliases,source) {
  if(!['TV','TV Series'].includes(detail?.format) || !aliases?.includes(detail.title))return [];
  const year=/ \((?:19|20)\d{2}\)$/.exec(detail.title)?.[0];
  if(!year || !detail.title.endsWith(' ('+detail.airDate?.slice(0,4)+')'))return [];
  let names;
  try { names=source?.aliases?.(detail.anidbId); } catch { return []; }
  if(!Array.isArray(names))return [];
  const hints=catalogueSeasonHints(detail,aliases,{aliases:()=>names});
  if(hints.size!==1)return [];
  const key=t=>t.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  const roots=new Set(aliases.filter(t=>typeof t==='string' && t.endsWith(year)).map(t=>key(withoutCatalogueYear(t))));
  const result=[];
  for(const name of names){
    if(typeof name!=='string'||name.length>120)continue;
    const match=/^([\p{L} ]+) (2nd|3rd|[4-9]th) season$/iu.exec(name);
    if(!match || !hints.has(Number(match[2][0])) || key(match[1]).length<12 || !roots.has(key(match[1])))continue;
    if(!result.some(q=>q.toLowerCase()===name.toLowerCase()))result.push(name);
    if(result.length===2)break;
  }
  return result;
}
