import {inferReleaseState} from '../catalogue/infer-release-state.mjs';
import {createReadDeadline} from './read-deadline.mjs';
import {competingTag, metadata} from './continuous-cour.mjs';
import {evaluateOfflinePreview} from '../identity/evaluate-offline-preview.mjs';
import {torrentFileKind,validTorrentFileSize} from './evaluate-stopped-manifest.mjs';
import {MAX_VIDEO_BYTES} from './plan-torrent-targets.mjs';
import {MAX_TORRENT_FILES} from './torrent-file-limits.mjs';
import {isCompleteAniDbDetail} from '../catalogue/hydration-ledger.mjs';
const key=s=>String(s??'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ')??'';
const held=reason=>({state:'held',reason});
const technical=s=>metadata(s.replace(/\bbd(?=\d{3,4}p)/ig,'BD ').replace(/_bd(?=\d{3,4}p)/ig,' BD '));

// A range across installments is not a season offset. Only consider a whole,
// distinct named folder at the end of a gapless manifest. Its name must also
// survive in each basename, since that is all the importer may receive.
export async function absoluteFolder({request,detail,releaseTitle,files,related,aliases=[],offlineLookup,
  offlineCache,maxElapsedMs,releaseQueries,today=new Date().toISOString().slice(0,10)}) {
  const label=/^\[([^\]]+)\]\s*([^\[\]()]+?)\s+\((\d{1,4})-(\d{1,4})\)((?:\s*\[[^\]]+\])*)$/u.exec(releaseTitle);
  if(request.kind!=='series'||detail.kind!=='series'||!label || competingTag(label[1]) || !offlineLookup || request.monitorFuture ||
     !isCompleteAniDbDetail(detail,request.anidbId)||
     related?.state!=='related_titles'||related.anidbId!==request.anidbId||
     !Array.isArray(related.items)||related.items.filter(r=>r.relation?.toLowerCase()==='prequel').length!==1||
     !Array.isArray(files)||files.length>MAX_TORRENT_FILES)return null;
  const base=key(detail.title.replace(/\s+\((?:19|20)\d{2}\)$/,''));
  if(base.length<4||base!==key(label[2])||
     [...label[5].matchAll(/\[([^\]]+)\]/g)].some(m=>!technical(m[1])))return null;
  const regular=detail.episodes.filter(e=>e.type==='Episode').sort((a,b)=>a.number-b.number);
  const low=+label[3],high=+label[4];
  if(detail.episodeCount!==regular.length||!low||high-low+1!==files.length||
     regular.length<2||regular.length>=files.length||
     regular.some((e,i)=>e.number!==i+1||e.editionAlias))return null;
  // Use the title index for identity. Search terms are intentionally capped.
  const names=releaseQueries?.aliases?.(request.anidbId)??[];
  if(!Array.isArray(names)||!Array.isArray(aliases))return null;
  const titles=new Set([...aliases,...names].map(key).filter(t=>t.startsWith(base+' ')&&t.length>=base.length+6));
  for(const r of related.items)for(const name of [r.title,...r.aliases??[]])titles.delete(key(name));
  if(!titles.size)return null;
  const rows=new Map(),folders=new Set();
  let total=0;
  for(const file of files){
    if(torrentFileKind(file.name)!=='video'||!validTorrentFileSize('video',file.size)||
       (total+=file.size)>MAX_VIDEO_BYTES)return null;
    const [folder,name,...rest]=file.name.split('/');
    if(rest.length||!name||name.length>255)return null;
    const m=/^\[([^\]]+)\]\s*(.+?)[ _]+-[ _]+(\d{1,4})(?:v\d{1,2})?[ _]+\(([^()]+)\)\.{1,2}mkv$/iu.exec(name);
    if(!m||m[1]!==label[1]||!technical(m[4])||+m[3]<low||+m[3]>high||rows.has(+m[3]))return null;
    const stem=key(m[2]),parent=key(folder);
    if(!(parent===base||parent.startsWith(base+' '))||!(stem===base||stem===parent))return null;
    if(titles.has(parent)&&+m[3]>high-regular.length){
      if(stem!==parent||/\.\.mkv$/i.test(name))return null;
      folders.add(folder);
    }
    rows.set(+m[3],{file,name,folder});
  }
  if(folders.size!==1)return null;
  const [folder]=folders,offset=high-regular.length;
  const selected=[],excluded=[];
  for(const [n,row] of rows){
    if(n>offset ? row.folder!==folder : key(row.folder)===key(folder))return null;
    // A shorter alias may name an earlier arc as well. It may only be
    // excluded when the selected arc carries an additional distinct suffix.
    if(n<=offset && titles.has(key(row.folder)) && !key(folder).startsWith(key(row.folder)+' '))return null;
    if(n>offset&&request.episodeIds.includes(regular[n-offset-1].id))selected.push(row);
    else excluded.push(row.file.name);
  }
  if(selected.length!==request.episodeIds.length||!selected.length)return null;
  if(files.length>50&&inferReleaseState({...detail,today}).state!=='completed')
    return held('large_pack_requires_completed_series');
  const budget=createReadDeadline(maxElapsedMs);
  const plannedFiles=[];
  for(const e of regular){
    const row=rows.get(offset+e.number);
    if(!selected.includes(row))continue;
    const filename=row.name;
    let result=offlineCache?.get(filename);
    if(!result){
      try{result=await budget.read(signal=>offlineLookup({filename},signal));}
      catch{return held('provider_unavailable');}
      if(budget.expired)return held('metadata_reader_busy');
      if(result?.state==='busy')return {...held('metadata_reader_busy'),readerBusy:true};
      offlineCache?.set(filename,result);
    }
    const episodeIds=[e.id];
    const verdict=evaluateOfflinePreview(result,{animeId:request.anidbId,episodeIds,filename});
    if(verdict.state!=='accepted')return held(verdict.state==='rejected'?'shoko_preview_wrong_identity':verdict.reason);
    plannedFiles.push({name:row.file.name,size:row.file.size,episodeIds});
  }
  return {state:'planned_targets',episodeIds:plannedFiles.flatMap(f=>f.episodeIds),plannedFiles,
    numberingEvidence:'verified_season_partition',completeSeason:true,catalogueCaption:true,excludedVideoNames:excluded};
}
