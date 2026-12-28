import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {createHeldRequestSubmitter} from '../src/requests/submit-held-request.mjs';

const pack=()=>release('pack','[G] Example Batch 1080p',[1,2],20);

import {openHandoffLedger} from './helpers/historical-handoff-ledger.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {requestPresentation,supplyExplanation} from '../src/web/public/request-progress-text.mjs';

for(const [reason,nextCandidateOffset,label] of [
 ['release_search_unavailable',0,'Release search interrupted'],
 ['release_search_incomplete',0,'Release search interrupted'],
 ['release_preflight_unavailable',0,'Checking releases again'],
 ['no_safe_release',3,'Searching releases'],
 ['season_pack_search_pending',3,'Searching releases']
])test('member progress distinguishes '+reason+' offset '+nextCandidateOffset,async t=>{
 const f=await fixture(t,{requested:[1,2],items:[pack()]});
 openHandoffLedger(f.dbPath).close();
 const queue=openAcquisitionRequestQueue(f.dbPath),progress=openRequestProgress(f.dbPath);
 try{
  const check=queue.claimNext({nowMs:NOW});
  queue.recordResult({requestId:f.requestId,pass:check.pass,state:'held',reason,nextCandidateOffset,checkedMs:NOW});
  const p=progress.read(f.requestId);
  assert.equal(requestPresentation(p,'series').stage,label,JSON.stringify(p));
  assert.equal(requestPresentation({...p,publicAvailability:'verified_recently',publicVerifiedTargets:1},'series').note,label);
  assert.equal(p.manualRecovery,undefined);
 }finally{progress.close();queue.close()}
});

test('the broad fallback still inspects unchanged labels after restart and never releases an owned target',async t=>{
 const f=await fixture(t,{episodes:3,requested:[1,2,3],owned:[1,2],registered:true,items:[release('old','[G] Example S01E01 1080p',[1])]});
 f.detail.format='TV Series';await f.run({candidateRound:6});assert.equal(f.inspected.length,0);
 f.reopen();await f.run({candidateRound:7});assert.ok(f.inspected.length);assert.equal(f.added.length,0);
});

for(const outage of [false,true])test('completed TV explicit Auto delegates without preview searches, outage='+outage,async t=>{
 const queries=[];
 const f=await fixture(t,{completed:true,requested:[1,2],registered:true,items:[pack()],
  observeSearch:({query,limit})=>{queries.push(query);if(outage&&limit===200)throw Error('preview unavailable')}});
 f.detail.format='TV Series';
 const control=f.selection.begin(f.requestId,'auto',f.selection.snapshot(f.requestId).revision);
 const result=await f.selection.auto(f.requestId,control.control.revision);
 const upfront=queries.length;
 const worker=await f.run({});
 t.diagnostic(JSON.stringify({queries,upfront,state:worker.state,result:result.state,reason:result.reason}));
 assert.equal(result.state,'updated');assert.equal(upfront,0);
 assert.deepEqual(queries,['Example batch','Example 01','Example','Example 2026','Example 01-02','Example 02']);
 assert.equal(worker.state,'stopped_observed');assert.equal(f.added.length,1);
});
test('completed TV Auto survives closure before any interactive follow-up',async t=>{
 const f=await fixture(t,{completed:true,requested:[1,2],registered:true,items:[pack()],
  saveThrough:({requests,detail})=>{
   detail.format='TV Series';
   return createHeldRequestSubmitter({ledger:requests,confirmKnownTitle:async()=>true,
    authorizeRequester:()=>({active:true,adultAllowed:true}),loadDetail:async()=>detail,
    now:()=>NOW,today:()=> '2026-11-23'})({requesterId:1,anidbId:42,scope:'installment',requestKey:'desired',releaseMode:'auto_review'});
  }});
 f.reopen();assert.notEqual(f.selection.snapshot(f.requestId).phase,'selecting');const worker=await f.run({});
 assert.equal(worker.state,'stopped_observed',JSON.stringify(worker));assert.equal(f.added.length,1);
});
test('watch avoids known earlier episodes before descriptor and prediction',async t=>{
 const f=await fixture(t,{episodes:3,requested:[1,2,3],owned:[1,2],registered:true,
  items:[release('old','[G] Example S01E01 1080p',[1]),release('other','[G] Example - 02 [1080p]',[2])]});
 f.detail.format='TV Series';
 const worker=await f.run({});
 t.diagnostic(JSON.stringify({reason:worker.reason,inspected:f.inspected.length,previews:f.previews.length}));
 assert.equal(worker.reason,'no_safe_release');assert.equal(f.inspected.length,0);assert.equal(f.added.length,0);
});

test('current complete proof supersedes storage wait only for the covered targets',()=>{
 const p={targetCount:10,publicVerifiedTargets:10,publicAvailability:'verified_recently',state:'identifying',storageWait:true};
 for(const kind of ['series','movie']){
   assert.equal(requestPresentation(p,kind).stage,'Ready to watch');
   for(const change of [{publicAvailability:'unverified'},{publicVerifiedTargets:9},{publicVerifiedTargets:11}]){
     assert.equal(requestPresentation({...p,...change},kind).stage,'Waiting for storage');
   }
 }
 assert.match(supplyExplanation({supply:['verification']}),/pre-download verification/);
});
