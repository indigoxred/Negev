import assert from 'node:assert/strict';
import test from 'node:test';
import { readShokoFileIdPresence } from '../src/availability/shoko-fileid-presence.mjs';

for (const fileId of [150001,150002,2000001]) test(`bounded descending-index presence at one million files: ${fileId}`,async()=>{
  const calls=[];
  const result=await readShokoFileIdPresence({fileId,readPage:async({page,pageSize})=>{
    calls.push(page);return {state:'page',page,total:1000000,
      fileIds:Array.from({length:pageSize},(_,i)=>2*(1000000-(page-1)*pageSize-i))};
  }});
  assert.equal(result.state,fileId===150002?'listed':'absent');
  assert.ok(calls.length<=18);
  if(result.state==='absent')assert.equal(calls.at(-1),1,'absence requires a fresh stable head');
});
for (const scenario of ['outage','changed_head','changed_total','wrong_page','duplicate_ids','budget']) {
  test(`index uncertainty cannot prove missing: ${scenario}`,async()=>{
    let reads=0;
    const result=await readShokoFileIdPresence({fileId:1,maxReads:scenario==='budget'?2:18,readPage:async({page,pageSize})=>{
      reads++;
      if(scenario==='outage')return {state:'unavailable'};
      return {state:'page',page:scenario==='wrong_page'?page+1:page,
        total:scenario==='changed_total'&&reads>1?999:1000,
        fileIds:Array.from({length:pageSize},(_,i)=>scenario==='duplicate_ids'?20:
          2*(1000-(page-1)*pageSize-i)+(scenario==='changed_head'&&page===1&&reads>1?1:0))};
    }});
    assert.equal(result.state,'unknown');
  });
}
