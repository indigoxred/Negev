import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {createAcquisitionPageWorker,openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';

async function acquire(f,at,attempt) {
  for(let i=0;i<12&&f.added.length<attempt;i++){
    const queue=openAcquisitionRequestQueue(f.dbPath);
    try {
      f.setClock(at);
      const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:q=>f.run(q)});
      await worker.runOnce();
      at=Math.max(at+15000,queue.getResult(f.requestId)?.nextDueMs??0);
    } finally {queue.close()}
    f.reopen();
  }
  assert.equal(f.added.length,attempt);
  return at;
}
function pack(tag,first){
  const numbers=Array.from({length:6},(_,i)=>first+i);
  const name='[Cloud'+tag+'] Example';
  return {...release(tag,name+' S01 Complete Batch WEB 1080p',numbers,10),fileSize:1000,
    names:numbers.flatMap(n=>['.mkv','.en.ass'].map(ext=>name+' - '+String(n).padStart(2,'0')+ext))};
}
for(const scenario of ['pending','reversed','partial','withdrawn','lower supply','different language','late proof','all proved']){
 test('residual coverage after a completed delivery: '+scenario,async t=>{
  const items=[pack('A',4),pack('B',1),pack('C',7)];
  if(scenario==='lower supply')items[2].seeders=9;
  if(scenario==='different language')items[0].title+=' Japanese Audio';
  if(scenario==='reversed')items.reverse();
  let first=true;
  const f=await fixture(t,{native:true,completed:true,requested:Array.from({length:12},(_,i)=>i+1),
    episodes:12,items,prediction:false,visibleCandidate:c=>first?c.guid==='B':scenario!=='withdrawn'||c.guid!=='C'});
  f.detail.format='TV Series';
  const at=await acquire(f,NOW,1);
  await f.runStart(1);
  assert.deepEqual(f.started,['B']);
  f.finishDownload();
  assert.equal((await f.runCompletion(1)).state,'download_complete');
  first=false;
  f.reopen();
  if(scenario==='partial')for(const id of [1001,1002,1003])f.available.add(id);
  await acquire(f,at+120000,2);
  if(scenario==='late proof')f.available.add(1007);
  if(scenario==='all proved')for(let id=1007;id<=1012;id++)f.available.add(id);
  for(let i=0;i<2;i++){await f.runStart(2);f.reopen()}
  if(scenario==='all proved')return assert.deepEqual(f.started,['B']);
  const keep=['lower supply','different language','withdrawn'].includes(scenario);
  assert.deepEqual(f.started,['B',keep?'A':'C']);
  const chosen=f.startPriorities[1].filter(file=>file.priority>0);
  const expected=Array.from({length:keep?3:6},(_,i)=>i+7).filter(n=>!f.available.has(1000+n));
  assert.deepEqual(chosen.map(file=>file.name.split(' - ')[1]).sort(),
    expected.flatMap(n=>['.mkv','.en.ass'].map(ext=>String(n).padStart(2,'0')+ext)).sort());
 });
}
