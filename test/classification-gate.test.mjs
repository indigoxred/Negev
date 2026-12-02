import test from 'node:test';
import assert from 'node:assert/strict';
import {createClassificationGate} from '../src/web/classification-gate.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function clock(){const jobs=new Map();let id=0;return{setTimer:fn=>{jobs.set(++id,fn);return id;},clearTimer:id=>jobs.delete(id),expire:()=>{for(const fn of [...jobs.values()])fn();}};}

test('queue saturation, expiry and late provider settlement stay finite and recover',async()=>{
 const timer=clock(),seen=[];let finish;const pending=new Promise(resolve=>finish=resolve);
 const gate=createClassificationGate({concurrency:1,maxPending:2,...timer,read:async(id,{signal})=>{seen.push({id,signal});return id===1?pending:true;}});
 const first=gate.classify(1),second=gate.classify(2),third=gate.classify(3);
 assert.equal(await gate.classify(4),null,'bounded queue rejects excess as unknown');await tick();assert.equal(seen.length,1);
 timer.expire();assert.deepEqual(await Promise.all([first,second,third]),[null,null,null]);assert.equal(seen[0].signal.aborted,true);
 const waiting=gate.classify(5);await tick();assert.equal(seen.length,1,'late provider still owns capacity');timer.expire();assert.equal(await waiting,null);
 finish(true);await tick();assert.equal(await gate.classify(6),true);assert.deepEqual(seen.map(x=>x.id),[1,6]);gate.close();
});
test('close resolves queued and active waiters, aborts reads and admits no more',async()=>{
 const timer=clock();let finish,signal;const pending=new Promise(resolve=>finish=resolve);
 const gate=createClassificationGate({concurrency:1,...timer,read:async(_id,input)=>{signal=input.signal;await pending;return true;}});
 const active=gate.classify(1),queued=gate.classify(2);await tick();gate.close();gate.close();
 assert.deepEqual(await Promise.all([active,queued]),[null,null]);assert.equal(signal.aborted,true);assert.equal(await gate.classify(3),null);finish();await tick();
});
test('rejection, stale admission and non-boolean answers fail closed without blocking later work',async()=>{
 const seen=[];const gate=createClassificationGate({concurrency:1,read:async id=>{seen.push(id);if(id===1)throw Error('unavailable');return id===3?true:id===5?false:'false';}});
 assert.deepEqual(await Promise.all([gate.classify(1),gate.classify(2),gate.classify(3),gate.classify(4,()=>false),gate.classify(5)]),[null,null,true,null,false]);
 assert.deepEqual(seen,[1,2,3,5]);gate.close();
});
