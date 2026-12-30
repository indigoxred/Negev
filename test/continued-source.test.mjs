import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';
test('one populated provider can resume at 51 after restart and reranking',async t=>{
 const target=51,count=51,sources=[3];
 const requested=[1,2,3];
 let at=NOW;const statistics={window:0,max:0};
 const items=Array.from({length:count},(_,i)=>{
  const label='[Rain'+(i+1)+'] ';
  const x=release('pack'+(i+1),label+'Example S01 Complete Batch 1080p',i+1===target?requested:[81,82,83],count+30-i);
  x.names=x.names.map(x=>label+x);return x;
 });
 const f=await fixture(t,{native:true,completed:true,indexerIds:sources,episodes:3,requested,items,searchWith:(input,rows)=>searchReleaseCandidates({...input,
  indexerIds:sources,baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',includeProxyUrl:true,fetchImpl:async url=>{
   assert.equal(new URL(url).searchParams.get('limit'),'50');
   if(statistics.window)rows=rows.slice().reverse().map(row=>row.guid==='pack51'?{...row,seeders:112}:row);
   return Response.json(input.query==='Example'?rows:[]);
  }})});
 f.detail.format='TV Series';
 for(let i=0;i<100&&!f.added.length;i++){
 const q=openAcquisitionRequestQueue(f.dbPath);
 try{
  const worker=createAcquisitionPageWorker({queue:q,limit:1,now:()=>at,processRequest:async input=>{
    f.setClock(at);
    const start=f.inspected.length;const r=await f.run(input);
    statistics.max=Math.max(statistics.max,f.inspected.length-start);
    if(r.reason==='candidate_window_exhausted')statistics.window++;
    return r;
  }});
  await worker.runOnce();
  const h=q.getResult(f.requestId);
  if(h.reason==='no_safe_release'&&h.nextDueMs-at>120000)break;
  at=Math.max(at+1000,h.nextDueMs??0);
 }finally{q.close()}
 f.reopen();
 }
 if(f.added.length){f.reopen();await f.runStart(1);f.reopen();await f.runStart(1)}
 assert.deepEqual(f.started,['pack51']);
 assert.deepEqual(f.added,f.started);
 assert.ok(statistics.max<=5);
 assert.equal(statistics.window,1);
 assert.equal(new Set(f.inspected).size,51);
});

for(const [sources,count] of [[[3],101],[[3,4],51],[[3,4],125]]) {
 test('same response preserves the first page and fair bounded continuation: '+sources+' x '+count,async()=>{
   const rows=sources.flatMap(indexerId=>Array.from({length:count},(_,i)=>({
     indexerId,guid:indexerId+'-'+i,protocol:'torrent',seeders:500-i,size:100000,
     title:'[Group'+i+'] Example S01 Complete Batch 1080p'
   })));
   let calls=0;
   const read=includeRemaining=>searchReleaseCandidates({baseUrl:'http://example.invalid/',apiKey:'fixture',
     query:'Example',indexerIds:sources,limit:50,preferSeasonPack:true,includeRemaining,
     fetchImpl:async url=>{calls++;assert.equal(new URL(url).searchParams.get('limit'),'50');return Response.json(rows);}});
   const original=await read(false);
   const continued=await read(true);
   assert.equal(calls,2);
   assert.equal(original.items.length,50);
   assert.deepEqual(continued.items,original.items);
   const all=continued.items.concat(continued.remainingItems);
   const length=Math.min(200,rows.length);
   assert.equal(all.length,length);
   assert.equal(new Set(all.map(row=>row.guid)).size,length);
   for(const id of sources)assert.equal(all.filter(row=>row.indexerId===id).length,length/sources.length);
 });
}
