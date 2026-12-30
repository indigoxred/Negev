import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from '../test/helpers/season-workflow.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {paceListingSearch} from '../src/acquisition/discovery-budget.mjs';
for(const status of [429,503])for(const partial of [false,true])for(const seconds of [240,7200,7201,21600,86400,86401])test('deadline across restart '+[status,partial,seconds],async t=>{
 let now=NOW,calls=0;
 const fresh=()=>paceListingSearch(searchReleaseCandidates,()=>now,async()=>{});
 let search=fresh();
 const f=await fixture(t,{native:true,completed:true,episodes:2,requested:[1,2],aliases:['Alternate'],items:[],
   searchWith:(input,rows)=>search({...input,baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',indexerIds:[3],fetchImpl:async()=>{
    calls++;
    if(calls===1 && partial)return Response.json(rows);
    return new Response(null,{status,headers:{'Retry-After':String(seconds)}});
   }})});
 f.detail.format='TV Series';
 async function turn() {
   f.setClock(now);
   const q=openAcquisitionRequestQueue(f.dbPath);
   try{
    const worker=createAcquisitionPageWorker({queue:q,limit:1,now:()=>now,processRequest:input=>f.run(input)});
    const pass=await worker.runOnce();if(pass.state==='pass_complete')await worker.runOnce();return q.getResult(f.requestId)
   }finally{q.close();f.reopen();}
 }
 const row=await turn(); const count=calls;
 search=fresh();
 now=NOW+Math.min(7200000,seconds*1000-1);
 const after=await turn();

 assert.equal(count,partial?2:1);assert.equal(calls,count);
 assert.equal(row.reason,partial?'release_search_incomplete':'release_search_unavailable');
 assert.equal(row.nextDueMs,NOW+Math.max(partial?60000:300000,Math.min(86400,seconds)*1000));
 assert.equal(after.nextDueMs,row.nextDueMs);
 assert.equal(f.added.length,0);
 now=row.nextDueMs;await turn();assert.ok(calls>count);
});

test('only held listing interruptions can carry a retry beyond two hours',async t=>{
 const f=await fixture(t,{native:true,completed:true,episodes:2,requested:[1,2],items:[]});
 const q=openAcquisitionRequestQueue(f.dbPath);
 try{
   const {pass}=q.claimNext({nowMs:NOW});
   const record=(reason,delay)=>q.recordResult({requestId:f.requestId,pass,state:'held',
     reason,checkedMs:NOW,retryAtMs:NOW+delay});
   for(const reason of ['preferred_group_wait','no_safe_release','release_preflight_unavailable'])
     assert.throws(()=>record(reason,7200001),TypeError);
   for(const reason of ['release_search_incomplete','release_search_unavailable'])
     assert.throws(()=>record(reason,86400001),TypeError);
   assert.equal(record('preferred_group_wait',7200000).state,'recorded');
 }finally{q.close()}
});
