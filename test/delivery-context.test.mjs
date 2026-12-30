import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';

async function fixture(t,mixed=false) {
  const dir=await mkdtemp(join(tmpdir(),'delivery-context-'));
  const path=join(dir,'test.sqlite');
  const requests=openRequestLedger(path);
  let ledger=openAcquisitionLedger(path);
  const db=new DatabaseSync(path);
  t.after(async()=>{db.close();ledger.close();requests.close();await rm(dir,{recursive:true,force:true});});
  const episodeIds=[1001,1002],hash='1'.repeat(40);
  const {requestId}=requests.submit({requesterId:1,requestKey:'example-intent',nowMs:100,
    intent:{state:'ready',anidbId:51,title:'Example',kind:'series',episodeIds:mixed?[...episodeIds,1003]:episodeIds,monitorFuture:false}});
  const candidate={indexerId:7,guid:'fiction',title:'Example [Batch]'};
  const {attemptId}=ledger.reserve({requestId,candidate,episodeIds,nowMs:110});
  ledger.bindPreparedTorrent({attemptId,candidate,hash,nowMs:111});
  const delivery={hash,savePath:'/Shoko',downloadPath:''};
  const plannedFiles=episodeIds.map((id,i)=>({name:'S01E0'+(i+1)+'.mkv',size:10000100+i,episodeIds:[id]}));
  ledger.recordFilePlan({attemptId,hash,plannedFiles:[...plannedFiles].reverse(),nowMs:111});
  ledger.beginDispatch({attemptId,delivery,nowMs:112});
  ledger.recordTorrent({attemptId,hash,nowMs:113});
  ledger.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:114});
  const input={name:plannedFiles[0].name,size:plannedFiles[0].size,nowMs:200};
  return {path,db,input,requestId,attemptId,read:(o={})=>ledger.deliveryContext({...input,...o}),
    finish(){assert.equal(ledger.recordNativeCompletion(attemptId,delivery,150).state,'download_complete');},
    reopen(){ledger.close();ledger=openAcquisitionLedger(path);}};
}

test('completed ownership is necessary, survives restart and excludes unsupported fields',async t=>{
  const x=await fixture(t);
  assert.equal(x.read(),null);
  x.finish();
  x.reopen();
  const {body}=x.read();
  assert.deepEqual(body,{version:1,attemptId:x.attemptId,requestId:x.requestId,torrentHash:'1'.repeat(40),
    animeId:51,files:[{fileIndex:0,fileName:'S01E01.mkv',fileSize:10000100,episodeId:1001},
      {fileIndex:1,fileName:'S01E02.mkv',fileSize:10000101,episodeId:1002}]});
  for(const field of [{name:'x.mkv'},{size:1},{nowMs:149}])assert.equal(x.read(field),null);
});

for(const change of [
  'UPDATE requests SET cancelled_ms=151',
  'DELETE FROM request_targets WHERE target_id=2',
  'UPDATE acquisition_target_claims SET active=0 WHERE episode_id=1002',
  "UPDATE acquisition_attempts SET expected_hash='other'",
  "UPDATE native_deliveries SET save_path='/other'",
  "UPDATE acquisition_starts SET torrent_hash='other'",
  "UPDATE acquisition_file_plans SET file_name='sub/file.mkv' WHERE file_size=10000101",
  "UPDATE acquisition_file_plans SET episode_key='[1001]' WHERE file_size=10000101",
  "UPDATE acquisition_file_plans SET episode_key='[1001,1002]' WHERE file_size=10000101",
  'DELETE FROM acquisition_file_plans WHERE file_size=10000101',
  "UPDATE acquisition_file_plans SET file_name='file.mp4' WHERE file_size=10000101",
  "UPDATE acquisition_file_plans SET file_name='bad:name.mkv' WHERE file_size=10000101",
  "UPDATE acquisition_file_plans SET file_name=replace(hex(zeroblob(50)),'0',char(12354))||'.mkv' WHERE file_size=10000101",
  "INSERT INTO acquisition_rejections SELECT id,torrent_hash,'file_wrong_identity',151 FROM acquisition_attempts",
  'INSERT INTO acquisition_releases SELECT id,151 FROM acquisition_attempts',
  'DELETE FROM acquisition_release_labels',
  'DELETE FROM acquisition_starts',
  'DELETE FROM native_completions',
])test('withhold changed intent: '+change,async t=>{
  const x=await fixture(t);x.finish();assert.ok(x.read());
  x.db.exec(change);x.reopen();assert.equal(x.read(),null);
});

import { offerDeliveryContext } from '../src/acquisition/native-search-history.mjs';

for(const mode of ['ok','linked','duplicate path','relocated','other size','other season','other member',
  'ambiguous seasons','no titles','lost','expired','busy','conflict','unauthorized','invalid receipt','no longer current','changed during load','expired during load'])
test('provisional intent handoff: '+mode,async t=>{
  const x=await fixture(t);x.finish();x.reopen();
  const observed={state:'file',item:{state:mode==='linked'?'linked':'provisional',fileId:51,pairs:[]},
    unlinkedSource:{locationId:81,size:x.input.size+(mode==='other size'?1:0)},
    observedPaths:[{ManagedFolderID:mode==='relocated'?2:1,RelativePath:x.input.name}]};
  if(mode==='duplicate path')observed.observedPaths.push(observed.observedPaths[0]);
  const calls=[];
  let loaded=false;
  const outcome=await offerDeliveryContext({observed,ledger:{deliveryContext:input=>{
    const found=x.read(input);
    if(found&&mode==='other member')found.body.files[1].fileName='S02E02.mkv';
    return found;
  }},folderId:1,observedMs:200,now:()=>mode==='expired'||(loaded&&mode==='expired during load')?60201:201,
    current:()=>mode!=='no longer current'&&!(loaded&&mode==='changed during load'),
    titleSource:{loadLocal:async()=>{loaded=true;},getTitle:()=>mode==='no titles'?null:'Example (2025)',releaseQueries:()=>['Example'],
      aliases:()=>mode==='ambiguous seasons'?['Example Season 1','Example Season 2']:
        [mode==='other season'?'Example Season 2':'Example Season 1']},
    baseUrl:'http://local.invalid',apiKey:'placeholder',
    authorize:()=>true,admit:fn=>mode==='busy'?{state:'busy'}:fn(),
    fetchImpl:async(url,options)=>{
      calls.push({url,options});
      if(mode==='lost')throw new TypeError();
      return Response.json({status:mode==='invalid receipt'?'linked':'accepted'},
        {status:mode==='conflict'?409:mode==='unauthorized'?403:202});
    }});
  const sent=['ok','lost','conflict','unauthorized','invalid receipt'].includes(mode);
  assert.equal(calls.length,sent?1:0);
  assert.equal(outcome==='accepted',mode==='ok');
  if(sent){
    const {url,options}=calls[0];
    assert.equal(String(url),'http://local.invalid/api/plugin/offline/v1/context');
    assert.equal(options.headers['X-Intent-Time'],'201');
    assert.equal(options.headers.Authorization,'Bearer placeholder');
    assert.equal(options.redirect,'manual');
    assert.equal(options.method,'POST');
    assert.deepEqual(JSON.parse(options.body),x.read().body);
  }
  assert.ok(x.read());
});

import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { createUserService } from '../src/web/user-service.mjs';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';

for(const cold of ['warm','saved','missing','corrupt'])
test('ordinary provisional cycle uses only available title evidence after startup: '+cold,async t=>{
  const x=await fixture(t);x.finish();x.reopen();
  let clock=1000000;
  const now=()=>clock,origin='http://localhost:3000';
  const accounts=openAccountLedger(x.path,{now});
  const owner=await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});
  x.db.prepare('UPDATE requests SET requester_id=?').run(owner.id);
  accounts.close();
  const inventory=openShokoInventoryLedger(x.path);
  for(const fileId of [1,2])inventory.recordFileObservation({item:{fileId,updated:'2026-11-08T00:00:00Z',
    state:'provisional',pairs:[]},observedMs:100});
  // An independent inventory pass can see the same revision just before
  // the dedicated turn. The turn must still make a fresh single-file read.
  if(cold==='saved')for(const fileId of [1,2])inventory.recordFileObservation({
    item:{fileId,updated:'2026-11-08T00:00:00Z',state:'provisional',pairs:[]},observedMs:clock-1});
  inventory.close();
  const posts=[], dataDir=dirname(x.path);
  let remoteReads=0;
  if(cold==='saved'||cold==='corrupt')await writeFile(join(dataDir,'anime-titles.dat.gz'),
    cold==='saved'?gzipSync('51|1|x-jat|Example\n'):'bad');

  const service=await createUserService({dataDir,dbPath:x.path,shokoBaseUrl:'http://shoko.invalid:8111',
    prowlarr:{baseUrl:'http://prowlarr.invalid:9696/',apiKey:'synthetic',indexerIds:[3]},
    shokoApiKey:'placeholder',sessionKey:randomBytes(32),shokoImportRoot:tmpdir(),shokoImportFolderId:1,
    acquisition:{shokoProviderId:'11111111-2222-4333-8444-555555555555'},
    anidbTitleDump:true,publicOrigin:origin,secureCookies:false,now,
    fetchImpl:async(input,options)=>{
      const url=new URL(input);
      if(url.hostname==='anidb.net')remoteReads++;
      if(url.hostname==='anidb.net')return new Response(gzipSync('51|1|x-jat|Example\n'));
      if(url.pathname==='/api/plugin/offline/v1/context'){
        posts.push(JSON.parse(options.body));
        if(posts.length===1)throw new TypeError('reply lost');
        return Response.json({status:'accepted'},{status:202});
      }
      const fileId=Number(url.pathname.split('/').at(-1));
      return Response.json({ID:fileId,Size:10000099+fileId,Updated:'2026-11-08T00:00:00Z',IsIgnored:false,
        SeriesIDs:[],Locations:[{FileID:fileId,ID:10+fileId,ManagedFolderID:1,IsAccessible:true,
          RelativePath:'S01E0'+fileId+'.mkv'}]});
    }});
  try{
    if(cold==='warm'){
      const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},
        payload:{username:'Owner',password:'long-owner-passphrase'}});
      const cookie=login.headers['set-cookie'].split(';')[0];
      const page=await service.app.inject({method:'GET',url:'/api/catalogue/search?q=Example',headers:{cookie}});
      assert.equal(page.json().items[0].anidbId,51);
    }
    for(const elapsed of [0,120000,1800000]){
      clock=1000000+elapsed;
      assert.equal((await service.tickShokoProvisional()).state,'recorded_file');
      if(cold!=='warm')assert.equal(remoteReads,0);
      if(cold==='missing'||cold==='corrupt'){assert.equal(posts.length,0);return;}
      assert.equal(posts.length,elapsed===1800000?2:1);
    }
    const notes=x.db.prepare("SELECT outcome, details_json FROM acquisition_candidate_decisions WHERE request_id=? AND stage='identity' ORDER BY id").all(x.requestId);
    assert.deepEqual(notes.map(row=>row.outcome),['context_indeterminate','context_accepted']);
    assert.deepEqual(notes.map(row=>JSON.parse(row.details_json).slice(0,2)),[[x.attemptId,0],[x.attemptId,202]]);
    clock+=1800000;
    x.db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(owner.id);
    assert.equal((await service.tickShokoProvisional()).state,'recorded_file');
    assert.equal(posts.length,2);
    assert.deepEqual(posts[0],posts[1]);
    assert.equal(posts[0].files.length,2);
    assert.deepEqual(service.getObservedShokoFileIds({anidbId:51,episodeId:1001}),[]);
  }finally{await service.close();}
});

import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {readManualRecovery} from '../src/requests/manual-recovery.mjs';
import {readRequests} from '../src/web/reconciliation-evidence.mjs';
import {classifyMedia} from '../src/web/media-reconciliation.mjs';
import {matchesRequest} from '../src/web/public/request-match.mjs';

for(const reason of ['no_safe_release','awaiting_availability_evidence'])
test('native delivery stays separate from a sibling '+reason,async t=>{
 let view;t.after(()=>view?.close());
 const x=await fixture(t,true);
 const queue=openAcquisitionRequestQueue(x.path);
 const claim=queue.claimNext({nowMs:200});
 assert.equal(claim.requestId,x.requestId);
 queue.recordResult({requestId:x.requestId,pass:claim.pass,state:'held',reason,checkedMs:210,nextCandidateOffset:0});
 queue.close();
 x.finish();x.reopen();
 view=openRequestProgress(x.path,{native:true,now:()=>250});
 const projected=view.episodeStates([1001,1002,1003].map(episodeId=>({requestId:x.requestId,episodeId})));
 const rows=()=>readRequests(x.db,true).requests;
 const category=(request,present=false)=>classifyMedia({request,present,anidbId:51,episode:{airDate:'2020-01-01'},asOf:'2026-01-01'});
 for(const id of [1001,1002]){
  assert.equal(projected.get(id).state,'identifying');
  const [row]=rows().get('51:'+id);
  assert.equal(category(row),'registration');
  assert.equal(category(row,true),'verified');
  assert.equal(classifyMedia({request:row,anidbId:51,episode:{airDate:'2020-01-01'},
    registered:{linked:true},asOf:'2026-01-01'}),'registered');
  assert.ok(!row.scanning&&!row.searching&&!row.retry);
 }
 assert.equal(category(rows().get('51:1003')[0]),reason==='no_safe_release'?'search':'gap');
 assert.deepEqual(readManualRecovery(x.db,x.requestId,250).eligible,[1003]);
 const progress=view.read(x.requestId);
 assert.equal(matchesRequest({progress,status:'held'},{stage:'registration'}),true);
 const other=openRequestLedger(x.path);
 const second=other.submit({requesterId:2,requestKey:'other-member',nowMs:235,
   intent:{state:'ready',anidbId:51,title:'Example',kind:'series',episodeIds:[1001,1002],monitorFuture:false}});
 other.close();
 const shared=rows().get('51:1001').find(r=>r.request===second.requestId);
 assert.equal(shared.attempt,null);
 assert.equal(category(shared),'registration');
 assert.deepEqual(view.episodeStates([{requestId:second.requestId,episodeId:1001}]).get(1001),
   {requestId:second.requestId,state:'identifying'});
 x.db.exec('UPDATE acquisition_target_claims SET active=0 WHERE episode_id=1001');
 assert.notEqual(category(rows().get('51:1001')[0]),'registration');
 x.db.exec("INSERT INTO acquisition_rejections SELECT id,torrent_hash,'file_wrong_identity',251 FROM acquisition_attempts");
 assert.notEqual(category(rows().get('51:1002')[0]),'registration');
 x.db.exec('UPDATE requests SET cancelled_ms=255');
 assert.equal(rows().size,0);
});
