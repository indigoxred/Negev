import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

const baseUrl='http://prowlarr:9696/';
const sources=n=>Array.from({length:Math.max(2,Math.ceil(n/25))},(_,i)=>i+3);
const population=(n,indexerIds)=>Array.from({length:n},(_,i)=>{
  const label='[Group'+(100+i)+'] Example ';
  return {...release('offer'+i,label+'S01E03 WEB 1080p'),
    names:[label+'- '+(i===n-1?'03':'02')+'.mkv'],
    fileSize:200000000+i,seeders:80-Math.floor(i/indexerIds.length),indexerId:indexerIds[i%indexerIds.length]};
});

for(const n of [25,26,49,50,51,100,101,200,201])test('only the last of '+n+' targeted watch listings carries episode three',async t=>{
  const indexerIds=sources(n),items=population(n,indexerIds),limits=new Set();
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],indexerIds,items,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        const params=new URL(url).searchParams;
        limits.add(params.get('limit'));
        return Response.json(params.get('query')==='Example 03'?rows.map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})):[]);
      }})});
  f.detail.format='TV Series';
  let at=NOW,queue,worker,windows=0;
  f.cleanup(()=>queue.close());
  // Stress cases may need more than 75 worker turns at the unchanged
  // inspection budget. Keep the shorter bound for the ordinary samples.
  const turns=n>101?110:75;
  for(let turn=0;turn<turns && !f.added.length;turn++){
    if(turn%5===0){
      if(turn){queue.close();f.reopen();}
      queue=openAcquisitionRequestQueue(f.dbPath);
      worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)});
    }
    const inspected=f.inspected.length;
    f.setClock(at);
    await worker.runOnce();
    assert.ok(f.inspected.length-inspected<=5);
    const result=queue.getResult(f.requestId);
    if(result?.reason==='candidate_window_exhausted' && result.nextDueMs>at){
      windows++;
      const keys=queue.getCandidateWindow(f.requestId);
      assert.ok(keys.length>1 && keys.length<=801 && keys.every(k=>/^[a-f0-9]{64}$/.test(k)));
      assert.equal(result.nextDueMs-at,60000);
    }
    if(!f.added.length)at=Math.max(at+15000,result?.nextDueMs??0);
  }
  assert.deepEqual([...limits],['25']);
  assert.deepEqual(f.added,[items.at(-1).guid],'distinct inspections '+new Set(f.inspected).size);
  assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),[[1003]]);
  if(n>50 && new Set(f.inspected).size>50)assert.ok(windows);
  f.reopen();
  await f.runStart(1);
  assert.deepEqual(f.started,[items.at(-1).guid]);
  assert.deepEqual(f.startPriorities[0].filter(x=>x.priority).map(x=>x.name),items.at(-1).names);
});
