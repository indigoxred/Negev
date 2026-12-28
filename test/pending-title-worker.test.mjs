import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openPendingTitleLedger } from '../src/requests/pending-title-ledger.mjs';
import { createPendingTitleWorker } from '../src/requests/pending-title-worker.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';

async function withLedger(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pending-worker-'));
  const dbPath = path.join(dir, 'requests.sqlite');
  const ledger = openPendingTitleLedger(dbPath);
  try { await run({ ledger, dbPath }); }
  finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
}
const item = { requesterId: 4, anidbId: 4158,
  title: 'Pale Cocoon', requestKey: 'cold-key', nowMs: 1_000 };

test('a pending whole film retains its intent across release and catalogue part arrival',
  async () => withLedger(async ({ ledger, dbPath }) => {
    const requests = openRequestLedger(dbPath);
    let day = '2026-12-01';
    let nowMs = item.nowMs;
    let entries = [{ id: 5001, type: 'Episode', number: 1,
      title: 'Part 1 of 2: Arrival', airDate: '2026-12-03' }];
    const submitRequest = createHeldRequestSubmitter({ confirmKnownTitle: async () => true,
      loadDetail: async ({ anidbId }) => ({ state: 'details', anidbId, title: item.title,
        kind: 'movie', airDate: '2026-12-03', restricted: false,
        episodes: entries, page: 1, nextPage: null, total: entries.length, complete: true }),
      authorizeRequester: async () => ({ active: true, adultAllowed: true }),
      recentlyAvailable: async ({ episodeId }) => episodeId === 5001 && day !== '2026-12-01',
      now: () => nowMs, today: () => day, ledger: requests });
    try {
      ledger.enqueue(item);
      const worker = createPendingTitleWorker({ ledger, now: () => nowMs,
        authorize: async () => true, submitRequest });
      const future = await worker.runOnce();
      assert.equal(future.reason, 'release_state_unknown');
      assert.equal(requests.countRequests(), 0);
      day = '2026-12-04';
      nowMs = future.nextDueMs;
      const missingPart = await worker.runOnce();
      assert.equal(missingPart.state, 'pending');
      assert.equal(missingPart.reason, 'detail_pending');
      assert.equal(requests.countRequests(), 0);
      entries = [...entries, { id: 5002, type: 'Episode', number: 2,
        title: 'Part 2 of 2: Departure', airDate: '2026-12-03' }];
      nowMs = missingPart.nextDueMs;
      const reopened = openPendingTitleLedger(dbPath);
      try {
        const resumed = createPendingTitleWorker({ ledger: reopened, now: () => nowMs,
          authorize: async () => true, submitRequest });
        const saved = await resumed.runOnce();
        assert.equal(saved.state, 'resolved');
        assert.deepEqual(requests.getRequest(saved.requestId).episodeIds, [5001, 5002]);
        assert.equal(requests.countRequests(), 1);
      } finally { reopened.close(); }
    } finally { requests.close(); }
  }));

test('manual selection intent survives preparation and reaches the normal submitter after restart',async()=>withLedger(async({ledger,dbPath})=>{
  ledger.enqueue({...item,releaseMode:'manual'});
  const reopened=openPendingTitleLedger(dbPath);let input;
  try{
    const worker=createPendingTitleWorker({ledger:reopened,now:()=>1000,authorize:async()=>true,
      submitRequest:async value=>{input=value;return {state:'held',requestId:27};}});
    assert.equal((await worker.runOnce()).state,'resolved');assert.equal(input.releaseMode,'manual');
  }finally{reopened.close();}
}));

test('pending detail schedules preparation and later resolves with the original key',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    let nowMs = 1_000;
    let ready = false;
    const submissions = [];
    const prepared = [];
    const worker = createPendingTitleWorker({ ledger, now: () => nowMs,
      authorize: async () => true,
      prepareDetail: async (input) => { prepared.push(input); },
      submitRequest: async (input) => {
        submissions.push(input);
        return ready ? { state: 'held', requestId: 27,
          reason: 'awaiting_availability_evidence' } :
          { state: 'held', reason: 'detail_pending' };
      } });
    assert.deepEqual(await worker.runOnce(), { state: 'pending', intentId: 1,
      reason: 'detail_pending', nextDueMs: 31_000 });
    assert.deepEqual(prepared, [{ anidbId: 4158 }]);
    assert.equal((await worker.runOnce()).state, 'idle');
    nowMs = 31_000;
    ready = true;
    assert.deepEqual(await worker.runOnce(), { state: 'resolved', intentId: 1,
      requestId: 27 });
    assert.deepEqual(submissions, [
      { requesterId: 4, anidbId: 4158, scope: 'installment',
        requestKey: 'cold-key' },
      { requesterId: 4, anidbId: 4158, scope: 'installment',
        requestKey: 'cold-key' },
    ]);
    assert.equal((await worker.runOnce()).state, 'idle');
  }));

test('an unlisted film prepares missing details before retrying',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue({ ...item, anidbId: 20291,
      title: 'Unlisted future film' });
    const prepared = [];
    const worker = createPendingTitleWorker({ ledger, now: () => 1_000,
      authorize: async () => true,
      prepareDetail: async (input) => { prepared.push(input); },
      submitRequest: async () => ({ state: 'held',
        reason: 'detail_incomplete' }),
    });
    assert.equal((await worker.runOnce()).state, 'pending');
    assert.deepEqual(prepared, [{ anidbId: 20291 }]);
    assert.equal(ledger.get(1).normalRequestId, null);
  }));

test('a long provider outage stays visible, retries at a bounded pace, and does not block another title',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    ledger.enqueue({ ...item, requesterId: 5, anidbId: 4159,
      title: 'Other title', requestKey: 'other' });
    let nowMs = 1_000;
    const worker = createPendingTitleWorker({ ledger, now: () => nowMs,
      authorize: async () => true,
      submitRequest: async ({ anidbId }) => anidbId === 4158
        ? { state: 'held', reason: 'detail_unavailable' }
        : { state: 'held', requestId: 44 },
    });
    let result = await worker.runOnce();
    assert.equal(result.state, 'pending');
    assert.equal((await worker.runOnce()).requestId, 44);
    for (let attempt = 0; attempt < 20; attempt++) {
      nowMs = result.nextDueMs;
      result = await worker.runOnce();
      assert.equal(result.state, 'pending');
    }
    assert.equal(result.nextDueMs - nowMs, 600_000);
    assert.equal(ledger.get(1).state, 'pending');
    assert.equal(ledger.get(2).state, 'resolved');
  }));

test('a full library match finishes without creating a normal request',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    const worker = createPendingTitleWorker({ ledger, now: () => 1_000,
      authorize: async () => true,
      submitRequest: async () => ({ state: 'held', reason: 'already_available' }) });
    assert.deepEqual(await worker.runOnce(), { state: 'complete', intentId: 1,
      reason: 'already_available' });
    assert.equal(ledger.get(1).normalRequestId, null);
    assert.equal((await worker.runOnce()).state, 'idle');
  }));

test('an ambiguous movie ends preparation so the user can select a part',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    const worker = createPendingTitleWorker({ ledger, now: () => 1_000,
      authorize: async () => true,
      submitRequest: async () => ({ state: 'held',
        reason: 'ambiguous_movie_scope' }) });
    assert.deepEqual(await worker.runOnce(), { state: 'complete', intentId: 1,
      reason: 'ambiguous_movie_scope' });
    assert.equal((await worker.runOnce()).state, 'idle');
  }));

test('a cancelled intent is never submitted and another due intent advances',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    ledger.enqueue({ ...item, requesterId: 5, requestKey: 'another' });
    ledger.cancel({ requesterId: 4, intentId: 1, nowMs: 1_001 });
    const submitted = [];
    const worker = createPendingTitleWorker({ ledger, now: () => 1_001,
      authorize: async () => true,
      submitRequest: async (input) => {
        submitted.push(input);
        return { state: 'held', requestId: 29 };
      } });
    assert.deepEqual(await worker.runOnce(), { state: 'resolved', intentId: 2,
      requestId: 29 });
    assert.deepEqual(submitted.map((row) => row.requesterId), [5]);
  }));

test('a crash after exact submission reuses the same request key',
  async () => withLedger(async ({ ledger, dbPath }) => {
    ledger.enqueue(item);
    const firstClaim = ledger.claimDue({ nowMs: 1_000, leaseMs: 300_000 });
    assert.equal(firstClaim.version, 1);
    const reopened = openPendingTitleLedger(dbPath);
    try {
      let calls = 0;
      const worker = createPendingTitleWorker({ ledger: reopened,
        authorize: async () => true,
        now: () => 301_000, submitRequest: async (input) => {
          calls++;
          assert.equal(input.requestKey, item.requestKey);
          return { state: 'held', requestId: 32, created: false };
        } });
      assert.deepEqual(await worker.runOnce(), { state: 'resolved', intentId: 1,
        requestId: 32 });
      assert.equal(calls, 1);
    } finally { reopened.close(); }
  }));

test('real exact submitter creates one completed film target only after detail arrives',
  async () => withLedger(async ({ ledger, dbPath }) => {
    const requests = openRequestLedger(dbPath);
    try {
      ledger.enqueue(item);
      let ready = false;
      let nowMs = 1_000;
      const submitRequest = createHeldRequestSubmitter({
        confirmKnownTitle: async () => true,
        authorizeRequester: () => ({ active: true, adultAllowed: false }),
        loadDetail: async () => ready ? { state: 'details', anidbId: 4158,
          title: 'Pale Cocoon', kind: 'movie', restricted: false,
          complete: true, page: 1, total: 1, nextPage: null,
          airDate: '2005-11-01', endDate: '2005-11-01',
          episodeCount: 1, episodes: [{ id: 777, number: 1,
            type: 'Episode', title: 'Film', airDate: '2005-11-01' }] } :
          { state: 'detail_pending', anidbId: 4158 },
        ledger: requests, now: () => nowMs,
        today: () => '2026-11-09',
      });
      const worker = createPendingTitleWorker({ ledger,
        authorize: async () => true,
        submitRequest, now: () => nowMs });
      assert.equal((await worker.runOnce()).state, 'pending');
      assert.equal(requests.countRequests(), 0);
      assert.equal(requests.countTargets(), 0);
      nowMs = 31_000;
      ready = true;
      const result = await worker.runOnce();
      assert.equal(result.state, 'resolved');
      assert.deepEqual(requests.getRequest(result.requestId).episodeIds, [777]);
      assert.equal(requests.getRequest(result.requestId).monitorFuture, false);
      assert.equal(requests.countRequests(), 1);
      assert.equal(requests.countTargets(), 1);
    } finally { requests.close(); }
  }));

test('real exact submitter keeps an Airing title watched for future episodes',
  async () => withLedger(async ({ ledger, dbPath }) => {
    const requests = openRequestLedger(dbPath);
    try {
      ledger.enqueue({ ...item, anidbId: 19586,
        title: 'Zombie Sagashitemasu' });
      const submitRequest = createHeldRequestSubmitter({
        confirmKnownTitle: async () => true,
        authorizeRequester: () => ({ active: true, adultAllowed: true }),
        loadDetail: async () => ({ state: 'details', anidbId: 19586,
          title: 'Zombie Sagashitemasu', kind: 'series', restricted: false,
          complete: true, page: 1, total: 1, nextPage: null,
          airDate: '2026-10-03', endDate: null, episodeCount: 12,
          episodes: [{ id: 317633, number: 6, type: 'Episode',
            title: 'Episode 6', airDate: '2026-11-07' }] }),
        ledger: requests, now: () => 1_000,
        today: () => '2026-11-09',
      });
      const worker = createPendingTitleWorker({ ledger,
        authorize: async () => true,
        submitRequest, now: () => 1_000 });
      const result = await worker.runOnce();
      assert.equal(result.state, 'resolved');
      assert.equal(requests.getRequest(result.requestId).monitorFuture, true);
      assert.deepEqual(requests.getRequest(result.requestId).episodeIds,
        [317633]);
    } finally { requests.close(); }
  }));

test('a disabled account pauses a queued request, which resolves once the account is enabled',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    let submitted = 0;
    let enabled = false;
    let nowMs = 1_000;
    const worker = createPendingTitleWorker({ ledger, now: () => nowMs,
      authorize: async ({ requesterId }) => {
        assert.equal(requesterId, 4);
        return enabled;
      },
      submitRequest: async () => { submitted++; return { state: 'held',
        requestId: 44 }; } });
    const paused = await worker.runOnce();
    assert.equal(paused.state, 'pending', 'a disabled account must not close the request');
    assert.equal(paused.reason, 'account_access_changed');
    assert.equal(submitted, 0);
    assert.equal(ledger.get(1).normalRequestId, null);
    enabled = true;
    nowMs = paused.nextDueMs;
    assert.deepEqual(await worker.runOnce(), { state: 'resolved', intentId: 1, requestId: 44 });
    assert.equal(submitted, 1);
  }));

test('a submit that reports the account paused also waits instead of closing',
  async () => withLedger(async ({ ledger }) => {
    ledger.enqueue(item);
    const worker = createPendingTitleWorker({ ledger, now: () => 1_000,
      authorize: async () => true,
      submitRequest: async () => ({ state: 'held', reason: 'account_access_changed' }) });
    assert.equal((await worker.runOnce()).state, 'pending');
  }));

test('a restricted pending title cannot become a request after adult access is disabled',
  async () => withLedger(async ({ ledger, dbPath }) => {
    const requests = openRequestLedger(dbPath);
    try {
      ledger.enqueue(item);
      const submitRequest = createHeldRequestSubmitter({
        confirmKnownTitle: async () => true,
        loadDetail: async () => ({ state: 'details', anidbId: item.anidbId,
          title: item.title, kind: 'movie', restricted: true,
          complete: true, page: 1, total: 1, nextPage: null,
          airDate: '2020-01-01', endDate: '2020-01-01', episodeCount: 1,
          episodes: [{ id: 777, number: 1, type: 'Episode',
            title: 'Film', airDate: '2020-01-01' }] }),
        authorizeRequester: () => ({ active: true, adultAllowed: false }),
        ledger: requests, now: () => 1_000, today: () => '2026-11-09',
      });
      const worker = createPendingTitleWorker({ ledger, now: () => 1_000,
        authorize: async () => true, submitRequest });
      assert.deepEqual(await worker.runOnce(), { state: 'complete', intentId: 1,
        reason: 'adult_access_disabled' });
      assert.equal(requests.countRequests(), 0);
    } finally { requests.close(); }
  }));

for(const kind of ['movie','series'])test('a deferred series key verifies '+kind+' after restart',async()=>withLedger(async({ledger,dbPath})=>{
 const requests=openRequestLedger(dbPath);
 const intent={...item,expectedKind:'series',releaseMode:'auto_review'};
 const first=ledger.enqueue(intent);
 assert.equal(ledger.enqueue({...intent,releaseMode:'manual'}).reason,'idempotency_key_conflict');
 const reopened=openPendingTitleLedger(dbPath);
 try{
  const submitRequest=createHeldRequestSubmitter({ledger:requests,confirmKnownTitle:async()=>true,
   loadDetail:async()=>({anidbId:item.anidbId,state:'details',page:1,total:1,complete:true,nextPage:null,kind,
    format:kind==='movie'?'Movie':'TV Series',title:item.title,restricted:false,episodeCount:1,
    airDate:'2025-01-01',endDate:'2025-01-01',episodes:[{id:55,number:1,type:'Episode',title:'First',airDate:'2025-01-01'}]}),
   now:()=>2000,today:()=> '2026-12-01',authorizeRequester:async()=>({active:true,adultAllowed:true})});
  const worker=createPendingTitleWorker({ledger:reopened,authorize:()=>true,now:()=>2000,submitRequest});
  await worker.runOnce();
  const receipt=reopened.get(first.intentId);
  assert.equal(receipt.expectedKind,'series');
  assert.equal(receipt.releaseMode,'auto_review');
  if(kind==='movie'){assert.equal(receipt.reason,'invalid_season_selection');assert.equal(receipt.normalRequestId,null)}
  else assert.equal(requests.getRequest(receipt.normalRequestId).kind,'series');
 }finally{reopened.close();requests.close()}
}));
