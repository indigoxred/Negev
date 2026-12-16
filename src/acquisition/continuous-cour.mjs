import {basename} from 'node:path/posix';
import {collectAniDbDetail} from '../catalogue/collect-detail.mjs';
import {evaluateOfflinePreview} from '../identity/evaluate-offline-preview.mjs';
import {createReadDeadline} from './read-deadline.mjs';
import {torrentFileKind,validTorrentFileSize} from './evaluate-stopped-manifest.mjs';
import {catalogueSeasonForPartition} from './related-installment-guard.mjs';

const held=reason=>({state:'held',reason});
const words=s=>s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ');
const cour=/^(.+?)\s+\(((?:19|20)\d\d) ([1-4])(?: Cour|クール)\)$/iu;
function coordinate(label){
  const text=label.normalize('NFKC').replace(/^\s*\[[^\]]{1,120}\]\s*/,'');
  const match=/^(.+?)[ ._-]+(?:s|season[ ._-]+)(\d{1,2})(?:[ ._-]*e|[ ._]+-[ ._]+)(\d{1,4})(?:v\d{1,2})?(.*)$/iu.exec(text);
  if(!match||!Number(match[2])||!Number(match[3]))return;
  // Accept technical tags, never a range, another work, or a second coordinate.
  const tail=match[4].replace(/\.(mkv|mp4|avi)$/i,'');
  if(/\b(?:s\d+|ova|ona|special|movie|cour|recap|part|season|19\d\d|20\d\d)\b/i.test(tail)||
    tail.replace(/\[[^\]]+\]|\([^)]*\)|\b(?:\d{3,4}p|web[ ._-]?dl|aac|[hx]\.?26[45]|hevc)\b/gi,'').trim().replace(/^[ ._]+$/,''))return;
  return {stem:words(match[1]),season:Number(match[2]),episode:Number(match[3])};
}

// Retrieval hint only. A sequel, a shared name or arithmetic alone cannot map a file.
export function continuousHint(request,detail,aliases,label){
  if(!request.monitorFuture||request.kind!=='series'||request.linkedExtraWork||
     detail.format&&!['TV Series','TV'].includes(detail.format))return;
  const pos=coordinate(label);
  if(!pos)return;
  const names=[detail.title,...aliases].filter(t=>typeof t==='string').map(t=>cour.exec(t)).filter(Boolean);
  const match=names.find(m=>words(m[1])===pos.stem);
  if(!match||Number(match[3])<2||names.some(m=>m[2]!==match[2]||m[3]!==match[3]))return;
  return {...pos,year:match[2],part:Number(match[3]),title:match[0]};
}

const regular=d=>d.episodes.filter(e=>e.type==='Episode').sort((a,b)=>a.number-b.number);
const ordered=rows=>rows.length&&rows.every((e,i)=>e.number===i+1&&!e.editionAlias);

// Rebuild the same bounded chain during preview and submission. Only the
// exact single-file case can use it. Existing pack handling stays separate.
export async function planContinuous({hint,request,detail,prepared,related,readRelatedTitles,
  loadDetail,releaseQueries,offlineLookup,offlineCache,maxElapsedMs}){
  const mismatch=held('related_installment_mismatch'), unavailable=held('provider_unavailable');
  if(!Array.isArray(prepared.files)||prepared.files.length!==1)return held('ambiguous_or_unrequested_video');
  const [file]=prepared.files;
  if(typeof file?.name!=='string')return held('invalid_metainfo');
  const filename=basename(file.name),pos=coordinate(filename);
  if(filename!==file.name||filename.length>255||torrentFileKind(filename)!=='video'||
    !validTorrentFileSize('video',file.size)||pos?.stem!==hint.stem||
    pos.season!==hint.season||pos.episode!==hint.episode)return held('file_wrong_identity');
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
  const episodeIds=[target.id],budget=createReadDeadline(maxElapsedMs);
  let preview=offlineCache?.get(filename);
  if(!preview){
    try{preview=await budget.read(signal=>offlineLookup({filename},signal));}catch{return unavailable;}
    if(budget.expired)return held('metadata_reader_busy');
    offlineCache?.set(filename,preview);
  }
  const verdict=evaluateOfflinePreview(preview,{animeId:request.anidbId,episodeIds,filename});
  if(verdict.state!=='accepted')return held(verdict.state==='rejected'?'shoko_preview_wrong_identity':verdict.reason);
  return {state:'planned_targets',episodeIds,plannedFiles:[{name:filename,size:file.size,episodeIds}],
    numberingEvidence:'verified_season_partition',excludedVideoNames:[],excludedSubtitleNames:[]};
}
