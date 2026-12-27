import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openHandoffLedger } from './helpers/historical-handoff-ledger.mjs';
import { openAcquisitionRequestQueue } from
  '../src/acquisition/acquisition-request-queue.mjs';
import { openAcquisitionPipeline } from '../src/acquisition/acquisition-pipeline.mjs';
import { evaluateHandoffEvidence } from '../src/acquisition/handoff-evidence.mjs';

const authorizedSession = { get: async () => ({ state: 'authenticated',
  sessionId: 'synthetic_sid' }), invalidate: () => ({ state: 'invalidated' }) };
const qbBaseUrl = 'http://qb:8080/';

for (const savedAttempt of ['none', 'reserved', 'dispatch_unknown', 'none_repeated_failure', 'none_unavailable_ledger']) {
  test(`runtime result-write failure reconciles idle claim safely: ${savedAttempt}`, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'negev-runtime-result-recovery-'));
    const dbPath = path.join(dir, 'state.sqlite');
    const requests = openRequestLedger(dbPath);
    const submitted = requests.submit({ requesterId: 1, requestKey: 'result-write', nowMs: 1,
      intent: { state: 'ready', anidbId: 42, kind: 'series', episodeIds: [1001], monitorFuture: false } });
    const acquisitions = openAcquisitionLedger(dbPath), handoffs = openHandoffLedger(dbPath);
    const db = new DatabaseSync(dbPath);
    let time = 100, calls = 0, attemptId;
    const hasAttempt = ['reserved', 'dispatch_unknown'].includes(savedAttempt);
    let inspectUnavailable = false;
    const inspect = acquisitions.inspectRequestAttempts.bind(acquisitions);
    acquisitions.inspectRequestAttempts = id => {
      if (inspectUnavailable) throw new Error('ledger temporarily unavailable');
      return inspect(id);
    };
    const pipeline = openAcquisitionPipeline({ dbPath, acquisitions, qbBaseUrl, sessionGate: authorizedSession,
      now: () => time, processRequest: async ({ requestId }) => {
        calls++;
        if (hasAttempt) {
          attemptId = acquisitions.reserve({ requestId, candidate: { indexerId: 7, guid: 'durable-attempt' },
            episodeIds: [1001], nowMs: time }).attemptId;
          acquisitions.bindPreparedTorrent({ attemptId, candidate: { indexerId: 7, guid: 'durable-attempt' }, hash: 'a'.repeat(40), nowMs: time });
          if (savedAttempt === 'dispatch_unknown') assert.equal(acquisitions.beginDispatch({ attemptId, nowMs: time }).sendNow, true);
        }
        return { state: 'held', reason: 'no_safe_release' };
      }, processStart: async () => {}, processCompletion: async () => {}, processPublish: async () => {} });
    t.after(async () => { await pipeline.close(); db.close(); handoffs.close(); acquisitions.close(); requests.close(); await rm(dir, { recursive: true, force: true }); });
    await pipeline.initialize();
    db.exec("CREATE TRIGGER fail_result BEFORE UPDATE ON acquisition_request_checks WHEN NEW.state IS NOT NULL BEGIN SELECT RAISE(ABORT,'result write failed'); END");
    assert.equal((await pipeline.tickRequests()).reason, 'queue_unavailable');
    assert.equal(db.prepare('SELECT state FROM acquisition_request_checks WHERE request_id=?').get(submitted.requestId).state, null);
    if (savedAttempt !== 'none_repeated_failure') db.exec('DROP TRIGGER fail_result');
    inspectUnavailable = savedAttempt === 'none_unavailable_ledger';
    if (savedAttempt === 'none_repeated_failure' || inspectUnavailable) {
      for (let turn = 0; turn < 3; turn++) { time += 300_000; await pipeline.tickRequests(); }
      assert.equal(calls, 1, 'failed persistence or unavailable inspection must not authorize a retry');
      assert.equal(db.prepare('SELECT state FROM acquisition_request_checks WHERE request_id=?').get(submitted.requestId).state, null);
      if (savedAttempt === 'none_repeated_failure') db.exec('DROP TRIGGER fail_result');
      inspectUnavailable = false;
    }
    // No restart or explicit initialize: the paced runtime must repair itself.
    for (let turn = 0; turn < 12; turn++) { time += 300_000; await pipeline.tickRequests(); }
    const check = db.prepare('SELECT state,reason,next_due_ms FROM acquisition_request_checks WHERE request_id=?').get(submitted.requestId);
    assert.equal(check.state, 'held');
    if (!hasAttempt) assert.ok(calls > 1, 'only proven no-attempt work may retry automatically');
    else if(savedAttempt==='reserved'){
      assert.ok(calls>1,'a provably unsent reservation may resume through the guarded processor');
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM acquisition_attempts').get().count,1);
      assert.equal(acquisitions.getAttempt(attemptId).status,'reserved');
      assert.equal(acquisitions.getAttempt(attemptId).expectedHash,'a'.repeat(40));
    } else {
      assert.equal(calls, 1, 'durable attempt must never redispatch');
      assert.equal(check.reason, 'interrupted_attempt_present');
      assert.equal(check.next_due_ms, null);
      assert.equal(acquisitions.getAttempt(attemptId).status, savedAttempt);
      if (savedAttempt === 'dispatch_unknown') assert.equal(acquisitions.beginDispatch({ attemptId, nowMs: time }).sendNow, false);
    }
  });
}

test('restart resumes a scoped observed attempt and checks the unclaimed watch target', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-observed-retry-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'watch', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      episodeIds: [1001, 1002], monitorFuture: true } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const queue = openAcquisitionRequestQueue(dbPath);
  const claim = queue.claimNext({ nowMs: 100 });
  queue.recordResult({ requestId: claim.requestId, pass: claim.pass,
    state: 'held', reason: 'interrupted_attempt_present', checkedMs: 100 });
  queue.close();
  const db = new DatabaseSync(dbPath);
  db.prepare(`INSERT INTO acquisition_attempts
    (request_id,anidb_id,indexer_id,candidate_digest,status,torrent_hash,
      created_ms,updated_ms) VALUES (1,42,5,'old','torrent_observed',?,1,1)`)
    .run('a'.repeat(40));
  db.prepare(`INSERT INTO acquisition_target_claims
    (attempt_id,anidb_id,episode_id) VALUES (1,42,1001)`).run();
  db.close();
  const visited = [];
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: authorizedSession, requestPageLimit: 1,
    processRequest: async ({ requestId }) => { visited.push(requestId);
      return { state: 'held', reason: 'no_release_candidates' }; },
    processStart: async () => {}, processCompletion: async () => {},
    processPublish: async () => {}, now: () => 200 });
  try {
    const recovered = await pipeline.initialize();
    assert.deepEqual(recovered.resumedRequests, [1]);
    const result = await pipeline.tickRequests({ priorityRequestId: 1 });
    assert.deepEqual(result.results.map((item) => item.requestId), [1]);
    assert.deepEqual(visited, [1]);
  } finally {
    await pipeline.close(); handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pipeline checks a fresh request before older rows and then resumes its cursor', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-fresh-pipeline-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  for (let id = 1; id <= 3; id++) requests.submit({ requesterId: 1,
    requestKey: `fresh-${id}`, nowMs: id,
    intent: { state: 'ready', anidbId: 40 + id, kind: 'series',
      episodeIds: [1000 + id], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const visited = [];
  const handoffs = openHandoffLedger(dbPath);
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: authorizedSession, requestPageLimit: 1,
    processRequest: async ({ requestId }) => { visited.push(requestId);
      return { state: 'held', reason: requestId === 3 ?
        'shoko_metadata_missing' : 'no_release_candidates' }; },
    processStart: async () => {}, processCompletion: async () => {},
    processPublish: async () => {}, now: () => 100 });
  try {
    await pipeline.initialize();
    const metadata = await pipeline.tickRequests({ priorityRequestId: 3 });
    assert.deepEqual(metadata.results[0], { requestId: 3, state: 'held',
      reason: 'shoko_metadata_missing', nextDueMs: 60_100 });
    await pipeline.tickRequests();
    assert.deepEqual(visited, [3, 1]);
  } finally {
    await pipeline.close(); handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed Sonarr ownership refresh holds the request cursor before a claim', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-ownership-pipeline-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'ownership-hold', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  let invoked = false;
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: authorizedSession,
    ownershipGate: { refresh: async () => ({ state: 'held' }),
      status: () => 'unavailable' },
    processRequest: async () => { invoked = true; },
    processStart: async () => {}, processCompletion: async () => {},
    processPublish: async () => {}, now: () => 100 });
  try {
    await pipeline.initialize();
    assert.deepEqual(await pipeline.tickRequests(), { state: 'held',
      reason: 'sonarr_ownership_unavailable' });
    assert.equal(invoked, false);
  } finally {
    await pipeline.close(); handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pipeline never invokes a download processor while qBittorrent authentication is held', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pipeline-auth-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'auth-hold', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  let invoked = 0;
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: { get: async () => ({ state: 'held',
      reason: 'authentication_backoff' }), invalidate: () => {} },
    processRequest: async () => { invoked++; return { state: 'held', reason: 'unsafe' }; },
    processStart: async () => { invoked++; },
    processCompletion: async () => { invoked++; },
    processPublish: async () => ({ state: 'held', reason: 'not_prepared' }),
    now: () => 100 });
  try {
    await pipeline.initialize();
    const result = await pipeline.tickRequests();
    assert.equal(result.results[0].reason, 'authentication_backoff');
    assert.equal(invoked, 0);
  } finally {
    await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart reconciliation precedes worker ticks and later requests advance', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pipeline-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  for (let id = 1; id <= 3; id++) requests.submit({ requesterId: 1,
    requestKey: `request-${id}`, nowMs: id,
    intent: { state: 'ready', anidbId: 40 + id, kind: 'series',
      episodeIds: [1000 + id], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const oldQueue = openAcquisitionRequestQueue(dbPath);
  assert.equal(oldQueue.claimNext({ nowMs: 100 }).requestId, 1);
  oldQueue.close();
  const visited = [];
  let pipeline;
  try {
    pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
      requestPageLimit: 1,
      qbBaseUrl, sessionGate: authorizedSession,
      processRequest: async ({ requestId }) => {
        visited.push(requestId);
        return { state: 'held', reason: 'target_not_proven_missing' };
      },
      processStart: async () => { throw new Error('No start expected'); },
      processCompletion: async () => { throw new Error('No completion expected'); },
      processPublish: async () => { throw new Error('No publish expected'); },
      now: () => 200 });
    assert.deepEqual(await pipeline.tickRequests(),
      { state: 'held', reason: 'reconciliation_required' });
    const recovery = await pipeline.initialize();
    assert.deepEqual(recovery.requests.resolved, [1]);
    const page = await pipeline.tickRequests();
    assert.equal(page.state, 'page');
    assert.deepEqual(visited, [2]);
    assert.deepEqual(page.results.map((entry) => entry.requestId), [2]);
    assert.equal((await pipeline.tickCompletions()).state, 'pass_complete');
    const nextPage = await pipeline.tickRequests();
    assert.deepEqual(nextPage.results.map((entry) => entry.requestId), [3]);
    assert.deepEqual(visited, [2, 3]);
    assert.deepEqual(await pipeline.tickStarts(), { state: 'idle' });
    assert.equal(pipeline.tickPublish,undefined);
    await pipeline.close();
    assert.deepEqual(await pipeline.tickRequests(),
      { state: 'held', reason: 'pipeline_closed' });
  } finally {
    if (pipeline) await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unverified interrupted request holds its claim while a later request advances', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pipeline-unverified-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'unverified', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      episodeIds: [1001], monitorFuture: false } });
  requests.submit({ requesterId: 1, requestKey: 'independent', nowMs: 2,
    intent: { state: 'ready', anidbId: 43, kind: 'movie',
      episodeIds: [1002], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const oldQueue = openAcquisitionRequestQueue(dbPath);
  oldQueue.claimNext({ nowMs: 100 });
  oldQueue.close();
  const inspectRequest = acquisitions.inspectRequestAttempts.bind(acquisitions);
  let available = false;
  const processed = [];
  acquisitions.inspectRequestAttempts = (...args) => {
    if (!available) throw new Error('ledger unavailable');
    return inspectRequest(...args);
  };
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: authorizedSession,
    processRequest: async ({ requestId }) => { processed.push(requestId);
      return { state: 'held', reason: 'not_ready' }; },
    processStart: async () => { throw new Error('must not start'); },
    processCompletion: async () => { throw new Error('must not complete'); },
    processPublish: async () => { throw new Error('must not publish'); },
    now: () => 200 });
  try {
    const first = await pipeline.initialize();
    assert.equal(first.state, 'reconciled');
    assert.deepEqual(first.requests.held, [1]);
    assert.deepEqual((await pipeline.tickRequests()).results.map((item) => item.requestId), [2]);
    assert.deepEqual(processed, [2]);
    available = true;
    const recovered = await pipeline.initialize();
    assert.equal(recovered.state, 'reconciled');
    assert.deepEqual(recovered.requests.resolved, [1]);
    assert.equal((await pipeline.tickRequests()).state, 'pass_complete');
  } finally {
    await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('repeated reconciliation never rewrites a live request search', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pipeline-live-reconcile-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'stale', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      episodeIds: [1001], monitorFuture: false } });
  const live = requests.submit({ requesterId: 1, requestKey: 'live', nowMs: 2,
    intent: { state: 'ready', anidbId: 43, kind: 'movie',
      episodeIds: [1002], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const oldQueue = openAcquisitionRequestQueue(dbPath);
  oldQueue.claimNext({ nowMs: 100 }); // request 1: crash leftover
  oldQueue.close();
  const inspectRequest = acquisitions.inspectRequestAttempts.bind(acquisitions);
  let available = false;
  acquisitions.inspectRequestAttempts = (...args) => {
    if (!available) throw new Error('ledger unavailable');
    return inspectRequest(...args);
  };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let searching;
  const searchStarted = new Promise((resolve) => { searching = resolve; });
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: authorizedSession,
    processRequest: async ({ requestId }) => {
      // The live search reserves a release before it finishes.
      acquisitions.reserve({ requestId, candidate: { indexerId: 7, guid: 'live' },
        episodeIds: [1002], nowMs: 210 });
      searching();
      await gate;
      return { state: 'held', reason: 'no_safe_release' };
    },
    processStart: async () => ({ state: 'held', reason: 'disabled' }),
    processCompletion: async () => ({ state: 'held', reason: 'disabled' }),
    processPublish: async () => ({ state: 'held', reason: 'disabled' }),
    now: () => 200 });
  const reader = openAcquisitionRequestQueue(dbPath);
  try {
    const first = await pipeline.initialize();
    assert.deepEqual(first.requests.held, [1]);
    const tick = pipeline.tickRequests({ priorityRequestId: live.requestId });
    await searchStarted;
    available = true;
    const during = await pipeline.initialize();
    assert.equal(during.requests.state, 'deferred');
    assert.deepEqual(during.requests.held, [1],
      'the stale claim stays held for a later pass');
    assert.equal(reader.getResult(live.requestId).state, null,
      'the live claim is left to its worker');
    release();
    const page = await tick;
    assert.deepEqual(page.results.map((item) => [item.requestId, item.reason]),
      [[live.requestId, 'no_safe_release']]);
    assert.equal(reader.getResult(live.requestId).reason, 'no_safe_release');
    const after = await pipeline.initialize();
    assert.deepEqual(after.requests.resolved, [1]);
    assert.deepEqual(after.requests.held, []);
  } finally {
    release();
    reader.close();
    await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a completed transfer progresses while a request search is still running', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pipeline-drain-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'one', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl, sessionGate: authorizedSession,
    processRequest: async () => { entered(); await blocked;
      return { state: 'held', reason: 'availability_unavailable' }; },
    processStart: async () => ({ state: 'held', reason: 'disabled' }),
    processCompletion: async () => ({ state: 'held', reason: 'disabled' }),
    processPublish: async () => ({ state: 'held', reason: 'disabled' }),
    now: () => 200 });
  try {
    await pipeline.initialize();
    const running = pipeline.tickRequests();
    await started;
    assert.equal((await pipeline.tickCompletions()).state, 'pass_complete');
    let drained = false;
    const closing = pipeline.close().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    release();
    assert.equal((await running).state, 'pass_complete');
    await closing;
    assert.equal(drained, true);
  } finally {
    release(); await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('missing recent baseline holds startup until explicit initialization without dropping queue work',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-startup-readiness-')),dbPath=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath);
 let ready=false,reads=0;
 const pipeline=openAcquisitionPipeline({dbPath,acquisitions,qbBaseUrl,sessionGate:authorizedSession,
  readinessGate:()=>ready?{state:'ready'}:{state:'held',reason:'recent_baseline_required'},
  processRequest:async()=>{reads++;return{state:'held',reason:'no_safe_release'}},processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{},now:()=>100});
 try{
  assert.deepEqual(await pipeline.initialize(),{state:'held',reason:'recent_baseline_required'});
  assert.equal((await pipeline.tickRequests()).reason,'reconciliation_required');assert.equal(reads,0);
  ready=true;assert.equal((await pipeline.initialize()).state,'reconciled');
 }finally{await pipeline.close();handoffs.close();acquisitions.close();requests.close();await rm(dir,{recursive:true,force:true});}
});

test('two bounded request claims exclude duplicate work and shutdown drains both',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-overlap-')),dbPath=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(dbPath);
 for(let id=1;id<=3;id++)requests.submit({requesterId:1,requestKey:'slot-'+id,nowMs:id,
   intent:{state:'ready',anidbId:40+id,kind:'series',episodeIds:[1000+id],monitorFuture:false}});
 const acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath);
 const waiting=new Map();
 const pipeline=openAcquisitionPipeline({dbPath,acquisitions,qbBaseUrl,sessionGate:authorizedSession,
   requestPageLimit:1,requestSlots:2,processStart:async()=>{},processCompletion:async()=>{},now:()=>100,
   processRequest:async({requestId})=>{
     assert.ok(!waiting.has(requestId));
     await new Promise(resolve=>waiting.set(requestId,resolve));
     return {state:'held',reason:'no_release_candidates'};
   }});
 try{
   await pipeline.initialize();
   const one=pipeline.tickRequests({priorityRequestId:2});
   const two=pipeline.tickRequests({priorityRequestId:2});
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual([...waiting.keys()],[2,1]);
   assert.equal((await pipeline.tickRequests()).reason,'pipeline_busy');
   await pipeline.initialize();
   let closed=false;const drained=pipeline.close().then(()=>{closed=true});
   waiting.get(1)();await two;assert.equal(closed,false);
   assert.equal((await pipeline.tickRequests()).reason,'pipeline_closed');
   waiting.get(2)();await one;await drained;
 }finally{
   for(const release of waiting.values())release();
   await pipeline.close();handoffs.close();acquisitions.close();requests.close();
   await rm(dir,{recursive:true,force:true});
 }
});
