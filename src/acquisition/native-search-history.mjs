import {normalizeManagedRelativePath} from '../availability/shoko-folder-path.mjs';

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
