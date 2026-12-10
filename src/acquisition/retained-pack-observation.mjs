import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { cancelResponseBody, readBoundedText } from '../http/bounded-response.mjs';
import { acquireAttemptOperation } from './attempt-operation-ownership.mjs';
import { checkAcquisitionAccess, recheckSelectedAcquisitionAccess } from './acquisition-access.mjs';
import { exclusiveSubtitleNames } from './exclusive-subtitle-names.mjs';
import { readStoppedTorrentSnapshot } from './observe-stopped-manifest.mjs';
import { qbittorrentSessionCookie } from './qbittorrent-session-cookie.mjs';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';

const stopped = new Set(['stoppedUP', 'stoppedDL', 'pausedUP', 'pausedDL']);
const held = reason => ({state:'held',reason});
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);

function selectedNames(files, planned) {
  if (files.some(file=>!torrentFileKind(file.name))) return null;
  const names = planned.map(file=>file.name);
  const video = new Set(names);
  const excludedVideoNames = files.filter(file=>torrentFileKind(file.name)==='video' && !video.has(file.name))
    .map(file=>file.name);
  const excludedSubtitles = new Set(exclusiveSubtitleNames(files, excludedVideoNames, names));
  return [...names, ...files.filter(file=>torrentFileKind(file.name)==='subtitle' &&
    !excludedSubtitles.has(file.name)).map(file=>file.name)];
}

function exactShape({torrent,files,properties}, expected) {
  const pieceSize=properties?.piece_size;
  if (torrent.hash?.toLowerCase()!==expected.hash || torrent.category!==expected.category ||
      torrent.save_path!==expected.savePath || !stopped.has(torrent.state) ||
      torrent.auto_tmm!==false || torrent.force_start!==false ||
      !Number.isSafeInteger(torrent.added_on) || torrent.added_on<1 ||
      !Number.isSafeInteger(torrent.downloaded) || torrent.downloaded<1 ||
      !Number.isSafeInteger(pieceSize) || pieceSize<1 || pieceSize>134217728 ||
      !files.length || new Set(files.map(file=>file.index)).size!==files.length ||
      new Set(files.map(file=>file.name.toLowerCase())).size!==files.length) return false;
  return files.every(file=>Number.isSafeInteger(file.index) && file.index>=0 &&
    torrentFileKind(file.name) && Number.isSafeInteger(file.size) && file.size>=0 &&
    [0,1,6,7].includes(file.priority) && Number.isFinite(file.progress) &&
    file.progress>=0 && file.progress<=1 && Array.isArray(file.piece_range) &&
    file.piece_range.length===2 && file.piece_range.every(n=>Number.isSafeInteger(n)&&n>=0) &&
    file.piece_range[1]>=file.piece_range[0]);
}

function fitsBoundary(file, earlier, pieceSize) {
  if (!file.progress) return true;
  const kind=torrentFileKind(file.name);
  if (!['video','subtitle'].includes(kind) || (file.progress>=1 && kind==='video')) return false;
  // Each shared piece comes from an earlier published file at this file's
  // boundaries. A different index can never overlap an interior piece.
  const boundaries = new Set(file.piece_range);
  const shared = [...boundaries].filter(piece=>earlier.some(other=>
    other.piece_range.includes(piece))).length;
  return shared>0 && Math.ceil(file.size*file.progress)<=shared*pieceSize;
}

async function observePath(hostPath, hash, name, suffix='') {
  if (typeof hostPath!=='string' || !path.isAbsolute(hostPath) || !torrentFileKind(name)) return undefined;
  const parts=[hash,...name.split('/')];
  parts[parts.length-1]+=suffix;
  let cursor=hostPath, root;
  try { root=await lstat(hostPath,{bigint:true}); } catch { return undefined; }
  if(!root.isDirectory() || root.isSymbolicLink()) return undefined;
  try {
    for(const [i,part] of parts.entries()){
      cursor=path.join(cursor,part);
      const stat=await lstat(cursor,{bigint:true});
      if(stat.isSymbolicLink() || stat.dev!==root.dev) return undefined;
      if(i===parts.length-1) {
        if(!stat.isFile() || stat.nlink!==1n) return undefined;
        return [stat.dev,stat.ino,stat.mtimeNs,stat.ctimeNs,stat.size,stat.blocks].map(String);
      }
      if(!stat.isDirectory()) return undefined;
    }
  } catch(error) {
    if(error?.code==='ENOENT') return null;
  }
  return undefined;
}

async function verifyMovedOut(hostPath, hash, names) {
  for(const name of names) {
    if(await observePath(hostPath,hash,name)!==null ||
        await observePath(hostPath,hash,name,'.!qB')!==null) return false;
  }
  return true;
}

async function readChosenPaths(hostPath, hash, receipt, capturePartial=false) {
  const paths=[];
  for(const name of receipt.chosenNames) {
    const canonical=await observePath(hostPath,hash,name);
    const partial=await observePath(hostPath,hash,name,'.!qB');
    if(canonical===undefined || partial===undefined || (canonical && partial)) return null;
    const observed=canonical ?? partial;
    if(observed){
      const row=receipt.after.find(file=>file[1]===name);
      if(!row || (row[3]>=1 && torrentFileKind(name)==='video')) return null;
      const size=BigInt(observed[4]), expected=BigInt(row[2]);
      const blocks=BigInt(observed[5]);
      // Enabling a file can create a logical-size placeholder even before
      // qBittorrent has any piece data. Require zero disk allocation in that case.
      const emptyPlaceholder=blocks===0n && (size===0n || (process.platform==='linux' && size===expected));
      if(row[3]===0 ? !emptyPlaceholder :
          size>expected || blocks*512n>BigInt(Math.ceil(receipt.pieceSize*2/4096)*4096+8192)) return null;
      if(!receipt.pathEvidence && (!capturePartial || !Number.isSafeInteger(receipt.enableIntentMs) ||
          BigInt(observed[3])<BigInt(Math.max(0,receipt.enableIntentMs-1000))*1_000_000n)) return null;
    }
    paths.push([name,observed ? [partial ? '.!qB' : '',...observed] : null]);
  }
  return paths;
}

export async function verifyRetainedPackPaths(hostPath, hash, receipt) {
  if(!await verifyMovedOut(hostPath,hash,receipt.movedNames)) return false;
  const current=await readChosenPaths(hostPath,hash,receipt);
  return current!==null && (!receipt.pathEvidence || equal(current,receipt.pathEvidence));
}
export async function inspectRetainedPack({ predecessor, plannedFiles, expectedFiles, hostPath, ...downloader }) {
  const snapshot=await readStoppedTorrentSnapshot({...downloader,expectedFiles});
  if(snapshot.state!=='torrent_snapshot') return snapshot;
  if(!exactShape(snapshot,downloader.expected)) return held('retained_pack_unverified');
  const {torrent,files,properties}=snapshot;
  const priorNames=new Set(predecessor.publishedNames);
  const allMoved=new Set(predecessor.allPublishedNames);
  const chosen=selectedNames(expectedFiles,plannedFiles);
  const observed=files.filter(file=>file.priority>0);
  const earlier=files.filter(file=>allMoved.has(file.name));
  const parked=predecessor.parkedReceipt;
  const parkedVector=parked?.after.map(([index,name,size,progress])=>[index,name,size,progress,0]);
  const before=files.map(({index,name,size,progress,priority})=>[index,name,size,progress,priority]);
  if (!chosen?.length || chosen.some(name=>allMoved.has(name)) ||
      (parked ? !equal(before,parkedVector) || parked.addedOn!==torrent.added_on ||
        parked.downloaded!==torrent.downloaded || parked.pieceSize!==properties.piece_size :
        observed.length!==priorNames.size || !observed.every(file=>priorNames.has(file.name)&&file.progress===1)) ||
      files.filter(file=>chosen.includes(file.name)).length!==chosen.length ||
      files.some(file=>!allMoved.has(file.name)&&!fitsBoundary(file,earlier,properties.piece_size)) ||
      torrent.downloaded<observed.reduce((sum,file)=>sum+file.size,0) ||
      !await verifyMovedOut(hostPath,downloader.expected.hash,[...allMoved,...chosen])) {
    return held('retained_pack_unverified');
  }
  const keep=new Set(chosen);
  const after=before.map(([index,name,size,progress])=>[index,name,size,progress,Number(keep.has(name))]);
  return {state:'retained_pack_observed',evidence:{
    precedingAttempts:predecessor.precedingAttempts,movedNames:[...allMoved],chosenNames:chosen,
    addedOn:torrent.added_on, downloaded:torrent.downloaded, pieceSize:properties.piece_size,
    before,after,
  }};
}

function verifyCurrent(snapshot, expected, receipt, mayChange) {
  if (!exactShape(snapshot,expected)) return held('retained_pack_unverified');
  const {torrent,files,properties}=snapshot;
  if(torrent.added_on!==receipt.addedOn || torrent.downloaded!==receipt.downloaded ||
      properties.piece_size!==receipt.pieceSize) return held('retained_pack_changed');
  const actual=files.map(({index,name,size,progress,priority})=>[index,name,size,progress,priority]);
  if(equal(actual,receipt.after)) {
    const videos=[],subtitles=[];
    for(const {index,name,size,priority} of files){
      if(priority===0) continue;
      const target=torrentFileKind(name)==='video'?videos:subtitles;
      target.push({index,name,size});
    }
    return {state:'manifest_safe',videos,subtitles};
  }
  if(!mayChange) return held('retained_pack_changed');
  const nothing=receipt.before.map(([index,name,size,progress])=>[index,name,size,progress,0]);
  if(equal(actual,nothing)) return {state:'enable_selected_priorities',
    indexes:receipt.after.filter(row=>row[4]===1).map(row=>row[0]),priority:'1'};
  if(equal(actual,receipt.before)) return {state:'disable_old_priorities',
    indexes:files.filter(file=>file.priority>0).map(file=>file.index),priority:'0'};
  return held('retained_pack_changed');
}

export async function observeRetainedPack(input, receipt) {
  if(!await verifyRetainedPackPaths(input.hostPath,input.expected.hash,receipt)) return held('retained_pack_changed');
  const snapshot=await readStoppedTorrentSnapshot(input);
  return snapshot.state==='torrent_snapshot' ? verifyCurrent(snapshot,input.expected,receipt,false) : snapshot;
}

export async function reconcileRetainedPack(input) {
  const release=acquireAttemptOperation(input.ledger,input.attemptId);
  if(!release) return held('submission_in_progress');
  try { return await reconcileOwnedRetainedPack(input); }
  finally { release(); }
}

// The durable Start queue already owns the attempt operation.
export async function reconcileOwnedRetainedPack({ledger,attemptId,authorizeRequest,verifyStagingRoot,
  expected,expectedFiles,baseUrl,sessionId,fetchImpl=fetch,saveRoot,hostPath,now=Date.now}) {
  let receipt=ledger.getRetainedPack(attemptId);
  if(!receipt || ledger.getAttempt(attemptId)?.status!=='dispatch_unknown') return held('retained_pack_unverified');
  if((await verifyStagingRoot?.())?.state!=='verified_staging_root') return held('staging_root_unverified');
  const input={expected,expectedFiles,baseUrl,sessionId,fetchImpl,saveRoot};
  try {
    const response=await fetchImpl(new URL('/api/v2/app/version',baseUrl),{method:'GET',
      headers:{Cookie:qbittorrentSessionCookie(sessionId)},redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(response.status!==200){
      await cancelResponseBody(response);
      return held(response.status===403?'provider_http_403':'provider_unavailable');
    }
    if(!/^v?5\.3\.\d+$/.test((await readBoundedText(response,32)).trim())) return held('unsupported_qbittorrent_version');
  } catch { return held('provider_unavailable'); }
  for(let turn=0;turn<3;turn++){
    if(!await verifyMovedOut(hostPath,expected.hash,receipt.movedNames)) return held('retained_pack_changed');
    const snapshot=await readStoppedTorrentSnapshot(input);
    if(snapshot.state!=='torrent_snapshot') return snapshot;
    const step=verifyCurrent(snapshot,expected,receipt,true);
    if(step.state==='held') return step;
    if(step.state==='manifest_safe'){
      const pathEvidence=await readChosenPaths(hostPath,expected.hash,receipt,true);
      if(pathEvidence===null || (receipt.pathEvidence && !equal(pathEvidence,receipt.pathEvidence))) {
        return held('retained_pack_changed');
      }
      const saved=ledger.recordRetainedPackPaths({attemptId,pathEvidence});
      if(saved.state!=='retained_pack_paths_recorded') return saved;
      const recorded=ledger.recordTorrent({attemptId,hash:expected.hash,nowMs:now()});
      return recorded.state==='torrent_observed' ?
        {state:'stopped_observed',attemptId,hash:expected.hash,videos:step.videos,subtitles:step.subtitles} : recorded;
    }
    if((await verifyStagingRoot?.())?.state!=='verified_staging_root') return held('staging_root_unverified');
    const access=await checkAcquisitionAccess(authorizeRequest,{attemptId});
    if(access.state==='held') return access;
    const refreshed=await recheckSelectedAcquisitionAccess(authorizeRequest,ledger,{attemptId});
    if(refreshed?.state==='held') return refreshed;
    const still=await readStoppedTorrentSnapshot(input);
    if(still.state!=='torrent_snapshot') return still;
    if(!equal(step,verifyCurrent(still,expected,receipt,true)) ||
        !await verifyRetainedPackPaths(hostPath,expected.hash,receipt)) return held('retained_pack_changed');
    if(step.state==='enable_selected_priorities'){
      const intent=ledger.recordRetainedPackEnable({attemptId,nowMs:now()});
      if(intent.state!=='retained_pack_enable_recorded') return intent;
      receipt=ledger.getRetainedPack(attemptId);
    }
    const body=new URLSearchParams({hash:expected.hash,id:step.indexes.join('|'),priority:step.priority});
    try {
      const response=await fetchImpl(new URL('/api/v2/torrents/filePrio',baseUrl),{
        method:'POST',headers:{Cookie:qbittorrentSessionCookie(sessionId)},body,
        redirect:'manual',signal:AbortSignal.timeout(10000),
      });
      await cancelResponseBody(response);
      if(response.status===403) return held('provider_http_403');
    } catch { /* A lost reply cannot authorize Start. Re-read the exact vector during the next step. */ }
  }
  return held('retained_pack_changed');
}


export async function parkOwnedRetainedPack({ledger,attemptId,verifyStagingRoot,
  expected,expectedFiles,baseUrl,sessionId,fetchImpl=fetch,saveRoot,hostPath,now=Date.now}) {
  const receipt=ledger.getRetainedPack(attemptId);
  if(!receipt || receipt.phase==='parked') return held('retained_pack_changed');
  const read=async()=>{
    if((await verifyStagingRoot?.())?.state!=='verified_staging_root') return held('staging_root_unverified');
    if(!await verifyMovedOut(hostPath,expected.hash,receipt.movedNames)) return held('retained_pack_changed');
    const snapshot=await readStoppedTorrentSnapshot({expected,expectedFiles,baseUrl,sessionId,fetchImpl,saveRoot});
    if(snapshot.state!=='torrent_snapshot') return snapshot;
    if(!exactShape(snapshot,expected) || snapshot.torrent.added_on!==receipt.addedOn ||
        snapshot.torrent.downloaded!==receipt.downloaded || snapshot.properties.piece_size!==receipt.pieceSize){
      return held('retained_pack_changed');
    }
    const actual=snapshot.files.map(({index,name,size,progress,priority})=>[index,name,size,progress,priority]);
    const zero=receipt.after.map(([index,name,size,progress])=>[index,name,size,progress,0]);
    if(equal(actual,zero)) return {state:'zero'};
    if(equal(actual,receipt.after) && await verifyRetainedPackPaths(hostPath,expected.hash,receipt)){
      return {state:'selected'};
    }
    return held('retained_pack_changed');
  };
  const current=await read();
  if(current.state==='held') return current;
  if(receipt.phase==='attached'){
    if(current.state!=='selected') return held('retained_pack_changed');
    const begun=ledger.beginRetainedPackPark({attemptId,nowMs:now()});
    if(begun.state!=='retained_pack_parking') return begun;
  }
  if(current.state==='selected'){
    const indices=receipt.after.filter(file=>file[4]>0).map(file=>file[0]);
    const body=new URLSearchParams({hash:expected.hash,id:indices.join('|'),priority:'0'});
    try {
      const response=await fetchImpl(new URL('/api/v2/torrents/filePrio',baseUrl),{
        method:'POST',headers:{Cookie:qbittorrentSessionCookie(sessionId)},body,
        redirect:'manual',signal:AbortSignal.timeout(10000),
      });
      await cancelResponseBody(response);
      if(response.status===403) return held('provider_http_403');
    } catch { /* Require fresh exact zero-priority proof below. */ }
  }
  if((await read()).state!=='zero') return held('retained_pack_changed');
  const released=ledger.finishRetainedPackPark({attemptId,nowMs:now()});
  return released.state==='retained_pack_parked' ? held('target_already_available') : released;
}