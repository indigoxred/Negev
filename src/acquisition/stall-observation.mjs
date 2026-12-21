import {createHash} from 'node:crypto';
import {cancelResponseBody,readBoundedJson} from '../http/bounded-response.mjs';
import {qbittorrentSessionCookie} from './qbittorrent-session-cookie.mjs';
import {stagingSavePath} from './staging-save-path.mjs';

// Only called on two identical, same-owner reads. Even a fraction of a
// completed piece, unwanted bytes or a peer connection vetoes intervention.
export function emptyTransfer(before,after,files,selection) {
  if (!selection || selection.torrentHash!==after.hash || files.length!==selection.files.length ||
    !['stalledDL','stoppedDL'].includes(after.state) ||
    ![before,after].every(row=>row.state===after.state && row.progress===0 &&
      row.downloaded===0 && row.completed===0 && row.dlspeed===0 &&
      row.num_seeds===0 && row.num_leechs===0 && row.amount_left>0)) return null;
  const excluded=new Set(selection.excludedFileNames);
  const known=new Map(selection.files.map(f=>[f.name,f.size]));
  let selected=0;
  for(const [i,f] of files.entries()) {
    if(f.index!==i || !known.has(f.name) || known.get(f.name)!==f.size ||
      f.progress!==0 || f.is_seed!==false || f.priority!==(excluded.has(f.name)?0:1)) return null;
    known.delete(f.name);
    if(f.priority) selected+=f.size;
  }
  if(!selected || selected!==after.amount_left) return null;
  return {state:after.state, signature:createHash('sha256').update(JSON.stringify([
    after.hash,after.save_path,files.map(f=>[f.index,f.name,f.size,f.priority])])).digest('hex')};
}

export async function connected(base,headers,fetchImpl,timeoutMs) {
  try {
    const response=await fetchImpl(new URL('/api/v2/transfer/info',base),
      {method:'GET',headers,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});
    if(response.status!==200){await cancelResponseBody(response);return false;}
    return (await readBoundedJson(response,100_000)).connection_status==='connected';
  } catch { return false; }
}

export async function verifyParked(row,client,ledger,allowStop=false,now=Date.now,alternative) {
  const {observeTorrentCompletion}=await import('./qbittorrent-observation.mjs');
  const {baseUrl,sessionId,fetchImpl=fetch,saveRoot}=client;
  const expected={hash:row.hash,category:'negev',savePath:stagingSavePath(row.hash,{saveRoot})};
  const inspect=async()=>{
    let sample;
    await observeTorrentCompletion({baseUrl,sessionId,fetchImpl,expected,
      stallSelection:ledger.getTorrentSelection(row.attemptId),onEmpty:value=>{sample=value;}});
    return sample?.signature===row.signature ? sample.state : null;
  };
  const state=await inspect();
  if(state==='stoppedDL') return row.state==='stopping'||row.state==='replaced';
  if(!allowStop || state!=='stalledDL' || !ledger.beginStallStop(row,now(),alternative))return false;
  try {
    const receipt=await fetchImpl(new URL('/api/v2/torrents/stop',baseUrl),{
      method:'POST',headers:{Cookie:qbittorrentSessionCookie(sessionId)},
      body:new URLSearchParams({hashes:row.hash}),redirect:'manual',signal:AbortSignal.timeout(10000)});
    await cancelResponseBody(receipt);
  } catch { /* A lost reply requires fresh confirmation, never another blind stop. */ }
  return await inspect()==='stoppedDL';
}

export async function checkParkedChain(ledger,attemptId,client) {
  for(const row of ledger.parkedPredecessors?.(attemptId)??[]) {
    if(!await verifyParked(row,client,ledger))return {state:'held',reason:'stall_predecessor_changed'};
  }
  return null;
}
