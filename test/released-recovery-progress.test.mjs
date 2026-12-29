import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openPureMoveLedger} from './helpers/historical-pure-move-ledger.mjs';
import {openRecognitionRecoveryLedger} from './helpers/historical-recognition-recovery-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openCompletionQueue} from '../src/acquisition/completion-queue.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {requestPresentation} from '../src/web/public/request-progress-text.mjs';

async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'negev-released-status-')),dbPath=path.join(root,'state.sqlite');
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),moves=openPureMoveLedger(dbPath),queue=openAcquisitionRequestQueue(dbPath);
 const requestId=requests.submit({requesterId:1,requestKey:'desired',nowMs:100,intent:{state:'ready',title:'Example',anidbId:42,kind:'series',monitorFuture:true,episodeIds:[1001,1002]}}).requestId;
 const cleanups=[];let progress=openRequestProgress(dbPath,{pureMode:true,now:()=>700000});
 t.after(async()=>{for(const close of cleanups)close();progress.close();queue.close();moves.close();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true})});
 const reserve=(guid,hash)=>{const candidate={indexerId:1,guid};const id=acquisitions.reserve({requestId,candidate,episodeIds:[1001],nowMs:200}).attemptId;acquisitions.bindPreparedTorrent({attemptId:id,candidate,hash,nowMs:201});acquisitions.recordFilePlan({attemptId:id,hash,plannedFiles:[{name:'Example - 01.mkv',size:1000,episodeIds:[1001]}],nowMs:202});acquisitions.beginDispatch({attemptId:id,nowMs:203});acquisitions.recordTorrent({attemptId:id,hash,nowMs:204});acquisitions.beginStart({attemptId:id,hash,manifestDigest:'c'.repeat(64),nowMs:205});return id};
 const attemptId=reserve('first','a'.repeat(40));
 const release=()=>{const hash='a'.repeat(40);moves.recordIntent({attemptId,torrentHash:hash,stagingRoot:path.join(root,'staging',hash),holdingPath:path.join(root,'holding',`negev-${attemptId}-${hash.slice(0,16)}`),files:[{name:'Example - 01.mkv',size:1000,episodeIds:[1001],dev:'1',ino:'2',mtimeNs:'3'}],nowMs:206});moves.markPrepared({attemptId,nowMs:207});moves.beginPublish({attemptId,nowMs:208});moves.markPublished({attemptId,nowMs:209});const recovery=openRecognitionRecoveryLedger(dbPath);cleanups.push(()=>recovery.close());recovery.recordFirstSeen({attemptId,fileId:81,nowMs:600000});recovery.beginPreserve({attemptId,fileId:81,nowMs:660000});recovery.markPreserved({attemptId,nowMs:660001});assert.equal(recovery.releaseForAlternate({attemptId,nowMs:660002}).state,'released');const claim=queue.claimNext({nowMs:660003,priorityRequestId:requestId});queue.recordResult({...claim,state:'held',reason:'no_safe_release',checkedMs:660003});return recovery};
 return {requests,queue,root,dbPath,requestId,attemptId,reserve,release,moves,acquisitions,cleanup:fn=>cleanups.push(fn),get progress(){return progress},reopen(){progress.close();progress=openRequestProgress(dbPath,{pureMode:true,now:()=>700000})}};
}

test('real preserved/released recovery is history, not a current download, including a late-opened ledger and restart',async t=>{
 const f=await fixture(t);assert.equal(f.progress.read(f.requestId).state,'download_unverified');const recovery=f.release();
 for(let i=0;i<2;i++){const p=f.progress.read(f.requestId,{availableEpisodeIds:[1002]});assert.equal(p.state,'saved');assert.equal(p.activeAttempts,0);assert.equal(p.waitingForRelease,true);assert.equal(p.transfer,undefined);const shown=requestPresentation({...p,publicAvailability:'verified_recently',publicVerifiedTargets:1},'series',{monitorFuture:true});assert.equal(shown.stage,'Partly available');assert.equal(shown.note,'Watching for a suitable release');assert.equal(recovery.get(f.attemptId).status,'released');assert.equal(f.acquisitions.getAttempt(f.attemptId).id,f.attemptId);f.reopen()}
});

test('an inactive historical claim without a recognition table cannot invent a download',async t=>{
 const f=await fixture(t);const d=new DatabaseSync(f.dbPath);f.cleanup(()=>d.close());d.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=?').run(f.attemptId);const p=f.progress.read(f.requestId);assert.equal(p.activeAttempts,0);assert.equal(p.state,'saved');assert.equal(p.completionChecking,undefined);
});

test('a genuine alternate retains its own measured progress while released history remains intact',async t=>{
 const f=await fixture(t);f.release();const id=f.reserve('alternate','b'.repeat(40));const completions=openCompletionQueue(f.dbPath,{pureMode:true});f.cleanup(()=>completions.close());const claim=completions.claimNext({nowMs:690000});assert.equal(claim.attemptId,id);completions.recordResult({...claim,state:'held',reason:'incomplete',checkedMs:690000,transfer:{progressBasisPoints:3750,etaSeconds:120,speedBytesPerSecond:2000000,transferState:'active'}});
 const p=f.progress.read(f.requestId,{availableEpisodeIds:[1002]});assert.equal(p.activeAttempts,1);assert.equal(p.state,'download_unverified');assert.equal(p.transfer.progressBasisPoints,3750);const shown=requestPresentation(p,'series',{nowMs:700000});assert.equal(shown.stage,'Downloading');assert.equal(shown.progressPercent,37.5);
});

import {requestNeedsReleaseChoice} from '../src/web/public/request-progress-text.mjs';
import {createReleaseSelection} from '../src/acquisition/release-selection.mjs';
import {assessRelease} from '../src/acquisition/release-preference.mjs';

for (const transferState of ['active','queued','paused','stalled']) test('incomplete meter and scoped recovery during '+transferState,async t=>{
  const f=await fixture(t);
  const completions=openCompletionQueue(f.dbPath,{pureMode:true});f.cleanup(()=>completions.close());
  completions.recordResult({...completions.claimNext({nowMs:690000}),state:'held',reason:'incomplete',checkedMs:690000,
    transfer:{progressBasisPoints:9999,etaSeconds:null,speedBytesPerSecond:100,transferState}});
  f.queue.recordResult({...f.queue.claimNext({nowMs:690001}),state:'held',reason:'no_safe_release',checkedMs:690002});
  const progress=f.progress.read(f.requestId);
  const view=requestPresentation(progress,'series',{nowMs:700000});
  assert.equal(view.progressPercent,99.99);
  assert.doesNotMatch(view.detail,/100%/);
  assert.deepEqual(progress.manualEpisodeIds,[1002]);
  assert.equal(requestNeedsReleaseChoice({status:'held',progress,releaseSelection:f.requests.getReleaseControl(f.requestId)}),true);
  assert.equal(f.progress.read(f.requestId,{availableEpisodeIds:[1001]}).transfer,undefined);
});

test('one-off selection rejects claimed targets before save, preserves preference and resumes Auto even across restart',async t=>{
  const {requests,requestId:id,queue,dbPath}=await fixture(t);
  const preference={group:'Saved',audio:'japanese',knownEpisodeIds:[1001,1002],createdMs:105};
  assert.equal(requests.updateReleasePreference(id,0,preference,201).state,'updated');
  queue.recordResult({...queue.claimNext({nowMs:690001}),state:'held',reason:'no_safe_release',checkedMs:690002});
  const picker=createReleaseSelection({requests,now:()=>700000,
    discoverCandidates:async()=>({state:'candidates',releaseState:'airing',items:[1001,1002].map(n=>({
      title:'[G] Example - '+n+' 1080p',indexerId:1,guid:String(n),seeders:5,size:1000}))}),
    readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]}),
    previewCandidate:async({candidate})=>({state:'preflight',torrentHash:'b'.repeat(40),episodeIds:[+candidate.guid],
      files:[{name:'02.mkv',size:1000,episodeIds:[+candidate.guid]}]})});
  const {items}=await picker.search(id,'',0,null);
  for (const row of items) {
    const preview=await picker.inspect(id,row.token);
    assert.equal(preview.selectionStatus,row.title.includes('1001')?'owned_unverified':'eligible');
    assert.equal(preview.coverage.requestedEpisodeCount,1);
  }
  const saved=await picker.choose(id,items.find(c=>c.title.includes('1002')).token,1,false);
  assert.equal(saved.state,'updated');
  assert.equal(requests.consumeReleaseChoice(id,saved.control.revision),true);
  const reopened=openRequestLedger(dbPath);
  try{
    const current=reopened.getReleaseControl(id);
    assert.equal(current.mode,'auto');
    assert.deepEqual(current.preference,preference);
  }finally{reopened.close();}
});

test('policy rejection differentiates absent and zero seed reports from excluded quality',()=>{
  for(const seeders of [0,null]) {
    assert.equal(assessRelease({title:'Example 2160p',seeders}).reason,'outside_quality_profile');
    assert.equal(assessRelease({title:'Example 1080p',seeders}).reason,seeders===0?'no_reported_seeders':'seeders_unknown');
  }
});

import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
for(const [outcome,pattern] of [
  ['no_reported_seeders',/zero seeders/i],['seeders_unknown',/seed counts unavailable/i],
  ['outside_quality_profile',/quality/i],['related_installment_mismatch',/installment/i],
  ['ambiguous_pack_numbering',/ambiguous/i],['file_wrong_identity',/verification/i]
])test('only the latest search explains '+outcome,async t=>{
  const f=await fixture(t);
  const cache=openCandidateCheckCache(f.dbPath,{now:()=>690001});f.cleanup(()=>cache.close());
  const log=(stage,outcome,details=[])=>cache.recordDecision({requestId:f.requestId,stage,outcome,details});
  log('search','candidates'); log('policy','no_reported_seeders',[0]);
  log('search','candidates'); log(['no_reported_seeders','seeders_unknown','outside_quality_profile'].includes(outcome)
    ? 'policy' : 'inspection',outcome,[0]);
  f.queue.recordResult({...f.queue.claimNext({nowMs:690001}),state:'held',reason:'no_safe_release',checkedMs:690002});
  const view=requestPresentation(f.progress.read(f.requestId,{availableEpisodeIds:[1001]}),'series',{nowMs:700000});
  assert.match(view.detail,pattern);
  assert.doesNotMatch(view.detail,/matching listing/i);
  if(outcome!=='no_reported_seeders')assert.doesNotMatch(view.detail,/zero seeders/i);
});

for (const early of [false,true]) test('early='+early+' manual stall recovery excludes the previous hash, foreign targets and an expired stall', async t=>{
  const f=await fixture(t);
  const requestId=f.requestId;
  const db=new DatabaseSync(f.dbPath); f.cleanup(()=>db.close());
  const completions=openCompletionQueue(f.dbPath,{pureMode:true}); f.cleanup(()=>completions.close());
  const clock=690000;
  completions.recordResult({...completions.claimNext({nowMs:clock}),state:'held',reason:'incomplete',checkedMs:clock,
    transfer:{progressBasisPoints:0,speedBytesPerSecond:0,etaSeconds:null,transferState:'stalled'}});
  db.prepare("INSERT INTO stall_recovery(attempt_id,request_id,episode_ids,signature,first_ms,last_ms,samples,state) VALUES (?,?,?,?,?,?,49,'manual')")
    .run(f.attemptId,requestId,'[1001]','a'.repeat(64),clock-86400000,clock);
  if(early){
    db.prepare("INSERT INTO stall_timing VALUES(?,?,?,NULL,NULL,NULL,NULL)").run(f.attemptId,300000,clock);
    db.prepare("UPDATE stall_recovery SET state='watch' WHERE attempt_id=?").run(f.attemptId);
  }
  f.queue.recordResult({...f.queue.claimNext({nowMs:clock}),state:'held',reason:early?'transfer_in_progress':'stalled_alternatives_exhausted',checkedMs:clock});
  const progress=f.progress.read(requestId);
  assert.equal(progress.stalledRecovery,true);
  assert.equal(!!progress.earlyRecovery,early);
  if(early)for(const [reason,gate] of [['stall_import_unverified','import'],['stall_predecessor_changed','transfer']]){
    db.prepare('UPDATE acquisition_request_checks SET reason=? WHERE request_id=?').run(reason,requestId);
    const updated=f.progress.read(requestId);
    assert.equal(updated.stallWait,gate);
    assert.equal(updated.earlyRecovery,true);
    assert.deepEqual(updated.manualEpisodeIds,[1001]);
  }
  assert.deepEqual(progress.manualEpisodeIds,[1001]);
  const picker=createReleaseSelection({requests:f.requests,now:()=>clock,
    discoverCandidates:async()=>({state:'candidates',releaseState:'airing',items:['a','b','c'].map(n=>({
      title:'[G] Example - '+n+' 1080p',indexerId:1,guid:n,seeders:early?1:5,size:1000}))}),
    readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]}),
    previewCandidate:async({candidate})=>{
      const episodeIds=[candidate.guid==='c'?1002:1001];
      return {state:'preflight',torrentHash:candidate.guid.repeat(40),episodeIds,files:[{name:'01.mkv',size:1000,episodeIds}]};
    }});
  const {items}=await picker.search(requestId,'',0,null);
  const token=n=>items.find(row=>row.title.includes('- '+n+' ')).token;
  for (const key of ['a','c']) assert.notEqual((await picker.inspect(requestId,token(key))).selectionStatus,'eligible');
  assert.equal((await picker.inspect(requestId,token('b'))).selectionStatus,'eligible');
  assert.equal((await picker.choose(requestId,token('b'),0,false,async()=>{
    db.prepare("UPDATE stall_recovery SET last_ms=0 WHERE attempt_id=?").run(f.attemptId);
  })).state,'held');
  assert.equal(f.requests.getReleaseControl(requestId).mode,'auto');
  db.prepare("UPDATE stall_recovery SET last_ms=? WHERE attempt_id=?").run(clock,f.attemptId);
  const saved=await picker.choose(requestId,token('b'),0);
  assert.equal(saved.state,'updated');
  assert.equal(saved.control.resumeAuto,true);
  assert.equal(db.prepare('SELECT state FROM stall_recovery WHERE attempt_id=?').get(f.attemptId).state,'manual');
  assert.equal((await picker.choose(requestId,token('b'),0)).state,'held');
  assert.equal(f.acquisitions.getAttempt(f.attemptId).status,'torrent_observed');
});

test('transfer_in_progress without an ownership binding never fabricates per-member measurements',async t=>{
  const f=await fixture(t);
  const {requestId}=f.requests.submit({requesterId:2,requestKey:'second',nowMs:101,
    intent:{state:'ready',title:'Example',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[1001]}});
  const claim=f.queue.claimNext({priorityRequestId:requestId,nowMs:690000});
  assert.equal(claim.requestId,requestId);
  f.queue.recordResult({...claim,state:'held',reason:'transfer_in_progress',checkedMs:690001});
  const progress=f.progress.read(requestId);
  assert.equal(progress.transfer,undefined);
  assert.equal(progress.manualRecovery,undefined);
  assert.match(requestPresentation(progress,'series').detail,/already being acquired/);
});

test('manual recovery cannot widen a card to a later appended episode or switch mode during a worker reclaim',async t=>{
  const {requests,requestId:id,queue,dbPath}=await fixture(t);
  queue.recordResult({...queue.claimNext({nowMs:690001}),state:'held',reason:'no_safe_release',checkedMs:690002});
  const picker=createReleaseSelection({requests,now:()=>700000,
    discoverCandidates:async()=>({state:'candidates',releaseState:'airing',items:[
      {title:'[G] Example - 02 1080p',indexerId:1,guid:'candidate',seeders:5,size:1000}]}),
    readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]}),
    previewCandidate:async()=>({state:'preflight',torrentHash:'b'.repeat(40),episodeIds:[1002],
      files:[{name:'02.mkv',size:1000,episodeIds:[1002]}]})});
  const {items}=await picker.search(id,'',0,null);
  const choose=async(ids)=>picker.choose(id,items[0].token,0,false,null,{recoveryEpisodeIds:ids});
  const staleDb = new DatabaseSync(dbPath);
  try {
    const prior=staleDb.prepare('SELECT scan_targets_json FROM acquisition_request_checks WHERE request_id=?').get(id);
    const change=staleDb.prepare('UPDATE acquisition_request_checks SET scan_targets_json=? WHERE request_id=?');
    change.run('[[42,1001]]',id);
    assert.equal((await choose([1002])).reason,'stale_release_selection');
    change.run(prior.scan_targets_json,id);
  }finally{staleDb.close();}
  assert.equal((await choose([1001])).reason,'stale_release_selection');
  const db=new DatabaseSync(dbPath);
  try {db.prepare("UPDATE acquisition_request_checks SET state=NULL,reason=NULL WHERE request_id=?").run(id);}
  finally {db.close();}
  assert.equal((await choose([1002])).reason,'stale_release_selection');
  assert.equal(requests.getReleaseControl(id).mode,'auto');
});

test('a recorded transfer alone does not promise active identification or a completed season',()=>{
  const saved={state:'identifying',targetCount:12,publicAvailability:'verified_recently'};
  const view=count=>requestPresentation({...saved,publicVerifiedTargets:count},'series');
  assert.equal(view(0).stage,'Awaiting library confirmation');
  assert.match(view(0).detail,/request is saved/i);
  assert.doesNotMatch(view(0).detail,/identifying|automatically|retry|all 12/i);
  assert.equal(view(1).stage,'Partly available');
  assert.equal(view(1).note,'Awaiting library confirmation');
  assert.equal(view(12).stage,'Ready to watch');
});
