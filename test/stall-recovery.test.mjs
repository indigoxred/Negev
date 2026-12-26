import test from'node:test';import assert from'node:assert/strict';
import{mkdtemp,rm}from'node:fs/promises';import{tmpdir}from'node:os';import path from'node:path';
import{openRequestLedger}from'../src/requests/request-ledger.mjs';
import{openAcquisitionLedger}from'../src/acquisition/acquisition-ledger.mjs';
import{openPureMoveLedger}from'./helpers/historical-pure-move-ledger.mjs';
import{openHandoffLedger}from'./helpers/historical-handoff-ledger.mjs';
import{openCompletionQueue,createCompletionWorker}from'../src/acquisition/completion-queue.mjs';
import{createAcquisitionStageProcessors}from'../src/acquisition/acquisition-stage-processors.mjs';
import{openRequestProgress}from'../src/requests/request-progress.mjs';
import{requestPresentation}from'../src/web/public/request-progress-text.mjs';

async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'negev-pure-transfer-')),dbPath=path.join(root,'db.sqlite');
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath),pureMoves=openPureMoveLedger(dbPath);
 let queue=openCompletionQueue(dbPath,{native:true}),clock=1000;
 const requestId=requests.submit({requesterId:1,requestKey:'desired',nowMs:100,intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[99]}}).requestId;
 const hash='a'.repeat(40),savePath='/Shoko',candidate={guid:'r',indexerId:1};
 const attemptId=acquisitions.reserve({requestId,candidate,episodeIds:[99],preparedHash:hash,nowMs:101}).attemptId;
 acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:102});acquisitions.recordFilePlan({attemptId,hash,plannedFiles:[{name:'01.mkv',size:1000,episodeIds:[99]}],nowMs:103});acquisitions.recordTorrentSelection({attemptId,hash,files:[{name:'01.mkv',size:1000}],excludedFileNames:[],nowMs:103});acquisitions.beginDispatch({attemptId,delivery:{hash,savePath,downloadPath:''},nowMs:104});acquisitions.recordTorrent({attemptId,hash,nowMs:105});acquisitions.beginStart({attemptId,hash,manifestDigest:'b'.repeat(64),nowMs:106});
 let peer={},bytes=0,health='connected';let state='downloading',fraction=.375,mode='ok',category='negev',pathOverride=null,posts=0;
 const fetchImpl=async(url,init)=>{
  const u=new URL(url);assert.equal(u.origin,'http://qbit.internal:8080');assert.equal(init.method,'GET','incomplete downloads must never be stopped or moved');
  if(u.pathname.endsWith('/transfer/info'))return Response.json({connection_status:health});
  assert.equal(u.searchParams.get(u.pathname.endsWith('/info')?'hashes':'hash'),hash);
  if(mode==='403'||mode==='renew'&&init.headers.Cookie==='SID=syntheticSID')return Response.json({}, {status:403});
  assert.equal(init.headers.Cookie,mode==='renew'?'SID=renewedSID':'SID=syntheticSID');
  if(u.pathname.endsWith('/info'))return Response.json([{hash,category,save_path:pathOverride??savePath,state,progress:fraction,amount_left:Math.ceil(1000*(1-fraction)),auto_tmm:false,force_start:false,eta:120,dlspeed:0,downloaded:bytes,completed:bytes,num_seeds:0,num_leechs:0,...peer}]);
  if(u.pathname.endsWith('/properties'))return Response.json({save_path:pathOverride??savePath,download_path:''});
  if(u.pathname.endsWith('/files'))return Response.json([{index:0,name:'01.mkv',size:1000,progress:fraction,priority:1,is_seed:false}]);throw Error('Unexpected qbit endpoint');
 };
 const unused=async()=>{throw Error('No acquisition search, video read, or Shoko lookup expected');};
 const stages=createAcquisitionStageProcessors({requests,acquisitions,handoffs,pureMoves,pureMode:true,
  discoverCandidates:unused,previewCandidate:unused,loadDetail:unused,releaseQueries:unused,readEvidence:unused,readPublicCoverage:unused,
  publicSections:{episode:[1],movie:[2]},prowlarr:{baseUrl:'http://prowlarr',apiKey:'synthetic',indexerIds:[1]},shoko:{baseUrl:'http://shoko',apiKey:'synthetic',providerId:'AniDB'},
  stagingHostPath:'/handoff/staging',qbitStagingRoot:{importPath:'/Shoko'},holdingRoot:'/handoff/holding',importRoot:'/handoff/source',realpathImpl:unused,providerFetchImpl:unused,now:()=>clock,
  verifyStagingRoot:async()=>({state:'verified_staging_root'}),verifyShokoSource:async()=>({state:'verified_shoko_source'}),ensureImportRoot:async()=>({state:'import_child_ready'}),verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'})});
 const progress=openRequestProgress(dbPath,{native:true,now:()=>clock});let renewals=0;
 const tick=async(renew=false)=>{const worker=createCompletionWorker({queue,now:()=>clock,processAttempt:input=>stages.processCompletion({...input,qbittorrent:{baseUrl:'http://qbit.internal:8080',sessionId:'syntheticSID'},fetchImpl,
  ...(renew?{renewQbittorrent:async()=>{renewals++;return{state:'authenticated',sessionId:'renewedSID',fetchImpl};}}:{})})});let result=await worker.runOnce();if(result.state==='pass_complete')result=await worker.runOnce();return result;};
 t.after(async()=>{progress.close();queue.close();pureMoves.close();handoffs.close();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true});});
 return{root,dbPath,fetchImpl,acquisitions,requestId,attemptId,tick,progress,requests,queue:()=>queue,pureMoves,renewals:()=>renewals,advance:(n=1)=>clock+=n*60000,restart:()=>{queue.close();queue=openCompletionQueue(dbPath,{native:true});},set:(next)=>{peer=next.peer??peer;bytes=next.bytes??bytes;health=next.health??health;state=next.state??state;fraction=next.fraction??fraction;mode=next.mode??mode;category=next.category??category;pathOverride=next.path??pathOverride;},clock:()=>clock};
}



test('positive bytes despite rounded zero, outages and paused states reset prolonged observation',async t=>{
 const x=await fixture(t);
 const read=()=>x.acquisitions.discoveryScope(x.requestId,[99],x.clock());
 x.set({state:'stalledDL',fraction:0});
 for(const change of [{bytes:160000},{state:'checkingDL'},{state:'queuedDL'},{state:'stoppedDL'},{health:'disconnected'},{fraction:.9557}]){
   for(let i=0;i<48;i++){await x.tick();x.advance(2)}
   x.set(change);await x.tick();
   assert.equal(read().recovery,null);
   x.set({bytes:0,state:'stalledDL',health:'connected',fraction:0});x.advance();
 }
 x.restart();
 for(let i=0;i<=48;i++){await x.tick();x.advance(2)}
 await x.tick();
 assert.equal(read().recovery.attemptId,x.attemptId);
});

import {verifyParked,checkParkedChain} from '../src/acquisition/stall-observation.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
async function prolonged(t){
 const x=await fixture(t);
 x.set({state:'stalledDL',fraction:0});
 for(let i=0;i<48;i++){await x.tick();x.advance(2)}
 await x.tick();
 const a=x.acquisitions, row=a.discoveryScope(x.requestId,[99],x.clock()).recovery;
 let posts=0;
 const client={baseUrl:'http://qbit.internal:8080',sessionId:'syntheticSID',saveRoot:{importPath:'/Shoko'},
   fetchImpl:async(url,init)=>{
     if(init.method==='GET')return x.fetchImpl(url,init);
     assert.equal(url.pathname,'/api/v2/torrents/stop');assert.equal(init.body.get('hashes'),row.hash);
     posts++;x.set({state:'stoppedDL'});throw Error('reply lost');
   }};
 const alt={hash:'e'.repeat(40),plannedFiles:[{name:'new.mkv',size:2000,episodeIds:[99]}],
   candidate:{indexerId:1,guid:'new'},checkedMs:x.clock(),availableEpisodeIds:[],activeEpisodeIds:[]};
 return {...x,row,a,client,alt,posts:()=>posts};
}
test('exact prolonged stall, lost stop response, restart, atomic new claim and resumed predecessor veto',async t=>{
 const x=await prolonged(t),{a,row,client}=x;
 assert.equal(await verifyParked(row,client,a,true,x.clock,x.alt),true);
 assert.equal(x.posts(),1);
 const fresh=openAcquisitionLedger(x.dbPath);
 try{
   const receipt=fresh.discoveryScope(x.requestId,[99],x.clock()).recovery;
   assert.equal(receipt.state,'stopping');
   assert.equal(await verifyParked(receipt,client,fresh,true,x.clock,x.alt),true);
   assert.equal(x.posts(),1);
   const hash='e'.repeat(40),args={requestId:x.requestId,candidate:{indexerId:1,guid:'new'},
     episodeIds:[99],parked:receipt,nowMs:x.clock(),plannedFiles:[{name:'new.mkv',size:2000,episodeIds:[99]}],
     preparedHash:hash,claimPreparedTorrent:true,absentTorrentHash:hash,absentTorrentObservedMs:x.clock(),missingEvidenceObservedMs:x.clock()};
   for (const change of [{availableEpisodeIds:[99]},{preparedHash:row.hash},{missingEvidenceObservedMs:1},
      {parked:{...receipt,signature:'z'}}]){
      assert.equal(fresh.reserve({...args,...change}).state,'held');
      assert.equal(a.getAttempt(row.attemptId).status,'torrent_observed');
   }
   const result=fresh.reserve(args);assert.equal(result.state,'reserved',JSON.stringify(result));
   assert.equal(a.getAttempt(row.attemptId).status,'retired_stalled');
   assert.equal(a.parkedPredecessors(result.attemptId)[0].hash,row.hash);
   assert.equal(await checkParkedChain(a,result.attemptId,client),null);
   x.set({state:'downloading',bytes:1});
   assert.equal((await checkParkedChain(a,result.attemptId,client)).reason,'stall_predecessor_changed');
   assert.equal(x.posts(),1);
 }finally{fresh.close()}
});
test('intervening bytes or completion processing veto the stop',async t=>{
 const x=await prolonged(t);
 x.set({bytes:1});assert.equal(await verifyParked(x.row,x.client,x.a,true,x.clock,x.alt),false);
 x.set({bytes:0});x.advance();let c=x.queue().claimNext({nowMs:x.clock()});
 if(!c.attemptId)c=x.queue().claimNext({nowMs:x.clock()});
 assert.equal(c.attemptId,x.attemptId);
 assert.equal(await verifyParked(x.row,x.client,x.a,true,x.clock,x.alt),false);assert.equal(x.posts(),0);
});
test('active work skips discovery, eligible stall searches before offering Manual and preserves ownership',async t=>{
 const x=await fixture(t),a=x.acquisitions;
 let queries=0;
 const process=createAcquisitionRequestProcessor({
    readRequest:id=>x.requests.getRequest(id),now:x.clock,
    discoveryScope:a.discoveryScope,offerStallChoice:a.offerStallChoice,
    discoverCandidates:async()=>{queries++;return {state:'candidates',requestId:x.requestId,anidbId:42,items:[]}},
    previewCandidate:async()=>assert.fail(),loadDetail:async()=>assert.fail(),submitCandidate:async()=>assert.fail()});
 for(let pass=1;pass<=10;pass++)assert.equal((await process({requestId:x.requestId,pass})).reason,'transfer_in_progress');
 assert.equal(queries,0);
 x.set({state:'stalledDL',fraction:0});
 for(let i=0;i<48;i++){await x.tick();x.advance(2)}
 await x.tick();
 assert.equal((await process({requestId:x.requestId})).reason,'stalled_alternatives_exhausted');
 assert.equal(queries,1);assert.equal(a.discoveryScope(x.requestId,[99],x.clock()).recovery.state,'manual');
 assert.equal(a.getAttempt(x.attemptId).status,'torrent_observed');
});

import {submitMissingCandidate} from '../src/acquisition/submit-missing-candidate.mjs';
import {processRecordedStart} from '../src/acquisition/process-recorded-start.mjs';
import {createHash} from 'node:crypto';
test('real evidence gates, stopped add, restart, predecessor resumes, then one guarded start',async t=>{
 const x=await prolonged(t);
 const info=Buffer.from('d6:lengthi1000e4:name6:01.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
 const bytes=Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]);
 const hash=createHash('sha1').update(info).digest('hex'),savePath='/Shoko';
 const candidate={indexerId:3,guid:'release-1',title:'Example 01',size:1000,seeders:4};
 const proxy='http://prowlarr.internal:9696/3/download?apikey=syntheticKey&link=abc123&file=Example';
 const detail={state:'details',anidbId:42,kind:'series',title:'Example',restricted:false,
   complete:true,total:1,page:1,nextPage:null,episodes:[{id:99,type:'Episode',number:1}]};
 let adds=0,starts=0,available=false;
 const verifyStagingRoot=async()=>({state:'verified_staging_root'});
 const readEvidence=async scope=>({...scope,observedAtMs:x.clock(),
   shoko:{state:'ok',complete:true,files:[]},plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]},
   importFence:{...scope,state:'settled',beforeObservedAtMs:x.clock(),afterObservedAtMs:x.clock()}});
 const readPublicCoverage=async()=>({targetCount:1,verifiedTargets:Number(available),availableEpisodeIds:available?[99]:[]});
 const fetchImpl=async(url,init)=>{
   const u=new URL(url),endpoint=u.pathname;
   if(endpoint.endsWith('/preferences'))return Response.json({incomplete_files_ext:true,temp_path_enabled:false});
   if(u.search.includes(x.row.hash)||endpoint.endsWith('/stop')||endpoint.endsWith('/transfer/info'))return x.client.fetchImpl(url,init);
   if(endpoint.endsWith('/version'))return new Response('v5.3.0');
   if(endpoint.endsWith('/add')){adds++;return new Response('Ok.')}
   if(endpoint.endsWith('/start')){assert.equal(init.body.get('hashes'),hash);starts++;return new Response('')}
   if(endpoint.endsWith('/info'))return Response.json(adds?[{hash,category:'negev',save_path:savePath,download_path:'',seeding_time_limit:0,state:'stoppedDL',
     progress:0,downloaded:0,amount_left:1000,auto_tmm:false,force_start:false}]:[]);
   if(endpoint.endsWith('/files'))return Response.json([{index:0,name:'01.mkv',size:1000,priority:1,progress:0,is_seed:false}]);
   if(endpoint.endsWith('/properties'))return Response.json({save_path:savePath,download_path:''});
   if(endpoint.endsWith('/export'))return new Response(bytes);
   throw Error(endpoint);
 };
 const qbittorrent={...x.client,hostPath:x.root,fetchImpl,verifyStagingRoot};
 const common={now:x.clock,readEvidence,readPublicCoverage,publicLibraryIds:[102],qbittorrent,
   authorizeRequest:async()=>({state:'authorized',restricted:false})};
 const run=()=>submitMissingCandidate({...common,request:x.requests.getRequest(x.requestId),
   ledger:x.a,detail,candidate,episodeIds:[99],plannedFiles:[{name:'01.mkv',size:1000,episodeIds:[99]}],
   expectedHash:hash,recovery:x.row,prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',
   indexerIds:[3],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
    Response.json([{...candidate,protocol:'torrent',downloadUrl:proxy}]):new Response(bytes,{headers:{'content-type':'application/x-bittorrent'}})}});
 available=true;
 assert.equal((await run()).state,'held');assert.equal(x.posts(),0);
 available=false;
 const result=await run();
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.equal(adds,1);assert.equal(x.posts(),1);
 const acquisitions=openAcquisitionLedger(x.dbPath);
 try{
   const start=()=>processRecordedStart({...common,acquisitions,requests:x.requests,attemptId:result.attemptId,
     verifyStagingRoot,stagingHostPath:qbittorrent.hostPath,qbitStagingRoot:qbittorrent.saveRoot,fetchImpl});
   x.set({state:'downloading'});
   assert.equal((await start()).reason,'stall_predecessor_changed');assert.equal(starts,0);
   x.set({state:'stoppedDL'});
   const sent=await start();
   assert.equal(starts,1,JSON.stringify(sent));await start();assert.equal(starts,1);
   // A different alias, worker restart or search pass cannot buy another stop.
   const {DatabaseSync}=await import('node:sqlite');
   const {recordEmpty}=await import('../src/acquisition/stall-ledger.mjs');
   const db=new DatabaseSync(x.dbPath);
   try{
     for(let i=0;i<=60;i++){
       x.advance();
       recordEmpty(db,result.attemptId,x.clock(),{state:'stalledDL',signature:'b'.repeat(64)});
     }
     db.prepare("INSERT OR REPLACE INTO native_completion_checks(attempt_id,pass,state,reason,checked_ms,next_due_ms,progress_bp,transfer_state) VALUES(?,1,'held','incomplete',?,?,0,'stalled')")
       .run(result.attemptId,x.clock(),x.clock()+60000);
   }finally{db.close();}
   const reopened=openAcquisitionLedger(x.dbPath);
   try{
     const second=reopened.discoveryScope(x.requestId,[99],x.clock()).recovery;
     assert.equal(second?.automaticSpent,true);
     assert.equal(reopened.beginStallStop({...second,automaticSpent:false},x.clock(),{...x.alt,checkedMs:x.clock()}),false);
     const process=createAcquisitionRequestProcessor({readRequest:id=>x.requests.getRequest(id),now:x.clock,
       discoveryScope:reopened.discoveryScope,offerStallChoice:reopened.offerStallChoice,
       discoverCandidates:async()=>assert.fail(),previewCandidate:async()=>assert.fail(),
       loadDetail:async()=>assert.fail(),submitCandidate:async()=>assert.fail()});
     assert.equal((await process({requestId:x.requestId})).reason,'stalled_alternatives_exhausted');
     assert.equal(reopened.discoveryScope(x.requestId,[99],x.clock()).recovery.state,'manual');
     assert.equal(x.posts(),1);
   }finally{reopened.close();}

 }finally{acquisitions.close()}
});

test('v5 selective transfer reports piece-rounded size and only index zero reports torrent seed state',async()=>{
 const {emptyTransfer}=await import('../src/acquisition/stall-observation.mjs');
 const info={hash:'1'.repeat(40),state:'stalledDL',progress:0,completed:0,downloaded:0,dlspeed:0,
  num_seeds:0,num_leechs:0,amount_left:808452096,size:808452096,total_size:808675313,piece_size:1048576,
  pieces_num:772,pieces_have:0,connections_count:0,downloaded_session:0,total_wasted:0};
 const files=[477484856,330897642,292815].map((size,index)=>({name:index===2?'cover.png':'file'+index+'.mkv',index,size,
   priority:index===2?0:1,progress:0,piece_range:[[0,455],[455,770],[770,771]][index],...(!index?{is_seed:false}:{})}));
 const selection={torrentHash:info.hash,files:[files[2],files[0],files[1]].map(({name,size})=>({name,size})),excludedFileNames:[]};
 const read=(a={},b={},list=files)=>emptyTransfer({...info,...a},{...info,...b},list,selection);
 assert.equal(read()?.state,'stalledDL');
 const {observeTorrentCompletion}=await import('../src/acquisition/qbittorrent-observation.mjs');
 const expected={hash:info.hash,category:'negev',savePath:'/Downloads/negev/'+info.hash};
 for(const drift of [false,true]){
   let reads=0,samples=0;
   const result=await observeTorrentCompletion({baseUrl:'http://qbit.internal',sessionId:'syntheticSID',
     expected,stallSelection:selection,onEmpty:()=>samples++,onTransfer:()=>{},
     fetchImpl:async url=>{
       const path=new URL(url).pathname;
       if(path.endsWith('/transfer/info'))return Response.json({connection_status:'connected'});
       if(path.endsWith('/info'))return Response.json([{...info,save_path:expected.savePath,category:'negev',auto_tmm:false,force_start:false}]);
       if(path.endsWith('/properties'))return Response.json({save_path:expected.savePath,download_path:''});
       assert.ok(path.endsWith('/files'));
       return Response.json(++reads===1 && drift ? [{...files[0],piece_range:[0,450]},...files.slice(1)] : files);
     }});
   assert.equal(result.reason,'incomplete');
   assert.equal(samples,drift?0:1);
 }
 for(const patch of [{downloaded:160000},{pieces_have:1},{completed:1},{num_seeds:1},{connections_count:1},
   {total_wasted:1},{downloaded_session:1},{amount_left:808452095},{size:808452095},{piece_size:0},{total_size:808675312},{pieces_num:771}]){
   assert.equal(read(patch),null);assert.equal(read({},patch),null);
 }
 for(const [i,patch] of [[0,{is_seed:undefined}],[1,{is_seed:true}],[2,{priority:1}],[1,{piece_range:[456,770]}],
    [2,{piece_range:[770,772]}],[2,{progress:0.000001}]]){
   assert.equal(read({},{},files.map(f=>f.index===i?{...f,...patch}:f)),null);
 }
 const alternate=files.map(f=>({...f,name:'file'+f.index+'.mkv',priority:f.index===1?0:1}));
 const gapped={...selection,files:alternate,excludedFileNames:['file1.mkv']};
 const size=456*1048576+info.total_size-770*1048576;
 const both={...info,size,amount_left:size};
 assert.equal(emptyTransfer(both,both,alternate,gapped)?.state,'stalledDL');
});

const idle={num_leechs:1,connections_count:1,availability:0,num_complete:5,downloaded_session:0,total_wasted:0,pieces_have:0};
test('intermittent empty leechers preserve elapsed observation but never permit intervention while connected', async t=>{
 const x=await fixture(t);
 const read=()=>x.acquisitions.discoveryScope(x.requestId,[99],x.clock()).recovery;
 x.set({state:'stalledDL',fraction:0});
 for(let i=0;i<=48;i++){
   x.set({peer:i%2?{}:idle});
   await x.tick();
   if(i%2===0||i<15)assert.equal(read(),null);
   if(i===24)x.restart();
   x.advance(2);
 }
 x.set({peer:{}});
 await x.tick();
 assert.equal(read()?.attemptId,x.attemptId);
 x.set({peer:idle});x.advance();await x.tick();
 assert.equal(read(),null);
});
test('a peer between discovery and park blocks even a previously eligible stop',async t=>{
 const x=await prolonged(t);
 x.set({peer:idle});
 assert.equal(await verifyParked(x.row,x.client,x.a,true,x.clock,x.alt),false);
 assert.equal(x.posts(),0);
});
test('supplying, inconsistent and uncertain peer samples cannot bridge an empty window',async t=>{
 const {emptyTransfer}=await import('../src/acquisition/stall-observation.mjs');
 const hash="b".repeat(40);
 const info={...idle,state:'stalledDL',hash,progress:0,amount_left:1000,downloaded:0,completed:0,num_seeds:0,dlspeed:0};
 const files=[{index:0,name:'01.mkv',size:1000,priority:1,progress:0,is_seed:false}];
 const observe=(a,b)=>emptyTransfer({...info,...a},{...info,...b},files,{torrentHash:hash,files,excludedFileNames:[]});
 const parked={state:'stoppedDL',num_leechs:0,connections_count:0,availability:-1};
 assert.equal(observe(parked,parked)?.state,'stoppedDL');
 assert.equal(observe({},{})?.observeOnly,true);
 for(const change of [{availability:.01},{availability:-1},{availability:undefined},{num_seeds:1},{num_leechs:0,connections_count:0,availability:1},{connections_count:2},{pieces_have:1},{downloaded_session:1},{total_wasted:1},{dlspeed:1},{downloaded:1},{state:'stoppedDL'}]){
   assert.equal(observe(change,change),null);
   assert.equal(observe({},change),null);
 }
 assert.equal(observe({},{num_leechs:2,connections_count:2}).observeOnly,true);
});
test('a pending Manual choice waits through an idle leecher and expires only on changed evidence',async t=>{
 const x=await prolonged(t), {row,a}=x;
 assert.equal(a.offerStallChoice(row,x.clock()),true);
 const chosen=()=>a.stallChoiceCurrent(row.attemptId,row.first_ms);
 assert.equal(chosen(),true);
 x.set({peer:idle});x.advance();await x.tick();x.restart();
 assert.equal(a.discoveryScope(x.requestId,[99],x.clock()).recovery,null);
 assert.equal(chosen(),true);
 x.set({peer:{}});x.advance();await x.tick();
 assert.equal(a.discoveryScope(x.requestId,[99],x.clock()).recovery?.state,'manual');
 x.set({peer:idle});x.advance();await x.tick();
 x.set({bytes:1});x.advance();await x.tick();
 assert.equal(chosen(),false);
});

test('23h59 Initial D shape survives a peer count change without conferring stop authority',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {installStalls,recordEmpty}=await import('../src/acquisition/stall-ledger.mjs');
 const {emptyTransfer}=await import('../src/acquisition/stall-observation.mjs');
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE acquisition_attempts(id INTEGER PRIMARY KEY,request_id INTEGER);INSERT INTO acquisition_attempts VALUES(592,373);CREATE TABLE acquisition_target_claims(attempt_id,episode_id,active);INSERT INTO acquisition_target_claims VALUES(592,6988,1),(592,6989,1)');
 installStalls(db);
 const hash='d'.repeat(40),files=[477484856,330897642,292815].map((size,index)=>({size,index,name:index===2?'cover.png':index+'.mkv',is_seed:false,priority:index===2?0:1,progress:0}));
 const info={...idle,state:'stalledDL',hash,category:'negev',save_path:'/isolated',progress:0,amount_left:808382498,downloaded:0,completed:0,num_seeds:0,dlspeed:0};
 const sample=(x,y)=>emptyTransfer({...info,...x},{...info,...y},files,{torrentHash:hash,files,excludedFileNames:[]});
 const quiet={num_leechs:0,connections_count:0},change={num_leechs:2,connections_count:2};
 const normal=sample(quiet,quiet);
 for(let i=0;i<1440;i++)recordEmpty(db,592,i*60000,normal);
 recordEmpty(db,592,1439*60000+1000,sample({},change));
 assert.equal(db.prepare('SELECT count(*) n FROM stall_recovery').get().n,0);
 recordEmpty(db,592,1440*60000,normal);
 assert.equal(db.prepare('SELECT samples FROM stall_recovery').get().samples,1442);
 for(const delta of [{hash:'a'.repeat(40)},{category:'other'},{save_path:'/elsewhere'},{availability:undefined},{pieces_have:1},{downloaded_session:undefined}]){
   assert.equal(sample({...quiet,...delta},change),null);
 }
 db.close();
});

test('persistent non-supplying peers require a confirmed window and fresh matching checks before a verified alternative',async t=>{
 const x=await fixture(t),a=x.acquisitions;
 const read=()=>a.discoveryScope(x.requestId,[99],x.clock()).recovery;
 x.set({peer:idle,state:'stalledDL',fraction:0});
 for(let i=0;i<15;i++){
   await x.tick();assert.equal(read(),null);x.advance(2);
   if(i===10)x.restart();
 }
 await x.tick();
 assert.equal(read().probing,true);
 for(let i=0;i<15;i++){x.advance(2);await x.tick();}
 const row=read();
 assert.equal(row?.idlePeers,1);
 const alt={hash:'e'.repeat(40),plannedFiles:[{name:'new.mkv',size:2000,episodeIds:[99]}],
   candidate:{indexerId:1,guid:'new'},checkedMs:x.clock(),availableEpisodeIds:[],activeEpisodeIds:[]};
 let stops=0;
 const client={baseUrl:'http://qbit.internal:8080',sessionId:'syntheticSID',saveRoot:{importPath:'/Shoko'},
   fetchImpl:async(url,init)=>{
    if(init.method==='GET')return x.fetchImpl(url,init);
    assert.equal(url.pathname,'/api/v2/torrents/stop');assert.equal(init.body.get('hashes'),row.hash);
    stops++;x.set({state:'stoppedDL',peer:{}});return new Response('');
   }};
 for(const change of [{num_seeds:1},{num_leechs:2,connections_count:2},{availability:.001},{downloaded:1},{dlspeed:1}]){
   x.set({peer:{...idle,...change}});
   assert.equal(await verifyParked(row,client,a,true,x.clock,alt),false);
 }
 assert.equal(stops,0);
 x.set({peer:idle});
 assert.equal(await verifyParked(row,client,a,true,x.clock,alt),true);
 assert.equal(stops,1);
});

test('short outage suspends time, restart retains only observed intervals',async t=>{
 const x=await fixture(t);
 const read=()=>x.acquisitions.discoveryScope(x.requestId,[99],x.clock()).recovery;
 x.set({state:'stalledDL',fraction:0});
 await x.tick();for(let i=0;i<15;i++){x.advance(2);await x.tick();}
 assert.equal(read()?.probing,true);
 x.set({health:'disconnected'});x.advance(1);await x.tick();
 assert.equal(read(),null);
 x.restart();x.set({health:'connected'});x.advance(2);await x.tick();
 assert.equal(read()?.probing,true);
 for(let i=0;i<15;i++){x.advance(2);await x.tick();}assert.equal(read()?.probing,false);
 x.set({bytes:1});x.advance();await x.tick();assert.equal(read(),null);
});

test('a peer transition on each threshold defers the wake until stable evidence, once per stage',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {installStalls,recordEmpty}=await import('../src/acquisition/stall-ledger.mjs');
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`CREATE TABLE acquisition_attempts(id INTEGER PRIMARY KEY,request_id INTEGER);
   INSERT INTO acquisition_attempts VALUES(592,373);
   CREATE TABLE acquisition_target_claims(attempt_id,episode_id,active);
   INSERT INTO acquisition_target_claims VALUES(592,6988,1),(592,6989,1);
   CREATE TABLE acquisition_request_checks(request_id,state,reason,checked_ms,next_due_ms);
   INSERT INTO acquisition_request_checks VALUES(373,'held','transfer_in_progress',1,99999999)`);
 installStalls(db);
 const due=()=>db.prepare('SELECT next_due_ms due FROM acquisition_request_checks').get().due;
 const observe=(n,peers=0)=>recordEmpty(db,592,n*60000,{signature:'a'.repeat(64),state:'stalledDL',observeOnly:peers>0,stableIdlePeers:peers});
 let next=0;
 for(const threshold of [30,60]){
   for(;next<threshold;next++)observe(next);
   observe(threshold,1);
   assert.equal(due(),99999999);
   assert.equal(db.prepare('SELECT COUNT(*) n FROM stall_recovery').get().n,0);
   // A request turn that ran while the row was parked could only report
   // transfer_in_progress. It did not use the threshold wake.
   db.prepare('UPDATE acquisition_request_checks SET checked_ms=?').run(threshold*60000+2000);
   observe(threshold+1,1);
   assert.equal(due(),(threshold+1)*60000);
   db.prepare('UPDATE acquisition_request_checks SET checked_ms=?,next_due_ms=99999999').run((threshold+1)*60000);
   observe(threshold+2,2);observe(threshold+3,2);
   assert.equal(due(),99999999);
   next=threshold+4;
 }
});

test('a later missed opportunity retries after stability, backs off across reinitialization and ignores unrelated holds',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {installStalls,recordEmpty}=await import('../src/acquisition/stall-ledger.mjs');
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`CREATE TABLE acquisition_attempts(id INTEGER PRIMARY KEY,request_id INTEGER);
   INSERT INTO acquisition_attempts VALUES(592,373);
   CREATE TABLE acquisition_target_claims(attempt_id,episode_id,active);
   INSERT INTO acquisition_target_claims VALUES(592,6988,1),(592,6989,1);
   CREATE TABLE acquisition_request_checks(request_id,state,reason,checked_ms,next_due_ms);
   INSERT INTO acquisition_request_checks VALUES(373,'held','transfer_in_progress',1,99999999)`);
 installStalls(db);
 const due=()=>db.prepare('SELECT next_due_ms due FROM acquisition_request_checks').get().due;
 const observe=(n,peers=0)=>recordEmpty(db,592,n*60000,{signature:'a'.repeat(64),state:'stalledDL',observeOnly:peers>0,stableIdlePeers:peers});

 const finish=(n,reason='transfer_in_progress')=>db.prepare("UPDATE acquisition_request_checks SET checked_ms=?,next_due_ms=?,reason=?").run(n*60000,(n+30)*60000,reason);
 for(let i=0;i<=60;i++){observe(i);if(i===30)finish(31);}
 assert.equal(due(),60*60000);
 observe(61,2);finish(61);
 installStalls(db);observe(62,2);
 assert.equal(due(),62*60000);
 finish(63,'stall_predecessor_changed');
 observe(64);assert.equal(due(),93*60000);
 observe(65);assert.equal(due(),65*60000);
 finish(66,'stall_import_unverified');
 for(let n=66;n<70;n++){installStalls(db);observe(n);assert.equal(due(),96*60000);}
 observe(70);assert.equal(due(),70*60000);
 finish(71,'target_busy');observe(75);assert.equal(due(),101*60000);
});

test('an inconclusive stop wakes only after an exact fresh stopped observation, once across restart',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {installStalls,recordEmpty}=await import('../src/acquisition/stall-ledger.mjs');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE acquisition_attempts(id INTEGER PRIMARY KEY,request_id INTEGER);
 INSERT INTO acquisition_attempts VALUES(592,373);
 CREATE TABLE acquisition_request_checks(request_id INTEGER PRIMARY KEY,state,reason,checked_ms,next_due_ms);
 INSERT INTO acquisition_request_checks VALUES(373,'held','stall_predecessor_changed',61000,1861000)`);
 installStalls(db);
 const signature='a'.repeat(64);
 db.prepare("INSERT INTO stall_recovery VALUES(592,373,'[1]',?,1,60000,80,'stopping',NULL,60500)").run(signature);
 const due=()=>db.prepare('select next_due_ms from acquisition_request_checks').get().next_due_ms;
 const sample={state:'stoppedDL',signature};
 recordEmpty(db,592,62000,null);
 recordEmpty(db,592,63000,{...sample,signature:'b'.repeat(64)});
 recordEmpty(db,592,64000,{...sample,observeOnly:true});
 assert.equal(due(),1861000);
 db.exec("UPDATE acquisition_request_checks SET state='claimed'");
 recordEmpty(db,592,65000,sample);
 assert.equal(due(),1861000);
 db.exec("UPDATE acquisition_request_checks SET state='held'");
 installStalls(db);recordEmpty(db,592,66000,sample);
 assert.equal(due(),66000);
 db.exec('UPDATE acquisition_request_checks SET checked_ms=70000,next_due_ms=1870000');
 installStalls(db);recordEmpty(db,592,71000,sample);
 assert.equal(due(),1870000);
 assert.equal(db.prepare('SELECT state FROM stall_recovery').get().state,'stopping');
});

test('ordinary completion confirms a delayed stop after restart and schedules only one earlier recheck',async t=>{
 const x=await prolonged(t),{a,row,client}=x;
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(x.dbPath);
 try {
 db.exec('CREATE TABLE IF NOT EXISTS acquisition_request_checks(request_id INTEGER PRIMARY KEY,state,reason,checked_ms,next_due_ms)');
 const delayed={...client,fetchImpl:async(url,init)=>{
   if(init.method==='GET' && x.posts()) throw Error('temporarily offline');
   return client.fetchImpl(url,init);
 }};
 assert.equal(await verifyParked(row,delayed,a,true,x.clock,x.alt),false);
 const due=x.clock()+1800000;
 db.prepare("INSERT INTO acquisition_request_checks(request_id,state,reason,checked_ms,next_due_ms) VALUES(?,'held','stall_predecessor_changed',?,?)").run(x.requestId,x.clock(),due);
 x.restart();x.advance(2);await x.tick();
 const next=()=>db.prepare('SELECT next_due_ms n FROM acquisition_request_checks').get().n;
 assert.equal(next(),x.clock());
 assert.equal(a.discoveryScope(x.requestId,[99],x.clock()).recovery.state,'stopping');
 db.prepare('UPDATE acquisition_request_checks SET next_due_ms=?').run(due);
 x.advance(2);await x.tick();assert.equal(next(),due);assert.equal(x.posts(),1);
 } finally { db.close(); }
});
