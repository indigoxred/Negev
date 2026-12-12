import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openTitleCheckLedger } from '../src/availability/title-check-ledger.mjs';
import { createTitleCheckWorker } from '../src/availability/title-check-worker.mjs';

test('routine title checks reuse current durable proof and leave credits out of the work queue', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-title-cache-first-'));
  let now = 1000;
  const ledger = openTitleCheckLedger(path.join(dir, 'ledger.sqlite'), {
    cachedAvailable: target => target.episodeId === 1001,
  });
  t.after(async () => { ledger.close(); await rm(dir, { recursive: true, force: true }); });
  const detail = { state:'details',anidbId:42,page:1,kind:'series',total:4,nextPage:null,episodes:[
    { id:1001,type:'Episode' },{ id:1002,type:'Episode' },
    { id:1003,type:'Credits' },{ id:1004,type:'Special' }] };
  const observed = [], promoted = [];
  const worker = createTitleCheckWorker({ ledger, now:() => now,
    loadDetail:async () => detail, observeTarget:async target => {
      observed.push(target.episodeId);
      return { state:'available',proof:{fileId:1,libraryId:1,ratingKey:1,partId:1} };
    }, onRecordedAvailable:(_proof,target) => promoted.push(target.episodeId) });
  ledger.start({ anidbId:42,nowMs:now });
  await worker.runOnce();
  assert.equal(ledger.getProgress({anidbId:42,nowMs:now}).checkedCount,1);
  await worker.runOnce();
  await worker.runOnce();
  assert.deepEqual(observed,[1004,1002]);
  assert.deepEqual(promoted,observed);
  now += 31 * 60_000;
  const progress = ledger.getProgress({anidbId:42,nowMs:now});
  assert.equal(progress.totalCount,3);
  assert.equal(progress.checkedCount,3);
  assert.equal(progress.runAvailableCount,3);
  assert.equal(progress.recentAvailableCount,0);
  assert.equal(progress.reusedCount,1);
  ledger.start({ anidbId:42,nowMs:now,force:true });
  await worker.runOnce(); await worker.runOnce(); await worker.runOnce(); await worker.runOnce();
  assert.deepEqual(observed,[1004,1002,1004,1001,1002]);
});

const cleanup = [];
afterEach(async () => Promise.all(cleanup.splice(0).map((dir) => rm(dir,
  { recursive: true, force: true }))));
async function setup(options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-title-worker-'));
  cleanup.push(dir);
  const ledger = openTitleCheckLedger(path.join(dir, 'negev.sqlite'), options);
  ledger.start({ anidbId: 42, nowMs: 1 });
  return ledger;
}

test('one paced tick loads a page or verifies one exact target', async () => {
  const ledger = await setup();
  let clock = 2;
  const observed = [];
  const worker = createTitleCheckWorker({ ledger, now: () => clock++,
    loadDetail: async ({ anidbId, page }) => ({ state: 'details',
      anidbId, page, kind: 'series', total: 2, nextPage: null,
      episodes: [{ id: 1001 }, { id: 1002 }] }),
    observeTarget: async (target) => {
      observed.push(target);
      return target.episodeId === 1001 ? { state: 'available' } :
        { state: 'unknown' };
    },
  });
  assert.deepEqual(await worker.runOnce(), { state: 'page_loaded',
    anidbId: 42, page: 1 });
  assert.deepEqual(await worker.runOnce(), { state: 'target_checked',
    anidbId: 42, episodeId: 1001, result: 'available' });
  assert.deepEqual(await worker.runOnce(), { state: 'target_checked',
    anidbId: 42, episodeId: 1002, result: 'unknown' });
  assert.deepEqual(observed, [
    { anidbId: 42, episodeId: 1001, kind: 'series' },
    { anidbId: 42, episodeId: 1002, kind: 'series' },
  ]);
  assert.equal(ledger.getProgress({ anidbId: 42, nowMs: clock }).state, 'done');
  ledger.close();
});

test('transient Shoko page outage defers without inventing a title result', async () => {
  const ledger = await setup();
  let clock = 2;
  let ready = false;
  const worker = createTitleCheckWorker({ ledger, now: () => clock,
    loadDetail: async () => ready ? { state: 'details', anidbId: 42,
      page: 1, kind: 'movie', total: 1, nextPage: null,
      episodes: [{ id: 1001 }] } : { state: 'unavailable' },
    observeTarget: async () => ({ state: 'unknown' }),
  });
  assert.deepEqual(await worker.runOnce(), { state: 'deferred',
    reason: 'catalogue_unavailable' });
  assert.deepEqual(await worker.runOnce(), { state: 'idle' });
  clock += 5 * 60_000;
  ready = true;
  assert.equal((await worker.runOnce()).state, 'page_loaded');
  ledger.close();
});

test('metadata limiter busy does not count as an availability check', async () => {
  const ledger = await setup();
  const worker = createTitleCheckWorker({ ledger, now: () => 2,
    loadDetail: async () => ({ state: 'details', anidbId: 42,
      page: 1, kind: 'series', total: 1, nextPage: null,
      episodes: [{ id: 1001 }] }),
    observeTarget: async () => ({ state: 'busy' }),
  });
  await worker.runOnce();
  assert.deepEqual(await worker.runOnce(), { state: 'deferred',
    reason: 'observer_unavailable' });
  assert.equal(ledger.getProgress({ anidbId: 42, nowMs: 3 }).checkedCount, 0);
  ledger.close();
});

for (const reason of ['observer_incomplete', 'card_discovery_incomplete', 'physical_evidence_incomplete', 'comparison_budget_exceeded', 'unavailable']) {
  test(`incomplete title check preserves prior proof and retries: ${reason}`, async () => {
    const ledger = await setup({ requireProof: true });
    let clock = 10, outage = false;
    const proof = { fileId: 51, libraryId: 102, ratingKey: 500, partId: 9, storageKey: '1:2:5' };
    const worker = createTitleCheckWorker({ ledger, now: () => clock,
      loadDetail: async () => ({ state: 'details', anidbId: 42, page: 1, kind: 'series',
        total: 1, nextPage: null, episodes: [{ id: 1001 }] }),
      observeTarget: async () => outage ? reason === 'unavailable' ? { state: 'unavailable' }
        : { state: 'unknown', reason } : { state: 'available', proof } });
    try {
      await worker.runOnce(); assert.equal((await worker.runOnce()).result, 'available');
      clock = 20; outage = true;
      ledger.start({ anidbId: 42, nowMs: clock });
      await worker.runOnce();
      assert.deepEqual(await worker.runOnce(), { state: 'deferred', reason: 'observer_unavailable' });
      assert.equal(ledger.getProgress({ anidbId: 42, nowMs: clock }).checkedCount, 0);
      assert.equal(ledger.getProgress({ anidbId: 42, nowMs: clock }).state, 'checking');
      assert.equal(ledger.getTargetStatus({ anidbId: 42, episodeId: 1001, nowMs: clock }).state, 'available');
      assert.equal((await worker.runOnce()).state, 'idle', 'defer honours paced retry');
      clock += 300_001; outage = false;
      assert.equal((await worker.runOnce()).result, 'available');
      assert.equal(ledger.getProgress({ anidbId: 42, nowMs: clock }).state, 'done');
    } finally { ledger.close(); }
  });
}


test('transient first target yields to later episodes and remains retryable after restart',async()=>{
  let ledger=await setup({requireProof:true}),clock=10,outage=true;
  const seen=[];
  const make=()=>createTitleCheckWorker({ledger,now:()=>clock,
    loadDetail:async()=>({state:'details',anidbId:42,page:1,kind:'series',total:2,nextPage:null,episodes:[{id:1001},{id:1002}]}),
    observeTarget:async({episodeId})=>{seen.push(episodeId);return episodeId===1001&&outage?
      {state:'unknown',reason:'observer_incomplete'}:{state:'available',proof:{fileId:51,libraryId:102,ratingKey:500,partId:9}};}});
  let worker=make();
  try{
    await worker.runOnce();assert.equal((await worker.runOnce()).state,'deferred');
    assert.equal((await worker.runOnce()).episodeId,1002);
    assert.equal(ledger.getProgress({anidbId:42,nowMs:clock}).checkedCount,1);
    assert.equal(ledger.getTargetStatus({anidbId:42,episodeId:1001,nowMs:clock}).state,'unknown');
    assert.equal((await worker.runOnce()).state,'idle');
    // Reopen the same durable ledger rather than resetting the retry.
    const dir=cleanup.at(-1);ledger.close();ledger=openTitleCheckLedger(path.join(dir,'negev.sqlite'),{requireProof:true});worker=make();
    assert.equal((await worker.runOnce()).state,'idle');clock+=300001;outage=false;
    assert.equal((await worker.runOnce()).episodeId,1001);
    assert.equal(ledger.getProgress({anidbId:42,nowMs:clock}).state,'done');
    assert.deepEqual(seen,[1001,1002,1001]);
  }finally{ledger.close();}
});

test('local catalogue contention queues a short retry without treating it as an outage',async()=>{
 const ledger=await setup();let clock=2;
 try{
 const worker=createTitleCheckWorker({ledger,now:()=>clock,loadDetail:async()=>({state:'busy'}),observeTarget:async()=>assert.fail()});
 assert.equal((await worker.runOnce()).reason,'metadata_busy');
 assert.equal(ledger.getProgress({anidbId:42,nowMs:clock}).retryAtMs,30002);
 assert.equal((await worker.runOnce()).state,'idle');
 clock+=30000;assert.equal((await worker.runOnce()).state,'deferred');
 }finally{ledger.close()}
});