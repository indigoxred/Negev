import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openHandoffLedger } from '../src/acquisition/handoff-ledger.mjs';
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

test('targeted rescan runs before single-file replacement and cannot duplicate it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-rescan-pipeline-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const submitted = requests.submit({ requesterId: 1,
    requestKey: 'rescan', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  let status = 'pending';
  let rescans = 0;
  let replacements = 0;
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    shokoRescans: {
      listDue: () => status === 'pending' ? [{ attemptId: 7,
        manifest: {} }] : [],
      isEnrolled: () => true, getAttemptStatus: () => status,
      endAttempt: () => { status = 'review'; },
    },
    recognitionRecoveries: { listPending: () => [{ attemptId: 7 }] },
    qbBaseUrl, sessionGate: authorizedSession,
    processRequest: async () => ({ state: 'held', reason: 'no_safe_release' }),
    processRescan: async () => { rescans++; status = 'done';
      return { state: 'linked', requestId: submitted.requestId,
        attemptId: 7 }; },
    processRecovery: async () => { replacements++;
      return { state: 'recovered', requestId: submitted.requestId,
        attemptId: 7 }; },
    processStart: async () => {}, processCompletion: async () => {},
    processPublish: async () => {}, now: () => 100 });
  try {
    await pipeline.initialize();
    assert.equal((await pipeline.tickRecovery()).state, 'linked');
    assert.equal((await pipeline.tickRecovery()).state, 'idle');
    assert.equal(rescans, 1);
    assert.equal(replacements, 0);
    status = 'review';
    assert.equal((await pipeline.tickRecovery()).state, 'recovered');
    assert.equal(replacements, 1);
  } finally {
    await pipeline.close(); handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a perpetually due rescan cannot starve another file preservation', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'negev-fair-recovery-'));
  const dbPath=path.join(dir,'state.sqlite');const requests=openRequestLedger(dbPath);
  const acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath);const calls=[];
  const pipeline=openAcquisitionPipeline({dbPath,acquisitions,qbBaseUrl,sessionGate:authorizedSession,
    shokoRescans:{listDue:()=>[{attemptId:7,manifest:{}}],isEnrolled:()=>true,getAttemptStatus:id=>id===8?'review':'pending',endAttempt:()=>{}},
    recognitionRecoveries:{listPending:()=>[{attemptId:8}]},processRescan:async()=>{calls.push('rescan');return{state:'awaiting_shoko'}},processRecovery:async()=>{calls.push('preserve');return{state:'awaiting_shoko'}},
    processRequest:async()=>{},processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{},now:()=>100});
  try{await pipeline.initialize();await pipeline.tickRecovery();await pipeline.tickRecovery();assert.deepEqual(calls,['rescan','preserve']);}
  finally{await pipeline.close();handoffs.close();acquisitions.close();requests.close();await rm(dir,{recursive:true,force:true});}
});

test('a preserved recovery wakes its request for an immediate guarded replacement pass', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-recovery-pipeline-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const submitted = requests.submit({ requesterId: 1,
    requestKey: 'recovery', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  let pending = true;
  const visited = [];
  const pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
    recognitionRecoveries: { listPending: () => pending
      ? [{ attemptId: 7 }] : [] },
    qbBaseUrl, sessionGate: authorizedSession,
    processRequest: async ({ requestId }) => { visited.push(requestId);
      return { state: 'held', reason: 'no_safe_release' }; },
    processRecovery: async () => { pending = false;
      return { state: 'recovered', requestId: submitted.requestId,
        attemptId: 7 }; },
    processStart: async () => {}, processCompletion: async () => {},
    processPublish: async () => {}, now: () => 100 });
  try {
    await pipeline.initialize();
    await pipeline.tickRequests();
    assert.equal((await pipeline.tickRecovery()).state, 'recovered');
    await pipeline.tickRequests();
    assert.deepEqual(visited, [submitted.requestId, submitted.requestId]);
  } finally {
    await pipeline.close(); handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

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
    assert.deepEqual(await pipeline.tickPublish(), { state: 'idle' });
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

test('a held request does not block a later synthetic request-to-publish chain', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-pipeline-chain-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  for (let id = 1; id <= 2; id++) requests.submit({ requesterId: 1,
    requestKey: `chain-${id}`, nowMs: id,
    intent: { state: 'ready', anidbId: 40 + id, kind: 'series',
      episodeIds: [1000 + id], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const candidate = { indexerId: 7, guid: 'synthetic-second' };
  const hash = 'a'.repeat(40);
  const events = [];
  let attemptId;
  let pipeline;
  try {
    pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
      qbBaseUrl, sessionGate: authorizedSession,
      processRequest: async ({ requestId }) => {
        events.push(`request:${requestId}`);
        if (requestId === 1) return { state: 'held',
          reason: 'target_not_proven_missing' };
        attemptId = acquisitions.reserve({ requestId, candidate,
          episodeIds: [1002], nowMs: 200 }).attemptId;
        acquisitions.bindPreparedTorrent({ attemptId, candidate, hash,
          nowMs: 201 });
        acquisitions.recordFilePlan({ attemptId, hash,
          plannedFiles: [{ name: '02.mkv', size: 10,
            episodeIds: [1002] }], nowMs: 202 });
        acquisitions.beginDispatch({ attemptId, nowMs: 203 });
        acquisitions.recordTorrent({ attemptId, hash, nowMs: 204 });
        return { state: 'stopped_observed', attemptId };
      },
      processStart: async ({ attemptId: selected }) => {
        events.push(`start:${selected}`);
        assert.equal(acquisitions.beginStart({ attemptId: selected, hash,
          manifestDigest: 'b'.repeat(64), nowMs: 205 }).state,
        'start_unknown');
        return { state: 'start_unknown' };
      },
      processCompletion: async ({ attemptId: selected }) => {
        events.push(`completion:${selected}`);
        const manifest = { anidbId: 42, torrentHash: hash,
          files: [{ name: '02.mkv', size: 10, ed2k: 'C'.repeat(32),
            anidbFileId: 51, episodeIds: [1002] }], subtitles: [] };
        const prepared = { ...manifest, state: 'handoff_prepared',
          publishReady: false, holdingPath: path.join(dir, 'holding'),
          evidenceDigest: evaluateHandoffEvidence(manifest).digest };
        assert.equal(handoffs.recordPrepared({ attemptId: selected,
          prepared, nowMs: 206 }).state, 'prepared');
        return { state: 'handoff_prepared' };
      },
      processPublish: async ({ attemptId: selected }) => {
        events.push(`publish:${selected}`);
        const row = handoffs.getHandoff(selected);
        const intent = handoffs.beginPublish({ attemptId: selected,
          evidenceDigest: row.evidenceDigest, nowMs: 207 });
        assert.equal(intent.state, 'publish_unknown');
        assert.equal(handoffs.markPublishedObserved({ attemptId: selected,
          evidenceDigest: row.evidenceDigest,
          publishName: intent.publishName, nowMs: 208 }).state,
        'published_observed');
        return { state: 'published_observed' };
      }, now: () => 5_000 });
    assert.equal((await pipeline.tickRequests()).reason, 'reconciliation_required');
    await pipeline.initialize();
    const checked = await pipeline.tickRequests();
    assert.deepEqual(checked.results.map((entry) => entry.state),
      ['held', 'stopped_observed']);
    assert.equal((await pipeline.tickStarts()).result.state, 'start_unknown');
    assert.equal((await pipeline.tickCompletions()).result.state,
      'handoff_prepared');
    assert.equal((await pipeline.tickPublish()).result.state, 'published_observed');
    assert.deepEqual(events, ['request:1', 'request:2',
      `start:${attemptId}`, `completion:${attemptId}`, `publish:${attemptId}`]);
    assert.equal(handoffs.getHandoff(attemptId).status, 'published_observed');
    assert.equal((await pipeline.tickStarts()).state, 'idle');
    await pipeline.close();
    pipeline = openAcquisitionPipeline({ dbPath, acquisitions,
      qbBaseUrl, sessionGate: authorizedSession,
      processRequest: async () => { throw new Error('No request replay'); },
      processStart: async () => { throw new Error('No start replay'); },
      processCompletion: async () => { throw new Error('No completion replay'); },
      processPublish: async () => { throw new Error('No publish replay'); },
      now: () => 5_001 });
    await pipeline.initialize();
    assert.equal((await pipeline.tickStarts()).state, 'idle');
    assert.equal((await pipeline.tickPublish()).state, 'idle');
    assert.equal((await pipeline.tickCompletions()).state, 'pass_complete');
    assert.equal((await pipeline.tickRequests()).state, 'pass_complete');
  } finally {
    if (pipeline) await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});


test('pending bonuses resume from the completion clock without holding the media lane',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-bonus-clock-'));const dbPath=path.join(dir,'state.sqlite');const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath);let calls=0,finish;const wait=new Promise(r=>finish=r);
 const pipeline=openAcquisitionPipeline({dbPath,acquisitions:{...acquisitions,listPendingBonuses:()=>[{attemptId:8,name:'Extras/OVA.mkv'}]},qbBaseUrl,sessionGate:authorizedSession,processRequest:async()=>{},processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{},processBonus:async()=>{calls++;await wait;return {state:'bonus_waiting'}},now:()=>100});
 try{await pipeline.initialize();await pipeline.tickCompletions();assert.equal(calls,1);await pipeline.tickCompletions();assert.equal(calls,1,'one active bonus observation only');finish();await pipeline.close();}finally{finish();await pipeline.close();handoffs.close();acquisitions.close();requests.close();await rm(dir,{recursive:true,force:true});}
});

test('a bonus that cannot save its next check does not starve later bonuses', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-bonus-fair-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath), acquisitions = openAcquisitionLedger(dbPath),
    handoffs = openHandoffLedger(dbPath);
  let clock = 100;
  const seen = [];
  const settled = [];
  // The ledger keeps returning both, oldest first: the first never saves.
  const pending = [{ attemptId: 8, name: 'Extras/Stuck.mkv' }, { attemptId: 9, name: 'Extras/OVA.mkv' }];
  const pipeline = openAcquisitionPipeline({ dbPath,
    acquisitions: { ...acquisitions, listPendingBonuses: ({ limit }) => pending.slice(0, limit) },
    qbBaseUrl, sessionGate: authorizedSession,
    processRequest: async () => {}, processStart: async () => {},
    processCompletion: async () => ({ state: 'pass_complete' }), processPublish: async () => {},
    processBonus: async ({ item }) => {
      seen.push(item.name);
      const done = Promise.resolve({ state: 'bonus_waiting' });
      settled.push(done);
      return done;
    },
    now: () => clock });
  try {
    await pipeline.initialize();
    for (let i = 0; i < 3; i++) {
      await pipeline.tickCompletions();
      await Promise.all(settled);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(seen, ['Extras/Stuck.mkv', 'Extras/OVA.mkv'],
      'the second bonus gets a turn and neither repeats within a minute');
    clock += 60_000;
    await pipeline.tickCompletions();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seen.at(-1), 'Extras/Stuck.mkv', 'it is retried after a minute');
  } finally {
    await pipeline.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed bonus retry persistence stays fair at75s cadence beyond one bounded page',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-bonus-cadence-')),dbPath=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath);
 let clock=100;const seen=[],reads=[];
 const pending=Array.from({length:25},(_,i)=>({attemptId:i+1,name:'Extras/'+i+'.mkv',nextCheckMs:10}));
 const listPendingBonuses=({limit,after,order})=>{
  assert.equal(order,'due');
  reads.push(limit);return pending.filter(x=>!after||
   x.attemptId>after.attemptId||x.attemptId===after.attemptId&&x.name>after.name).slice(0,limit);
 };
 const pipeline=openAcquisitionPipeline({dbPath,acquisitions:{...acquisitions,listPendingBonuses},qbBaseUrl,sessionGate:authorizedSession,
  processRequest:async()=>{},processStart:async()=>{},processCompletion:async()=>({state:'pass_complete'}),processPublish:async()=>{},
  processBonus:async({item})=>{seen.push(item.attemptId);throw Error('Controlled retry journal failure');},now:()=>clock});
 try{
  await pipeline.initialize();
  for(let i=0;i<26;i++){await pipeline.tickCompletions();await new Promise(resolve=>setImmediate(resolve));clock+=75000;}
  assert.deepEqual(seen,[...pending.map(x=>x.attemptId),1],'every due identity gets a turn before wrapping despite failed writes');
  assert.ok(reads.every(limit=>limit===20));assert.ok(reads.length<=52,'at most two bounded reads per turn');
 }finally{await pipeline.close();handoffs.close();acquisitions.close();requests.close();await rm(dir,{recursive:true,force:true});}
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


test('real bonus queue retries the oldest failed save while later due times keep moving',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-bonus-moving-')),dbPath=path.join(root,'state.sqlite');
  const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath),db=new DatabaseSync(dbPath);
  const requestId=requests.submit({requesterId:1,requestKey:'bonus-moving',nowMs:1,intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001],monitorFuture:false}}).requestId;
  const candidate={indexerId:7,guid:'bonus-pack'},hash='a'.repeat(40),attemptId=acquisitions.reserve({requestId,candidate,episodeIds:[1001],nowMs:2}).attemptId;
  acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:3});acquisitions.recordFilePlan({attemptId,hash,plannedFiles:[{name:'main.mkv',size:10,episodeIds:[1001]}],nowMs:4});
  const bonuses=['A','B'].map((name,i)=>({name:'Extras/'+name+'.mkv',size:10,anidbId:43,episodeIds:[2001+i],kind:'ova',evidence:'shoko_filename_prediction'}));
  assert.equal(acquisitions.recordBonusPlan({attemptId,hash,files:bonuses,nowMs:5}).state,'planned');
  db.exec("CREATE TRIGGER fail_old_bonus BEFORE UPDATE ON acquisition_bonus_files WHEN NEW.file_name='Extras/A.mkv' BEGIN SELECT RAISE(ABORT,'controlled oldest save failure'); END");
  let clock=100;const seen=[],reads=[];const list=acquisitions.listPendingBonuses.bind(acquisitions);
  acquisitions.listPendingBonuses=input=>{reads.push(input.limit);return list(input);};
  const pipeline=openAcquisitionPipeline({dbPath,acquisitions,qbBaseUrl,sessionGate:authorizedSession,now:()=>clock,
    processRequest:async()=>{},processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{},
    processBonus:async({item})=>{seen.push(item.name);return acquisitions.recordBonusProgress({attemptId:item.attemptId,name:item.name,status:'selected',nextCheckMs:clock+60000,nowMs:clock});}});
  try{
    await pipeline.initialize();
    for(let i=0;i<8;i++){await pipeline.tickCompletions();await new Promise(r=>setImmediate(r));clock+=75000;}
    assert.deepEqual(seen,Array.from({length:8},(_,i)=>bonuses[i%2].name));
    assert.ok(reads.every(n=>n===20));assert.ok(reads.length<=16);
  }finally{await pipeline.close();db.close();handoffs.close();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true});}
});

for (const [restart, combined] of [[false,false], [true,false], [false,true], [true,true]]) {
  test(`older optional retry is bounded under continuous new arrivals (restart=${restart}, failedWrite=${combined})`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-bonus-arrivals-')), dbPath = path.join(root, 'state.sqlite');
    const requests = openRequestLedger(dbPath), acquisitions = openAcquisitionLedger(dbPath), handoffs = openHandoffLedger(dbPath);
    let clock = 100, pipeline, db;
    const seen = [], reads = [];
    const list = acquisitions.listPendingBonuses.bind(acquisitions);
    acquisitions.listPendingBonuses = input => { const page = list(input); reads.push({ time: clock, limit: input.limit,
      count: page.length, dueCount: list({ nowMs: clock, limit: 100 }).length }); return page; };
    const add = n => {
      const requestId = requests.submit({ requesterId: 1, requestKey: 'arrival' + n, nowMs: clock,
        intent: { state: 'ready', anidbId: 100 + n, kind: 'series', episodeIds: [1000 + n], monitorFuture: false } }).requestId;
      const candidate = { indexerId: 7, guid: 'arrival' + n }, hash = n.toString(16).padStart(40, 'a');
      const attemptId = acquisitions.reserve({ requestId, candidate, episodeIds: [1000 + n], nowMs: clock }).attemptId;
      acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: clock });
      acquisitions.recordFilePlan({ attemptId, hash, plannedFiles: [{ name: 'main.mkv', size: 10, episodeIds: [1000 + n] }], nowMs: clock });
      assert.equal(acquisitions.recordBonusPlan({ attemptId, hash, nowMs: clock, files: [{ name: 'Extras/' + n + '.mkv', size: 10,
        anidbId: 10000 + n, episodeIds: [20000 + n], kind: 'ova', evidence: 'shoko_filename_prediction' }] }).state, 'planned');
    };
    const open = () => openAcquisitionPipeline({ dbPath, acquisitions, qbBaseUrl, sessionGate: authorizedSession, now: () => clock,
      processRequest: async () => {}, processStart: async () => {}, processCompletion: async () => {}, processPublish: async () => {},
      processBonus: async ({ item }) => {
        seen.push({ turn: (clock - 100) / 75000, id: item.attemptId });
        if (combined && item.attemptId <= 2) return acquisitions.recordBonusProgress({ attemptId: item.attemptId,
          name: item.name, status: 'selected', nextCheckMs: clock + 60000, nowMs: clock });
        if (seen.length === 1) return acquisitions.recordBonusProgress({ attemptId: item.attemptId, name: item.name, status: 'selected', nextCheckMs: clock + 60000, nowMs: clock });
        for (const status of ['published', 'identified', 'playable']) assert.equal(acquisitions.recordBonusProgress({ attemptId: item.attemptId, name: item.name,
          status, fileId: 30000 + item.attemptId, nowMs: clock }).state, status);
        return { state: 'playable' };
      } });
    try {
      pipeline = open(); await pipeline.initialize(); add(0);
      if (combined) {
        add(1); db = new DatabaseSync(dbPath);
        db.exec("CREATE TRIGGER fail_first_optional BEFORE UPDATE ON acquisition_bonus_files WHEN NEW.file_name='Extras/0.mkv' BEGIN SELECT RAISE(ABORT,'controlled oldest retry write failure'); END");
      }
      await pipeline.tickCompletions(); await new Promise(resolve => setImmediate(resolve));
      if (restart) { await pipeline.close(); pipeline = open(); await pipeline.initialize(); }
      for (let n = 1; n <= (combined ? 32 : 24); n++) {
        clock += 75000; if (!combined || n >= 3) add(combined ? n - 1 : n);
        await pipeline.tickCompletions(); await new Promise(resolve => setImmediate(resolve));
      }
      if (combined) {
        assert.ok(seen.filter(item => item.id === 2).length >= 4,
          'a failed older write plus newer arrivals cannot starve the durable second retry');
      } else {
        const retried = seen.find((item, index) => index > 0 && item.id === 1);
        assert.ok(retried && retried.turn <= 2, 'older durable retry must run within two turns while newer identities arrive');
        assert.ok(list({ nowMs: clock, limit: 100 }).length <= 2);
        assert.ok(reads.every(read => read.dueCount <= 2), 'two-file starvation fixture stays bounded throughout');
      }
      assert.ok(reads.every(read => read.limit === 20 && read.count <= 20));
      assert.ok(Object.values(Object.groupBy(reads, read => read.time)).every(turn => turn.length <= 2));
    } finally { await pipeline?.close(); db?.close(); handoffs.close(); acquisitions.close(); requests.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test('a quick confirmed link yields to one more due attempt, a hold ends the turn', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rescan-burst-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const {requestId} = requests.submit({requesterId:1,requestKey:'burst',nowMs:1,
    intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001],monitorFuture:false}});
  const acquisitions = openAcquisitionLedger(dbPath), handoffs = openHandoffLedger(dbPath);
  const calls = [];
  const pipeline = openAcquisitionPipeline({dbPath, acquisitions, qbBaseUrl, sessionGate:authorizedSession,
    shokoRescans:{ listDue:()=>[{attemptId:calls.length+1,manifest:{}}], isEnrolled:()=>true,
      getAttemptStatus:()=> 'pending', endAttempt:()=>{} },
    processRescan:async ({item})=>{
      calls.push(item.attemptId);
      return {state:item.attemptId===3?'awaiting_shoko':'linked', requestId};
    },
    processRequest:async()=>{},processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{},now:()=>100});
  t.after(async()=>{await pipeline.close();handoffs.close();acquisitions.close();requests.close();
    await rm(dir,{recursive:true,force:true});});
  await pipeline.initialize();
  await pipeline.tickRecovery();
  assert.deepEqual(calls,[1,2]);
  await pipeline.tickRecovery();
  assert.deepEqual(calls,[1,2,3]);
});
