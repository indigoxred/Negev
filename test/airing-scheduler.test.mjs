import assert from 'node:assert/strict';
import test from 'node:test';
import { createAiringScheduler } from '../src/requests/airing-scheduler.mjs';

function fakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimeoutImpl(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeoutImpl(id) { timers.delete(id); },
    async fire() {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      await timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('scheduler paces pages, waits after a full pass, and backs off on failure', async () => {
  const clock = fakeTimers();
  const results = [
    { state: 'page', afterId: 3 },
    { state: 'page', afterId: 0 },
    { state: 'held', reason: 'provider_unavailable' },
  ];
  let calls = 0;
  const scheduler = createAiringScheduler({ runPage: async () => { calls++; return results.shift(); },
    initialDelayMs: 100, pageDelayMs: 200, cycleDelayMs: 300, failureDelayMs: 400,
    ...clock });
  scheduler.start();
  assert.equal([...clock.timers.values()][0].delay, 100);
  await clock.fire();
  assert.equal([...clock.timers.values()][0].delay, 200);
  await clock.fire();
  assert.equal([...clock.timers.values()][0].delay, 300);
  await clock.fire();
  assert.equal([...clock.timers.values()][0].delay, 400);
  assert.equal(calls, 3);
  await scheduler.stop();
  assert.equal(clock.timers.size, 0);
});

test('stop drains an in-flight page and never schedules another', async () => {
  const clock = fakeTimers();
  let release;
  const scheduler = createAiringScheduler({ runPage: () => new Promise((resolve) => { release = resolve; }),
    initialDelayMs: 100, ...clock });
  scheduler.start();
  const firing = clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  let stopped = false;
  const stopping = scheduler.stop().then(() => { stopped = true; });
  assert.equal(stopped, false);
  release({ state: 'page', afterId: 2 });
  await firing;
  await stopping;
  assert.equal(clock.timers.size, 0);
  assert.equal(stopped, true);
});

for(const offset of [1,60000,774000,3540000,3600000,7200000]){
  test('empty startup page groups the first hour through the active deadline at +'+offset,async t=>{
    const {openRequestLedger}=await import('../src/requests/request-ledger.mjs');
    const {createAiringPageWorker}=await import('../src/requests/airing-page-worker.mjs');
    const {pollAiringWatches}=await import('../src/requests/airing-watch-poll.mjs');
    const {mkdtemp,rm}=await import('node:fs/promises');
    const {tmpdir}=await import('node:os');
    const {join}=await import('node:path');
    const dir=await mkdtemp(join(tmpdir(),'airing-start-'));
    const db=join(dir,'watch.sqlite');
    let ledger=openRequestLedger(db);
    t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true});});
    const clock=fakeTimers();
    let at=Date.UTC(2026,0,1);
    const calls=[];
    for(const [id,delay] of [[1,8000000],[2,1],[3,offset],...(offset===3540000?[[4,3480000]]:[])]){
      const {requestId}=ledger.submit({requesterId:1,requestKey:'show'+id,nowMs:at,
        intent:{state:'ready',kind:'series',monitorFuture:true,anidbId:id,episodeIds:[101]}});
      ledger.recordAiringTiming({requestId,nowMs:at,nextMetadataMs:at+delay,feedIntervalMs:3600000});
      if(id===2)assert.equal(ledger.setMonitoring({requestId,requesterId:1,action:'pause',
        today:'2026-01-01',revision:0}).state,'paused');
    }
    ledger.close();
    ledger=openRequestLedger(db);
    const worker=createAiringPageWorker({ledger,pollPage:args=>pollAiringWatches({...args,ledger,
      today:'2026-01-01',nowMs:at,intervalMs:0,loadPage:async({anidbId})=>{
        calls.push(anidbId);return {state:'unavailable'};
      }})});
    const scheduler=createAiringScheduler({...clock,pageDelayMs:60000,runPage:worker.runOnce});
    scheduler.start();
    try{
      await clock.fire();
      assert.deepEqual(calls,[]);
      const delay=clock.timers.values().next().value.delay;
      assert.equal(delay,Math.min(3600000,Math.max(60000,offset)));
      at+=delay;
      await clock.fire();
      assert.deepEqual(calls,offset>3600000?[]:offset===3540000?[3,4]:[3]);
      assert.equal(clock.timers.values().next().value.delay,3600000);
    }finally{await scheduler.stop();}
  });
}
