import assert from 'node:assert/strict';
import test from 'node:test';
import { readAcquisitionAvailability, verifyCachedPositiveCoverage } from
  '../src/acquisition/verify-cached-positive-coverage.mjs';

const request = { anidbId: 42, kind: 'series',
  episodeIds: [1001, 1002] };
const cached = { verifiedTargets: 2, targetCount: 2,
  availableEpisodeIds: [1001, 1002] };

test('a deleted Shoko target loses its stale positive before search', async () => {
  const checked = await verifyCachedPositiveCoverage({ request, cached,
    readShoko: async ({ episodeId }) => episodeId === 1001
      ? { state: 'not_imported', anidbId: 42, episodeId }
      : { state: 'ok', complete: true, files: [{ fileId: 9 }] },
    readPublic: async () => ({ state: 'available' }) });
  assert.deepEqual(checked, { verifiedTargets: 1, targetCount: 2,
    availableEpisodeIds: [1002] });
});

test('a live Shoko file also needs current Plex availability', async () => {
  const checked = await verifyCachedPositiveCoverage({ request,
    cached: { verifiedTargets: 1, targetCount: 2,
      availableEpisodeIds: [1001] },
    readShoko: async () => ({ state: 'ok', complete: true,
      files: [{ fileId: 9 }] }),
    readPublic: async () => ({ state: 'available' }) });
  assert.deepEqual(checked, { verifiedTargets: 1, targetCount: 2,
    availableEpisodeIds: [1001] });
});

test('provider uncertainty cannot turn an old proof into permission to reacquire', async () => {
  const checked = await verifyCachedPositiveCoverage({ request, cached,
    readShoko: async () => ({ state: 'unavailable' }),
    readPublic: async () => ({ state: 'available' }) });
  assert.deepEqual(checked, { verifiedTargets: 0, targetCount: 2,
    availableEpisodeIds: [], uncertainEpisodeIds: [1001, 1002] });
});

test('one uncertain owned episode preserves other verified and independently missing targets', async () => {
  const checked = await verifyCachedPositiveCoverage({
    request: { ...request, episodeIds: [1001, 1002, 1003] },
    cached: { ...cached, targetCount: 3 },
    readShoko: async ({ episodeId }) => episodeId === 1001
      ? { state: 'unavailable' } : { state: 'ok', complete: true, files: [{ fileId: 9 }] },
    readPublic: async () => ({ state: 'available' }) });
  assert.deepEqual(checked, { verifiedTargets: 1, targetCount: 3,
    availableEpisodeIds: [1002], uncertainEpisodeIds: [1001] });
});

test('bounded positive checks reuse unchanged targets and invalidate only a changed episode', async () => {
  const cache = new Map(), calls = [];
  let changed = false;
  const options = { request, cached, cache, maxChecks: 1,
    now: () => 100,
    readRevision: ({ episodeId }) => changed && episodeId === 1001 ? 'new' : 'old',
    readShoko: async ({ episodeId }) => { calls.push(episodeId);
      return { state: 'ok', complete: true, files: [{ fileId: episodeId }] }; },
    readPublic: async () => ({ state: 'available' }) };
  const first = await verifyCachedPositiveCoverage(options);
  assert.deepEqual(first.uncertainEpisodeIds, [1002]);
  assert.equal(first.verifiedTargets, 1);
  assert.equal((await verifyCachedPositiveCoverage(options)).verifiedTargets, 2);
  assert.equal((await verifyCachedPositiveCoverage(options)).verifiedTargets, 2);
  assert.deepEqual(calls, [1001, 1002]);
  changed = true;
  await verifyCachedPositiveCoverage(options);
  assert.deepEqual(calls, [1001, 1002, 1001]);
});

test('known Shoko ownership without a saved playable proof is protected when Plex is uncertain', async () => {
  const result = await verifyCachedPositiveCoverage({ request,
    cached: { targetCount: 2, verifiedTargets: 0, availableEpisodeIds: [] },
    ownedEpisodeIds: [1001],
    readShoko: async () => ({ state: 'ok', complete: true, files: [{ fileId: 9 }] }),
    readPublic: async () => ({ state: 'unknown' }) });
  assert.deepEqual(result.uncertainEpisodeIds, [1001]);
  assert.equal(result.verifiedTargets, 0);
});

test('a repeatedly unavailable target cannot starve uninspected owned episodes', async () => {
  let nowMs = 100;
  const calls = [], cache = new Map();
  const options = { request, cached, cache, maxChecks: 1, now: () => nowMs,
    readShoko: async ({ episodeId }) => { calls.push(episodeId);
      return episodeId === 1001 ? { state: 'unavailable' } :
        { state: 'ok', complete: true, files: [{ fileId: 9 }] }; },
    readPublic: async () => ({ state: 'available' }) };
  await verifyCachedPositiveCoverage(options);
  nowMs += 10_000;
  const result = await verifyCachedPositiveCoverage(options);
  assert.deepEqual(calls, [1001, 1002]);
  assert.deepEqual(result.availableEpisodeIds, [1002]);
  assert.deepEqual(result.uncertainEpisodeIds, [1001]);
});

test('only budget-deferred episodes request a continuation; actual uncertainty remains protected',async()=>{
 const cache=new Map();let clock=100;const options={request,cached,cache,maxChecks:1,now:()=>clock,readShoko:async({episodeId})=>episodeId===1001?{state:'unavailable'}:{state:'ok',complete:true,files:[{fileId:9}]},readPublic:async()=>({state:'available'})};
 const first=await verifyCachedPositiveCoverage(options);assert.deepEqual(first.pendingEpisodeIds,[1002]);assert.deepEqual(first.uncertainEpisodeIds,[1001,1002]);clock+=1000;
 const second=await verifyCachedPositiveCoverage(options);assert.equal(second.pendingEpisodeIds,undefined);assert.deepEqual(second.availableEpisodeIds,[1002]);assert.deepEqual(second.uncertainEpisodeIds,[1001]);
});

test('expired uncertainty is visited work, never usable availability or a fresh continuation',async()=>{
 const cache=new Map();let clock=100;const ids=Array.from({length:32},(_,i)=>1001+i),r={anidbId:42,kind:'series',episodeIds:ids},calls=[];const options={request:r,cached:{targetCount:32,verifiedTargets:32,availableEpisodeIds:ids},cache,maxChecks:1,now:()=>clock,readShoko:async({episodeId})=>{calls.push(episodeId);return {state:'unavailable'}},readPublic:async()=>{throw Error('no positive proof')}};
 let result;for(let i=0;i<32;i++){result=await verifyCachedPositiveCoverage(options);clock+=1000;}
 assert.equal(calls.length,32);assert.equal(result.pendingEpisodeIds,undefined);assert.equal(result.verifiedTargets,0);assert.equal(result.uncertainEpisodeIds.length,32);
 clock+=1800000;await verifyCachedPositiveCoverage(options);assert.equal(calls.length,33,'a later scheduled pass obtains fresh evidence');
});

test('changed revisions and scope are revisited without extending expired proof',async()=>{
 const cache=new Map();let clock=100,revision=0;const calls=[];const options={request,cached,cache,maxChecks:1,now:()=>clock,readRevision:({episodeId})=>episodeId===1001?revision:0,readShoko:async({episodeId})=>{calls.push(episodeId);return {state:'unavailable'}},readPublic:async()=>({state:'unknown'})};
 await verifyCachedPositiveCoverage(options);clock+=6000;revision++;await verifyCachedPositiveCoverage(options);assert.ok(calls.includes(1001));const end=await verifyCachedPositiveCoverage(options);assert.equal(end.pendingEpisodeIds,undefined);assert.equal(end.verifiedTargets,0);
 const extra={...request,episodeIds:[...request.episodeIds,1003]};await verifyCachedPositiveCoverage({...options,request:extra,cached:{targetCount:3,verifiedTargets:3,availableEpisodeIds:extra.episodeIds}});assert.ok(calls.includes(1003));
});

test('a slow coverage pass stops rapid continuation at its bounded deadline while retaining uncertainty',async()=>{
 const cache=new Map();let clock=100;const calls=[];const options={request,cached,cache,maxChecks:1,now:()=>clock,readShoko:async({episodeId})=>{calls.push(episodeId);return {state:'unavailable'}},readPublic:async()=>({state:'unknown'})};await verifyCachedPositiveCoverage(options);clock+=900001;const r=await verifyCachedPositiveCoverage(options);assert.equal(r.pendingEpisodeIds,undefined);assert.equal(r.uncertainEpisodeIds.length,2);assert.equal(calls.length,1);
});

test('sweep capacity cannot discard active progress and restart provider reads forever',async()=>{
 const cache=new Map();let calls=0;const options={request,cached,cache,maxChecks:1,now:()=>100,readShoko:async()=>{calls++;return {state:'unavailable'}},readPublic:async()=>({state:'unknown'})};
 for(let id=1;id<=64;id++)await verifyCachedPositiveCoverage({...options,request:{...request,id,anidbId:42+id}});
 const overflow=await verifyCachedPositiveCoverage({...options,request:{...request,id:65,anidbId:107}});assert.equal(overflow.pendingEpisodeIds,undefined);assert.equal(overflow.uncertainEpisodeIds.length,2);assert.equal(calls,64);
 const first=await verifyCachedPositiveCoverage({...options,request:{...request,id:1,anidbId:43}});assert.equal(first.pendingEpisodeIds,undefined);assert.equal(calls,65);
});

test('incomplete Shoko siblings permit exact public proof but never absence', async()=>{
 for(const state of ['available','unknown']){
 const result=await verifyCachedPositiveCoverage({request,cached,readShoko:async()=>({state:'ok',complete:false,files:[{fileId:9}]}),readPublic:async()=>({state})});
 assert.equal(result.verifiedTargets,state==='available'?2:0);assert.deepEqual(result.uncertainEpisodeIds??[],state==='available'?[]:[1001,1002]);
 }
 const result=await verifyCachedPositiveCoverage({request,cached,readShoko:async()=>({state:'ok',complete:false,files:[]}),readPublic:async()=>{throw Error('empty response cannot prove availability')}});
 assert.deepEqual(result.uncertainEpisodeIds,[1001,1002]);
});

for(const state of ['available','absent'])for(const change of ['expiry','revision','eviction','clock reversal']){
 test('a sibling read cannot return stale '+state+' after '+change, async()=>{
  let clock=1000,revision=1;
  const cache=new Map();
  const options={cache,now:()=>clock,readRevision:({episodeId})=>episodeId===1001?revision:1,
   readShoko:async({episodeId})=>{
    if(episodeId===1002){
     await new Promise(resolve=>setImmediate(resolve));
     if(change==='expiry')clock+=25;
     if(change==='clock reversal')clock--;
     if(change==='revision')revision++;
     if(change==='eviction')cache.clear();
     return {state:'not_imported'};
    }
    return state==='absent'?{state:'not_imported'}:{state:'ok',complete:true,files:[{fileId:9}]};
   },readPublic:async()=>({state:'available'})};
  if(change==='expiry'){
    await verifyCachedPositiveCoverage({...options,request:{...request,episodeIds:[1001]},
      cached:{targetCount:1,verifiedTargets:1,availableEpisodeIds:[1001]}});
    clock=1000+(state==='available'?300000:10000)-10;
  }
  const result=await verifyCachedPositiveCoverage({...options,request,cached});
  assert.deepEqual(result.availableEpisodeIds,[]);
  // The sibling itself also finished before its read started after reversal.
  assert.deepEqual(result.uncertainEpisodeIds,change==='clock reversal'?[1001,1002]:[1001]);
  assert.equal(result.pendingEpisodeIds,undefined);
 });
}


for(const state of ['available','absent']){
 test('a clock correction cannot extend '+state+' evidence into the past',async()=>{
   const target={anidbId:42,kind:'series',episodeId:1001};
   let clock=500000,reads=0;
   const options={cache:new Map(),now:()=>clock,request:{...request,episodeIds:[1001]},
     cached:{targetCount:1,verifiedTargets:1,availableEpisodeIds:[1001]},
     readRevision:()=>1,readWitnessVersion:()=>1,isWitnessCurrent:()=>true,
     readShoko:async()=>{
       if(++reads>1)return {state:'unavailable'};
       return state==='absent'?{state:'not_imported'}:{state:'ok',complete:true,files:[{fileId:9}]};
     },
     readPublic:async()=>({state:'available',proof:{fileId:9,presentation:'exact'}})};
   const first=await verifyCachedPositiveCoverage(options);
   assert.deepEqual(await verifyCachedPositiveCoverage(options),first);
   const display=()=>readAcquisitionAvailability({...options,target,nowMs:clock});
   assert.equal(display()?.state,state==='available'?'available':undefined);
   assert.equal(reads,1);
   clock--;
   assert.equal(display(),null);
   const after=await verifyCachedPositiveCoverage(options);
   assert.deepEqual(after.availableEpisodeIds,[]);
   assert.deepEqual(after.uncertainEpisodeIds,[1001]);
   assert.equal(reads,2);
   assert.deepEqual(await verifyCachedPositiveCoverage(options),after);
   assert.equal(reads,2);
 });
}

for(const state of ['available','not_imported','historical_gap']){
 test('an observation finishing before it began is uncertain for '+state,async()=>{
   let clock=500000;
   const options={cache:new Map(),now:()=>clock,request:{...request,episodeIds:[1001]},
     cached:{targetCount:1,verifiedTargets:1,availableEpisodeIds:[1001]},ownedEpisodeIds:[1001],
     readRevision:()=>1,readWitnessVersion:()=>1,isWitnessCurrent:()=>true,
     readShoko:async()=>{
       clock--;
       return state==='available'?{state:'ok',complete:true,files:[{fileId:9}]}:
         {state,anidbId:42,episodeId:1001};
     },
     readPublic:async()=>({state:'available',proof:{fileId:9}})};
   const result=await verifyCachedPositiveCoverage(options);
   assert.deepEqual(result.availableEpisodeIds,[]);
   assert.deepEqual(result.uncertainEpisodeIds,[1001]);
   assert.equal(readAcquisitionAvailability({...options,target:{...request,episodeId:1001},nowMs:clock}),null);
 });
}
