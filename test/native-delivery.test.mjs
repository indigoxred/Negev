import {requestPresentation} from '../src/web/public/request-progress-text.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeDeliveryRoot, deliveryPaths, matchesStagingSavePath, storageMatches } from '../src/acquisition/staging-save-path.mjs';
import { buildStoppedTorrentAddForm } from '../src/acquisition/qbittorrent-add-form.mjs';

const hash='a'.repeat(40);
const saveRoot=nativeDeliveryRoot('/Shoko');
test('native delivery pins the shared Import with no private path',()=>{
  const expected={hash,...deliveryPaths(hash,{saveRoot})};
  const form=buildStoppedTorrentAddForm({saveRoot,savePath:expected.savePath,category:'negev',torrentBytes:new Uint8Array([1])});
  assert.equal(form.get('savepath'),'/Shoko');
  assert.equal(form.get('downloadPath'),null);
  assert.equal(form.get('useDownloadPath'),'false');
  assert.equal(form.get('seedingTimeLimit'),'0');
  assert.equal(form.get('autoTMM'),'false');
  assert.equal(form.get('stopped'),'true');
  assert(matchesStagingSavePath(expected,{saveRoot}));
  assert(storageMatches(expected,{save_path:expected.savePath,download_path:expected.downloadPath}));
  for(const bad of [undefined,null,expected.savePath,'/drop/partial/'+ 'b'.repeat(40),'/other/'+hash]){
    assert(!storageMatches(expected,{save_path:expected.savePath,download_path:bad}));
    assert(!matchesStagingSavePath({...expected,downloadPath:bad},{saveRoot}));
  }
});
test('reject ambiguous or relative roots',()=>{
  for(const path of ['/drop/','//drop','','/x/../y','partial','/']){
    assert.throws(()=>nativeDeliveryRoot(path));
  }
});

import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openCompletionQueue,createCompletionWorker} from '../src/acquisition/completion-queue.mjs';
import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {observeNativeTransfer} from '../src/acquisition/observe-native-transfer.mjs';

for(const partial of [false,true,'unrelated',204,205,206])test('restart after Shoko move keeps the claim without a new download or playback proof, partial='+partial,async t=>{
  const root=mkdtempSync(join(tmpdir(),'native-progress-'));
  const db=join(root,'test.sqlite');
  const requests=openRequestLedger(db);
  let acquisitions=openAcquisitionLedger(db);
  const queue=openCompletionQueue(db,{native:true});
  const progress=openRequestProgress(db,{native:true});
  t.after(()=>{progress.close();queue.close();acquisitions.close();requests.close();rmSync(root,{recursive:true,force:true})});
  const {requestId}=requests.submit({requesterId:1,requestKey:'native-test-case',nowMs:100,
    intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:partial?[1001,1002]:[1002]}});
  const candidate={indexerId:7,guid:'test-film',title:'[Group] Example S01E02 1080p'};
  const {attemptId}=acquisitions.reserve({requestId,candidate,episodeIds:[1002],nowMs:200});
  const delivery={hash,...deliveryPaths(hash,{saveRoot})};
  acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201});
  acquisitions.recordFilePlan({attemptId,hash,plannedFiles:[{name:'02.mkv',size:567,episodeIds:[1002]}],nowMs:202});
  assert.equal(acquisitions.beginDispatch({attemptId,delivery,nowMs:203}).sendNow,true);
  if(partial){
    const turns=openAcquisitionRequestQueue(db);
    try{
      const {pass}=turns.claimNext({nowMs:199,priorityRequestId:requestId});
      turns.recordResult({requestId,pass,state:'held',reason:'torrent_changed',reconcileAttemptId:partial==='unrelated'?attemptId+1:attemptId,checkedMs:typeof partial==='number'?partial:203,nextCandidateOffset:50});
      assert.ok(turns.getResult(requestId).nextDueMs>300);
      assert.equal(turns.claimNext({nowMs:203,priorityRequestId:requestId}).state,'pass_complete');
    } finally {turns.close()}
  }
  acquisitions.recordTorrent({attemptId,hash,nowMs:204});
  acquisitions.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:205});
  acquisitions.close();
  acquisitions=openAcquisitionLedger(db);
  const calls=[];
  const fetchImpl=async (url,opts)=>{
    const op=new URL(url).pathname.split('/').pop();
    calls.push([op,opts.method]);
    const paths={save_path:delivery.savePath,download_path:delivery.downloadPath};
    return Response.json(({info:[{hash,...paths,category:'negev',auto_tmm:false,force_start:false,
      state:'missingFiles',progress:0,completion_on:1}],
      properties:paths,files:[{index:0,name:'02.mkv',size:567,priority:1,progress:0}]})[op]);
  };
  const worker=createCompletionWorker({queue,now:()=>300,processAttempt:input=>observeNativeTransfer({
    ...input,requests,acquisitions,qbitStagingRoot:saveRoot,nowMs:300,
    qbittorrent:{baseUrl:'http://localhost',sessionId:'a'.repeat(32)},fetchImpl})});
  if(partial){
    const turns=openAcquisitionRequestQueue(db);
    try{assert.equal(turns.claimNext({nowMs:299,priorityRequestId:requestId}).state,'pass_complete')}
    finally{turns.close()}
  }
  const result=await worker.runOnce();
  assert.equal(result.result?.state,'download_complete',JSON.stringify(result));
  assert.equal(acquisitions.discoveryScope(requestId,[1002],301).allCompleted,true);
  assert.equal(calls.length,4);
  assert(calls.every(([op,method])=>['info','properties'].includes(op)&&method==='GET'));
  assert.equal((await worker.runOnce()).state,'pass_complete');
  if(partial){
    acquisitions.close();
    acquisitions=openAcquisitionLedger(db);
    const turns=openAcquisitionRequestQueue(db);
    try{
      const [retry]=turns.listMetadataRetries({nowMs:301});
      if(partial!=='unrelated')assert.equal(retry.nextDueMs,0);
      const turn=turns.claimNext({nowMs:301});
      if(partial==='unrelated'){assert.equal(turn.state,'pass_complete');return}
      assert.equal(turn.state,'claimed');
      assert.equal(turn.candidateOffset,undefined);
      turns.recordResult({requestId,pass:turn.pass,state:'held',reason:'torrent_changed',checkedMs:302});
      assert.equal(turns.claimNext({nowMs:303,priorityRequestId:requestId}).state,'pass_complete');
    }finally{turns.close()}
    const now=()=>86_400_301;
    const submitted=[],searched=[];
    const check=createAcquisitionRequestProcessor({
      readRequest:id=>requests.getRequest(id),now,
      discoveryScope:(...args)=>acquisitions.discoveryScope(...args),
      readPublicCoverage:async()=>({availableEpisodeIds:[],targetCount:2,verifiedTargets:0}),
      discoverCandidates:async x=>{searched.push(x.searchTargetEpisodeId);return {state:'candidates',requestId,anidbId:42,items:[{...candidate,evidence:'unverified',guid:'other',title:'[Group] Example S01E01 1080p',size:1000}]};},
      previewCandidate:async()=>({state:'preflight',requestId,anidbId:42,torrentHash:'b'.repeat(40),episodeIds:[1001],
        files:[{name:'01.mkv',size:1000,episodeIds:[1001]}]}),
      loadDetail:async()=>({state:'details',complete:true,total:2,anidbId:42,title:'Example',kind:'series',restricted:false,
        episodes:[1,2].map(number=>({number,id:1000+number,type:'Episode'}))}),
      submitCandidate:async x=>{submitted.push(x.episodeIds);return {state:'stopped_observed',attemptId:2};}});
    const decision=await check({requestId});
    assert.deepEqual(searched,[1001],JSON.stringify(decision));
    assert.deepEqual(submitted,[[1001]],JSON.stringify(decision));
    assert.equal(acquisitions.discoveryScope(requestId,[1002],now()).allCompleted,true);
    return;
  }
  const awaiting=progress.read(requestId,{availableEpisodeIds:[]});
  assert.equal(awaiting.state,'identifying');
  const receipt=requestPresentation(awaiting,'series');
  assert.equal(receipt.stage,'Awaiting library confirmation');
  assert.match(receipt.detail,/availability in Plex is unconfirmed/);
  const decisions=openCandidateCheckCache(db);
  try {
    decisions.recordDecision({requestId,stage:'submit',candidate,outcome:'stopped_observed',
      details:[1,attemptId,null,null,1002]});
    assert.equal(progress.read(requestId,{availableEpisodeIds:[]}).comparison,undefined);
    decisions.recordDecision({requestId,stage:'submit',candidate,outcome:'stopped_observed',
      details:[1,attemptId,null,null,1002,0,1,1080,5,37,2,0]});
    assert.equal(progress.read(requestId,{availableEpisodeIds:[]}).comparison,
      'Auto chose 1 episode, 1080p, BD, 37 reported seeders, registration unknown.');
    decisions.recordDecision({requestId,stage:'submit',candidate,outcome:'stopped_observed',
      details:[1,attemptId,null,null,1002,12,1,1080,5,92,2,0,1,1080,5,14,2,0]});
    const {comparison}=progress.read(requestId,{availableEpisodeIds:[]});
    assert.match(comparison,/92 reported seeders.*registration unknown.*14 reported seeders.*based on reported seeders/);
    assert.ok(!comparison.includes(candidate.guid));
    decisions.recordDecision({requestId,stage:'submit',candidate,outcome:'stopped_observed',
      details:[1,attemptId+1,null,null,1002,0,1,1080,5,900,2,0]});
    assert.equal(progress.read(requestId,{availableEpisodeIds:[]}).comparison,comparison);
  } finally { decisions.close(); }
  assert.equal(acquisitions.beginDispatch({attemptId,delivery,nowMs:400}).sendNow,false);
  // Advance past both stall thresholds while the same completed transfer
  // waits through identification, relocation and presentation.
  let forbiddenCalls=0;
  const forbidden=async()=>{forbiddenCalls++;throw Error('unexpected acquisition');};
  for(const hours of [1,6,6,7,24,24,25,26]){
    acquisitions.close();
    acquisitions=openAcquisitionLedger(db);
    const nowMs=300+hours*3_600_000, phase=hours===26?'ready':'pending';
    const scope=acquisitions.discoveryScope(requestId,[1002],nowMs);
    assert.deepEqual(scope.owned,[1002]);
    assert.equal(scope.allCompleted,true);
    assert.ok(!scope.recovery);
    const availableEpisodeIds=phase==='ready'?[1002]:[];
    const check=createAcquisitionRequestProcessor({readRequest:id=>requests.getRequest(id),now:()=>nowMs,
      readPublicCoverage:async()=>({availableEpisodeIds,targetCount:1,verifiedTargets:availableEpisodeIds.length}),
      discoveryScope:(...args)=>acquisitions.discoveryScope(...args),
      discoverCandidates:forbidden,previewCandidate:forbidden,submitCandidate:forbidden,loadDetail:forbidden});
    const decision=await check({requestId});
    assert.equal(decision.reason,phase==='ready'?'request_fully_available':'awaiting_availability_evidence',phase+' '+JSON.stringify(decision));
    assert.equal(acquisitions.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs}).sendNow,false);
    assert.equal(acquisitions.beginDispatch({attemptId,delivery,nowMs}).sendNow,false);
  }
  assert.equal(forbiddenCalls,0);
});

import {checkImportDestination} from '../src/acquisition/import-destination.mjs';
import {writeFileSync} from 'node:fs';
import {readNativeCompletion} from '../src/acquisition/read-native-completion.mjs';

test('Import collision gate covers historical jobs, partials, excluded folders and changed preferences',async t=>{
  const hostPath=mkdtempSync(join(tmpdir(),'import-check-'));
  t.after(()=>rmSync(hostPath,{recursive:true,force:true}));
  const expected={hash,...deliveryPaths(hash,{saveRoot})};
  const files=[{name:'Film.mkv'},{name:'Extra/unused.mkv'}];
  const prefs={incomplete_files_ext:true,temp_path_enabled:false};
  const rows=Array.from({length:50},(_,i)=>({save_path:'/Shoko',hash:i.toString(16).padStart(40,'0')}));
  let conflict=false;
  const check=()=>checkImportDestination({expected,hostPath,files,timeoutMs:4000,base:'http://test.invalid/',
    fetchImpl:async(url,init)=>{
      assert.equal(init.method,'GET');
      if(url.pathname.endsWith('preferences')) return Response.json(prefs);
      if(url.pathname.endsWith('info'))return Response.json(rows);
      return Response.json([{name:conflict?'EXTRA/prior.mkv':'Earlier.mkv'}]);
    }});
  assert.equal(await check(),null);
  prefs.incomplete_files_ext=false;
  assert.equal((await check()).reason,'incomplete_files_unprotected');
  prefs.incomplete_files_ext=true;
  conflict=true;
  assert.equal((await check()).reason,'destination_in_use');
  conflict=false;
  for(const name of ['film.MKV','Film.mkv.!qB','.'+hash+'.parts','Extra']){
    writeFileSync(join(hostPath,name),'occupied');
    assert.equal((await check()).reason,'destination_in_use');
    rmSync(join(hostPath,name));
  }
});

test('interrupted pack after a move stays held, without Stop, Start or recheck',async()=>{
  const expected={hash,category:'negev',...deliveryPaths(hash,{saveRoot})};
  const paths={save_path:'/Shoko',download_path:''};
  let calls=0;
  const result=await readNativeCompletion({expected,baseUrl:'http://test.invalid/',sessionId:'test123',
    fetchImpl:async(url,init)=>{
      assert.equal(init.method,'GET');
      calls++;
      return Response.json(({info:[{...paths,hash,category:'negev',auto_tmm:false,force_start:false,
        state:'missingFiles',progress:0,completion_on:-1}],properties:paths,
        files:[{index:0,name:'01.mkv',size:1,priority:1,progress:0}]})[url.pathname.split('/').pop()]);
    }});
  assert.deepEqual(result,{state:'held',reason:'transfer_interrupted'});
  assert.equal(calls,4);
});

import {fixture,release} from './helpers/season-workflow.mjs';

test('Auto selects a pack and starts only the missing episode, then observes with GET only',async t=>{
  const trace=[];
  const f=await fixture(t,{native:true,registered:true,completed:true,requested:[1],owned:[2],
    items:[release('pack','[G] Example Complete Batch 1080p',[1,2])],
    onQbitFetch:(url,options)=>trace.push([url.pathname.split('/').pop(),options.method])});
  const added=await f.run();
  assert.equal(added.state,'stopped_observed',JSON.stringify(added));
  assert.equal(f.acquisitions.nativeDelivery(added.attemptId).savePath,'/Shoko');
  const started=await f.runStart(added.attemptId);
  assert.equal(started.state,'start_unknown',JSON.stringify(started));
  assert.deepEqual(f.startPriorities[0].map(r=>r.priority),[1,0]);
  f.finishDownload();
  const mark=trace.length;
  const result=await f.runCompletion(added.attemptId);
  assert.equal(result.state,'download_complete',JSON.stringify(result));
  assert.equal(trace.length-mark,4);
  assert(trace.slice(mark).every(([op,method])=>['info','properties'].includes(op)&&method==='GET'));
  assert.deepEqual(f.added,['pack']);
  assert.deepEqual(f.started,['pack']);
});

import {readFileSync} from 'node:fs';
test('completion path cannot read a payload or dispatch an import operation',()=>{
  for (const module of ['observe-native-transfer','read-native-completion','qbittorrent-observation']) {
    const source=readFileSync(new URL('../src/acquisition/'+module+'.mjs',import.meta.url),'utf8');
    assert.doesNotMatch(source,/node:(?:fs|crypto|child_process)|ffprobe|ed2k|\/Rescan|\bPOST\b|renameSync|createReadStream/i);
  }
});

test('authentication can renew once without issuing a downloader command',async()=>{
  let attempts=0, renewals=0;
  const result=await readNativeCompletion({expected:{hash,category:'negev',...deliveryPaths(hash,{saveRoot})},
    baseUrl:'http://test.invalid/',sessionId:'firstSID',
    fetchImpl:assert.fail,renewQbittorrent:async()=>{renewals++;return {state:'authenticated',sessionId:'secondSID',fetchImpl:assert.fail};},
    observe:async ({sessionId,requireStopped})=>{
      attempts++;
      assert.equal(requireStopped,true);
      return sessionId==='firstSID'?{state:'held',reason:'provider_http_403'}:{state:'complete'};
    }});
  assert.equal(result.state,'complete');
  assert.deepEqual([attempts,renewals],[2,1]);
});

test('retained common roots narrow collision reads without dropping ambiguous jobs', async t=>{
 const hostPath=mkdtempSync(join(tmpdir(),'negev-root-'));
 t.after(()=>rmSync(hostPath,{recursive:true}));
 const expected={hash,...deliveryPaths(hash,{saveRoot})};
 const rows=Array.from({length:180},(_,i)=>({save_path:'/Shoko',hash:i.toString(16).padStart(40,'0'),
   state:'missingFiles',content_path:'/Shoko/Old'+i+'.mkv'}));
 let calls=0;
 const check=()=>checkImportDestination({expected,hostPath,files:[{name:'Film.mkv'}],timeoutMs:4000,base:'http://test.invalid/',
   fetchImpl:async url=>{
     calls++;
     if(url.pathname.endsWith('preferences'))return Response.json({incomplete_files_ext:true,temp_path_enabled:false});
     if(url.pathname.endsWith('info'))return Response.json(rows);
     return Response.json([{name:'Film.mkv'}]);
   }});
 assert.equal(await check(),null);
 assert.equal(calls,2);
 rows.at(-1).content_path='/Shoko/FILM.mkv.!qB';
 assert.equal((await check()).reason,'destination_in_use');
 rows.at(-1).content_path='/Shoko';
 calls=0;
 assert.equal((await check()).reason,'destination_in_use');
 assert.equal(calls,3);
});

test('physical proof uses a readable handle and stable metadata without payload reads',()=>{
 const source=readFileSync(new URL('../src/availability/physical-plex-part.mjs',import.meta.url),'utf8');
 assert.match(source,/open\(plexPath, 'r'\)/);
 assert.match(source,/handle\.stat/);
 assert.doesNotMatch(source,/\.read\(|readFile|createReadStream/);
});

test('flat packs check the last registration with bounded concurrency',async t=>{
 const hostPath=mkdtempSync(join(tmpdir(),'flat-root-'));
 t.after(()=>rmSync(hostPath,{recursive:true}));
 const rows=Array.from({length:129},(_,i)=>({save_path:'/Shoko',download_path:'',
   content_path:'/Shoko',hash:i.toString(16).padStart(40,'0')}));
 let conflict=false,active=0,peak=0;
 const check=()=>checkImportDestination({expected:{hash,savePath:'/Shoko'},hostPath,files:[{name:'Film.mkv'}],
   timeoutMs:4000,base:'http://test.invalid/',fetchImpl:async url=>{
     if(url.pathname.endsWith('preferences'))return Response.json({incomplete_files_ext:true,temp_path_enabled:false});
     if(url.pathname.endsWith('info'))return Response.json(rows);
     peak=Math.max(peak,++active);
     await Promise.resolve();
     active--;
     const last=url.searchParams.get('hash')===rows.at(-1).hash;
     return Response.json([{name:conflict&&last?'Film.mkv':'Old.mkv'},{name:'Old2.mkv'}]);
   }});
 assert.equal(await check(),null);
 assert.equal(peak,3);
 conflict=true;
 assert.equal((await check()).reason,'destination_in_use');
});
