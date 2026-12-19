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
const technical=/^(?:\d{3,4}p(?:\d{2})?|\d{3,4}x\d{3,4}|[hx]\.?26[45]|av1|hevc|avc|hi10p|(?:8|10|12)[ -]?bit|hdr10?\+?|sdr|dv|web[ ._-]?(?:dl|rip)?|blu[ -]?ray|bdrip|bd|remux|webrip|v\d{1,2}|aac(?:2\.0)?|flac|opus|truehd|atmos|ddp?|e-?ac-?3|dts(?:-hd)?|(?:2|5|7)\.[01](?:ch)?|dual|multi|audio|subs?|jpn|eng|en|jp|subbed|dubbed|cr|nf|amzn|dsnp|mkv)(?=$|[\s._+,-])/i;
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
function coordinate(label,trace,names=[]){
  let text=label.normalize('NFKC').trim();
  const group=/^\[([^\[\]()]{1,120})\]\s*/.exec(text);
  if(group){
    if(trace)trace.stop=2; // ambiguous leading group
    // Group names may be arbitrary, but never consume a competing label.
    if(!metadata(group[1])&&/(?:\b(?:s|season|ep?|episode|part|cour)[ ._-]*\d|\b(?:ova|ona|movie|special|recap|season|part|cour)\b|(?:^|[\s._-])\d{1,4}(?:$|[\s._~–-]))/i.test(group[1]))return;
    text=text.slice(group[0].length);
  }
  if(trace)trace.stop=3; // no single explicit coordinate
  const match=/^(.+?)[ ._-]+(?:s|season[ ._-]+)(\d{1,2})(?:[ ._-]*e|[ ._]+-[ ._]+)(\d{1,4})(?:v\d{1,2})?(.*)$/iu.exec(text);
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
  return {...(episodeTitle?{episodeTitle}:{}),stem:words(match[1]),season:Number(match[2]),episode:Number(match[3])};
}

// Retrieval hint only. A sequel, a shared name or arithmetic alone cannot map a file.
export function continuousHint(request,detail,aliases,label,trace){
  if(!request.monitorFuture||request.kind!=='series'||request.linkedExtraWork||
     detail.format&&!['TV Series','TV'].includes(detail.format))return;
  const names=[detail.title,...aliases].filter(t=>typeof t==='string').map(t=>cour.exec(t)).filter(Boolean);
  const pos=coordinate(label,trace,names);
  if(!pos)return;
  const match=names.find(m=>words(m[1])===pos.stem);
  if(!match||Number(match[3])<2||names.some(m=>m[2]!==match[2]||m[3]!==match[3])){
    if(trace)trace.stop=match?7:6; // inconsistent cour or unmatched stem
    return;
  }
  if(trace)trace.stop=0;
  const group=/^\[([a-z0-9]{2,32})\]/i.exec(label)?.[1];
  return {...pos,names,year:match[2],part:Number(match[3]),title:match[0],group};
}

function fileCoordinate(filename,hint){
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

// Rebuild the same bounded chain during preview and submission. Only the
// exact single-file case can use it. Existing pack handling stays separate.
export async function planContinuous({hint,request,detail,prepared,related,readRelatedTitles,
  loadDetail,releaseQueries,offlineLookup,offlineCache,maxElapsedMs,progress=()=>{}}){
  const mismatch=held('related_installment_mismatch'), unavailable=held('provider_unavailable');
  if(!Array.isArray(prepared.files)||prepared.files.length!==1)return held('ambiguous_or_unrequested_video');
  const [file]=prepared.files;
  if(typeof file?.name!=='string')return held('invalid_metainfo');
  progress(3); // checking the actual file
  const filename=basename(file.name),pos=fileCoordinate(filename,hint);
  if(filename!==file.name||filename.length>255||torrentFileKind(filename)!=='video'||
    !validTorrentFileSize('video',file.size)||pos?.stem!==hint.stem||
    pos.season!==hint.season||pos.episode!==hint.episode)return held('file_wrong_identity');
  progress(4); // filename agreed, rebuilding the catalogue chain
  let id=request.anidbId,offset=0,rows=regular(detail);
  if(!ordered(rows)||!request.episodeIds.every(id=>rows.some(e=>e.id===id)))return mismatch;
  const current=rows,seen=new Set([id]);
  for(let part=hint.part-1;part>=1;part--){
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
    const sameFamily=names.some(name=>{
      const m=cour.exec(name)??(part===1&&/^(.+?)\s+\(((?:19|20)\d\d)\)$/u.exec(name));
      return m&&m[2]===hint.year&&Number(m[3]??1)===part&&words(m[1])===hint.stem;
    });
    const season=catalogueSeasonForPartition(d.title,names,{items:[]});
    if(names.some(n=>cour.test(n)&&cour.exec(n)[2]!==hint.year)||!sameFamily||(part===1||season!==null)&&season!==hint.season)return mismatch;
    const before=regular(d);
    if(!ordered(before)||!before.at(-1).airDate||!rows[0].airDate||
        before.at(-1).airDate>=rows[0].airDate)return mismatch;
    offset+=before.length;rows=before;
  }
  const target=current.find(e=>e.number===hint.episode-offset);
  if(!target||!target.airDate||!request.episodeIds.includes(target.id)||/\b(?:recap|summary|unaired)\b/i.test(target.title))return mismatch;
  const caption=words(target.title??'');
  // Some distributors repeat the catalogue's colon-delimited series
  // heading before a caption. Never strip an arbitrary leading word.
  const header=hint.names.map(m=>m[1]).find(n=>words(n)===hint.stem && n.includes(':'));
  const prefix=header && words(header.split(':')[0]);
  const captionMatches=t=>t===caption || (pos.groupMatched && prefix && prefix.length>=4 &&
    caption?.includes(' ') && t===prefix+' '+caption && !current.some(e=>words(e.title??'')===t));
  if([hint.episodeTitle,pos.episodeTitle].some(t=>t&&!captionMatches(t)))return mismatch;
  const episodeIds=[target.id],budget=createReadDeadline(maxElapsedMs);
  let preview=offlineCache?.get(filename);
  progress(preview?6:5,target.id); // reused preview or live lookup
  if(!preview){
    try{preview=await budget.read(signal=>offlineLookup({filename},signal));}catch{return unavailable;}
    if(budget.expired)return held('metadata_reader_busy');
    offlineCache?.set(filename,preview);
  }
  const verdict=evaluateOfflinePreview(preview,{animeId:request.anidbId,episodeIds,filename});
  const corroborated=verdict.reason==='offline_lookup_inconclusive' && pos.groupMatched &&
    caption?.length>=5 && !/\b(?:movie|ova|ona|recap|special|episode|part|season|cour|edition|cut|preview|trailer)\b/.test(caption) &&
    current.filter(e=>words(e.title??'')===caption).length===1;
  if(verdict.state!=='accepted'&&!corroborated)return held(verdict.state==='rejected'?'shoko_preview_wrong_identity':verdict.reason);
  if(!corroborated)progress(7,target.id);
  return {state:'planned_targets',episodeIds,plannedFiles:[{name:filename,size:file.size,episodeIds}],
    ...(corroborated?{catalogueCaption:true}:{}),
    numberingEvidence:'verified_season_partition',excludedVideoNames:[],excludedSubtitleNames:[]};
}
