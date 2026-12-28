import {planCaptionedSeason} from './continuous-cour.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { MAX_VIDEO_BYTES } from './plan-torrent-targets.mjs';
import { torrentFileKind,validTorrentFileSize } from './evaluate-stopped-manifest.mjs';

const words=value=>String(value??'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ')??'';
const caption=value=>words(value).split(' ').filter(word=>word!=='the').join(' ');
const held=reason=>({state:'held',reason});

// This hint can only nominate a descriptor for inspection. Require the
// complete work, unique episode captions and a distinct related installment.
export function installmentHint(title,label) {
  const match=/^(?:\[[^\]]+\]\s*)?([^()[\]]+?)\s+\(([\p{L} ]+?) (?:and|&) ([\p{L} ]+?)\)(?:\s+(?:BD|DVD|BluRay|\d{3,4}p|[hx]26[45]|dual|audio|AAC|FLAC))*$/iu.exec(label);
  if(!match)return null;
  const [,base,work,other]=match.map(words);
  if(base.length<4 || words(title)!==base+' '+work || work===other || work.split(' ').length<2)return null;
  return {base,work,other,code:work.split(' ').map(w=>w[0]).join('')};
}

export async function captionedInstallment({request,detail,releaseTitle,files,related,offlineLookup,offlineCache=new Map(),aliases,maxElapsedMs,releaseQueries,today,readRelatedTitles,loadDetail}) {
  if(['TV','TV Series'].includes(detail.format))return planCaptionedSeason({request,detail,releaseTitle,files,related,offlineLookup,offlineCache,aliases,maxElapsedMs,releaseQueries,today,readRelatedTitles,loadDetail});
  const hint=installmentHint(detail.title,releaseTitle);
  if(!hint||!['OVA','OAD','ONA'].includes(detail.format)||request.monitorFuture||
    !isCompleteAniDbDetail(detail,request.anidbId)||!offlineLookup)return null;
  const {base,work,other,code}=hint;
  const matches=related?.state==='related_titles' && related.anidbId===request.anidbId &&
    related.items.filter(i=>i.anidbId!==request.anidbId && [i.title,...i.aliases??[]].some(s=>words(s)===base+' '+other));
  if(matches?.length!==1)return null;
  const episodes=detail.episodes.filter(e=>e.type==='Episode');
  if(episodes.length<2||episodes.length>10||episodes.some(e=>e.editionAlias)||
     new Set(episodes.map(e=>caption(e.title))).size!==episodes.length||
     files.length>episodes.length+3||files.reduce((n,f)=>n+f.size,0)>MAX_VIDEO_BYTES)return null;
  const selected=[],excluded=[],numbers=new Set();
  // A split collection may put each work in its own labelled folder.
  // Retain full paths for priorities, but Shoko predicts on the basename.
  const folders=files.some(f=>f.name.includes('/'));
  const covers=new Set();
  let seenOther=false;
  for(const {name,size} of files){
    const kind=torrentFileKind(name);
    if(!kind||name.length>255||!validTorrentFileSize(kind,size))return null;
    const path=name.split('/');
    if(path.length!==(folders?2:1))return null;
    const folder=folders?words(path[0]):null;
    if(folders && folder!==work && folder!==other)return null;
    const filename=path.at(-1);
    if(kind==='passive' && /^cover\.(?:jpg|jpeg|png|webp)$/i.test(filename) && !covers.has(folder)){
      covers.add(folder);
      continue;
    }
    if(kind!=='video')return null;
    const stem=filename.replace(/\.[^.]+$/,'');
    if(words(stem)===base+' '+other){
      if((folders && folder!==other)||seenOther)return null;
      seenOther=true;
      excluded.push(name);continue;
    }
    if(folders && folder!==work)return null;
    const m=/^(.+?) - ([A-Za-z]{2,6})x(\d{1,3}) - (.+)$/u.exec(stem);
    if(!m||words(m[1])!==base||words(m[2])!==code||numbers.has(+m[3]))return null;
    numbers.add(+m[3]);
    const row=episodes.find(e=>e.number===+m[3]);
    if(!row||caption(row.title).length<8||caption(row.title).split(' ').length<2||
       /^episode \d+$/.test(caption(row.title))||caption(m[4])!==caption(row.title))return null;
    if(request.episodeIds.includes(row.id))selected.push({name,size,episodeIds:[row.id]});
    else excluded.push(name);
  }
  if(!selected.length||!seenOther||numbers.size!==episodes.length||selected.length!==request.episodeIds.length)return null;
  for(const file of selected){
    const filename=file.name.split('/').at(-1);
    let prediction=offlineCache.get(filename);
    if(!prediction){
      try{prediction=await offlineLookup({filename});}catch{return held('provider_unavailable');}
      if (prediction?.state === 'busy') return {state:'held',reason:'metadata_reader_busy',readerBusy:true};
      offlineCache.set(filename,prediction);
    }
    const check=evaluateOfflinePreview(prediction,{animeId:request.anidbId,episodeIds:file.episodeIds,filename});
    if(check.state==='rejected')return held('shoko_preview_wrong_identity');
    if(check.state!=='accepted'&&check.reason!=='offline_lookup_inconclusive')return held('provider_unavailable');
  }
  selected.sort((a,b)=>a.episodeIds[0]-b.episodeIds[0]);
  return {state:'planned_targets',episodeIds:selected.flatMap(f=>f.episodeIds),plannedFiles:selected,
    numberingEvidence:'verified_season_partition',catalogueCaption:true,excludedVideoNames:excluded};
}
