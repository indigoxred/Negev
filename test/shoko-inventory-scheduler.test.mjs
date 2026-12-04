import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createShokoInventoryWorker, openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { createShokoInventoryScheduler } from
  '../src/availability/shoko-inventory-scheduler.mjs';

function fakeClock() {
  const timers = new Map();
  let next = 0;
  let time = 1000;
  return {
    timers,
    now: () => time,
    setTimer(callback, delay) { const id = ++next; timers.set(id, { callback, delay }); return id; },
    clearTimer(id) { timers.delete(id); },
    async fire() {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      time += timer.delay;
      await timer.callback();
    },
  };
}

test('last inventory page drains the exact-file backlog and preserves the full-pass deadline', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-exact-backlog-'));
  const ledger = openShokoInventoryLedger(path.join(root, 'state.sqlite'), { pageSize: 5 });
  const clock = fakeClock();
  const minute = 60_000, day = 24 * 60 * minute;
  const older = '2026-11-23T00:00:00Z', newer = '2026-11-24T00:00:00Z';
  const pageReads = [], filesRead = [];
  const file = (fileId, updated) => ({ fileId, updated, state: 'linked',
    pairs: [{ anidbId: 42, episodeId: 1000 + fileId }] });
  const exact = (id, updated) => ({ ...file(id, updated), metadataSignature: 'a'.repeat(64),
    coverageClassification: { identity: 'b'.repeat(64), ranges: [[42, 1000 + id, 0, 100]] } });
  const worker = createShokoInventoryWorker({ ledger, now: clock.now, onChangedFile: () => {},
    readPage: async ({ page }) => {
      pageReads.push(page);
      return { state: 'page', page, total: 10, items: Array.from({ length: 5 }, (_, index) =>
        file((page - 1) * 5 + index + 1, page === 2 ? newer : older)) };
    }, readFile: async id => {
      filesRead.push(id);
      if (id === 6 && filesRead.filter(item => item === id).length === 1) return { state: 'unavailable' };
      return { state: 'file', item: exact(id, newer) };
    } });
  const scheduler = createShokoInventoryScheduler({ ...clock, tick: worker.tick,
    tickMetadata: worker.tickMetadata, getMetadataDueMs: worker.getMetadataDueMs });
  t.after(async () => { await scheduler.close(); ledger.close(); await rm(root, { recursive: true, force: true }); });
  for (let id = 1; id <= 10; id++) ledger.recordFileObservation({ item: exact(id, older), observedMs: 100 });
  ledger.deliverPendingChanges({ handle: () => {} });
  scheduler.start();
  await clock.fire();
  await clock.fire();
  const completed = clock.now();
  assert.deepEqual(pageReads, [1, 2]);
  assert.deepEqual(filesRead, [6, 7, 8, 9]);
  assert.ok(ledger.getCompletedPass(1));
  assert.equal(clock.timers.values().next().value.delay, minute);
  await clock.fire();
  assert.deepEqual(filesRead, [6, 7, 8, 9, 10]);
  assert.equal(ledger.getFile(10).updated, newer);
  assert.equal(clock.timers.values().next().value.delay, 4 * minute);
  await clock.fire();
  assert.deepEqual(filesRead, [6, 7, 8, 9, 10, 6]);
  assert.deepEqual(pageReads, [1, 2]);
  assert.equal(clock.now() + clock.timers.values().next().value.delay, completed + day);
});

test('metadata delivery retries even when the exact-file backlog has emptied', async () => {
  const clock = fakeClock();
  let pageReads = 0, deliveryAttempts = 0;
  const scheduler = createShokoInventoryScheduler({ ...clock, getMetadataDueMs: () => deliveryAttempts ? null : 0,
    tick: async () => { pageReads++; return { state: 'recorded', nextPage: 1 }; },
    tickMetadata: async () => ++deliveryAttempts === 1
      ? { state: 'held', reason: 'change_delivery_failed' } : { state: 'delivered', count: 1 },
  });
  try {
    scheduler.start();
    await clock.fire();
    const fullPageDue = clock.now() + 24 * 60 * 60_000;
    await clock.fire();
    assert.equal(clock.timers.values().next().value.delay, 5 * 60_000);
    await clock.fire();
    assert.equal(deliveryAttempts, 2);
    assert.equal(pageReads, 1);
    assert.equal(clock.now() + clock.timers.values().next().value.delay, fullPageDue);
  } finally { await scheduler.close(); }
});

test('scheduler reads one Shoko page per timer and rests after a full pass', async () => {
  const clock = fakeClock();
  let calls = 0;
  const scheduler = createShokoInventoryScheduler({
    tick: async () => ({ state: 'recorded', nextPage: ++calls === 2 ? 1 : 2 }),
    ...clock,
  });
  scheduler.start();
  assert.equal(clock.timers.values().next().value.delay, 60_000);
  assert.equal(calls, 0);
  await clock.fire();
  assert.equal(calls, 1);
  assert.equal(scheduler.getState().active, false);
  assert.equal(clock.timers.values().next().value.delay, 60_000);
  await clock.fire();
  assert.equal(calls, 2);
  assert.equal(clock.timers.values().next().value.delay, 24 * 60 * 60_000);
  await scheduler.close();
  assert.equal(clock.timers.size, 0);
});

test('provider failure backs off and never overlaps another page', async () => {
  const clock = fakeClock();
  let resolve;
  let calls = 0;
  const scheduler = createShokoInventoryScheduler({ tick: async () => {
    calls++;
    return new Promise((done) => { resolve = done; });
  }, ...clock });
  scheduler.start();
  const running = clock.fire();
  assert.equal(calls, 1);
  assert.equal(clock.timers.size, 0);
  resolve({ state: 'held', reason: 'file_page_unavailable' });
  await running;
  assert.equal(clock.timers.values().next().value.delay, 5 * 60_000);
  await scheduler.close();
});

test('an invalid full-pass page retries after five minutes, not a day', async () => {
  const clock = fakeClock();
  const scheduler = createShokoInventoryScheduler({
    tick: async () => ({ state: 'held', reason: 'invalid_file_pass' }),
    ...clock,
  });
  scheduler.start();
  await clock.fire();
  assert.equal(clock.timers.values().next().value.delay, 5 * 60_000);
  await scheduler.close();
});

test('an excessive omission does not cause repeated five-minute full scans', async () => {
  const clock = fakeClock();
  const scheduler = createShokoInventoryScheduler({
    tick: async () => ({ state: 'held', reason: 'omission_budget_exceeded' }),
    ...clock,
  });
  scheduler.start();
  await clock.fire();
  assert.equal(clock.timers.values().next().value.delay, 24 * 60 * 60_000);
  await scheduler.close();
});

test('full feed reconciliation keeps the ordinary daily full-pass pace', async () => {
  const clock = fakeClock();
  const scheduler = createShokoInventoryScheduler({
    tick: async () => ({ state: 'held', reason: 'full_reconciliation_pending' }),
    ...clock,
  });
  scheduler.start();
  await clock.fire();
  assert.equal(clock.timers.values().next().value.delay, 24 * 60 * 60_000);
  await scheduler.close();
});

test('delivered change receipts resume the paced page loop without failure backoff', async () => {
  const clock = fakeClock();
  const scheduler = createShokoInventoryScheduler({
    tick: async () => ({ state: 'delivered', count: 1 }), ...clock,
  });
  scheduler.start();
  await clock.fire();
  assert.equal(clock.timers.values().next().value.delay, 60_000);
  await scheduler.close();
});

test('a feed gap restarts a rested inventory pass within one minute', async () => {
  const clock = fakeClock();
  const scheduler = createShokoInventoryScheduler({
    tick: async () => ({ state: 'recorded', nextPage: 1 }), ...clock,
  });
  scheduler.start();
  await clock.fire();
  assert.equal(clock.timers.values().next().value.delay, 24 * 60 * 60_000);
  scheduler.requestSoon();
  assert.equal(clock.timers.size, 1);
  assert.equal(clock.timers.values().next().value.delay, 60_000);
  await scheduler.close();
});

test('a feed gap during a page advances the next page without overlap', async () => {
  const clock = fakeClock();
  let resolve;
  const scheduler = createShokoInventoryScheduler({
    tick: () => new Promise((done) => { resolve = done; }), ...clock,
  });
  scheduler.start();
  const running = clock.fire();
  scheduler.requestSoon();
  assert.equal(clock.timers.size, 0);
  resolve({ state: 'recorded', nextPage: 1 });
  await running;
  assert.equal(clock.timers.values().next().value.delay, 60_000);
  await scheduler.close();
});

test('shutdown cancels future work and drains the active page', async () => {
  const clock = fakeClock();
  let resolve;
  const scheduler = createShokoInventoryScheduler({ tick: () =>
    new Promise((done) => { resolve = done; }), ...clock });
  scheduler.start();
  const running = clock.fire();
  let closed = false;
  const closing = scheduler.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  resolve({ state: 'recorded', nextPage: 2 });
  await running;
  await closing;
  assert.equal(clock.timers.size, 0);
});
