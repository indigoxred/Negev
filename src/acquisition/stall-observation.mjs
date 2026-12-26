import {torrentFileKind} from './evaluate-stopped-manifest.mjs';
import {createHash} from 'node:crypto';
import {cancelResponseBody,readBoundedJson} from '../http/bounded-response.mjs';
import {qbittorrentSessionCookie} from './qbittorrent-session-cookie.mjs';
import {deliveryPaths} from './staging-save-path.mjs';

// In a selective torrent the first and last pieces may straddle excluded
// files. Rebuild exactly the union of selected pieces from both the byte
// offsets and the provider ranges, without reading data or listing pieces.
function matchesRemaining(row,files,selected) {
  if(['pieces_have','downloaded_session','total_wasted'].some(
    key=>row[key]!==undefined && row[key]!==0))return false;
  if(row.size!==undefined && row.size!==row.amount_left)return false;
  if(row.piece_size===undefined)return row.amount_left===selected;
  const length=row.piece_size;
  if(!Number.isSafeInteger(length)||length<1||!Number.isSafeInteger(row.total_size)||
     row.pieces_num!==Math.ceil(row.total_size/length)||row.pieces_have!==0)return false;
  let offset=0,through=0,bytes=0;
  for(const f of files){
    if(!Number.isSafeInteger(f.size)||f.size<1||!Number.isSafeInteger(offset+f.size))return false;
    const start=Math.floor(offset/length);
    offset+=f.size;
    const end=Math.ceil(offset/length);
    if(!Array.isArray(f.piece_range)||f.piece_range.length!==2||
       f.piece_range[0]!==start||f.piece_range[1]!==end-1)return false;
    if(f.priority){
      const limit=Math.min(row.total_size,end*length);
      bytes+=Math.max(0,limit-Math.max(start*length,through));
      through=limit;
    }
  }
  return offset===row.total_size && row.amount_left===bytes && bytes>=selected;
}

// An idle leecher alone cannot authorize a stop.
// Require positive evidence of zero supply, including session counters.
function emptyPeers(row) {
  if(row.num_seeds!==0)return false;
  // Stopped torrents can report -1 because they no longer have a swarm.
  if(row.state==='stalledDL' && row.availability!==undefined && row.availability!==0)return false;
  if(row.num_leechs===0)return row.connections_count===undefined || row.connections_count===0;
  return row.state==='stalledDL' && Number.isSafeInteger(row.num_leechs) &&
    row.num_leechs>0 && row.connections_count===row.num_leechs && row.availability===0 &&
    row.downloaded_session===0 && row.total_wasted===0 && row.pieces_have===0;
}

export function emptyTransfer(before,after,files,selection) {
  const peerPresent=before.num_leechs>0 || after.num_leechs>0;
  if (before.hash!==after.hash || before.category!==after.category || before.save_path!==after.save_path ||
    before.download_path!==after.download_path || !selection || selection.torrentHash!==after.hash || files.length!==selection.files.length ||
    !['stalledDL','stoppedDL'].includes(after.state) ||
    ![before,after].every(row=>row.state===after.state && !(row.completion_on > 0) && row.progress===0 &&
      row.downloaded===0 && row.completed===0 && row.dlspeed===0 &&
      emptyPeers(row) && (!peerPresent || row.availability===0 && row.downloaded_session===0 &&
        row.total_wasted===0 && row.pieces_have===0 && row.connections_count===row.num_leechs) && row.amount_left>0)) return null;
  const excluded=new Set(selection.excludedFileNames);
  const known=new Map(selection.files.map(f=>[f.name,f.size]));
  let selected=0;
  for(const [i,f] of files.entries()) {
    // The persisted exclusion list contains videos/subtitles only. The
    // start boundary separately disables passive artwork and other extras.
    const disabled=excluded.has(f.name)||torrentFileKind(f.name)==='passive';
    if(f.index!==i || !known.has(f.name) || known.get(f.name)!==f.size ||
      f.progress!==0 || ((i===0||f.is_seed!==undefined) && f.is_seed!==false) || f.priority!==(disabled?0:1)) return null;
    known.delete(f.name);
    if(f.priority) selected+=f.size;
  }
  if(!selected || !matchesRemaining(before,files,selected) || !matchesRemaining(after,files,selected) ||
    before.piece_size!==after.piece_size || before.amount_left!==after.amount_left)return null;
  return {state:after.state, observeOnly:peerPresent, stableIdlePeers:peerPresent && before.num_leechs===after.num_leechs ? after.num_leechs : 0, signature:createHash('sha256').update(JSON.stringify([
    after.hash,after.save_path,after.piece_size,after.amount_left,files.map(f=>[f.index,f.name,f.size,f.priority])])).digest('hex')};
}

export async function connected(base,headers,fetchImpl,timeoutMs) {
  try {
    const response=await fetchImpl(new URL('/api/v2/transfer/info',base),
      {method:'GET',headers,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});
    if(response.status!==200){await cancelResponseBody(response);return false;}
    return (await readBoundedJson(response,100_000)).connection_status==='connected';
  } catch { return false; }
}

export async function verifyParked(row,client,ledger,allowStop=false,now=Date.now,alternative,diagnostic=()=>{}) {
  const {observeTorrentCompletion}=await import('./qbittorrent-observation.mjs');
  const {baseUrl,sessionId,fetchImpl=fetch,saveRoot}=client;
  const expected={hash:row.hash,category:'negev',...deliveryPaths(row.hash,{saveRoot})};
  const inspect=async()=>{
    let sample;
    await observeTorrentCompletion({baseUrl,sessionId,fetchImpl,expected,
      stallSelection:ledger.getTorrentSelection(row.attemptId),onEmpty:value=>{sample=value;}});
    if(!sample || sample.signature!==row.signature){diagnostic(sample?42:41);return null;}
    // Never let a newly arriving peer or a changing population authorize a stop.
    if(sample.observeOnly && !(row.idlePeers>0 && row.idlePeers===sample.stableIdlePeers)){diagnostic(43);return null;}
    return sample.state;
  };
  const state=await inspect();
  if(state==='stoppedDL') return row.state==='stopping'||row.state==='replaced';
  if(!allowStop || state!=='stalledDL')return false;
  if(!ledger.beginStallStop(row,now(),alternative)){diagnostic(44);return false;}
  try {
    const receipt=await fetchImpl(new URL('/api/v2/torrents/stop',baseUrl),{
      method:'POST',headers:{Cookie:qbittorrentSessionCookie(sessionId)},
      body:new URLSearchParams({hashes:row.hash}),redirect:'manual',signal:AbortSignal.timeout(10000)});
    await cancelResponseBody(receipt);
  } catch { /* A lost reply requires fresh confirmation, never another blind stop. */ }
  const stopped=await inspect()==='stoppedDL';
  if(!stopped)diagnostic(45);
  return stopped;
}

export async function checkParkedChain(ledger,attemptId,client) {
  for(const row of ledger.parkedPredecessors?.(attemptId)??[]) {
    if(!await verifyParked(row,client,ledger))return {state:'held',reason:'stall_predecessor_changed'};
  }
  return null;
}
