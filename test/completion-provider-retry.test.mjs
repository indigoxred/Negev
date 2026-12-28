import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,mkdir,writeFile,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openStartQueue,createStartWorker} from '../src/acquisition/start-queue.mjs';
import {processRecordedStart} from '../src/acquisition/process-recorded-start.mjs';
import {openHandoffLedger} from './helpers/historical-handoff-ledger.mjs';
import {openPureMoveLedger} from './helpers/historical-pure-move-ledger.mjs';
import {openCompletionQueue,createCompletionWorker} from '../src/acquisition/completion-queue.mjs';
import {observeNativeTransfer} from '../src/acquisition/observe-native-transfer.mjs';

async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'negev-start-completion-')),dbPath=path.join(root,'state.sqlite');
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath);
 const requestId=requests.submit({requesterId:1,requestKey:'desired',nowMs:100,intent:{state:'ready',title:'Example',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[1001]}}).requestId;
 const candidate={indexerId:1,guid:'saved'},hash='a'.repeat(40),name='Example - 01.mkv',savePath='/Shoko';
 const attemptId=acquisitions.reserve({requestId,candidate,episodeIds:[1001],nowMs:200}).attemptId;
 acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201});acquisitions.recordFilePlan({attemptId,hash,plannedFiles:[{name,size:1000,episodeIds:[1001]}],nowMs:202});acquisitions.beginDispatch({attemptId,delivery:{hash,savePath,downloadPath:''},nowMs:203});acquisitions.recordTorrent({attemptId,hash,nowMs:204});
 const requestQueue=openAcquisitionRequestQueue(dbPath),cleanup=[];let queue=openStartQueue(dbPath);
 t.after(async()=>{for(const close of cleanup)close();queue.close();requestQueue.close();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true});});
 let starts=0;
 const fetchGood=async(url,init={})=>{const endpoint=new URL(url).pathname;if(endpoint.endsWith('/preferences'))return Response.json({incomplete_files_ext:true,temp_path_enabled:false});if(endpoint.endsWith('/start')){starts++;return new Response('Ok.');}if(endpoint.endsWith('/info'))return Response.json([{hash,category:'negev',save_path:savePath,download_path:'',seeding_time_limit:0,state:'stoppedDL',progress:0,downloaded:0,amount_left:1000,auto_tmm:false,force_start:false}]);if(endpoint.endsWith('/properties'))return Response.json({save_path:savePath,download_path:''});if(endpoint.endsWith('/files'))return Response.json([{index:0,name,size:1000,priority:1,progress:0}]);throw Error('Unexpected endpoint '+endpoint)};
 const options={requests,acquisitions,attemptId,stagingHostPath:path.join(root,'stage'),qbitStagingRoot:{importPath:'/Shoko'},qbittorrent:{baseUrl:'http://synthetic.invalid/',sessionId:'syntheticSID'},verifyStagingRoot:async()=>({state:'verified_staging_root'}),publicLibraryIds:[102],readEvidence:async({anidbId,episodeIds})=>({anidbId,episodeIds,observedAtMs:clock,importFence:{state:'settled',anidbId,episodeIds,beforeObservedAtMs:clock,afterObservedAtMs:clock},shoko:{state:'ok',complete:true,files:[]},plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]}})};
 let clock=1000;return {onCleanup:fn=>cleanup.push(fn),root,dbPath,requests,acquisitions,attemptId,hash,name,savePath,options,fetchGood,get starts(){return starts},get clock(){return clock},set clock(v){clock=v},get queue(){return queue},reopen(){queue.close();queue=openStartQueue(dbPath)}};
}

test('temporary HTTP503 in actual pure completion retains a one-minute durable retry',async t=>{const f=await fixture(t);f.acquisitions.beginStart({attemptId:f.attemptId,hash:f.hash,manifestDigest:'b'.repeat(64),nowMs:205});const moves=openPureMoveLedger(f.dbPath),q=openCompletionQueue(f.dbPath,{native:true});f.onCleanup(()=>{q.close();moves.close()});let reads=0;const options={requests:f.requests,acquisitions:f.acquisitions,pureMoves:moves,attemptId:f.attemptId,stagingHostPath:path.join(f.root,'stage'),qbitStagingRoot:{importPath:'/Shoko'},holdingRoot:path.join(f.root,'holding'),importRoot:path.join(f.root,'import'),qbittorrent:f.options.qbittorrent,verifyStagingRoot:f.options.verifyStagingRoot,verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'}),fetchImpl:async()=>{reads++;return new Response('',{status:503})}};const w=createCompletionWorker({queue:q,now:()=>f.clock,processAttempt:()=>observeNativeTransfer({...options,nowMs:f.clock})});const result=await w.runOnce();const saved=q.getResult(f.attemptId);assert.equal(saved.reason,'provider_http_error');assert.equal(saved.nextDueMs,f.clock+60000);console.log(JSON.stringify({finding:'completion-provider-retry',result,saved,reads}));});
for (const reason of ['provider_http_error','provider_timeout','provider_transport',
  'provider_invalid_response','provider_unavailable','torrent_unavailable_after_stop',
  'stop_outcome_unknown']) test(`legacy ${reason} delay migrates and remains one minute after repeated retries/reopen`, async t => {
  const f = await fixture(t);
  f.acquisitions.beginStart({attemptId:f.attemptId,hash:f.hash,manifestDigest:'b'.repeat(64),nowMs:205});
  const moves=openPureMoveLedger(f.dbPath);let q=openCompletionQueue(f.dbPath,{native:true});
  f.onCleanup(()=>{q.close();moves.close()});
  let claim=q.claimNext({nowMs:1000});q.recordResult({attemptId:claim.attemptId,pass:claim.pass,state:'held',reason,checkedMs:1000});q.close();
  // Actual older writer's persisted policy, without fabricating an import outcome.
  const db=new DatabaseSync(f.dbPath);db.prepare('UPDATE native_completion_checks SET next_due_ms=1801000 WHERE attempt_id=?').run(f.attemptId);db.close();
  q=openCompletionQueue(f.dbPath,{native:true});assert.equal(q.getResult(f.attemptId).nextDueMs,61000);
  for(let n=0;n<4;n++){
    const nowMs=61000+n*60000;claim=q.claimNext({nowMs});if(claim.state==='pass_complete')claim=q.claimNext({nowMs});
    assert.equal(claim.attemptId,f.attemptId);
    q.recordResult({attemptId:claim.attemptId,pass:claim.pass,state:'held',reason,checkedMs:nowMs});
    assert.equal(q.getResult(f.attemptId).nextDueMs,nowMs+60000);
    q.close();q=openCompletionQueue(f.dbPath,{native:true});
    assert.equal(q.getResult(f.attemptId).nextDueMs,nowMs+60000);
  }
});

test('temporary failure clears through actual torrent observations when the provider recovers',async t=>{
 const f=await fixture(t);f.acquisitions.beginStart({attemptId:f.attemptId,hash:f.hash,manifestDigest:'b'.repeat(64),nowMs:205});
 const moves=openPureMoveLedger(f.dbPath),q=openCompletionQueue(f.dbPath,{native:true});f.onCleanup(()=>{q.close();moves.close()});
 let failed=true,reads=0;
 const w=createCompletionWorker({queue:q,now:()=>f.clock,processAttempt:()=>observeNativeTransfer({requests:f.requests,acquisitions:f.acquisitions,pureMoves:moves,attemptId:f.attemptId,nowMs:f.clock,stagingHostPath:path.join(f.root,'stage'),qbitStagingRoot:{importPath:'/Shoko'},holdingRoot:path.join(f.root,'holding'),importRoot:path.join(f.root,'import'),qbittorrent:f.options.qbittorrent,verifyStagingRoot:f.options.verifyStagingRoot,verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'}),fetchImpl:async(...args)=>{reads++;return failed?new Response('',{status:503}):f.fetchGood(...args)}})});
 await w.runOnce();assert.equal(q.getResult(f.attemptId).reason,'provider_http_error');
 failed=false;f.clock=61000;let result=await w.runOnce();if(result.state==='pass_complete')result=await w.runOnce();
 assert.equal(result.result.reason,'incomplete');assert.equal(q.getResult(f.attemptId).reason,'incomplete');assert.equal(reads,7);
 assert.equal(f.starts,0);
});

test('ownership, changed manifest and unresolved claim are not expedited by provider migration',async t=>{
 const f=await fixture(t);f.acquisitions.beginStart({attemptId:f.attemptId,hash:f.hash,manifestDigest:'b'.repeat(64),nowMs:205});
 const moves=openPureMoveLedger(f.dbPath);let q=openCompletionQueue(f.dbPath,{native:true});f.onCleanup(()=>{q.close();moves.close()});
 for(const reason of ['wrong_torrent_owner','manifest_changed','storage_path_changed']){
  let claim=q.claimNext({nowMs:f.clock});if(claim.state==='pass_complete')claim=q.claimNext({nowMs:f.clock});
  q.recordResult({attemptId:claim.attemptId,pass:claim.pass,state:'held',reason,checkedMs:f.clock});
  const due=f.clock+1800000;q.close();q=openCompletionQueue(f.dbPath,{native:true});assert.equal(q.getResult(f.attemptId).nextDueMs,due);f.clock=due;
 }
 let claim=q.claimNext({nowMs:f.clock});if(claim.state==='pass_complete')claim=q.claimNext({nowMs:f.clock});
 q.close();q=openCompletionQueue(f.dbPath,{native:true});assert.equal(q.getResult(f.attemptId).state,null);
});

for(const [label,add,end,next,valid] of [
 ['before add',-2,-360,-2,false],['before Start',-7200,-3600,-7200,false],
 ['future',-2,86400,-2,false],['registration changed',-2,90,50,false],
 ['same second',-2,0,-2,true],['steady after move',-2,90,-2,true]
])test('native missing registration timing '+label,async t=>{
 const f=await fixture(t),T=1800000000,hash='a'.repeat(40);
 f.acquisitions.beginStart({attemptId:f.attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:T*1000+800});
 const ledger=openAcquisitionLedger(f.dbPath);
 let reads=0;
 try{
  const result=await observeNativeTransfer({requests:f.requests,acquisitions:ledger,attemptId:f.attemptId,
    nowMs:(T+120)*1000,qbitStagingRoot:{importPath:'/Shoko'},qbittorrent:f.options.qbittorrent,
    fetchImpl:async url=>{
      const paths={save_path:'/Shoko',download_path:''};
      return Response.json(new URL(url).pathname.endsWith('/info')?[{...paths,hash,category:'negev',
        auto_tmm:false,force_start:false,state:'missingFiles',progress:0,
        added_on:T+(reads++?next:add),completion_on:T+end}]:paths);
    }});
  assert.equal(reads,2);
  assert.equal(result.state,valid?'download_complete':'held',JSON.stringify(result));
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) n FROM native_completions').get().n,Number(valid))}finally{db.close()}
 }finally{ledger.close()}
});
