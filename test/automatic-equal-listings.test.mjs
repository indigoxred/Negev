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

for(const total of [3,4,51,200])for(const gone of total===51?[false,true]:[false])test('explicit Auto resolves ties before preview and visible cuts: '+total+', missing at recheck='+gone,async t=>{
  const requested=[1];
  const items=Array.from({length:total},(_,i)=>{
    const key=String(total-i).padStart(3,'0');
    const item=release(key,'[Group'+key+'] Example - 01 WEB 1080p',requested,10);
    return {...item,names:['[Group'+key+'] Example - 01.mkv']};
  });
  const f=await fixture(t,{native:true,episodes:3,requested,items,prediction:false,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',
      indexerIds:[3],includeProxyUrl:true,extended:input.limit===200,
      fetchImpl:async()=>Response.json(input.limit===200?rows:gone?rows.slice(0,25):rows.slice(-25))
    })});
  f.detail.format='TV Series';
  const current=f.selection.snapshot(f.requestId);
  const selection=f.selection.begin(f.requestId,'auto',current.revision);
  const result=await f.selection.auto(f.requestId,selection.control.revision);
  assert.equal(result.state,'updated');
  assert.deepEqual(f.inspected,['001','002','003']);
  f.reopen();
  await f.run({});
  if(gone){assert.deepEqual(f.added,[]);return;}
  assert.deepEqual(f.added,['001']);
  f.reopen();
  await f.runStart(1);
  f.reopen();
  await f.runStart(1);
  assert.equal(f.started.length,1);
});
