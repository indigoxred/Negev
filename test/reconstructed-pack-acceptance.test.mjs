import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, release } from './helpers/season-workflow.mjs';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createRequestCompletionReader} from '../src/requests/request-completion-history.mjs';

// Reconstructed intended behavior, not a claim to have recovered the lost ZIP.
for(const count of [6,12,24,60])for(const pattern of ['empty','last_missing','alternating']){
 test(`reconstructed ordinary ${count}-episode season / ${pattern} dispatches exact missing files once`,async t=>{
  const numbers=Array.from({length:count},(_,i)=>i+1);
  const owned=pattern==='empty'?[]:pattern==='last_missing'?numbers.slice(0,-1):numbers.filter(n=>n%2===0);
  const missing=numbers.filter(n=>!owned.includes(n));
  // Large batches use the deployed pure-move path. Legacy-copy cap controls
  // separately prove that a 51-file selection remains held before dispatch.
  const f=await fixture(t,{episodes:count,requested:numbers,owned,completed:true,registered:true,pureMode:count>50,
    items:[release('batch','[G] Example Complete BD 1080p Batch',numbers)]});
  const result=await f.run();assert.equal(result.state,'stopped_observed',JSON.stringify({result,previews:f.previews}));
  assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds,numbers.map(n=>1000+n),'saved full scope survives narrowing');
  assert.deepEqual(f.acquisitions.getAttempt(result.attemptId).episodeIds,missing.map(n=>1000+n));
  f.reopen();assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
  assert.deepEqual(f.startPriorities[0].map(file=>file.priority),numbers.map(n=>owned.includes(n)?0:1));
  assert.deepEqual(f.added,['batch']);assert.deepEqual(f.started,['batch']);
  f.reopen();await f.runStart(result.attemptId);await f.run();
  assert.equal(f.added.length,1);assert.equal(f.started.length,1);
 });
}

for(const manual of [false,true])test(`reconstructed absolute suffix uses full metainfo context / ${manual?'manual':'Auto'}`,async t=>{
 const f=await fixture(t,{title:'Example Season 2',episodes:6,requested:[1,2,3,4,5,6],owned:[1,2],
   completed:true,registered:true,prequelEpisodes:24,prediction:false,
   items:[release('absolute','[G] Example Season 2 BD 1080p Batch',[25,26,27,28,29,30])]});
 if(manual){
   const control=f.requests.getReleaseControl(f.requestId,201);
   assert.equal(f.selection.begin(f.requestId,'manual',control.revision).state,'updated');
   const listing=await f.selection.search(f.requestId);
   assert.ok(listing.items?.length,JSON.stringify(listing));
   const chosen=await f.selection.choose(f.requestId,listing.items[0].token,f.requests.getReleaseControl(f.requestId,201).revision);
   assert.equal(chosen.state,'updated',JSON.stringify(chosen));
 }
 const result=await f.run();assert.equal(result.state,'stopped_observed',JSON.stringify({result,previews:f.previews}));
 assert.deepEqual(f.acquisitions.getAttempt(result.attemptId).episodeIds,[1003,1004,1005,1006]);
 f.reopen();assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
 assert.deepEqual(f.startPriorities[0].map(file=>file.priority),[0,0,1,1,1,1]);
 assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds,[1001,1002,1003,1004,1005,1006]);
 assert.deepEqual(f.added,['absolute']);assert.deepEqual(f.started,['absolute']);
});

test('reconstructed changed absolute context advances Auto to an actual usable alternative',async t=>{
 const f=await fixture(t,{title:'Example Season 2',episodes:6,requested:[1,2,3,4,5,6],owned:[1,2],
   completed:true,registered:true,prediction:false,
   items:[release('unproved','[G] Example Season 2 BD 1080p Batch',[25,26,27,28,29,30]),
     release('relative','[G] Example Season 2 BD 1080p Batch',[1,2,3,4,5,6])]});
 let result;
 for(let pass=1;pass<=5;pass++){
   result=await f.run({pass});if(result.state==='stopped_observed')break;
 }
 assert.equal(result.state,'stopped_observed',JSON.stringify({result,previews:f.previews}));
 f.reopen();assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
 assert.deepEqual(f.added,['relative']);assert.deepEqual(f.started,['relative']);
 assert.deepEqual(f.startPriorities[0].map(file=>file.priority),[0,0,1,1,1,1]);
});

test('reconstructed combined physical video is never split around an owned episode',async t=>{
 const f=await fixture(t,{episodes:6,requested:[1,2,3,4,5,6],owned:[1],completed:true,registered:true,prediction:false,
   items:[{...release('combined','[G] Example Complete BD 1080p Batch'),names:['Example - 01-02.mkv',...release('rest','unused',[3,4,5,6]).names]}]});
 for(let pass=1;pass<=3;pass++)assert.equal((await f.run({pass})).state,'held');
 assert.deepEqual(f.added,[]);assert.deepEqual(f.started,[]);
 assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds,[1001,1002,1003,1004,1005,1006]);
});

test('reconstructed cold full physical public proof waits for a withdrawn card and completes on restoration',async t=>{
 let f,withdrawn=true;const numbers=[1,2,3,4,5,6];
 const coverageReader=async request=>{
   const availableEpisodeIds=[],uncertainEpisodeIds=[];
   for(const episodeId of request.episodeIds){
     const fileId=episodeId+1000,name=episodeId+'.mkv';
     const observed=await observeKnownCardAvailability({target:{anidbId:42,episodeId,kind:'series'},
       shoko:{state:'ok',complete:true,shokoEpisodeId:episodeId,shokoSeriesId:99,
         files:[{fileId,anidbId:42,anidbFileId:fileId,episodeIds:[episodeId],coverage:[{episodeId,start:0,end:100}],size:1000,sourcePaths:['/pure/'+name]}]},
       plex:{state:'ok',complete:true,parts:withdrawn&&episodeId===1006?[]:[{cardType:'episode',
         itemGuid:'tv.plex.agents.custom.shoko://episode/e'+episodeId,showGuid:'tv.plex.agents.custom.shoko://show/99',
         libraryId:102,ratingKey:episodeId,partId:fileId,mediaId:fileId,partIndex:0,partCount:1,size:1000,plexPath:'/plex/'+name}]},
       publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:path.join(f.root,'library')},plexMount:{appRoot:'/plex',localRoot:path.join(f.root,'library')}});
     (observed.state==='available'?availableEpisodeIds:uncertainEpisodeIds).push(episodeId);
   }
   return {targetCount:request.episodeIds.length,verifiedTargets:availableEpisodeIds.length,availableEpisodeIds,uncertainEpisodeIds};
 };
 f=await fixture(t,{episodes:6,requested:numbers,completed:true,registered:true,coverageReader,
   items:[release('unused','[G] Example Complete BD 1080p Batch',numbers)]});
 await mkdir(path.join(f.root,'library'));
 for(const id of f.requests.getRequest(f.requestId).episodeIds)await writeFile(path.join(f.root,'library',id+'.mkv'),Buffer.alloc(1000,1));
 let queue=openAcquisitionRequestQueue(f.dbPath),clock=Date.UTC(2026,10,29);
 const run=()=>createAcquisitionPageWorker({queue,processRequest:input=>f.run(input),limit:1,now:()=>clock}).runOnce({priorityRequestId:f.requestId});
 let db=new DatabaseSync(f.dbPath);
 try{
 assert.notEqual((await run()).results[0]?.reason,'request_fully_available');
 assert.equal(createRequestCompletionReader(db)(f.requestId),false);
 assert.deepEqual(f.added,[]);assert.deepEqual(f.started,[]);
 clock=Math.max(clock+1,queue.getResult(f.requestId).nextDueMs??clock+86400000);
 queue.close();db.close();f.reopen();queue=openAcquisitionRequestQueue(f.dbPath);db=new DatabaseSync(f.dbPath);withdrawn=false;f.setClock(clock);
 assert.equal((await run()).results[0]?.reason,'request_fully_available');
 assert.equal(createRequestCompletionReader(db)(f.requestId),true,'durable full-scope completion, not only a processor return');
 assert.deepEqual(f.added,[]);assert.deepEqual(f.started,[]);
 assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds,numbers.map(n=>1000+n));
 }finally{queue.close();db.close();}
});
