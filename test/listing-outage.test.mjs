import test from 'node:test';
import assert from 'node:assert/strict';
import {paceListingSearch} from '../src/acquisition/discovery-budget.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {fixture,NOW} from './helpers/season-workflow.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openHandoffLedger} from './helpers/historical-handoff-ledger.mjs';

function setup(response){
  let ms=NOW;
  const calls=[],now=()=>ms,pause=async n=>{ms+=n};
  const paced=paceListingSearch(searchReleaseCandidates,now,pause);
  const read=(ids=[5,6],query='Example')=>paced({baseUrl:'http://example.invalid',apiKey:'private',
    query,indexerIds:ids,fetchImpl:async()=>{calls.push(ids);return response(calls.length)}});
  return {calls,read,now,pause};
}

test('explicit cooldown applies inside the serialized turn to the exact search scope only',async()=>{
  const x=setup(n=>n===1?new Response('private',{status:429,headers:{'Retry-After':'900'}}):Response.json([]));
  const [failure,blocked,other]=await Promise.all([x.read(),x.read([6,5],'Alias'),x.read([5])]);
  assert.equal(failure.retryAfterMs,900000);
  assert.equal(blocked.deferred,true);
  assert.equal(other.state,'candidates');
  assert.equal(x.calls.length,2);
  await x.pause(900000);
  assert.deepEqual((await x.read()).items,[]);
});

test('repeated gateway failures suppress a burst, not a later retry or independent indexer',async()=>{
  const x=setup(n=>n<=3?new Response(null,{status:503}):Response.json([]));
  for(let i=0;i<16;i++)assert.equal((await x.read()).state,'unavailable');
  assert.equal(x.calls.length,3);
  assert.equal((await x.read([11])).state,'candidates');
  await x.pause(31000);
  assert.equal((await x.read()).state,'candidates');
});

test('timeouts are bounded, empty responses reset the streak and invalid headers do not impose a deadline',async()=>{
  const x=setup(n=>{
    if(n===3)return Response.json([]);
    if(n===4)return new Response(null,{status:429,headers:{'Retry-After':'-10'}});
    throw new DOMException('private','TimeoutError');
  });
  for(let i=1;i<=7;i++){
    const r=await x.read();
    assert.equal(r.deferred,undefined);
    if(i===3)assert.deepEqual(r.items,[]);
    if(i===4)assert.equal(r.retryAfterMs,undefined);
  }
  assert.equal((await x.read()).deferred,true);
  assert.equal(x.calls.length,7);
});

test('transport exceptions never disclose request data or combine different failure streaks',async()=>{
  const x=setup(n=>{
    if(n<=2)return new Response('private',{status:500});
    throw new TypeError('private');
  });
  for(let n=0;n<5;n++)assert.equal((await x.read()).deferred,undefined);
  const blocked=await x.read();
  assert.equal(blocked.deferred,true);
  assert.equal(blocked.transportFailure,true);
  assert.ok(!JSON.stringify(blocked).includes('private'));
});

test('HTTP date is honored and query-specific 400 errors never cool other aliases',async()=>{
  const x=setup(n=>new Response(null,{status:n<5?400:503,
    headers:{'Retry-After':new Date(Date.now()+600_000).toUTCString()}}));
  for(let i=0;i<4;i++)assert.equal((await x.read()).retryAfterMs,undefined);
  assert.ok((await x.read()).retryAfterMs>590_000);
  assert.equal((await x.read()).deferred,true);
});

test('unavailable discovery carries only safe diagnostics and a bounded deadline',async()=>{
  const x=setup(()=>new Response('private',{status:503,headers:{'Retry-After':'999999'}}));
  const events=[];
  const discover=createRequestCandidateDiscovery({readRequest:()=>({id:12,requesterId:1,anidbId:1234,
    kind:'series',episodeIds:[1001],status:'held'}),loadDetail:async()=>({state:'details',anidbId:1234,
    page:1,total:1,title:'Canonical Anime',kind:'series',restricted:false,complete:true,nextPage:null,
    episodes:[{id:1001,number:1,type:'Episode',title:'First'}]}),releaseQueries:()=>['Other Name'],
    recordDecision:e=>events.push(e),now:x.now,pause:x.pause,searchReleases:()=>x.read()});
  const held=await discover({requestId:12,searchTargetEpisodeId:1001});
  assert.equal(held.reason,'release_search_unavailable');
  assert.equal(held.retryAtMs,NOW+86_400_000);
  assert.equal(x.calls.length,1);
  assert.deepEqual(events.find(e=>e.stage==='query').details.slice(1),[503,0,86400000,1]);
  assert.ok(!JSON.stringify([events,held]).includes('private'));
});

test('search outage preserves durable inspection offset and does not shorten the normal retry',async t=>{
  const f=await fixture(t,{requested:[1,2],items:[]});
  openHandoffLedger(f.dbPath).close();
  let q=openAcquisitionRequestQueue(f.dbPath);
  try{
    const claim=q.claimNext({nowMs:NOW});
    q.recordResult({requestId:f.requestId,pass:claim.pass,state:'held',reason:'season_pack_search_pending',
      checkedMs:NOW,nextCandidateOffset:7,nextCandidateFingerprint:'a'.repeat(64)});
    const at=NOW+3600000;
    const retry=q.claimNext({nowMs:at,priorityRequestId:f.requestId});
    assert.equal(retry.candidateOffset,7);
    q.recordResult({requestId:f.requestId,pass:retry.pass,state:'held',reason:'release_search_unavailable',
      checkedMs:at,retryAtMs:at+900000});
    q.close();q=openAcquisitionRequestQueue(f.dbPath);
    const result=q.getResult(f.requestId);
    assert.equal(result.nextDueMs,at+900000);
    assert.equal(result.candidateOffset,7);
    assert.equal(result.candidateFingerprint,'a'.repeat(64));
    const again=q.claimNext({nowMs:at+900000,priorityRequestId:f.requestId});
    q.recordResult({requestId:f.requestId,pass:again.pass,state:'held',reason:'release_search_unavailable',
      checkedMs:at+900000,retryAtMs:at+901000});
    assert.equal(q.getResult(f.requestId).nextDueMs,at+1200000);
  }finally{q.close()}
});
