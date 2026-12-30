import {catalogueSeasonHints} from './trusted-release-queries.mjs';
import {verifyAbsoluteNumberingScope,broadcastScope} from './absolute-numbering-scope.mjs';
import {inferReleaseState} from '../catalogue/infer-release-state.mjs';
import {MAX_VIDEO_BYTES} from './plan-torrent-targets.mjs';
import {isCompleteAniDbDetail} from '../catalogue/hydration-ledger.mjs';
import {enumeratedEpisodes} from '../web/public/release-choice-fields.mjs';
import {assessRelease} from './release-preference.mjs';
import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import {subtitleAssociatedWithVideo,exclusiveSubtitleNames} from './exclusive-subtitle-names.mjs';
import {basename} from 'node:path/posix';
import {collectAniDbDetail} from '../catalogue/collect-detail.mjs';
import {evaluateOfflinePreview} from '../identity/evaluate-offline-preview.mjs';
import {createReadDeadline} from './read-deadline.mjs';
import {torrentFileKind,validTorrentFileSize} from './evaluate-stopped-manifest.mjs';
import {catalogueSeasonForPartition} from './related-installment-guard.mjs';

const held=reason=>({state:'held',reason});
const words=s=>s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ');
const cour=/^(.+?)\s+\(((?:19|20)\d\d) ([1-4])(?: Cour|クール)\)$/iu;
// Metadata must account for every token. Never erase an entire bracket
// just because it follows a plausible episode number.
const technical=/^(?:\d{3,4}p(?:\d{2})?|\d{3,4}x\d{3,4}|[hx]\.?26[45]|av1|hevc|avc|hi10p|(?:8|10|12)[ -]?bit|hdr10?\+?|sdr|dv|web[ ._-]?(?:dl|rip)?|blu[ -]?ray|bdrip|bd|remux|webrip|v\d{1,2}|aac(?:2\.0)?|flac|opus|truehd|atmos|ddp?(?:[257]\.[01])?|e-?ac-?3|dts(?:-hd)?|(?:2|5|7)\.[01](?:ch)?|dual|multisubs?|multi|audio|subs?|jpn|eng|en|jp|subbed|dubbed|cr|nf|amzn|adn|dsnp|mkv)(?=$|[\s._+,-])/i;
function metadata(value){
  let rest=value.trim();
  if(/^(?:[a-f0-9]{8}|[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})$/i.test(rest))return true;
  if(!rest)return false;
  while(rest){
    const token=technical.exec(rest);
    if(!token)return false;
    rest=rest.slice(token[0].length).replace(/^[\s._+,-]+/,'');
  }
  return true;
}
function ordinal(n,suffix){
  return !suffix||suffix.toLowerCase()===(n>=11&&n<=13?'th':({1:'st',2:'nd',3:'rd'}[n%10]??'th'));
}
// Explicit part labels use local episode numbers. Both the descriptor and
// listing must independently state this coordinate before we can use it.
function splitLabel(text){
  const m=/^(.+?)[ ._-]+(?:(?:season[ ._-]+|s)(\d{1,2})|(\d{1,2})(st|nd|rd|th)[ ._-]+season)[ ._-]+(?:(?:part|cour)[ ._-]+([1-4]|0[1-4])|([1-4])(st|nd|rd|th)[ ._-]+(?:part|cour))(?:[ ._]*-[ ._]+|[ ._-]+(?:episode|ep|e)[ ._-]*)(\d{1,4})(?:v\d{1,2})?(.*)$/iu.exec(text);
  if(!m)return;
  const season=Number(m[2]??m[3]),part=Number(m[5]??m[6]);
  if(!ordinal(season,m[4])||!ordinal(part,m[7]))return;
  return [text,m[1],season,m[8],m[9],part];
}
const clipKind=/^(?:opening|ending|credits?|ncop|nced|op|ed|pv|promo|promotional|teaser|trailer|commercial|cm)(?:[0-9]+)?$/;
// A bracket can carry an installment, coordinate or clip instead of a team.
// Match the coordinate prefix before any compact part/episode/version suffix.
export function competingTag(value){
  const label=words(value);
  if(!label||metadata(value))return false;
  if(/\b(?:s|season|part|cour|pt|p|e|ep|episode) *\d|\b(?:part|cour|season|episode)\b|\b\d+(?:x\d|(?:st|nd|rd|th) *(?:part|cour|season)|\b)/.test(label))return true;
  return label.split(' ').some(token=>{
    const stem=token.replace(/v\d+$/,'');
    return [token,stem].some(name=>clipKind.test(name)||/^(?:movies?|oavs?|ovas?|onas?|oads?|sp|specials?|recap|extras?|sample|preview|summary)\d*$/.test(name));
  });
}
function coordinate(label,trace,names=[]){
  let text=label.normalize('NFKC').trim();
  const group=/^\[([^\[\]()]{1,120})\]\s*/.exec(text);
  if(group){
    if(trace)trace.stop=2; // ambiguous leading group
    // Group names may be arbitrary, but never consume a competing label.
    if(competingTag(group[1]))return;
    text=text.slice(group[0].length);
  }
  if(trace)trace.stop=3; // no single explicit coordinate
  const match=splitLabel(text)??/^(.+?)[ ._-]+(?:s|season[ ._-]+)(\d{1,2})(?:[ ._-]*e|[ ._]+-[ ._]+)(\d{1,4})(?:v\d{1,2})?(.*)$/iu.exec(text);
  if(!match||!Number(match[2])||!Number(match[3]))return;
  let tail=match[4].replace(/\.(mkv|mp4|avi)$/i,'');
  // Only a second catalogue spelling of the same cour can be a suffix.
  // Capture any written season and part independently of the leading number.
  const parenthetical=/\s+\(([^()[\],|]+),\s*multi[- ]?subs?\)$/iu.exec(tail);
  const pipe=/\s+\|\s+([^()[\],|]+)$/u.exec(tail);
  const alias=parenthetical??pipe;
  let episodeTitle;
  if(alias){
    const suffix=/^(.*?)(?: (\d{1,2})(st|nd|rd|th) Season(?: Part (\d{1,2}))?)?$/i.exec(alias[1].trim());
    const season=Number(match[2]);
    const ordinal=season>=11&&season<=13?'th':({1:'st',2:'nd',3:'rd'}[season%10]??'th');
    if(!suffix||!words(suffix[1])||suffix[2]&&(Number(suffix[2])!==season||
        suffix[3].toLowerCase()!==ordinal)||!names.some(m=>words(m[1])===words(suffix[1])&&
          (!suffix[4]||Number(suffix[4])===Number(m[3]))))return;
    tail=tail.slice(0,alias.index);
    const caption=/^\s+([\p{L}][\p{L} '’]{2,100})\s+(?=\d{3,4}p\b)/u.exec(tail);
    if(caption){
      episodeTitle=words(caption[1]);
      if(/\b(movie|ova|ona|recap|special|part|season|cour|edition|cut|preview|trailer)\b/.test(episodeTitle))return;
      tail=tail.slice(caption[0].length);
    }
  }
  for(const tag of tail.matchAll(/\[([^\[\]()]+)\]|\(([^()[\]]+)\)/g)){
    if(!metadata(tag[1]??tag[2])){
      if(trace)trace.stop=4; // unrecognised bracket contents
      return;
    }
  }
  const plain=tail.replace(/\[[^\[\]()]+\]|\([^()[\]]+\)/g,' ').replace(/^[ ._]+/,'').trim();
  if(plain&&!metadata(plain)){
    if(trace)trace.stop=5; // unrecognised suffix
    return;
  }
  return {...(match[5]?{localPart:match[5]}:{}),...(episodeTitle?{episodeTitle}:{}),stem:words(match[1]),season:Number(match[2]),episode:Number(match[3])};
}

// Retrieval hint only. A sequel, a shared name or arithmetic alone cannot map a file.
export function continuousHint(request,detail,aliases,label,trace){
  if(request.kind!=='series'||request.linkedExtraWork||
     detail.format&&!['TV Series','TV'].includes(detail.format))return;
  const names=[detail.title,...aliases].filter(t=>typeof t==='string').map(t=>cour.exec(t)).filter(Boolean);
  const range=/^(.*\bs\d{1,2}e(\d{1,4}))\s*[-–]\s*e?(\d{1,4})(?=\s|$)(.*)$/i.exec(label);
  if(!range&&!request.monitorFuture)return;
  if(range && (+range[3]<=+range[2]||+range[3]-range[2]>=50))return;
  const pos=coordinate(range?range[1]+range[4]:label,trace,names);
  if(range&&pos){
    if(pos.episodeTitle||pos.localPart||pos.episode!==+range[2])return;
    pos.end=+range[3];
  }
  if(!pos)return;
  const match=names.find(m=>words(m[1])===pos.stem);
  if(!match||pos.localPart&&pos.localPart!==Number(match[3])||Number(match[3])<2||names.some(m=>m[2]!==match[2]||m[3]!==match[3])){
    if(trace)trace.stop=match?7:6; // inconsistent cour or unmatched stem
    return;
  }
  if(trace)trace.stop=0;
  const group=/^\[([a-z0-9]{2,32})\]/i.exec(label)?.[1];
  return {...pos,label,names,year:match[2],part:Number(match[3]),title:match[0],group};
}

// A title alone is never a mapping. These coordinates only admit a descriptor
// to the same ancestry and filename checks at preview, reservation and Start.
function numberedLabel(text) {
  const volume=enumeratedEpisodes(text);
  if(volume){
    // A leading tag is not necessarily a team. Never strip a second
    // installment, episode coordinate or non-regular classification.
    const prefix=/^\[([\w.-]+)\]/.exec(volume.prefix)?.[1];
    if(prefix && !/^(?:s|season)0?1$/i.test(prefix) && competingTag(prefix))return;
    const header=/^(?:\[[\w.-]+\]\s*)?(.+?)\s+s0?1\s+([^()]+?)\s+\(Vol(?:umes?)?\.?\s*[1-9]\d?(?:\s*[-–&+,]\s*(?:Vol(?:umes?)?\.?\s*)?[1-9]\d?){0,15}\)(?: \(Multi-Subs\))?(?: \(([^()]+)\))?$/i.exec(volume.prefix);
    if(volume.season!==1||!header||!metadata(header[2]))return;
    return {stem:words(header[1]),alternate:header[3]&&words(header[3]),enumerated:true,
      season:1,episode:volume.episode,end:volume.end};
  }
  const tag=/^\[([\w.-]+)\]/.exec(text);
  if(tag && competingTag(tag[1]))return;
  const dotted=/^(.+\.s\d{1,2}e\d{1,4}(?:v\d+)?(?:-e?\d{1,4})?)\.(\d{3,4}p(?:\.[a-z0-9.-]+)?)-([a-z0-9]+)$/i.exec(text);
  if(dotted && metadata(dotted[2]))text=dotted[1];
  const m=/^(?:\[[\w.-]+\]\s*)?(.+?)[ ._-]+(?:s(0?[12])e|(?:(2nd[ ._-]+(?:part|cour|season)|(?:part|cour|season)[ ._-]*0?2)[ ._-]+)?(?:e(?:p(?:isode)?)?[ ._-]*)?)(\d{1,4})(?:v[1-9]\d?)?(?:\s*[-–~]\s*e?(\d{1,4}))?((?:\s*\[[^\]]+\])*)$/i.exec(text);
  if(!m||!+m[4]||m[5]&&+m[5]<=+m[4]||[...m[6].matchAll(/\[([^\]]+)\]/g)].some(x=>!metadata(x[1].replace(/^BD(?=\d{3,4}p)/i,"BD "))))return;
  return {suffix:dotted?.[3].toLowerCase(),stem:words(m[1]),episode:+m[4],end:+(m[5]??m[4]),
    qualifier:m[3]?.match(/part|cour|season/i)?.[0].toLowerCase(),season:m[3]?2:Number(m[2]??0)};
}
const second=/^(.+?)(?:\s+\(((?:19|20)\d{2})\)|[ :.-]+(?:(?:Season|Part|Cour)[ .-]*(?:2|II)|2nd (?:Season|Cour)))$/i;
export function continuationTitle(title,aliases,label) {
  const pos=numberedLabel(label);
  if(!pos || pos.end-pos.episode>=50)return;
  const names=[title,...aliases].filter(t=>typeof t==='string').map(t=>second.exec(t)).filter(Boolean);
  const stems=names.map(m=>words(m[1]));
  if(!stems.includes(pos.stem)||pos.alternate&&!stems.includes(pos.alternate))return;
  return {...pos,stems,datedOnly:names.every(m=>m[2]),year:names.find(m=>m[2])?.[2]};
}
export function continuationHint(request,detail,aliases,label) {
  if(request.kind!=='series'||request.linkedExtraWork||!['TV Series','TV'].includes(detail.format))return;
  const pos=continuationTitle(detail.title,aliases,label);
  if(!pos)return;
  const local=pos.season===2;
  if(!local&&pos.episode===1&&pos.end<=regular(detail).length)return;
  return {...pos,requirePrediction:!!pos.enumerated,local,season:local?2:1,part:2,label,title:detail.title,numbered:true};
}

// Preserve one candidate for each alternate coordinate system where a
// crowded page only shows the predecessor. Never infer eligibility here.
export function retainContinuation(page,pool,window,indexerId) {
  if(!window?.titles?.some(t=>typeof t==='string'&&second.test(t))||page.length<4)return;
  const scoped=x=>indexerId===undefined||x.indexerId===indexerId;
  const slots=page.flatMap((x,i)=>scoped(x)?[i]:[]);
  if(slots.length<4)return;
  const count=window.count;
  const kind=x=>{
    if(!scoped(x)||!assessRelease(x).eligible)return;
    const p=continuationTitle('',window.titles,x.title);
    if(!p||p.end===p.episode)return;
    if(p.season===2)return p.episode===1&&p.end===count?'restart':undefined;
    if(p.end>count&&(p.end-p.episode+1===count||p.episode===1))return 'continuous';
  };
  const seen=new Set(page.map(kind));
  for(const x of pool){
    const type=kind(x);
    if(!type||seen.has(type))continue;
    const i=slots.findLast(i=>i!==slots[0]&&!kind(page[i])&&
      (!page[i].fullRangeHint||slots.some(j=>j!==i&&page[j].fullRangeHint&&!kind(page[j]))) &&
      assessRelease(page[i]).resolution<=assessRelease(x).resolution);
    if(i===undefined)continue;
    page[i]=x;
    seen.add(type);
    if(seen.has('restart')&&seen.has('continuous'))break;
  }
  // Reserve one inspection for a distinct broad range among repeated packs.
  // No offset is inferred here. The descriptor and catalogue must prove it.
  if(!Number.isSafeInteger(count)||count<1)return;
  const stems=new Set(window.titles.filter(t=>typeof t==='string').map(t=>words(second.exec(t)?.[1]??t)));
  const range=x=>{
    const label=x.title.replace(/\((\d{1,4}\s*[-~\u2013]\s*\d{1,4})\)|\[(\d{1,4}\s*[-~\u2013]\s*\d{1,4})\]/,(_,a,b)=>a??b)
      .replace(/\b(s0?[12]) +(?=\d{1,4}\s*[-~\u2013])/i,'$1E').replace(/\bBD(?=\d{3,4}p)/ig,'BD ');
    const p=numberedLabel(label);
    if(!p||p.enumerated||p.end<=p.episode||!stems.has(p.stem))return;
    return {key:[p.season,p.episode,p.end].join(':'),span:p.end-p.episode+1,season:p.season};
  };
  const represented=new Set(), duplicates=[];
  for(const i of slots){
    const r=range(page[i]);
    if(!r)continue;
    if(represented.has(r.key)&&!kind(page[i]))duplicates.push(i);
    represented.add(r.key);
  }
  if(!duplicates.length)return;
  let spare;
  for(const x of pool){
    if(!scoped(x))continue;
    const r=range(x);
    if(!r||r.season||r.span<=count||r.span>MAX_TORRENT_FILES||represented.has(r.key))continue;
    const facts=assessRelease(x);
    if(!facts.eligible)continue;
    const i=duplicates.findLast(i=>assessRelease(page[i]).resolution<=facts.resolution);
    if(i===undefined)continue;
    // Advertised bytes are approximate. Only break comparable retrieval ties.
    if(!spare||spare.resolution===facts.resolution&&spare.item.size>MAX_VIDEO_BYTES&&x.size<=MAX_VIDEO_BYTES)
      spare={i,item:x,resolution:facts.resolution};
    if(!(spare.item.size>MAX_VIDEO_BYTES))break;
  }
  if(spare)page[spare.i]=spare.item;
}

function fileCoordinate(filename,hint){
  if(hint.numbered){
    const label=filename.replace(/\.[^.]+$/,'');
    const pos=numberedLabel(hint.enumerated?label.replace(/(\.S01E\d{1,4})\.CUSTOM\./i,'$1.'):label);
    if(hint.enumerated&&pos?.season!==1)return;
    if(pos && (!pos.suffix || pos.suffix===hint.suffix || hint.enumerated) && pos.episode===pos.end && hint.stems.includes(pos.stem) &&
        (!pos.season||pos.season===hint.season))return {...pos,stem:hint.stem,season:hint.season};
    return;
  }
  const plain=coordinate(filename,undefined,hint.names);
  if(plain || !hint.group)return plain;
  // Dotted names can include an episode caption before technical tags.
  // Only consume a trailing group if the listing independently named it.
  const suffix=/-([a-z0-9]+)\.(mkv|mp4|avi)$/i.exec(filename);
  if(!suffix || suffix[1].toLowerCase()!==hint.group.toLowerCase())return;
  const parts=/^(.+?\.S\d{1,2}E\d{1,4}(?:v\d{1,2})?)\.([\p{L}][\p{L}.’']{1,120})\.(\d{3,4}p\..+)$/iu.exec(filename.slice(0,suffix.index));
  if(!parts || !metadata(parts[3].replace(/\.MSubs$/i,'.Multi.Subs')))return;
  const pos=coordinate(parts[1],undefined,hint.names);
  if(!pos)return;
  return {...pos,episodeTitle:words(parts[2]),groupMatched:true};
}

const regular=d=>d.episodes.filter(e=>e.type==='Episode').sort((a,b)=>a.number-b.number);
const ordered=rows=>rows.length&&rows.every((e,i)=>e.number===i+1&&!e.editionAlias);

// All coordinates must be present once, including the unselected files.
// A range is never evidence for a file on its own. Rebuild at Add and Start.
async function rangePlan({hint,prepared,current,offset,request,offlineLookup,offlineCache,maxElapsedMs}){
  const invalid=held('ambiguous_or_unrequested_video');
  const rows=new Map(), subtitles=[], paths=new Set();
  const plainFolder=hint.label.replace(/^\[[^\]]+\]\s*/,'').replace(/\s+\[([^\]]+)\]$/, (tag,t)=>metadata(t)?'':tag);
  const count=hint.end-hint.episode+1;
  // Fully explicit season coordinates previously qualified through the
  // absolute sequence planner even if the filename provider abstained.
  let explicit=hint.numbered && !hint.requirePrediction && numberedLabel(hint.label)?.season===1 &&
    hint.episode===offset+1 && count===current.length && offset>0;
  if(hint.end-offset>current.length||(hint.episode<=offset&&!(hint.numbered&&hint.episode===1&&hint.end===offset+current.length)))return invalid;
  for(const file of prepared.files){
    const kind=torrentFileKind(file?.name);
    if(!['video','subtitle','passive'].includes(kind)||!validTorrentFileSize(kind,file.size)||
       file.name.split('/').some(part=>!part||part==='.'||part==='..'||part.length>255||/[\\:]/.test(part)))return invalid;
    const key=file.name.normalize('NFKC').toLowerCase();
    if(paths.has(key))return invalid;
    paths.add(key);
    if(kind==='passive')continue;
    if(kind==='subtitle'){subtitles.push(file);continue;}
    const name=basename(file.name);
    if(file.name!==name && file.name!==hint.label+'/'+name && file.name!==plainFolder+'/'+name)return invalid;
    const pos=fileCoordinate(name,hint);
    if(pos?.stem!==hint.stem||pos.localPart||pos.season!==hint.season||
       pos.episode<hint.episode||pos.episode>hint.end||rows.has(pos.episode))return invalid;
    if(explicit && numberedLabel(name.replace(/\.[^.]+$/,""))?.season!==1)explicit=false;
    if(pos.episode<=offset){rows.set(pos.episode,{name:file.name,episodeIds:[]});continue;}
    const target=current[pos.episode-offset-1];
    if(!target?.airDate || /\b(?:recap|summary|unaired)\b/i.test(target.title) ||
        pos.episodeTitle && pos.episodeTitle!==words(target.title??''))return invalid;
    rows.set(pos.episode,{name:file.name,size:file.size,episodeIds:[target.id]});
  }
  if(rows.size!==count || subtitles.some(sub=>[...rows.values()].filter(v=>
    subtitleAssociatedWithVideo(sub.name,v.name)).length!==1))return invalid;
  return verifyRange({rows,subtitles,request,offlineLookup,offlineCache,maxElapsedMs,explicit,
    catalogueCaption:explicit,verifiedStems:hint.numbered?hint.stems:null,
    completeSeason:hint.end===offset+current.length&&hint.episode<=offset+1});
}

// A range across installments is not a season offset. Only consider a whole,
// distinct named folder at the end of a gapless manifest. Its name must also
// survive in each basename, since that is all the importer may receive.
// Match paired delimiters or a standalone range. These are only caption
// coordinates. Every member, folder, target ID and date still has to agree.
export const absoluteFolderLabel=/^\[([^\]]+)\]\s*([^\[\]()]+?)\s+(?=\([\d –-]+\)|\[[\d –-]+\]|\d[\d –-]*(?:\[|$))[(\[]?(\d{1,4}) *[-–] *(\d{1,4})[)\]]?((?:\s*\[[^\]]+\])*)$/u;


// A shared franchise name can also be the exact title of an older series.
// Only nominate a broad range ending at the independently checked finale.
// The descriptor, selected folder and first Start still need their own proof.
export function verifiedRangeLabel(title,releaseTitle,range){
  const match=absoluteFolderLabel.exec(releaseTitle);
  if(!range || !match || competingTag(match[1]) || !Number.isSafeInteger(range.count) ||
      range.count<2 || +match[3]<1 || +match[4]-match[3]+1<=range.count ||
      !/^.+ \((?:19|20)\d{2}\)$/.test(title))return false;
  const base=title.slice(0,-7).replace(/\.$/,'');
  return match[2]===base && range.term===base+' '+Number(match[4]) &&
    [...match[5].matchAll(/\[([^\]]+)\]/g)].every(m=>technicalRangeTag(m[1]));
}
const technicalRangeTag=s=>metadata(s.replace(/(^|[ _])bd(?=\d{3,4}p)/ig,'$1BD '));

export async function planCaptionedSeason({request,detail,releaseTitle,files,related,aliases=[],offlineLookup,
  offlineCache,maxElapsedMs,releaseQueries,readRelatedTitles,loadDetail,today=new Date().toISOString().slice(0,10)}) {
  const key=s=>words(s)??'';
  const technical=technicalRangeTag;
  // " - S02" alone may be a special. Only resolve the separated form
  // for a complete, independently corroborated regular season. Keep the
  // original names intact for every prediction, selection and Start.
  if(Array.isArray(files)&&files.length>1&&files.every(f=>/ - S\d{2} - E\d/i.test(f.name))){
    const invalid=held('ambiguous_pack_numbering');
    const listing=/^(?:\[([\w.-]+)\]\s*)?([^()[\]]+?)\s+(?:- )?(?:\(Season (\d{2})\)|S(\d{2}))((?:\s*\[[^\]]+\])*)$/i.exec(releaseTitle);
    const season=Number(listing?.[3]??listing?.[4]);
    const tags=value=>[...value.matchAll(/\[([^\]]+)\]/g)].every(m=>technical(m[1]));
    if(!listing)return null;
    if(!season||listing[1]&&competingTag(listing[1])||
       !tags(listing[5].replace(/\[batch\]/ig,''))||request.monitorFuture||!offlineLookup||
       !isCompleteAniDbDetail(detail,request.anidbId)||inferReleaseState({...detail,today}).state!=='completed'||
       files.length<2||files.length>30||!Array.isArray(aliases))return invalid;
    const seasons=catalogueSeasonHints(detail,aliases,releaseQueries);
    const stem=key(listing[2]);
    const current=regular(detail);
    if(!stem||seasons.size!==1||!seasons.has(season)||!ordered(current)||current.length!==files.length||
       current.length!==detail.episodeCount||new Set(current.map(e=>e.id)).size!==current.length||
       request.episodeIds.length!==current.length||!current.every(e=>request.episodeIds.includes(e.id))||
       ![detail.title,...aliases].some(t=>key(t.replace(/\s+\((?:19|20)\d{2}\)$/,''))===stem))return invalid;
    const rows=new Map();
    let total=0;
    for(const {name,size} of files){
      const m=/^(?:\[([\w.-]+)\]\s*)?([^()[\]\/\\]+?) - S(\d{2}) - E(\d{2,3})(?:v[1-9]\d?)?((?:\s*\[[^\]]+\])*)\.mkv$/i.exec(name);
      if(!m||m[1]&&competingTag(m[1])||key(m[2])!==stem||+m[3]!==season||!tags(m[5])||
         !current[+m[4]-1]||rows.has(+m[4])||!validTorrentFileSize('video',size)||(total+=size)>MAX_VIDEO_BYTES)return invalid;
      rows.set(+m[4],{name,size,episodeIds:[current[+m[4]-1].id]});
    }
    const plan=await verifyRange({rows,subtitles:[],request,offlineLookup,offlineCache,maxElapsedMs,
      catalogueCaption:true,completeSeason:true});
    return plan.state==='planned_targets'?{...plan,localSeason:season}:plan;
  }
  const label=absoluteFolderLabel.exec(releaseTitle);
  if(request.kind!=='series'||detail.kind!=='series'||!label || competingTag(label[1]) || request.monitorFuture ||
     !isCompleteAniDbDetail(detail,request.anidbId)||
     related?.state!=='related_titles'||related.anidbId!==request.anidbId||
     !Array.isArray(related.items)||related.items.filter(r=>r.relation?.toLowerCase()==='prequel').length!==1||
     !Array.isArray(files)||files.length>MAX_TORRENT_FILES)return null;
  const base=key(detail.title.replace(/\s+\((?:19|20)\d{2}\)$/,''));
  if(base.length<4||base!==key(label[2])||
     [...label[5].matchAll(/\[([^\]]+)\]/g)].some(m=>!technical(m[1])))return null;
  const current=regular(detail);
  const low=+label[3],high=+label[4];
  if(files.some(f=>typeof f?.name!=='string'))return null;
  const subtitles=files.filter(f=>torrentFileKind(f.name)==='subtitle');
  const videoCount=files.length-subtitles.length;
  if(detail.episodeCount!==current.length||!low||high-low+1!==videoCount||
     current.length<2||current.length>=videoCount||
     !ordered(current))return null;
  // The relation reader caps aliases for display/search. This decision needs
  // every locally indexed spelling, including those outside that short list.
  if(typeof releaseQueries?.aliases!=='function'||!Array.isArray(aliases))return null;
  const allNames=(id,title,known)=>{
    if(!Number.isSafeInteger(id)||id<1)return null;
    const names=releaseQueries.aliases(id);
    if(!Array.isArray(names)||!names.length||names.some(t=>typeof t!=='string'||!key(t)))return null;
    const index=new Set(names.map(key));
    if(!index.has(key(title))||known.some(t=>!index.has(key(t))))return null;
    return index;
  };
  let titles;
  try{
    const index=allNames(request.anidbId,detail.title,aliases);
    if(!index)return null;
    titles=new Set([...index].filter(t=>t.startsWith(base+' ')&&t.length>=base.length+6));
    for(const r of related.items){
      const rivals=allNames(r.anidbId,r.title,r.aliases??[]);
      if(!rivals)return null;
      for(const name of rivals)titles.delete(name);
    }
  }catch{return null;}
  if(!titles.size)return null;
  const rows=new Map(),folders=new Set(),paths=new Set();
  let total=0;
  for(const file of files){
    const kind=torrentFileKind(file.name);
    if(!['video','subtitle'].includes(kind)||!validTorrentFileSize(kind,file.size)||
       (total+=file.size)>MAX_VIDEO_BYTES||paths.has(file.name.normalize('NFKC').toLowerCase()))return null;
    paths.add(file.name.normalize('NFKC').toLowerCase());
    const [folder,name,...rest]=file.name.split('/');
    if(rest.length||!name||name.length>255||folder.length>255||/[\\:]/.test(file.name))return null;
    if(kind==='subtitle'){if(!folder||folder==='.'||folder==='..')return null;continue;}
    const m=/^\[([^\]]+)\]\s*(.+?)[ _]+-[ _]+(\d{1,4})(?:v\d{1,2})?[ _]+\(([^()]+)\)\.{1,2}mkv$/iu.exec(name);
    if(!m||m[1]!==label[1]||!technical(m[4])||+m[3]<low||+m[3]>high||rows.has(+m[3]))return null;
    const stem=key(m[2]),parent=key(folder);
    if(!(parent===base||parent.startsWith(base+' '))||!(stem===base||stem===parent))return null;
    if(titles.has(parent)&&+m[3]>high-current.length){
      if(stem!==parent||/\.\.mkv$/i.test(name))return null;
      folders.add(folder);
    }
    rows.set(+m[3],{file,name,folder});
  }
  if(folders.size!==1||subtitles.some(sub=>[...rows.values()].filter(row=>
    subtitleAssociatedWithVideo(sub.name,row.file.name)).length!==1))return null;
  const [folder]=folders,offset=high-current.length;
  const positions=new Map();
  for(const [n,row] of rows){
    if(n>offset ? row.folder!==folder : key(row.folder)===key(folder))return null;
    // A shorter alias may name an earlier arc as well. It may only be
    // excluded when the selected arc carries an additional distinct suffix.
    if(n<=offset && titles.has(key(row.folder)) && !key(folder).startsWith(key(row.folder)+' '))return null;
    const target=n>offset?current[n-offset-1]:null;
    if(target&&(!target.airDate||/\b(?:recap|summary|unaired)\b/i.test(target.title)))return null;
    positions.set(n,{...row.file,episodeIds:target?[target.id]:[]});
  }
  if(!request.episodeIds.length||request.episodeIds.some(id=>!current.some(e=>e.id===id)))return null;
  const completed=inferReleaseState({...detail,today}).state==='completed';
  if(files.length>50&&!completed)
    return held('large_pack_requires_completed_series');
  const requiredPrior=(related.indirectInstallments??[]).filter(r=>key(r.title)===base).map(r=>r.anidbId);
  let scope,broadcast,busy=false;
  const independent=async budget=>{
    if(!completed)return false;
    const bounded=read=>typeof read!=='function'?undefined:async input=>{
      const result=await budget.read(()=>read(input));
      if(result?.state==='busy'||result?.readerBusy===true)busy=true;
      return result;
    };
    scope??=await verifyAbsoluteNumberingScope({anidbId:request.anidbId,offset,related,
      readRelatedTitles:bounded(readRelatedTitles),loadDetail:bounded(loadDetail),successor:detail,
      family:(prior,edge)=>{
        const stripYear=title=>key(title.replace(/\s+\((?:19|20)\d{2}\)$/,''));
        if(stripYear(prior.title)!==base||stripYear(edge.title)!==base)return false;
        try{
          const names=allNames(prior.anidbId,prior.title,[edge.title,...edge.aliases??[]]);
          return names && !names.has(key(folder));
        }catch{return false;}
      }});
    if(budget.expired)return false;
    if(busy)return 'busy';
    if(scope.state==='scope_confirmed' && !requiredPrior.length)return true;
    if(typeof readRelatedTitles?.broadcast!=='function')return false;
    broadcast??=await broadcastScope({read:async path=>{
      const result=await budget.read(()=>readRelatedTitles.broadcast(path));
      if(result?.state==='busy')busy=true;
      return result;
    },detail,current,offset,requiredPrior,requested:request.episodeIds,
      prior:related.items.find(r=>r.relation?.toLowerCase()==='prequel').anidbId,
      uniqueArc:id=>{
        const names=releaseQueries.aliases(id);
        return Array.isArray(names)&&names.length>0&&names.every(t=>typeof t==='string'&&key(t)&&key(t)!==key(folder));
      }});
    return busy?'busy':broadcast;
  };
  return verifyRange({independent,requireOrder:requiredPrior.length>0,rows:positions,subtitles,request,offlineLookup,offlineCache,maxElapsedMs,
    explicit:false,completeSeason:true,catalogueCaption:true});
}

async function verifyRange({independent,requireOrder=false,rows,subtitles,request,offlineLookup,offlineCache,maxElapsedMs,explicit,
  catalogueCaption,verifiedStems,completeSeason}){
  const plannedFiles=[],excludedVideoNames=[],budget=createReadDeadline(maxElapsedMs);
  if(requireOrder){
    const evidence=await independent(budget);
    if(budget.expired || evidence==='busy')return {...held('metadata_reader_busy'),readerBusy:evidence==='busy'};
    if(evidence!==true)return held('related_installment_mismatch');
  }
  for(const file of rows.values()){
    const [id]=file.episodeIds;
    if(!request.episodeIds.includes(id)){excludedVideoNames.push(file.name);continue;}
    const filename=basename(file.name);
    let preview=offlineCache?.get(filename);
    if(!preview&&!offlineLookup&&independent)preview={status:0};
    if(!preview){
      try{preview=await budget.read(signal=>offlineLookup({filename},signal));}
      catch{return held('provider_unavailable');}
      if(budget.expired)return held('metadata_reader_busy');
      if (preview?.state === 'busy') return {state:'held',reason:'metadata_reader_busy',readerBusy:true};
      offlineCache?.set(filename,preview);
    }
    const verdict=evaluateOfflinePreview(preview,{animeId:request.anidbId,episodeIds:[id],filename});
    const abstained=verdict.reason==='offline_lookup_inconclusive' &&
      (preview.status===200 || (preview.status===204 && preview.release==null));
    if(verdict.state!=='accepted' && !(explicit && abstained)){
      if(verdict.state==='rejected')return held('shoko_preview_wrong_identity');
      if(!independent || (!abstained && verdict.reason!=='provider_unavailable'))return held(verdict.reason);
      const evidence=await independent(budget);
      if(budget.expired)return held('metadata_reader_busy');
      if(evidence==='busy')return {...held('metadata_reader_busy'),readerBusy:true};
      if(evidence!==true)return held(verdict.reason);
    }
    plannedFiles.push(file);
  }
  if(!plannedFiles.length)return held('ambiguous_or_unrequested_video');
  return {state:'planned_targets',episodeIds:plannedFiles.flatMap(f=>f.episodeIds),plannedFiles,
    ...(catalogueCaption?{catalogueCaption:true}:{}),...(verifiedStems?{verifiedStems}:{}),completeSeason,numberingEvidence:'verified_season_partition',excludedVideoNames,excludedSubtitleNames:exclusiveSubtitleNames(subtitles,excludedVideoNames,plannedFiles.map(f=>f.name))};
}

export async function planContinuous({hint,readCourHistory,request,detail,prepared,related,readRelatedTitles,
  loadDetail,releaseQueries,offlineLookup,offlineCache,maxElapsedMs,progress=()=>{}}){
  const mismatch=held('related_installment_mismatch'), unavailable=held('provider_unavailable');
  if(!Array.isArray(prepared.files)||(hint.end?prepared.files.length>MAX_TORRENT_FILES:prepared.files.length!==1))return held('ambiguous_or_unrequested_video');
  const [file]=prepared.files;
  let filename,pos;
  if(!hint.end){
    if(typeof file?.name!=='string')return held('invalid_metainfo');
    progress(3); // checking the actual file
    filename=basename(file.name);pos=fileCoordinate(filename,hint);
    if(filename!==file.name||filename.length>255||torrentFileKind(filename)!=='video'||
      !validTorrentFileSize('video',file.size)||pos?.stem!==hint.stem||
      pos.localPart!==hint.localPart||pos.season!==hint.season||pos.episode!==hint.episode)return held('file_wrong_identity');
  }
  progress(4); // filename agreed, rebuilding the catalogue chain
  let id=request.anidbId,offset=0,rows=regular(detail);
  if(!ordered(rows)||!request.episodeIds.every(id=>rows.some(e=>e.id===id)))return mismatch;
  const partitions=[rows];
  if(hint.numbered && (detail.complete!==true || detail.nextPage!=null ||
      (detail.episodeCount!=null&&detail.episodeCount!==rows.length)))return mismatch;
  const current=rows,seen=new Set([id]);
  for(let part=hint.part-1;part>=1;){
    let extend=false;
    if(related?.state!=='related_titles'||related.anidbId!==id||!Array.isArray(related.items))return unavailable;
    const prior=related.items.filter(r=>r.relation?.toLowerCase()==='prequel');
    if(prior.length!==1)return mismatch;
    id=prior[0].anidbId;
    if(!Number.isSafeInteger(id)||id<=0||seen.has(id)||typeof loadDetail!=='function')return mismatch;
    seen.add(id);
    const d=await collectAniDbDetail({anidbId:id,loadPage:loadDetail,maxPages:3});
    if(d.state!=='details')return unavailable;
    if(d.kind!=='series'||d.format&&!['TV','TV Series'].includes(d.format))return mismatch;
    let names;
    try{
      names=[d.title,prior[0].title,...(prior[0].aliases??[]),...await releaseQueries({anidbId:id})];
      if(part>1)related=await readRelatedTitles({anidbId:id,includeIndirect:false});
    }catch{return unavailable;}
    if(hint.numbered){
      if(!names.some(n=>typeof n==='string'&&words(n.replace(/\s+\((?:19|20)\d{2}\)$/,''))===hint.stem)||
          hint.year&&!current[0].airDate?.startsWith(hint.year+'-'))return mismatch;
      let ancestry;
      try{ancestry=await readRelatedTitles({anidbId:id,includeIndirect:false});}catch{return unavailable;}
      if(ancestry?.state!=='related_titles'||ancestry.anidbId!==id||!Array.isArray(ancestry.items))return unavailable;
      if(ancestry.items.some(r=>r.relation?.toLowerCase()==='prequel')){
        // Numbered Part 2 cannot silently become Part 3. Year-labelled
        // continuations may span more than one earlier regular roster.
        if(!hint.datedOnly || hint.local || seen.size>4)return mismatch;
        related=ancestry;
        extend=true;
      }
      if(extend || seen.size>2){
        const stem=words(d.title.replace(/\s+\((?:19|20)\d{2}\)$/,''));
        if(!hint.stems.includes(stem))return mismatch;
      }
    }
    const sameFamily=hint.numbered || names.some(name=>{
      const m=cour.exec(name)??(part===1&&/^(.+?)\s+\(((?:19|20)\d\d)\)$/u.exec(name));
      return m&&m[2]===hint.year&&Number(m[3]??1)===part&&words(m[1])===hint.stem;
    });
    const season=catalogueSeasonForPartition(d.title,names,{items:[]});
    if(hint.numbered){
      if(season!==null&&season!==1||names.some(n=>second.test(n)&&!second.exec(n)[2]))return mismatch;
    }else if(names.some(n=>cour.test(n)&&cour.exec(n)[2]!==hint.year)||!sameFamily||
        (part===1||season!==null)&&season!==hint.season)return mismatch;
    const before=regular(d);
    if(hint.numbered && (d.episodeCount!=null&&d.episodeCount!==before.length ||
        before.some(e=>partitions.some(roster=>roster.some(x=>x.id===e.id)))))return mismatch;
    if(!ordered(before)||!before.at(-1).airDate||!rows[0].airDate||
        before.at(-1).airDate>=rows[0].airDate)return mismatch;
    partitions.push(before);offset+=before.length;rows=before;
    if(!extend)part--;
  }
  if(hint.local)offset=0;
  if(hint.numbered && seen.size>2)hint={...hint,requirePrediction:true};
  if(hint.end)return rangePlan({hint,prepared,current,offset,request,offlineLookup,offlineCache,maxElapsedMs});
  const target=current.find(e=>e.number===hint.episode-(hint.localPart?0:offset));
  if(!target||!target.airDate||!request.episodeIds.includes(target.id)||/\b(?:recap|summary|unaired)\b/i.test(target.title))return mismatch;
  const caption=words(target.title??'');
  // Some distributors repeat the catalogue's colon-delimited series
  // heading before a caption. Never strip an arbitrary leading word.
  const header=hint.names.map(m=>m[1]).find(n=>words(n)===hint.stem && n.includes(':'));
  const prefix=header && words(header.split(':')[0]);
  const captionMatches=t=>t===caption || (pos.groupMatched && prefix && prefix.length>=4 &&
    caption?.includes(' ') && t===prefix+' '+caption && !current.some(e=>words(e.title??'')===t));
  // Captions can disprove a coordinate even when the target is unnamed.
  // Compare against every traversed cour, including colon-delimited headings.
  const generic=/^episode 0*\d+$/;
  const unnamed=generic.test(caption??'') && Number(caption.split(' ')[1])===target.number;
  const key=t=>t?.replace(/[ ’']/g,'');
  const titles=new Set(partitions.flat().filter(e=>e!==target).map(e=>words(e.title??''))
    .filter(t=>t&&!generic.test(t)).map(key));
  const variants=t=>[key(t),...(prefix?.length>=4 && t.startsWith(prefix+' ')?[key(t.slice(prefix.length+1))]:[])];
  // Classify the entire caption, never an ordinary title containing these words.
  const clip=t=>{
    const tokens=t.split(' ');
    const kind=clipKind;
    const qualifier=/^(?:non|no|credited|creditless|textless|clean|tv|size|theme|song|sequence|animation|video|alternate|alternative|short|full|version|ver|v|one|two|three|four|[a-z]|v?[0-9]+)$/;
    return tokens.some(word=>kind.test(word)) && tokens.every(word=>kind.test(word)||qualifier.test(word));
  };
  const isCredits=t=>clip(t)||Boolean(prefix&&t.startsWith(prefix+' ')&&clip(t.slice(prefix.length+1)));
  const bonus=/\b(movie|ova|ona|recap|special|episode|part|season|cour|edition|cut|preview|trailer|summary)\b/;
  let continuity=false;
  const captions=[hint.episodeTitle,pos.episodeTitle].filter(Boolean);
  if(unnamed){
    if(new Set(captions).size>1 || captions.some(t=>isCredits(t)||bonus.test(t)||
       variants(t).some(k=>titles.has(k))))return mismatch;
    // An exact provider response is independent of release-family history.
    // Only an inconclusive response needs the three-file fallback below.
  }else if(captions.some(t=>!captionMatches(t)))return mismatch;
  const episodeIds=[target.id],budget=createReadDeadline(maxElapsedMs);
  let preview=offlineCache?.get(filename);
  progress(preview?6:5,target.id); // reused preview or live lookup
  if(!preview){
    try{preview=await budget.read(signal=>offlineLookup({filename},signal));}catch{return unavailable;}
    if(budget.expired)return held('metadata_reader_busy');
    if (preview?.state === 'busy') return {state:'held',reason:'metadata_reader_busy',readerBusy:true};
    offlineCache?.set(filename,preview);
  }
  const verdict=evaluateOfflinePreview(preview,{animeId:request.anidbId,episodeIds,filename});
  if(unnamed && verdict.reason==='offline_lookup_inconclusive' && !hint.localPart &&
      pos.groupMatched && pos.episodeTitle?.length>=5 && target.number>=4 && readCourHistory){
    const previous=current.slice(target.number-4,target.number-1);
    let files;
    try{files=await readCourHistory(request.anidbId,previous.map(e=>e.id));}catch{return unavailable;}
    const distinct=new Set(variants(pos.episodeTitle));
    continuity=files?.length===3 && previous.every((e,i)=>{
      const prior=fileCoordinate(files[i],hint),name=words(e.title??'');
      if(!prior?.groupMatched || prior.stem!==hint.stem || prior.season!==hint.season ||
         prior.episode!==e.number+offset || !name || !prior.episodeTitle)return false;
      const t=prior.episodeTitle, keys=variants(t);
      if(keys.some(k=>distinct.has(k)))return false;
      keys.forEach(k=>distinct.add(k));
      if(generic.test(name))return Number(name.split(' ')[1])===e.number &&
        t.length>=5 && !isCredits(t) && !bonus.test(t) && !keys.some(k=>titles.has(k));
      return current.filter(row=>words(row.title??'')===name).length===1 &&
        (t===name || prefix?.length>=4 && t===prefix+' '+name);
    });
  }
  const explicit=hint.localPart && /^\[[\w.-]{2,48}\]/.test(filename) && filename.replace(/\.(mkv|mp4|avi)$/i,'')===hint.label && !hint.episodeTitle;
  const corroborated=verdict.reason==='offline_lookup_inconclusive' && (explicit || continuity || pos.groupMatched &&
    caption?.length>=5 && !/\b(?:movie|ova|ona|recap|special|episode|part|season|cour|edition|cut|preview|trailer)\b/.test(caption) &&
    current.filter(e=>words(e.title??'')===caption).length===1);
  if(verdict.state!=='accepted'&&!corroborated)return held(verdict.state==='rejected'?'shoko_preview_wrong_identity':verdict.reason);
  if(!corroborated)progress(7,target.id);
  return {state:'planned_targets',episodeIds,plannedFiles:[{name:filename,size:file.size,episodeIds}],
    ...(corroborated?{catalogueCaption:true}:{}),
    numberingEvidence:'verified_season_partition',excludedVideoNames:[],excludedSubtitleNames:[]};
}
