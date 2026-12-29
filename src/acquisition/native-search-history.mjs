import {normalizeManagedRelativePath} from '../availability/shoko-folder-path.mjs';

import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { conflictingSeasonMarkers } from './selected-file-evidence.mjs';
import { catalogueSeasonHints } from './trusted-release-queries.mjs';

// This is an authenticated hint for independent matching, never a link or
// proof. Only the existing paced provisional turn can submit one. Earlier
// deliveries need no synthetic copy of a missed notification.
export async function offerDeliveryContext({observed,ledger,folderId,observedMs,now,current,
  titleSource,baseUrl,apiKey,admit,fetchImpl,contextSent,authorize}) {
  try {
    const path=observed?.observedPaths?.[0], source=observed?.unlinkedSource;
    if(observed?.state!=='file'||observed.item?.state!=='provisional'||!valid(observed.item.fileId)||
       observed.item.pairs?.length!==0||!valid(source?.locationId)||!valid(source.size)||
       observed.observedPaths?.length!==1||!valid(folderId)||path.ManagedFolderID!==folderId||
       !path.RelativePath||!apiKey||!valid(observedMs))return;
    const base=new URL(baseUrl);
    if(!['https:','http:'].includes(base.protocol)||base.username||base.password||base.search||base.hash)return;
    const url=new URL('/api/plugin/offline/v1/context',base);
    // A provisional check can precede the first catalogue search after restart.
    // Share only the existing disk read. Recheck time, claims and revision after it.
    if(!current())return;
    await titleSource?.loadLocal?.();
    // Admit through the existing single metadata slot. Release it before
    // waiting on an importer acknowledgement on this serial turn.
    const offer=await admit(()=>{
      const nowMs=now();
      if(!valid(nowMs)||nowMs<observedMs||nowMs-observedMs>=60000||!current())return;
      const intent=ledger.deliveryContext({name:path.RelativePath,size:source.size,nowMs});
      if(!intent)return;
      const {body,title,label}=intent,anidbId=body.animeId;
      const canonical=titleSource.getTitle(anidbId);
      if(!canonical||authorize(body)!==true)return;
      const aliases=[...titleSource.releaseQueries(anidbId),title].filter(Boolean);
      const detail={title:canonical,anidbId};
      const hints=catalogueSeasonHints(detail,aliases,titleSource);
      if(hints.size>1||conflictingSeasonMarkers(detail,aliases,titleSource,label,
          body.files.map(f=>({name:f.fileName})),hints))return;
      const json=JSON.stringify(body);
      if(Buffer.byteLength(json)>65536||!current())return;
      // Only a transport throttle. Shoko owns durable idempotency. Always
      // re-evaluate the observation and all current claims after restart.
      const last=contextSent?.get(body.attemptId);
      if(last && nowMs<last.until)return;
      if(contextSent){
        if(contextSent.size>=256)contextSent.delete(contextSent.keys().next().value);
        contextSent.set(body.attemptId,{until:nowMs+30*60000});
      }
      return {response:fetchImpl(url,{method:'POST',redirect:'manual',
        headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json',
          Accept:'application/json','X-Intent-Time':String(nowMs)},
        body:json,signal:AbortSignal.timeout(25000)})};
    });
    if(offer?.response){
      const response=await offer.response;
      if(response.status!==202){await cancelResponseBody(response);return;}
      if((await readBoundedJson(response,1024))?.status==='accepted')return 'accepted';
    }
  } catch { /* A failed handoff cannot change the inventory observation. */ }
}

const valid=id=>Number.isSafeInteger(id)&&id>0;
const day=86_400_000;
// Unpaired events stay connection-local. Never reconstruct gaps.
// Provider IDs describe the scheduled chain, not its execution.
// Even a saved completion with no exception can mask a UDP login failure.
// This advisory describes only a still-unlinked exact delivery. It cannot
// establish a registry rejection, exclude a release or trigger a retry.
export function nativeSearchHistory({folderId,providerId,now,owns,observe,ledger}) {
  const arrivals=new Map();
  function forget(id){
    arrivals.delete(id);
    if(valid(id))ledger?.forgetSearchMiss(id);
  }
  function remember(id,row){
    if(row.end && row.size)ledger?.rememberSearchMiss({id,...row});
  }
  function observed(result){
    const id=result?.item?.fileId;
    if(!valid(id))return;
    if(result.item.state==='linked'){forget(id);return;}
    const row=arrivals.get(id);
    if(!row||result.item.state!=='provisional')return;
    if(result.unlinkedSource?.locationId===row.location && result.observedPaths?.length===1 &&
       result.observedPaths[0].ManagedFolderID===folderId && result.observedPaths[0].RelativePath===row.name &&
       valid(result.unlinkedSource.size)){
      row.size=result.unlinkedSource.size;
      remember(id,row);
    }
  }
  function fileEvent(target,event){
    if(!valid(event?.FileID))return;
    const id=event.FileID;
    if(target==='file:deleted'||target==='file:relocated'||event.CrossReferences?.length){
      forget(id);return;
    }
    if(target!=='file:hashed')return;
    const name=normalizeManagedRelativePath(event.RelativePath);
    // Shoko 6 reports whether reuse was permitted. The ordinary watcher
    // enables it even on a brand new file with no existing digests.
    if(arrivals.has(id)||!valid(folderId)||folderId!==event.ManagedFolderID||
      event.IsNewFile!==true||event.IsNewVideo!==true||typeof event.UsedExistingHashes!=='boolean'||
      event.CrossReferences?.length!==0||!valid(event.FileLocationID)||!name){
      forget(id);return;
    }
    if(arrivals.size>=512)arrivals.delete(arrivals.keys().next().value);
    arrivals.set(id,{name,location:event.FileLocationID,at:now()});
  }
  function completed(event){
    const row=arrivals.get(event?.FileID);
    if(!row){if(valid(event?.FileID))forget(event.FileID);return;}
    const start=Date.parse(event.StartedAt), end=Date.parse(event.CompletedAt);
    const providers=event.AttemptedProviders;
    if(row.end!==undefined || typeof event.StartedAt!=='string'||typeof event.CompletedAt!=='string'||
      !Number.isFinite(start)||!Number.isFinite(end) ||
      start<row.at-5000 || start>end || end>now()+1000 || now()-end>60000 ||
      event.IsAutomatic!==true||event.IsSaved!==true||event.IsCancelled!==false||
      event.ExceptionMessage!==null||event.ReleaseInfo!==null||event.SelectedProvider!==null||
      !Array.isArray(providers)||providers.length<2||providers.length>32||
      !providers.every(x=>typeof x==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(x))||
      (providerId && !providers.some(x=>x.toLowerCase()===providerId.toLowerCase())) ||
      new Set(providers.map(x=>x.toLowerCase())).size!==providers.length){
      forget(event.FileID);return;
    }
    row.end=end;remember(event.FileID,row);
  }
  async function missed(preview){
    try{
      const matches=[];
      const known=new Map((ledger?.searchMisses(preview,now())??[]).map(row=>[row.id,row]));
      for(const [id,row] of arrivals){
        if(now()-row.at>day){arrivals.delete(id);continue;}
        known.set(id,row);
      }
      for(const [id,row] of known){
        if(row.end===undefined)continue;
        const file=preview.files.find(f=>f.name===row.name);
        if(file&&owns({anidbId:preview.anidbId,torrentHash:preview.torrentHash,file,at:row.at}))
          matches.push({id,row,file});
      }
      if(!matches.length)return false;
      // One current metadata check only on an exact historical repeat.
      const {id,row,file}=matches[0], result=await observe(id);
      if((!arrivals.has(id) ? !ledger?.searchMisses(preview,now()).some(r=>r.id===id && r.end===row.end)
        : arrivals.get(id)!==row) || result?.state!=='file'||result.item?.fileId!==id)return false;
      observed(result);
      const path=result.observedPaths?.[0];
      return result.item.state==='provisional' && result.unlinkedSource?.size===file.size &&
        result.unlinkedSource.locationId===row.location && result.observedPaths.length===1 &&
        path.ManagedFolderID===folderId && path.RelativePath===row.name;
    }catch{return false;}
  }
  return {fileEvent,completed,observed,missed,clear:()=>arrivals.clear()};
}
