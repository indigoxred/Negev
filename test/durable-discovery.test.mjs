import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {createHeldRequestSubmitter} from '../src/requests/submit-held-request.mjs';

const pack=()=>release('pack','[G] Example Batch 1080p',[1,2],20);

import {openHandoffLedger} from './helpers/historical-handoff-ledger.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';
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

for(const empty of [true,false])test('idle cursor wraps cannot strand a later missing episode after '+(empty?'empty search':'exhausted offers'),async t=>{
 const queries=[],requested=Array.from({length:10},(_,i)=>i+1);
 const f=await fixture(t,{native:true,completed:true,episodes:10,requested,owned:requested.slice(0,6),
  observeSearch:({query})=>queries.push(query),
  items:[release('wanted','[G] Example S01E08 [1080p]',[8]),release('old','[G] Example S01E02 [1080p]',[2])],
  visibleCandidate:(item,query)=>item.guid==='wanted'?query.endsWith(' 08'):!empty});
 f.detail.format='TV Series';
 let at=NOW,passes=[];
 for(let round=0;round<2;round++){
  const queue=openAcquisitionRequestQueue(f.dbPath);
  try{
   const worker=createAcquisitionPageWorker({queue,limit:1,slots:2,now:()=>at,processRequest:async input=>{
    passes.push(input.pass);f.setClock(at);const result=await f.run(input);at+=1000;return result;
   }});
   queries.length=0;
   await worker.runOnce();
   assert.ok(queries.length<=16);
   if(round===0){
    assert.equal(queue.getResult(f.requestId).reason,empty?'no_release_candidates':'no_safe_release');
    assert.equal(f.added.length,0);
    // One request slot every three 15s stages, with no other work for 30 minutes.
    for(let tick=1;tick<=40;tick++){
     at=NOW+tick*45000;
     assert.equal((await worker.runOnce()).state,'pass_complete');
    }
    at+=45000;
   }
  }finally{queue.close();}
  f.reopen();
 }
 assert.deepEqual(passes,[1,41]);
 assert.deepEqual(f.added,['wanted']);
 await f.runStart(1);
 assert.equal(f.started.length,1);
});

test('ordinary targeted search rotates only on a committed final negative page',async t=>{
 const f=await fixture(t,{native:true,completed:true,episodes:3,requested:[1,2,3],items:[]});
 let at=NOW;
 for(const [reason,offset,round] of [['no_safe_release',2,0],['release_search_incomplete',0,0],
  ['no_release_candidates',0,1],['no_safe_release',0,2]]){
  const queue=openAcquisitionRequestQueue(f.dbPath);
  try{
   const claim=queue.claimNext({nowMs:at,priorityRequestId:f.requestId});
   assert.equal(claim.requestId,f.requestId);
   const result={requestId:f.requestId,pass:claim.pass,state:'held',reason,checkedMs:at,
    nextCandidateOffset:offset,nextCandidateFingerprint:offset?'a'.repeat(64):null};
   assert.equal(queue.recordResult(result).state,'recorded');
   assert.equal(queue.recordResult(result).reason,'stale_claim');
   assert.equal(queue.getCandidateRound(f.requestId),round);
  }finally{queue.close();}
  at+=3600000;
 }
});

import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {paceListingSearch} from '../src/acquisition/discovery-budget.mjs';

for(const completed of [true,false])for(const kind of ['empty','zero','wrong','pack','winner','cooldown','empty-cooldown','late-recovery'])
test('failed required search with '+kind+' on '+(completed?'completed':'airing')+' series',async t=>{
 let now=NOW,calls=0,failed=false,missingQuery;
 const search=paceListingSearch(searchReleaseCandidates,()=>now,async()=>{});
 const f=await fixture(t,{native:true,completed,episodes:2,requested:[1,2],aliases:['Alternate'],
  items:kind.startsWith('empty')?[]:[kind==='winner'&&completed?release('single','[G] Example Batch 1080p',[1,2]):['pack','late-recovery'].includes(kind)?release('pack','[G] Example Batch 1080p',[6,7]):
    release('single','[G] Example S01E01 [1080p]',[kind==='wrong'?6:1],['zero','cooldown'].includes(kind)?0:15)],
  searchWith:(input,rows)=>search({...input,baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',indexerIds:[3],
   fetchImpl:async()=>{
    if(++calls===2)missingQuery=input.query;
    if(input.query===missingQuery && (!completed||kind!=='late-recovery'||!failed)){failed=true;return new Response(null,{status:503,headers:kind.endsWith('cooldown')?{'Retry-After':'240'}:{}});}
    return Response.json(rows);
   }})});
 f.detail.format='TV Series';
 let queue=openAcquisitionRequestQueue(f.dbPath);
 try{
  const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>now,processRequest:input=>f.run(input)});
  for(let i=0;i<10;i++){
   f.setClock(now);
   await worker.runOnce();
   const row=queue.getResult(f.requestId);
   if(row.nextDueMs>now||f.added.length)break;
   now+=15000;
  }
  assert.ok(failed);
  if(kind==='winner'){assert.deepEqual(f.added,['single']);return;}
  queue.close();queue=openAcquisitionRequestQueue(f.dbPath);
  const row=queue.getResult(f.requestId);
  if(kind==='late-recovery'&&completed){assert.equal(row.reason,'no_safe_release');return;}
  assert.equal(row.reason,'release_search_incomplete');
  assert.equal(row.nextDueMs,kind.endsWith('cooldown')?NOW+240000:now+60000);
  assert.equal(queue.getCandidateRound(f.requestId),0);
  assert.equal(f.added.length,0);
 }finally{queue.close();}
});
for(const position of [60,49,50,51,100,115,59,58,25,26,30])test('completed season rotates through automatic listings to position '+position,async t=>{
 const requested=Array.from({length:12},(_,i)=>i+1),count=position>60?120:60;
 let at=NOW,calls=0,page=0;
 const queries=new Map();
 const f=await fixture(t,{native:true,completed:true,episodes:12,requested,
  indexerIds:position<=30?[3,4]:[3],items:Array.from({length:count},(_,i)=>release('offer'+String(i+1).padStart(2,'0'),'[Group'+i+'] Example Batch 1080p',
    i+1===position?requested:[...requested.slice(0,-1),99],position===59?30:count+30-i)),
  searchWith:(input,rows)=>searchReleaseCandidates({...input,baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',includeProxyUrl:true,indexerIds:position<=30?[3,4]:[3],
   fetchImpl:async()=>{
    if(!queries.has(input.query))queries.set(input.query,queries.size);
    if(position<=30){
     // One HTTP response with 30 offers per indexer. Only the first source
     // carries a viable pack, near the boundary of the fair 25/25 split.
     return Response.json(input.query==='Example'?rows.map((r,i)=>i<30?r:
      {...r,indexerId:4,downloadUrl:r.downloadUrl.replace('/3/','/4/')}):[]);
    }
    const offset=queries.get(input.query)*30;
    const bucket=rows.slice(offset,offset+30);
    if(position===58&&page)for(const row of bucket)if(row.guid==='offer58')row.seeders=112;
    if(position===59&&bucket.length){
     if(calls%2)bucket.reverse();
     bucket.push(bucket[0]);
    }
    return Response.json(bucket);
   }})});
 f.detail.format='TV Series';
 const outcomes=[];
 for(let i=0;i<160&&!f.added.length;i++){
  const queue=openAcquisitionRequestQueue(f.dbPath);
  try{
   const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:async input=>{
    page=input.candidateWindow;f.setClock(at);calls++;return f.run(input);
   }});
   await worker.runOnce();
   const row=queue.getResult(f.requestId);
   if(row.nextDueMs>at)outcomes.push([row.reason,queue.getCandidateRound(f.requestId),f.inspected.at(-1)]);
   at=Math.max(at+15000,row.nextDueMs??0);
  }finally{queue.close();}
  if(i%5===4 || outcomes.length&&position===58)f.reopen();
 }
 assert.deepEqual(f.added,['offer'+position],JSON.stringify({outcomes,calls,n:new Set(f.inspected).size,tail:f.previews.slice(-2)}));
 assert.equal(outcomes.filter(([reason])=>reason==='candidate_window_exhausted').length,position<=30?Number(position>25):Math.floor((position-1)/50));
 assert.ok(outcomes.every(([reason,round])=>round===0&&reason!=='no_safe_release'));
 f.reopen();await f.runStart(1);
 assert.equal(f.started.length,1);
});

for (const label of ['[S01E01] 1080p WEB','(S01E01v2) [720p]','S01E01 - 1080p WEB']) {
  test('compact earlier watch label defers only until the broad rotation '+label, async t=>{
    const f=await fixture(t,{episodes:3,requested:[1,2,3],owned:[1,2],registered:true,
      items:[release('old','[G] Example '+label,[1])]});
    f.detail.format='TV Series';
    for(const round of [6,7,8,15,16]){
      f.reopen();
      const before=f.inspected.length;
      await f.run({candidateRound:round});
      assert.equal(f.inspected.length>before,round%8===7,'round '+round);
      assert.equal(f.added.length,0);
    }
  });
}

import {coveredWatchSingle} from '../src/acquisition/release-preference.mjs';
test('watch rotation keeps disputed or unproved compact labels in the search',()=>{
  const check=(title,season=1,targetedEpisode=false)=>coveredWatchSingle(
    {title,targetedEpisode},new Set([1]),season,['Example']);
  for(const title of ['[OP-02] Example [S01E01] 1080p','[OP01] Example [S01E01] 1080p','[ED01] Example [S01E01] 1080p',
    '[ONA02] Example [S01E01] 1080p','[S02] Example [S01E01] 1080p','[Example] [S01E01] 1080p',
    'Example S01E01 - 03','Example [S01E01] 1080p - 03','Example [S01E01] [03] 1080p',
    'Example [S01E01] 1080p Batch','Example [S02E01] 1080p','Example [S01E03] 1080p',
    'Example [S01E01.5] 1080p','Example [S01E01] [S01E03] 1080p','Example [E01] 1080p',
    'Another Example [S01E01] 1080p','Example [S01E01] 1080p 2x03'])
    assert.equal(check(title),false,title);
  assert.equal(check('Example [S01E01] 1080p',1,true),false);
  assert.equal(check('Example [S02E01] 1080p',2),true);
  assert.equal(check('[Group2] Example [S01E01] 1080p'),true);
});
