import assert from 'node:assert/strict';
import test from 'node:test';
import { createPipelineScheduler } from
  '../src/acquisition/acquisition-pipeline-scheduler.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker } from
  '../src/acquisition/acquisition-request-queue.mjs';

function clock() {
  const jobs = new Map();
  let nextId = 0;
  return {
    setTimer(callback, delay) { jobs.set(++nextId, { callback, delay }); return nextId; },
    clearTimer(id) { jobs.delete(id); },
    async advance() {
      const [id, job] = jobs.entries().next().value;
      jobs.delete(id);
      await job.callback();
    },
    delays() { return [...jobs.values()].map((job) => job.delay); },
  };
}

for(const outcome of ['processed','rejected'])test('detached request lane reports activity and '+outcome+' only on settlement while media progresses',async()=>{
 const timer=clock();let time=100,finish;const pending=new Promise(resolve=>finish=resolve);const media=[];
 const pipeline={initialize:async()=>({state:'reconciled'}),
  tickRequests:async()=>{await pending;if(outcome==='rejected')throw Error('private provider detail');return{state:'processed'};},
  tickCompletions:async()=>{media.push('completion');return{state:'idle'};},
  tickStarts:async()=>{media.push('start');return{state:'processed'};},close:async()=>{}};
 const scheduler=createPipelineScheduler({pipeline,now:()=>time,setTimer:timer.setTimer,clearTimer:timer.clearTimer});
 try{
  await scheduler.start();scheduler.wakeRequest(7);await timer.advance();
  assert.equal(scheduler.getStatus().state,'running');assert.equal(scheduler.getStatus().activeStage,'requests');
  assert.deepEqual(scheduler.getStatus().requestLane,{state:'running',lastResult:null,lastFinishedMs:null});
  assert.equal(scheduler.getStatus().lastFinishedMs,null,'launch is not completion');
  time=200;await timer.advance();time=300;await timer.advance();
  assert.deepEqual(media,['completion','start']);
  assert.equal(scheduler.getStatus().requestLane.state,'running');
  assert.equal(scheduler.getStatus().state,'running','idle between media ticks still has a live request');
  time=400;finish();await new Promise(resolve=>setImmediate(resolve));
  const expected=outcome==='rejected'?'held':'processed';
  assert.deepEqual(scheduler.getStatus().requestLane,{state:'idle',lastResult:expected,lastFinishedMs:400});
  assert.equal(scheduler.getStatus().lastStage,'requests');assert.equal(scheduler.getStatus().lastResult,expected);
  assert.equal(scheduler.getStatus().lastFinishedMs,400);assert.equal(scheduler.getStatus().state,'waiting');
 }finally{finish();await scheduler.stop();}
});

test('a new request gets a prompt first turn before older queued work without starving stages', async () => {
  const timer = clock();
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickPublish: async () => { calls.push('publish'); return { state: 'idle' }; },
    tickStarts: async () => { calls.push('start'); return { state: 'idle' }; },
    tickRequests: async (options) => { calls.push(options?.priorityRequestId ?? 'normal'); return { state: 'page' }; },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  scheduler.wakeRequest(23);
  assert.deepEqual(timer.delays(), [1_000]);
  await timer.advance();
  assert.deepEqual(calls, [23]);
  await timer.advance();
  assert.deepEqual(calls, [23, 'completion']);
  await scheduler.stop();
});

test('a newly submitted request precedes restart backlog in the priority queue', async () => {
  const timer = clock();
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled',
      resumedRequests: [1, 6, 8, 10] }),
    tickCompletions: async () => ({ state: 'idle' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    tickRequests: async ({ priorityRequestId } = {}) => {
      calls.push(priorityRequestId);
      return { state: 'page' };
    },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  scheduler.wakeRequest(87);
  await timer.advance();
  assert.deepEqual(calls, [87]);
  await scheduler.stop();
});

test('a due saved candidate sweep gets prompt continuation turns while other stages still run', async () => {
  const timer = clock();
  const calls = [];
  let requestTurns = 0;
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickPublish: async () => { calls.push('publish'); return { state: 'idle' }; },
    tickStarts: async () => { calls.push('start'); return { state: 'idle' }; },
    tickRequests: async ({ priorityRequestId } = {}) => {
      calls.push(priorityRequestId ?? 'normal');
      requestTurns++;
      return { state: 'page', results: requestTurns < 3
        ? [{ requestId: 74, state: 'held', reason: 'season_pack_search_pending',
          continuationDueMs: 1_000 }] : [] };
    },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline, now: () => 1_000,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  scheduler.wakeRequest(74);
  await timer.advance();
  assert.deepEqual(calls, [74]);
  await timer.advance();
  assert.deepEqual(calls, [74, 'completion']);
  assert.deepEqual(timer.delays(), [1_000]);
  await timer.advance();
  assert.deepEqual(calls, [74, 'completion', 74]);
  await timer.advance();
  assert.deepEqual(calls, [74, 'completion', 74, 'start']);
  assert.deepEqual(timer.delays(), [1_000]);
  await timer.advance();
  assert.deepEqual(calls, [74, 'completion', 74, 'start', 74]);
  await scheduler.stop();
});

test('the real queue accepts scheduler continuations and keeps their cursor', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-scheduler-queue-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const ledger = openRequestLedger(dbPath);
  const saved = ledger.submit({ requesterId: 1, requestKey: 'scan',
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      episodeIds: [1001], monitorFuture: false }, nowMs: 1 });
  const queue = openAcquisitionRequestQueue(dbPath);
  const timer = clock();
  const seen = [];
  const fingerprint = `${'a'.repeat(64)}:${'b'.repeat(64)},${'c'.repeat(64)}`;
  const worker = createAcquisitionPageWorker({ queue, limit: 1,
    now: () => 1_000,
    processRequest: async ({ candidateOffset }) => {
      seen.push(candidateOffset);
      return { state: 'held', reason: 'no_safe_release',
        nextCandidateOffset: candidateOffset + 1,
        nextCandidateFingerprint: fingerprint };
    } });
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => ({ state: 'idle' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    tickRequests: (options) => worker.runOnce(options),
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline, now: () => 1_000,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  try {
    await scheduler.start();
    scheduler.wakeRequest(saved.requestId);
    for (let i = 0; i < 5; i++) await timer.advance();
    assert.deepEqual(seen, [0, 1, 2]);
  } finally {
    await scheduler.stop();
    queue.close(); ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing metadata gets a due retry without waiting for a full stage cycle', async () => {
  const timer = clock();
  const calls = [];
  let nowMs = 0;
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    tickRequests: async ({ priorityRequestId } = {}) => {
      calls.push(priorityRequestId);
      return { state: 'page', results: priorityRequestId === 7 && nowMs === 0
        ? [{ requestId: 7, state: 'held', reason: 'shoko_metadata_missing',
          nextDueMs: 60_000 }] : [] };
    },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    now: () => nowMs, stepDelayMs: 120_000,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  scheduler.wakeRequest(7);
  await timer.advance();
  assert.deepEqual(timer.delays(), [60_000]);
  nowMs = 60_000;
  await timer.advance();
  assert.deepEqual(timer.delays(), [1_000]);
  nowMs = 61_000;
  await timer.advance();
  assert.deepEqual(calls, [7, 'completion', 7]);
  await scheduler.stop();
});

test('a busy-reader deadline from the real request worker reaches the live scheduler', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-live-deadline-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const ledger = openRequestLedger(dbPath);
  ledger.submit({ requesterId: 1, requestKey: 'deadline', nowMs: 0,
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      episodeIds: [1001], monitorFuture: false } });
  const queue = openAcquisitionRequestQueue(dbPath);
  let nowMs = 0;
  const timer = clock(), seen = [];
  const worker = createAcquisitionPageWorker({ queue, limit: 1, now: () => nowMs,
    processRequest: async ({ requestId }) => { seen.push(requestId);
      return { state: 'held', reason: 'metadata_reader_busy' }; } });
  const pipeline = { initialize: async () => ({ state: 'reconciled' }),
    tickRequests: (options) => worker.runOnce(options),
    tickCompletions: async () => ({ state: 'idle' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }), close: async () => {} };
  const scheduler = createPipelineScheduler({ pipeline, now: () => nowMs,
    stepDelayMs: 120_000, setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  try {
    await scheduler.start(); scheduler.wakeRequest(1); await timer.advance();
    assert.deepEqual(timer.delays(), [15_000]);
    nowMs = 15_000; await timer.advance();
    nowMs = 16_000; await timer.advance();
    assert.deepEqual(seen, [1, 1]);
  } finally { await scheduler.stop(); queue.close(); ledger.close();
    await rm(dir, { recursive: true, force: true }); }
});

test('a deadline advanced externally after startup reaches the running scheduler', async () => {
  const timer = clock(), seen = [];
  let released = false;
  const pipeline = { initialize: async () => ({ state: 'reconciled' }),
    listMetadataRetries: () => released ? [{ requestId: 32, nextDueMs: 0 }] : [],
    tickRequests: async ({ priorityRequestId } = {}) => { seen.push(priorityRequestId);
      released = false; return { state: 'page', results: [] }; },
    tickCompletions: async () => ({ state: 'idle' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }), close: async () => {} };
  const scheduler = createPipelineScheduler({ pipeline, now: () => 100,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  try {
    await scheduler.start(); released = true;
    await timer.advance();
    assert.deepEqual(seen, [32]);
  } finally { await scheduler.stop(); }
});

test('an observed download keeps its one-minute continuation during a live run', async () => {
  const timer = clock();
  const calls = [];
  let nowMs = 0;
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    tickRequests: async ({ priorityRequestId } = {}) => {
      calls.push(priorityRequestId);
      return { state: 'page', results: priorityRequestId === 88 && nowMs === 0
        ? [{ requestId: 88, state: 'stopped_observed', nextDueMs: 60_000 }] : [] };
    },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline, now: () => nowMs,
    stepDelayMs: 120_000, setTimer: timer.setTimer,
    clearTimer: timer.clearTimer });
  await scheduler.start();
  scheduler.wakeRequest(88);
  await timer.advance();
  nowMs = 60_000;
  await timer.advance();
  nowMs = 61_000;
  await timer.advance();
  assert.deepEqual(calls, [88, 'completion', 88]);
  await scheduler.stop();
});

test('restart restores a durable missing-metadata retry', async () => {
  const timer = clock();
  let nowMs = 0;
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    listMetadataRetries: () => [{ requestId: 9, nextDueMs: 60_000 }],
    tickRequests: async ({ priorityRequestId } = {}) => { calls.push(priorityRequestId);
      return { state: 'page', results: [] }; },
    tickCompletions: async () => ({ state: 'idle' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline, now: () => nowMs,
    initialDelayMs: 120_000, stepDelayMs: 120_000,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  assert.deepEqual(timer.delays(), [60_000]);
  nowMs = 60_000;
  await timer.advance();
  assert.deepEqual(calls, [9]);
  await scheduler.stop();
});

test('a due collision retry leads restart backlog and reaches its saved request', async () => {
  const timer = clock();
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled',
      resumedRequests: [1, 2, 3] }),
    listMetadataRetries: () => [{ requestId: 88, nextDueMs: 10 }],
    tickRequests: async ({ priorityRequestId } = {}) => {
      calls.push(priorityRequestId);
      return { state: 'page', results: [] };
    },
    tickCompletions: async () => ({ state: 'idle' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline, now: () => 100,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  await timer.advance();
  assert.deepEqual(calls, [88]);
  await scheduler.stop();
});


test('one paced clock reconciles first and visits all three stages without overlap', async () => {
  const timer = clock();
  const calls = [];
  const pipeline = {
    initialize: async () => { calls.push('reconcile'); return { state: 'reconciled' }; },
    tickPublish: async () => { calls.push('publish'); return { state: 'idle' }; },
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickStarts: async () => { calls.push('start'); return { state: 'idle' }; },
    tickRequests: async () => { calls.push('request'); return { state: 'pass_complete' }; },
    close: async () => { calls.push('close'); },
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  assert.deepEqual(await scheduler.start(), { state: 'reconciled' });
  assert.deepEqual(calls, ['reconcile']);
  assert.deepEqual(timer.delays(), [15_000]);
  for (let i = 0; i < 3; i++) await timer.advance();
  assert.deepEqual(calls, ['reconcile', 'completion', 'start', 'request']);
  assert.deepEqual(timer.delays(), [15_000]);
  await scheduler.stop();
  assert.deepEqual(timer.delays(), []);
  assert.equal(calls.at(-1), 'close');
});

test('completion and starts get a turn within one minute without overlapping stages', async () => {
  const timer = clock();
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickPublish: async () => { calls.push('publish'); return { state: 'idle' }; },
    tickStarts: async () => { calls.push('start'); return { state: 'idle' }; },
    tickRequests: async () => { calls.push('request'); return { state: 'idle' }; },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  assert.deepEqual(timer.delays(), [15_000]);
  for (let i = 0; i < 4; i++) await timer.advance();
  assert.deepEqual(calls,
    ['completion', 'start', 'request', 'completion']);
  await scheduler.stop();
});

test('a pending release search does not delay a completed transfer turn', async () => {
  const timer = clock();
  let releaseSearch;
  let enteredSearch;
  const searchStarted = new Promise((resolve) => { enteredSearch = resolve; });
  const searchPending = new Promise((resolve) => { releaseSearch = resolve; });
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion'); return { state: 'idle' }; },
    tickPublish: async () => ({ state: 'idle' }),
    tickStarts: async () => ({ state: 'idle' }),
    tickRequests: async () => { enteredSearch(); await searchPending;
      return { state: 'page', results: [] }; },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  for (let i = 0; i < 2; i++) await timer.advance();
  const searchTurn = timer.advance();
  await searchStarted;
  try {
    await timer.advance();
    assert.deepEqual(calls, ['completion', 'completion']);
  } finally {
    releaseSearch();
    await searchTurn;
    await scheduler.stop();
  }
});

test('shutdown drains an active stage and never starts another stage', async () => {
  const timer = clock();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickPublish: async () => { calls.push('publish'); },
    tickCompletions: async () => { entered(); await pending;
      calls.push('completion'); return { state: 'processed' }; },
    tickStarts: async () => { calls.push('start'); },
    tickRequests: async () => { calls.push('request'); },
    close: async () => { calls.push('close'); },
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  const inFlight = timer.advance();
  await started;
  let stopped = false;
  const stopping = scheduler.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  release();
  await Promise.all([inFlight, stopping]);
  assert.deepEqual(calls, ['completion', 'close']);
  assert.deepEqual(timer.delays(), []);
});

test('held reconciliation retries without scheduling acquisition work', async () => {
  const timer = clock();
  let closed = false;
  let attempts = 0;
  const pipeline = {
    initialize: async () => ++attempts === 1
      ? { state: 'held', reason: 'reconciliation_unavailable' }
      : { state: 'reconciled' },
    tickPublish: async () => ({ state: 'idle' }),
    tickCompletions: async () => { throw new Error('must not tick'); },
    tickStarts: async () => { throw new Error('must not tick'); },
    tickRequests: async () => { throw new Error('must not tick'); },
    close: async () => { closed = true; },
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  assert.deepEqual(await scheduler.start(),
    { state: 'held', reason: 'reconciliation_unavailable' });
  assert.equal(scheduler.getStatus().state, 'reconciliation_held');
  assert.deepEqual(timer.delays(), [5 * 60_000]);
  await timer.advance();
  assert.equal(attempts, 2);
  assert.equal(scheduler.getStatus().state, 'waiting');
  assert.deepEqual(timer.delays(), [15_000]);
  await scheduler.stop();
  assert.equal(closed, true);
});

test('unresolved crash claim allows other stages and is rechecked without a restart', async () => {
  const timer = clock();
  let checks = 0;
  const stagesSeen = [];
  const reviewed = (held) => ({ state: 'reconciled',
    requests: { held }, starts: { held: [] },
    completions: { held: [] }, publishes: { held: [] } });
  const pipeline = {
    initialize: async () => ++checks === 1 ? reviewed([1]) : reviewed([]),
    tickPublish: async () => { stagesSeen.push('publish'); return { state: 'idle' }; },
    tickCompletions: async () => { stagesSeen.push('completion'); return { state: 'idle' }; },
    tickStarts: async () => { stagesSeen.push('start'); return { state: 'idle' }; },
    tickRequests: async () => { stagesSeen.push('request'); return { state: 'page' }; },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  assert.equal((await scheduler.start()).state, 'reconciled');
  assert.equal(scheduler.getStatus().state, 'waiting_with_review');
  for (let i = 0; i < 3; i++) await timer.advance();
  assert.deepEqual(stagesSeen, ['completion', 'start', 'request']);
  assert.equal(checks, 2);
  assert.equal(scheduler.getStatus().state, 'waiting');
  await scheduler.stop();
});

test('failed reconciliation retries safely and shutdown cancels that retry', async () => {
  const timer = clock();
  let attempts = 0;
  let ticks = 0;
  const pipeline = {
    initialize: async () => { attempts++; throw new Error('database busy'); },
    tickPublish: async () => { ticks++; },
    tickCompletions: async () => { ticks++; },
    tickStarts: async () => { ticks++; },
    tickRequests: async () => { ticks++; },
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await assert.rejects(scheduler.start(), /database busy/);
  assert.equal(scheduler.getStatus().state, 'reconciliation_failed');
  assert.deepEqual(timer.delays(), [5 * 60_000]);
  await scheduler.stop();
  assert.deepEqual(timer.delays(), []);
  assert.equal(attempts, 1);
  assert.equal(ticks, 0);
});

test('a held target does not delay unrelated acquisition stages', async () => {
  const timer = clock();
  const calls = [];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickCompletions: async () => { calls.push('completion');
      return { state: 'held', reason: 'torrent_unavailable' }; },
    tickStarts: async () => {calls.push('start');return { state: 'idle' };},
    tickRequests: async () => ({ state: 'idle' }),
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  await timer.advance();
  assert.deepEqual(timer.delays(), [15_000]);
  await timer.advance();
  assert.deepEqual(calls, ['completion', 'start']);
  await scheduler.stop();
});

test('a failed worker call keeps its longer retry delay without suspending healthy stages', async () => {
  const timer = clock();let ms=0;const times=[],starts=[];
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickStarts: async () => starts.push(ms),
    tickCompletions: async () => { times.push(ms);throw new Error('provider unavailable'); },
    tickRequests: async () => ({ state: 'idle' }),
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline,
    now:()=>ms,setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  await scheduler.start();
  await timer.advance();
  for(let i=0;i<21;i++){ms+=timer.delays()[0];await timer.advance();}
  assert.deepEqual(times,[0,315_000]);
  assert.equal(starts.length,7);
  await scheduler.stop();
});

test('operator status distinguishes waiting, active work and a stopped worker', async () => {
  const timer = clock();
  let release;
  let entered;
  const active = new Promise((resolve) => { entered = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  const pipeline = {
    initialize: async () => ({ state: 'reconciled' }),
    tickPublish: async () => ({ state: 'idle' }),
    tickCompletions: async () => { entered(); await pending; return { state: 'processed' }; },
    tickStarts: async () => ({ state: 'idle' }),
    tickRequests: async () => ({ state: 'pass_complete' }),
    close: async () => {},
  };
  const scheduler = createPipelineScheduler({ pipeline, now: () => 1234,
    setTimer: timer.setTimer, clearTimer: timer.clearTimer });
  assert.deepEqual(scheduler.getStatus(), { state: 'not_started',
    activeStage: null, lastStage: null, lastResult: null,
    lastFinishedMs: null, requestLane: {state:'idle',lastResult:null,lastFinishedMs:null} });
  await scheduler.start();
  assert.equal(scheduler.getStatus().state, 'waiting');
  const firing = timer.advance();
  await active;
  assert.deepEqual(scheduler.getStatus(), { state: 'running',
    activeStage: 'completions', lastStage: null, lastResult: null,
    lastFinishedMs: null, requestLane: {state:'idle',lastResult:null,lastFinishedMs:null} });
  release();
  await firing;
  assert.deepEqual(scheduler.getStatus(), { state: 'waiting',
    activeStage: null, lastStage: 'completions', lastResult: 'processed',
    lastFinishedMs: 1234, requestLane: {state:'idle',lastResult:null,lastFinishedMs:null} });
  await scheduler.stop();
  assert.equal(scheduler.getStatus().state, 'stopped');
});

test('continuous submissions do not postpone the first wake or starve durable work',async()=>{
 let ms=0,job;
 const calls=[];
 const tick=(name)=>async x=>{calls.push([x?.priorityRequestId??name,ms]);return {state:'idle'};};
 const s=createPipelineScheduler({pipeline:{initialize:async()=>({state:'reconciled'}),close:async()=>{},
   tickRequests:tick('ordinary'),tickRecovery:tick('recovery'),tickPublish:tick('publish'),
   tickStarts:tick('start'),tickCompletions:tick('completion')},now:()=>ms,
   setTimer:(fn,delay)=>job={fn,due:ms+delay},clearTimer:()=>{job=null}});
 try{
  await s.start();
  for(let i=1;i<=10;i++){s.wakeRequest(i);ms+=90;}
  const first=job.due;
  for(let i=0;i<60;i++){
   s.wakeRequest(i+11);
   ms=job.due;await job.fn();
  }
  const counts=Object.fromEntries(['ordinary','completion','start'].map(n=>[n,calls.filter(([t])=>t===n).length]));
  console.log('sustained',JSON.stringify({first,counts,firstRequest:calls.find(x=>x[0]===1)?.[1]}));
  assert.equal(first,1000);assert.ok(calls.some(x=>x[0]===1));
  assert.ok(Object.values(counts).every(n=>n>0));
 }finally{await s.stop();}
});

// Rounded save offsets, illustrative durations, real detached timer scheduling.
async function burst(makeScheduler){
 const arrivals=[33,92,106,123,123,204,227,245,297,297,363,363,382,401,410,446,475];
 const durations=[26,27,37,67,62,16,45,37,74,71,85,72,50,50,50,50,50];
 const due=new Map(),turns=new Map(),waits=[],gaps=[],last=new Map(),metadata=[];
 let ms=0,timer,finish,index=0;
 const list=()=>[...due].map(([requestId,nextDueMs])=>({requestId,nextDueMs})).sort((a,b)=>a.nextDueMs-b.nextDueMs);
 const pipeline={
 initialize:async()=>({state:'reconciled'}),close:async()=>{},listMetadataRetries:list,
 tickCompletions:async()=>({state:'idle'}),tickStarts:async()=>({state:'idle'}),
 tickRequests:({priorityRequestId:id}={})=>{
   id??=list().find(x=>x.nextDueMs<=ms)?.requestId;
   if(!id)return {state:'idle'};
   const count=turns.get(id)??0, pack=[381,383,384,388,390].includes(id);
   if(!count)waits.push(ms/1000-arrivals[id-380]);
   else if(pack)gaps.push((ms-last.get(id))/1000);
   else metadata.push((ms-due.get(id))/1000);
   due.delete(id);turns.set(id,count+1);
   return new Promise(resolve=>{finish={at:ms+1000*(count?8:durations[id-380]),run(){
     finish=null;last.set(id,ms);
     const item={requestId:id};
     if(pack && count<4)item.nextDueMs=item.continuationDueMs=ms;
     if(!count&&[386,387,389].includes(id))item.nextDueMs=ms+60_000;
     if(item.nextDueMs)due.set(id,item.nextDueMs);
     resolve({state:'page',results:[item]});
   }}});
 }};
 const scheduler=makeScheduler({pipeline,now:()=>ms,
 setTimer:(fn,delay)=>timer={fn,at:ms+delay},clearTimer:()=>{timer=null}});
 await scheduler.start();
 for(let i=0;i<2000 && (index<17||finish||due.size||waits.length<17);i++){
   ms=Math.min((arrivals[index]??Infinity)*1000,timer?.at??Infinity,finish?.at??Infinity);
   if(ms===arrivals[index]*1000)scheduler.wakeRequest(380+index++);
   else if(ms===finish?.at)finish.run();
   else await timer.fn();
   await new Promise(resolve=>setImmediate(resolve));
 }
 await scheduler.stop();
 return {first:waits.length,worst:Math.max(...waits),total:ms/1000,expired:gaps.filter(x=>x>=300).length,metadata,gaps};
}
test('mixed 17-save burst limits repeat search gaps without starving fresh saves',async()=>{
 const result=await burst(createPipelineScheduler);
 assert.equal(result.first,17);
 assert.equal(result.gaps.length,20);
 assert.equal(result.metadata.length,3);
 // v481 simulation: 531s last first turn, 1264s total, 7 long gaps,
 // longest overdue metadata 625s. Bounds are fixture-specific.
 assert.ok(result.worst<=600 && result.total<=1264);
 assert.ok(result.expired<=5 && Math.max(...result.metadata)<=500);
});

for(const priority of [false,true])test('detached rejection cools its own scope while media and fresh saves progress '+priority,async()=>{
 const timer=clock(),times=[],media=[],other=[];
 let time=0;
 const pipeline={initialize:async()=>({state:'reconciled'}),close:async()=>{},
  listMetadataRetries:()=>priority?[{requestId:7,nextDueMs:1}]:[],
  tickRequests:async({priorityRequestId:id}={})=>{
   if(id===8){other.push(time);return {state:'processed'}}
   if(priority?id===7:id===undefined){times.push(time);throw Error('unavailable')}
   return {state:'held',reason:'ordinary_hold'};
  },
  tickStarts:async()=>{media.push('start')},tickCompletions:async()=>{media.push('completion')}};
 const scheduler=createPipelineScheduler({pipeline,requestSlots:2,now:()=>time,setTimer:timer.setTimer,clearTimer:timer.clearTimer});
 const step=async()=>{time+=timer.delays()[0];await timer.advance();await new Promise(r=>setImmediate(r))};
 try{
  await scheduler.start();
  while(!times.length&&time<90000)await step();
  scheduler.wakeRequest(8);
  while(time<400000)await step();
  assert.equal(times.length,2,JSON.stringify(times));
  assert.ok(times[1]-times[0]>=300000);
  assert.ok(other.length===1&&other[0]<times[1]);
  assert.ok(media.includes('completion')&&media.includes('start'));
 }finally{await scheduler.stop()}
});
test('late exception cannot overwrite the newer detached slot and a failed wake is retained',async()=>{
 const timer=clock(),attempts=[];
 let time=0,reject;
 const pipeline={initialize:async()=>({state:'reconciled'}),close:async()=>{},
  tickStarts:async()=>{},tickCompletions:async()=>{},
  tickRequests:async({priorityRequestId:id}={})=>{
    if(id)attempts.push(id);
    if(id===7&&attempts.length===1)return new Promise((_,fail)=>reject=fail);
    return {state:'processed'};
  }};
 const scheduler=createPipelineScheduler({pipeline,requestSlots:2,now:()=>time,setTimer:timer.setTimer,clearTimer:timer.clearTimer});
 const step=async()=>{time+=timer.delays()[0];await timer.advance();await new Promise(r=>setImmediate(r))};
 try{
  await scheduler.start();scheduler.wakeRequest(7);await step();scheduler.wakeRequest(8);
  while(attempts.length<2&&time<90000)await step();
  reject(Error('delayed'));await new Promise(r=>setImmediate(r));
  assert.equal(scheduler.getStatus().requestLane.lastResult,'processed');
  while(time<450000)await step();
  assert.deepEqual(attempts,[7,8,7]);
 }finally{await scheduler.stop()}
});

for(const n of [6,20])test('readiness burst shares turns with fresh and overdue work '+n,async()=>{
 let clock=5000,timer;
 const seen=[],due=new Set([21,...Array.from({length:n},(_,i)=>i+1)]);
 const pipeline={initialize:async()=>({state:'reconciled'}),close:async()=>{},
  tickStarts:async()=>({}),tickCompletions:async()=>({}),
  listMetadataRetries:()=>[...due].map(requestId=>({requestId,nextDueMs:requestId===21?1000:5000})),
  tickRequests:async({priorityRequestId}={})=>{
   const id=priorityRequestId??[...due].find(x=>x!==21);
   if(!id)return {results:[]};
   seen.push([id,clock-5000]);due.delete(id);
   return {results:[{requestId:id}]};
  }};
 const scheduler=createPipelineScheduler({pipeline,requestSlots:2,now:()=>clock,
  setTimer:(fn,d)=>timer={fn,d},clearTimer:()=>{timer=null}});
 await scheduler.start();
 scheduler.wakeRequest(22);
 for(let i=1;i<=n;i++)scheduler.wakeRequest(i,true);
 for(let i=0;i<120;i++){clock+=timer.d;await timer.fn();await new Promise(r=>setImmediate(r))}
 await scheduler.stop();
 for(const id of [21,22])assert.ok(seen.find(([x])=>x===id)?.[1]<=45000,JSON.stringify(seen));
 assert.equal(seen.length,n+2,JSON.stringify(seen));
 assert.equal(new Set(seen.map(([id])=>id)).size,n+2);
});

for(const restart of [0,11,13])test('ready five-page sweeps keep both media lanes moving with real durable deadlines '+restart,async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-burst-')),file=path.join(dir,'state.sqlite');
 const ledger=openRequestLedger(file),timer=clock();let queue=openAcquisitionRequestQueue(file);
 const ids=Array.from({length:14},(_,i)=>ledger.submit({requesterId:1,requestKey:'save'+i,intent:{state:'ready',kind:'series',anidbId:42+i,episodeIds:[1001+i],monitorFuture:false},nowMs:1}).requestId);
 const fingerprint='a'.repeat(64)+':'+Array.from({length:5},(_,i)=>(i+1+'').repeat(64)).join(',');
 const grants=[],starts=[],completions=[];
 let time=100;
 const now=()=>time;
 const open=()=>{
 const worker=createAcquisitionPageWorker({queue,limit:1,now,processRequest:async({requestId,candidateOffset:n})=>{
   grants.push([requestId,n,time]);
   return n<4?{state:'held',reason:'season_pack_search_pending',nextCandidateOffset:n+1,nextCandidateFingerprint:fingerprint}:{state:'held',reason:'no_safe_release'};
 }});
 return createPipelineScheduler({requestSlots:2,now,setTimer:timer.setTimer,clearTimer:timer.clearTimer,pipeline:{
   initialize:async()=>({state:'reconciled'}),close:async()=>{},tickCompletions:async()=>completions.push(time),tickStarts:async()=>starts.push(time),
   tickRequests:opts=>worker.runOnce(opts),listUnvisited:()=>queue.listUnvisited({nowMs:time}),listMetadataRetries:()=>queue.listMetadataRetries({nowMs:time})}});
 };
 let scheduler=open();
 let reopened=false;
 try{
   await scheduler.start();for(const id of ids)scheduler.wakeRequest(id);
   while(time<1450100&&grants.length<70){time+=timer.delays()[0];await timer.advance();await new Promise(r=>setImmediate(r));
     if(restart&&!reopened&&grants.length===restart){
       await scheduler.stop();queue.close();queue=openAcquisitionRequestQueue(file);
       scheduler=open();await scheduler.start();reopened=true;
     }
   }

   // Production cadence, instantaneous services. Before the spare turn:
   // 185s to the last first page and 617s for all seventy pages.
   assert.equal(reopened,!!restart);
   assert.ok(grants.filter(x=>x[1]===0).at(-1)[2]<120100);
   assert.equal(starts[0],4100);
   assert.equal(completions[1],20100);
   for(const id of ids)assert.deepEqual(grants.filter(x=>x[0]===id).map(x=>x[1]),[0,1,2,3,4]);
   for(const lane of [starts,completions])assert.ok(lane.length&&lane.every((x,i)=>x-(lane[i-1]??0)<60000));
   assert.ok(time<600100);
 }finally{await scheduler.stop();queue.close();ledger.close();await rm(dir,{recursive:true,force:true})}
});

for(const mode of ['waiting','quiet','expired','distant'])test('empty cursor preserves a displaced wake only for waiting saves '+mode,async()=>{
  let now=0,timer;
  const seen=[],media=[];
  const pipeline={initialize:async()=>({state:'reconciled'}),close:async()=>{},
    tickCompletions:async()=>{media.push('completion');},
    tickStarts:async()=>{media.push('start');},
    tickRequests:async({priorityRequestId}={})=>{
      if(priorityRequestId){seen.push(priorityRequestId);return {results:[{requestId:priorityRequestId}]};}
      const spareDue=mode==='expired'?now:mode==='distant'?now+45001:64000;
      return {results:[{requestId:1,spareDue,nextDueMs:now+3600000}]};
    }};
  const scheduler=createPipelineScheduler({pipeline,requestSlots:2,now:()=>now,
    setTimer:(fn,delay)=>timer={fn,at:now+delay},clearTimer:()=>{timer=null}});
  const run=async()=>{now=timer.at;await timer.fn();await new Promise(resolve=>setImmediate(resolve));};
  await scheduler.start();
  try{
    await run();await run();await run();
    assert.equal(now,45000);
    assert.equal(timer.at,60000);
    if(mode==='quiet')return;
    now=49000;
    for(const id of [2,3,4,5])scheduler.wakeRequest(id);
    await run();
    assert.deepEqual(seen,[2]);
    assert.equal(timer.at,mode==='waiting'?64000:65000);
    for(let i=0;i<12;i++)await run();
    assert.deepEqual(seen,[2,3,4,5]);
    assert.deepEqual(media.slice(0,4),['completion','start','completion','start']);
  }finally{await scheduler.stop();}
});
