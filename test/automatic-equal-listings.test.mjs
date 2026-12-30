import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker } from '../src/acquisition/acquisition-request-queue.mjs';

for (const pack of [false,true]) {
  for (const stronger of [false,true]) {
    test('automatic equal listings survive provider order and restart, pack='+pack+', prediction='+stronger, async t=>{
      const requested=pack?[1,2,3]:[1];
      for(const order of ['312','123','132','213','231','321']){
        const items=[...order].map(n=>{
          const group='[Cloud'+n+'] ';
          const item=release('item'+n,group+'Example '+(pack?'Complete Batch':'- 01')+' WEB 1080p',requested,10);
          return {...item,names:item.names.map(name=>group+name)};
        });
        const f=await fixture(t,{native:true,completed:pack,episodes:3,requested,items,
          prediction:name=>stronger&&name.includes('Cloud2')?true:{status:204}});
        f.detail.format='TV Series';
        let at=NOW;
        for(let i=0;i<8&&!f.added.length;i++){
          const queue=openAcquisitionRequestQueue(f.dbPath);
          try{
            const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,
              processRequest:input=>{f.setClock(at);return f.run(input)}});
            await worker.runOnce();
            at=Math.max(at+15000,queue.getResult(f.requestId)?.nextDueMs??0);
          }finally{queue.close()}
          f.reopen();
        }
        assert.deepEqual(f.added,[stronger?'item2':'item1'],order);
        await f.runStart(1);
        assert.equal(f.started.length,1);
      }
    });
  }
}

import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';

for(const [total,sources=1,gone=false] of [[3],[4],[26,2],[50,2],[51],[51,1,true],[200],[201]])
test('explicit Auto resolves ties before preview and visible cuts: '+total+', sources='+sources+', missing at recheck='+gone,async t=>{
  const requested=[1];
  const items=Array.from({length:total},(_,i)=>{
    const key=String(total-i).padStart(3,'0');
    const item=release(key,'[Group'+key+'] Example - 01 WEB 1080p',requested,10);
    return {...item,indexerId:sources===2 && total-i>25?4:3,names:['[Group'+key+'] Example - 01.mkv']};
  });
  const indexerIds=sources===2?[3,4]:[3];
  const f=await fixture(t,{native:true,episodes:3,requested,items,indexerIds,prediction:false,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',
      indexerIds,includeProxyUrl:true,extended:input.limit===200,
      fetchImpl:async()=>Response.json((gone && input.limit!==200?rows.slice(0,25):rows).map(row=>
        row.indexerId===4?{...row,downloadUrl:row.downloadUrl.replace('/3/','/4/')}:row))
    })});
  f.detail.format='TV Series';
  const current=f.selection.snapshot(f.requestId);
  const selection=f.selection.begin(f.requestId,'auto',current.revision);
  const result=await f.selection.auto(f.requestId,selection.control.revision);
  assert.equal(result.state,'updated');
  assert.deepEqual(f.inspected,['001','002','003']);
  f.reopen();
  const run=await f.run({});
  if(gone){assert.equal(run.reason,'release_choice_changed');assert.deepEqual(f.added,[]);return;}
  assert.deepEqual(f.added,['001']);
  f.reopen();
  await f.runStart(1);
  f.reopen();
  await f.runStart(1);
  assert.equal(f.started.length,1);
});
