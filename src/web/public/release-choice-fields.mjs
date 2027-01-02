// Advertised hints only. These do not establish the downloaded tracks or
// AniDB registration; those facts remain separate from release selection.
export const DEFAULT_RELEASE_FILTERS = Object.freeze({ quality: 'bd1080', audio: 'japanese_dual' });
export function validReleaseFilters(value) {
  return value && ['bd1080','1080','720','bd','all'].includes(value.quality) &&
    ['japanese','japanese_dual','dual','english'].includes(value.audio) &&
    (value.packsOnly === undefined || typeof value.packsOnly === 'boolean');
}
// Advertised title coverage is separate from metainfo-checked episode coverage.
// A contiguous printed list is a retrieval hint only. Every file still
// needs its own independently validated coordinate.
export function enumeratedEpisodes(title){
  const match=/\((S\d{1,2}E\d{1,4}(?:(?:\s+|\s*,\s*)S\d{1,2}E\d{1,4}){1,49})\)$/i.exec(title);
  if(!match)return;
  const rows=[...match[1].matchAll(/S(\d+)E(\d+)/gi)];
  const season=Number(rows[0][1]),episode=Number(rows[0][2]);
  if(!season||!episode||!rows.every((r,i)=>Number(r[1])===season&&Number(r[2])===episode+i))return;
  return {season,episode,end:episode+rows.length-1,prefix:title.slice(0,match.index).trim()};
}

// Listing syntax only. Preserve the single classification for Manual Pick
// even if the label is too ambiguous to promote in targeted discovery.
export function advertisedSingle(value) {
  return listingCoordinates(value).single;
}

// Width normalization applies only to the fractional veto. The raw spelling
// remains authoritative for later, independent descriptor checks.
export function listingCoordinates(value) {
  const raw=typeof value==='string'?value:'';
  const normalized=raw.replaceAll('_',' ');
  const fractional=fractionalEpisode(raw);
  const single=fractional?undefined:singleCoordinate(normalized);
  return {raw,normalized,fractional,single,
    get coverage(){return fractional?{kind:'unknown'}:coverageOf(normalized,single)} };
}

function singleCoordinate(title){
  const coords=[...title.matchAll(/(?:^|[ .(\[-])(?:S(\d{1,2})[ .-]*)?E(?:p(?:isode)?)?[ .-]*(\d{1,4})(?:v\d+)?(?=$|[ .~\-\[\]()])|\s[-–]\s(\d{1,4})(?:v\d+)?(?=$|[ .~\-\[\]()])/gi)];
  const episodeNumber=Number(coords[0]?.[2]??coords[0]?.[3]);
  if(!episodeNumber || (coords[0][3] && episodeNumber>=1900 && episodeNumber<=2100))return;
  const seasons=new Set();
  for(const m of title.matchAll(/\b(?:s(?:eason)?[ .-]*(\d{1,2})(?=e\d|\b)|(\d{1,2})(?:st|nd|rd|th)[ .-]+season\b)/gi))
    seasons.add(Number(m[1]??m[2]));
  const ordinals=['first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth'];
  for(const m of title.matchAll(/\b([a-z]+)[ .-]+season\b/gi)){
    const n=ordinals.indexOf(m[1].toLowerCase())+1;
    if(n)seasons.add(n);
  }
  // Only contradict an already explicit season. A wrapped tag alone
  // never supplies a season, an episode number or a targeting boost.
  if(seasons.size===1){
    const words=['one','two','three','four','five','six','seven','eight','nine','ten'];
    for(const tag of title.matchAll(/\[([^\[\]]{1,40})\]|\(([^()]{1,40})\)/g)){
      const marker=(tag[1]??tag[2]).trim().toLowerCase();
      const word=marker.match(/^season[ .-]+([a-z]+)$/);
      const n=word?words.indexOf(word[1])+1:0;
      if(n)seasons.add(n);
      const numbered=marker.match(/^(?:s(\d{1,2})(?:[ .-]*[pc]\d{1,2})?(?:[ .-]*e(?:p(?:isode)?)?[ .-]*\d{1,4}(?:v\d+)?)?|(\d{1,2})[x×]\d{1,3}(?:v\d+)?)$/);
      if(numbered)seasons.add(Number(numbered[1]??numbered[2]));
    }
  }
  const season=seasons.values().next().value;
  const ambiguous=coords.length!==1 || seasons.size>1 || season===0 ||
    /\b(?:OVA|OAV|OAD|SP|special|film|movie|PV|NCOP|NCED)(?:\d+)?\b/i.test(title) ||
    /^\s*[-~–+&]\s*(?:S\d{1,2})?E?\d/i.test(title.slice(coords[0].index+coords[0][0].length));
  return {episodeNumber,season,ambiguous,...(seasons.size>1?{conflictingSeasons:true}:{})};
}

// Decimal episode numbers have no implicit regular-episode equivalent.
// Normalize width for detection only. A dotted resolution, codec or bit
// depth is not a decimal suffix. Never return the integer prefix as a hint.
export function fractionalEpisode(value) {
  if(typeof value!=='string')return null;
  const text=value.replace(/[！-～]/gu,c=>c.normalize('NFKC'));
  // Any decimal tail blocks the integer, irrespective of trailing text.
  // Only a complete, recognizable technical tag after a dot may intervene.
  const numeric=/(?:^|[ ./_\[(–-])(?:(?:S\d{1,3}[ ._-]*)?E(?:p(?:isode)?)?[ ._-]*|\d{1,2}[x×]|第|[-–]\s+)(\d{1,4})([.,]\d+|[¼½¾⅐-⅞])/giu;
  const technical=/^\.(?:(?:360|480|576|720|1080|1440|2160|4320)[pi]?|(?:8|10|12|16)[ -]?bit|\d{3,5}[x×]\d{3,5}|(?:19|20)\d{2})(?=$|[ ._\-\[\]()])/iu;
  for(const match of text.matchAll(numeric)){
    const tail=text.slice(match.index+match[0].length-match[2].length);
    if(!technical.test(tail))return {kind:'fractional',coordinate:match[1]+match[2]};
  }
  return null;
}

export function releaseCoverageHint(title = '') {
  return listingCoordinates(title).coverage;
}

function coverageOf(title,single){
  if(enumeratedEpisodes(title))return {kind:"advertised_pack"};
  const ranges=[...title.matchAll(/(?:^|[ ._(-])(?:(?:S\d{1,2}[ .-]*)?E(?:p(?:isode)?)?[ .-]*)?(\d{1,4})(?:v\d+)?\s*[-~–]\s*(?:(?:S\d{1,2}[ .-]*)?E(?:p(?:isode)?)?[ .-]*)?(\d{1,4})(?:v\d+)?(?=$|[ ._\[\]()])/gi)];
  if(ranges.some(m=>!/\bSeason\s*$/i.test(title.slice(0,m.index))&&Number(m[1])>0&&Number(m[2])>Number(m[1])&&Number(m[2])<=9999&&
    !(Number(m[1])>=1900&&Number(m[2])<=2100)))return {kind:'advertised_pack'};
  if(single?.conflictingSeasons)return {kind:'unknown'};
  if(single)return {kind:'single_episode',episodeNumber:single.episodeNumber};
  return /\b(?:complete(?:[ ._-]*season)?|season[ ._-]*\d{1,2}|batch|s\d{1,2})\b/i.test(title)
    ? {kind:'advertised_pack'} : {kind:'unknown'};
}

// Recognize only a contiguous language-code list explicitly marked as
// subtitles and including English. Audio declarations elsewhere still apply.
const languageCode = "(?:en|eng|ja|jpn|ru|rus|fr|fra|fre|de|deu|ger|es|spa|pt|por|it|ita|ar|ara|ko|kor|zh|chi|zho|tr|tur|pl|pol|th|tha|vi|vie|id|ind|ms|msa|hi|hin)(?:-[a-z]{2})?";
const groupLanguage = new RegExp("^"+languageCode+"$","i");
const bracketedSubtitleRoster = new RegExp("\\[multi(?:ple)?[ .-]*(?:subs?|subtitles?)\\]((?:\\s*\\["+languageCode+"\\]){2,})","gi");

// Some releases join the source to its resolution (e.g. 10bit_BD1080p_x265).
// Split only whole tags, leaving the actual title and release group untouched.
export function normalizeQualityTitle(title) {
  return title.replace(/[０-９Ａ-Ｚａ-ｚ]/gu,c=>c.normalize('NFKC')).replaceAll('_', ' ').replace(
    /\b(BD(?:Rip|Remux)?|Blu[ .-]?Ray|DVD(?:Rip)?|WEB(?:[ .-]?DL|Rip)?)(?=(?:\d{3,5}[pi]|\d{3,5}\s*[x×✕]\s*\d{3,5}[pi]?|[48]K|UHD)(?:\d{2,3}(?:fps)?)?\b)/gi, '$1 ');
}
// A standalone platform tag is not evidence of a release group. Keep
// compound team names and explicitly saved member preferences intact.
const platformTag=/^(?:CR|Crunchyroll|NF|Netflix|AMZN|Amazon Prime Video|ADN|HIDIVE|Hulu|DSNP|Disney\+|B-Global|Bilibili)$/i;
export function technicalGroup(value){
  if(platformTag.test(value))return true;
  const tokens=value.replace(/\bweb[ ._-]?dl\b/gi,'webdl').replace(/\be[ ._-]?ac[ ._-]?3/gi,'eac3').split(/[ +,_]+/);
  return tokens.every(token=>platformTag.test(token)||groupLanguage.test(token)||
    /^(?:multi(?:ple)?|subtitles?|subbed|dubbed|vost(?:fr)?|jp|dolby|atmos|bit|\d+[-.]bit)$/i.test(token)||
    /^(?:multi(?:ple)?[-.]?(?:subs?|subtitles?|audio)|(?:eac3|ac3|ddp?|aac|flac|opus|dts)(?:\d(?:\.\d)?)?|[257]\.[01]|web(?:dl|rip)?|[hx]\.?26[45]|hevc|avc|av1|jpn|eng|\d{3,4}p|\d+bit|dual|audio|subs?)$/i.test(token));
}
// Parse only complete, labelled audio fields. Neither a region tag nor
// subtitle language identifies an audio track. These remain listing hints.
function audioDeclaration(title) {
  const english = /^(?:eng|english|en)$/i, japanese = /^(?:jpn|japanese|ja|jp)$/i;
  // A complete negative or exclusive field takes precedence over "dual".
  // Never take a qualifier from a longer commentary or trailer caption.
  const tail=title.replace(/(?:\s*(?:\[[^\[\]]{1,96}\]|\([^()]{1,96}\)))+\s*$/u,'');
  let noJp=/\bno[ .-]+(?:jpn|japanese)[ .-]+audio(?:[ .-]+track)?\s*$/i.test(tail);
  let onlyEnglish=/\beng(?:lish)?[ .-]+dub(?:bed)?[ .-]+only\s*$/i.test(tail);
  let en=false, jp=false, onlyOther=false;
  for (const [,field] of title.matchAll(/[\[(]([^\[\]()\r\n]{1,96})[\])]/g)) {
    const words=field.toLowerCase().split(/[\s:.,/+&_-]+/).filter(Boolean);
    if(words.length===3 && english.test(words[0]) && /^(?:dub|dubbed)$/.test(words[1]) && words[2]==='only'){
      onlyEnglish=true;
      continue;
    }
    if (words[0]==='no' && (words.length===3 || words.length===4 && words[3]==='track') && japanese.test(words[1]) && words[2]==='audio') {
      noJp=true;
      continue;
    }
    const only=words.at(-1)==='only';
    if (only) words.pop();
    if (words[0]==='audio') words.shift();
    else if (words.at(-1)==='audio') words.pop();
    else continue;
    if (!words.length || !words.every(w=>english.test(w)||japanese.test(w)||
      /^(?:lat|latin|latino|esp|spa|spanish|ita|italian|ger|german|deu|fra|fre|french|por|portuguese|rus|russian|kor|korean|chi|chinese|zho)$/.test(w))) continue;
    const hasEn=words.some(w=>english.test(w)), hasJp=words.some(w=>japanese.test(w));
    en ||= hasEn && (only || hasJp);
    jp ||= hasJp;
    if (only && !hasJp) {
      onlyEnglish ||= hasEn;
      onlyOther ||= !hasEn;
    }
  }
  return {en,jp,noJp,onlyEnglish,onlyOther};
}
export function releaseFacts(title = '') {
  return parseListing(title).facts;
}

// Use every explicit height. A smaller tag must not hide UHD elsewhere
// in the same caption. A bare number in a file may be an episode.
function resolutionOf(qualityTitle,member=false) {
  let height=0;
  for(const match of qualityTitle.matchAll(/\b(?:\d{3,5}\s*[x×✕]\s*(\d{3,5})(?:[pi](?:\d{2,3}(?:fps)?)?)?|(\d{3,5})[pi](?:\d{2,3}(?:fps)?)?|([48])k(?:\d{2,3}(?:fps)?)?|UHD)\b/gi)){
    const value=match[3]?Number(match[3])*540:Number(match[1]??match[2]??2160);
    if(value>=240)height=Math.max(height,value);
  }
  if(!member){
    qualityTitle=qualityTitle.replace(/\b\d{3,5}\s*[x×✕]\s*\d{3,5}(?:[pi](?:\d{2,3}(?:fps)?)?)?\b/gi,' ');
    const bare=/\b2160\b/.test(qualityTitle)?2160:/\b1080\b/.test(qualityTitle)?1080:
      /\b720\b/.test(qualityTitle)?720:/\b(?:480|576)\b/.test(qualityTitle)?480:0;
    height=Math.max(height,bare);
  }
  return height;
}

export function memberResolution(path){
  const name=typeof path==='string'?path.split(/[\\/]/).pop():'';
  return resolutionOf(normalizeQualityTitle(name),true);
}

function parseListing(title) {
  const qualityTitle = normalizeQualityTitle(title);
  const source = /\b(?:BD(?:rip|remux)?|Blu[ ._-]?ray)\b/i.test(qualityTitle) ? 'BD' :
    /\bDVD(?:rip)?\b/i.test(qualityTitle) ? 'DVD' : /\bWEB(?:[ ._-]?DL|rip)?\b/i.test(qualityTitle) ? 'WEB' : null;
  const resolution = resolutionOf(qualityTitle) || null;
  const languageTitle = title.replaceAll('_', ' ');
  const dual = /\b(?:dual[ ._-]*audio|multi[ ._-]*audio|dual)\b/i.test(languageTitle);
  const english = /\b(?:english|eng)[ ._-]*(?:dub(?:bed)?|audio)\b|\b(?:dub(?:bed)?|audio)[ ._-]*in[ ._-]+(?:english|eng)\b|\bdub[ ._-]*only\b/i.test(languageTitle);
  const otherLanguage = '(?:russian|rus|french|german|spanish|italian|portuguese|hindi|tamil|telugu|ukrainian|korean|chinese)';
  const annotationTitle=languageTitle.replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u,'')
    .replace(bracketedSubtitleRoster, (field, roster) => /\[(?:en|eng)(?:-[a-z]{2})?\]/i.test(roster) ? ' ' : field);
  const languageAnnotation = new RegExp('(?:\\(|\\[)\\s*'+otherLanguage+'\\s*(?:\\)|\\])','i').test(annotationTitle);
  const other = languageAnnotation && !dual || new RegExp('\\b'+otherLanguage+'[ ._-]*(?:dub(?:bed)?|audio)\\b|\\b(?:dub(?:bed)?|audio)[ ._-]*in[ ._-]+'+otherLanguage+'\\b','i').test(languageTitle);
  const explicitJapanese = /\b(?:japanese|jpn)[ ._-]*(?:audio|dub(?:bed)?)\b|\b(?:audio|dub(?:bed)?)[ ._-]*in[ ._-]+(?:japanese|jpn)\b/i.test(languageTitle);
  const declared = audioDeclaration(languageTitle);
  const audio = declared.onlyOther ? 'other' : declared.onlyEnglish ? 'english' :
    declared.noJp ? (english || declared.en ? 'english' : 'other') :
    declared.jp ? (english || declared.en || dual ? 'dual' : 'japanese') :
    other && !explicitJapanese ? 'other' :
    (dual || english && explicitJapanese) ? 'dual' : english ? 'english' : explicitJapanese ? 'japanese' : 'unknown';
  const bracket = [...title.matchAll(/\[([^\]]{1,80})\]/g)].map(m => m[1].trim()).find(value =>
    !technicalGroup(value) &&
    !/^(?:[a-f0-9]{8}|(?:19|20)\d{2}|\d{3,4}x\d{3,4}|4K|HDR10?\+?|WEB-DL)$/i.test(value) &&
    !/^(?:\d{3,4}p|BD(?:Rip|Remux)?|Blu[ ._-]?ray|DVD(?:Rip)?|WEB(?:Rip)?|HEVC|AVC|AV1|x26[45]|H[ .]?26[45]|AAC|FLAC|OPUS|AC3|DTS|dual|multi|eng(?:lish)?|jpn|japanese|subs?|[0-9]+bit)(?:\b|[ ._-])/i.test(normalizeQualityTitle(value)));
  const suffix = /(?!(?<=\bWEB)-DL\b|(?<=\bBlu)-Ray\b)-([A-Za-z][A-Za-z0-9._]{1,59})(?=\s*(?:\(|$))/.exec(title.replace(/\.(?:mkv|mp4|avi|m4v|ts)$/i,''))?.[1];
  const group = bracket ?? (suffix && !technicalGroup(suffix) ? suffix : null);
  const facts = { source, resolution, group, audio,
    audioLabel: audio === 'dual' ? 'JP+EN*' : audio === 'english' ? 'EN dub*' :
      audio === 'japanese' ? 'JP*' : audio === 'other' ? 'Other*' : 'Not specified' };
  return {facts,qualityTitle,numeric:resolution??0};
}
// Shared explicit-language policy. Missing tags and burned-in subtitles remain
// unknown hints, not a reason to reject an otherwise suitable release.
// Only an explicit subtitle-language exclusion is negative evidence. A
// foreign track alongside English, multi-subs or absent tags is not an exclusion.
function subtitleLanguageDeclarations(title) {
  title=title.normalize('NFKD').replace(/\p{M}/gu,'');
  const languages=new Set('english eng en japanese jpn jap ja german deutsch deu ger de french francais fra fre fr spanish espanol spa esp es lat latino latin russian rus ru italian ita it portuguese por pt hindi hin tamil tam telugu tel ukrainian ukr korean kor ko chinese chi zho zh polish pol pl arabic ara ar'.split(' '));
  const modifiers=new Set('sdh cc closed captions hearing impaired full forced signs songs'.split(' '));
  // Capture the complete field, including unknown languages/modifiers. A
  // recognised suffix after an unknown list member cannot prove exclusion.
  const before=/([^\[\]\r\n:;()]+?)[ ._-]+(?:subs?|subtitles?)\b([ ._-]+only\b)?/gi;
  const after=/\b(only[ ._-]+)?(?:subs?|subtitles?)[ ._:-]+([^\[\]\r\n:;()]+?)(?:[ ._-]+(only)\b|(?=$|[\[\]\r\n:;()]))/gi;
  const fields=[...title.matchAll(before)].map(m=>({text:m[1],complete:m.index>0&&'[('.includes(title[m.index-1]),only:Boolean(m[2])||/^\s*only\b/i.test(m[1])}));
  fields.push(...[...title.matchAll(after)].map(m=>({text:m[2],complete:true,only:Boolean(m[1]||m[3])})));
  let includesEnglish=false,excludesEnglish=false;
  for(const field of fields){
    const units=field.text.replace(/[._-]/g,' ').split(/\s*(?:[/,+&]|\band\b)\s*/i);
    let known=true,english=false,hasLanguage=false;
    for(const [i,unit] of units.entries()){
      let words=unit.toLowerCase().match(/[a-z]+/g)??[];
      if(i===0){
        // Unbracketed titles can precede a declaration. Audio is a separate
        // field: English audio must never imply English subtitles.
        const audio=Math.max(words.lastIndexOf('audio'),words.lastIndexOf('dub'),words.lastIndexOf('dubbed'));
        if(audio>=0)words=words.slice(audio+1);
        const only=words.lastIndexOf('only');
        if(only>=0&&languages.has(words[only+1]))field.only=true;
        words=words.filter(w=>w!=='only');
        const start=words.findIndex(w=>languages.has(w));
        if(start>=0&&!field.complete)words=words.slice(start);
      }
      if(!words.length){known=false;continue;}
      for(const word of words){
        if(languages.has(word)){hasLanguage=true;if(['english','eng','en'].includes(word))english=true;}
        else if(!modifiers.has(word)&&word!=='only')known=false;
      }
    }
    includesEnglish ||= english;
    excludesEnglish ||= field.only&&hasLanguage&&known&&!english;
  }
  // A signs-only track does not establish full English dialogue. Allow a
  // second explicit full track, and never infer an exclusion from "forced".
  // Keep a parenthesized modifier attached to the track that names it.
  // In particular, a Spanish or commentary field cannot describe English.
  const normalizeTrack=s=>s.toLowerCase().replace(/[.:_&+/-]+/g,' ').trim().replace(/\s+/g,' ');
  const scoped=title.replace(/\[([^\[\]()\r\n]{1,70})\(([^\[\]()\r\n]{1,32})\)\s*\]/g,
    (field,head,tail)=>/^(?:full|dialogue|no dialogue|(?:only )?signs?(?:(?: and)? songs?)?(?: only)?)$/i
      .test(normalizeTrack(tail)) ? '['+head+' '+tail+']' : field);
  const tracks=[...scoped.matchAll(/[\[(]([^\[\]()\r\n]{1,100})[\])]/g)]
    .map(m=>normalizeTrack(m[1]));
  // A list heading can cover several tracks. Pass only complete English
  // clauses with their own qualifier to the same checks as standalone tags.
  // A bare language in a list cannot rescue a limited track.
  for(const [,field] of title.matchAll(/\[([^\[\]\r\n]{1,256})\]/g)){
    const list=/^\s*(?:subs?|subtitles?)[ ._:-]+(.+)$/i.exec(field) ??
      /^(.+?)[ ._-]+(?:subs?|subtitles?)\s*$/i.exec(field);
    if(!list)continue;
    const clauses=list[1].split(/[,;|/]|[&+](?!\s*songs?\b)/i);
    if(clauses.length<2)continue;
    for(const clause of clauses){
      const qualified=clause.replace(/\(([^()]{1,32})\)\s*$/, ' $1');
      const track=normalizeTrack(qualified);
      if(/^(?:english|eng|en) /.test(track))tracks.push('subs '+track);
    }
  }
  // Require the entire bracketed field. A commentary or extras qualifier
  // can change what "none" refers to. Accept either field order in filenames.
  const absent=tracks.some(s=>/^no (?:english|eng|en) dialogue (?:subs?|subtitles?)$/.test(s) ||
    /^(?:subs?|subtitles?) (?:none|no (?:english|eng|en)(?: dialogue)?)$/.test(s) ||
    /^(?:english|eng|en) (?:subs?|subtitles?) none$/.test(s));
  const signs=tracks.some(s=>/^(?:english|eng|en) (?:(?:subs?|subtitles?) )?signs?(?:(?: and)? songs?)?(?: subs?| subtitles?)? only$/.test(s) ||
    /^(?:subs?|subtitles?) (?:(?:english|eng|en) )?signs?(?:(?: and)? songs?)? only$/.test(s) ||
    /^signs?(?: and)? songs? only$/.test(s));
  // Keep these limits scoped to whole subtitle fields. A bare signs tag
  // can be a publisher at the start, or refer to a commentary in parentheses.
  const limited=tracks.some(s=>
    /^(?:(?:english|eng|en) (?:subs?|subtitles?)|(?:subs?|subtitles?) (?:english|eng|en)) (?:no dialogue|only signs?(?:(?: and)? songs?)?)$/.test(s) ||
    /^(?:subs?|subtitles?) only (?:english|eng|en) signs?(?:(?: and)? songs?)?$/.test(s)) ||
    /(?:\d[pi]?|[\])])\s*\[signs[ ._-]+only\]/i.test(title);
  const full=tracks.some(s=>/^(?:full )?(?:english|eng|en) (?:(?:full|dialogue) )?(?:subs?|subtitles?)(?: full| dialogue)?$/.test(s) ||
    /^(?:subs?|subtitles?) (?:full )?(?:english|eng|en)(?: full| dialogue)?$/.test(s));
  excludesEnglish ||= absent || ((signs || limited) && !full);
  return {excludesEnglish,includesEnglish};
}
export function releaseLanguageSuitability(title, { allowEnglishDub = false } = {}) {
  return listingEvidence(title,{allowEnglishDub}).language;
}

// A snapshot of this label only. Never persist it as stream or identity proof.
export function listingEvidence(value,{allowEnglishDub=false}={}){
  const raw=typeof value==='string'?value:'';
  const parsed=parseListing(raw);
  const title=raw.replaceAll('_',' ');
  const {facts}=parsed;
  const subtitles=subtitleLanguageDeclarations(title);
  const noEnglish = subtitles.excludesEnglish || /\b(?:no[ ._-]*(?:(?:eng|english)[ ._-]*)?(?:subs?|subtitles?)|unsubbed|raw[ ._-]*only)\b/i.test(title) ||
    /\bsub[ ._-]*french\b/i.test(title) && !subtitles.includesEnglish && !/\b(?:eng(?:lish)?[ ._-]*subs?|multi[ ._-]*subs?)\b/i.test(title);
  const reason = noEnglish ? 'no_english_subtitles' : facts.audio === 'other'
    ? 'incompatible_audio' : facts.audio === 'english' && !allowEnglishDub ? 'english_dub_only' : null;
  return {...parsed,raw,get coordinates(){return listingCoordinates(raw)},
    language:{eligible:reason===null, reason, audio:facts.audio}};
}
export function matchesReleaseFilters(candidate, filters = DEFAULT_RELEASE_FILTERS) {
  if (!validReleaseFilters(filters)) return false;
  const {facts,language}=listingEvidence(candidate?.title,{allowEnglishDub:filters.audio==='english'});
  const quality = filters.quality === 'all' ||
    filters.quality === 'bd' && facts.source === 'BD' ||
    filters.quality === 'bd1080' && (facts.source === 'BD' || facts.resolution >= 1080) ||
    filters.quality === '1080' && facts.resolution >= 1080 ||
    filters.quality === '720' && facts.resolution >= 720;
  const audio = filters.audio === 'english' ? facts.audio === 'english' :
    filters.audio === 'dual' ? facts.audio === 'dual' :
      filters.audio === 'japanese_dual' ? ['japanese','unknown','dual'].includes(facts.audio) :
        ['japanese','unknown'].includes(facts.audio);
  return quality && audio && language.eligible;
}
