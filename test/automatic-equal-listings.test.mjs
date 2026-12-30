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
