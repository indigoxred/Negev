import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createShokoInventoryWorker, openShokoInventoryLedger } from
  '../src/availability/shoko-inventory-worker.mjs';
import { openDirectAvailabilityQueue } from
  '../src/availability/direct-availability-queue.mjs';
import { createShokoEventConsumer } from '../src/availability/shoko-event-consumer.mjs';
import { createShokoFullReconciliation } from '../src/availability/shoko-full-reconciliation.mjs';

const provisional = { fileId: 10, updated: '2026-10-31T00:00:00Z',
  state: 'provisional', pairs: [] };
const linked = { ...provisional, updated: '2026-10-31T01:00:00Z', state: 'linked',
  pairs: [{ anidbId: 42, episodeId: 1001 }] };

test('stale metadata on successive inventory pages still proves the file was present', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-stale-page-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    const newer = { ...linked, updated: '2026-10-31T01:00:00.0000002Z' };
    const older = { ...provisional, updated: '2026-10-31T12:00:00.0000001+11:00' };
    ledger.recordFileObservation({ item: newer, observedMs: 1 });
    ledger.recordFileObservation({ item: { ...linked, fileId: 11 }, observedMs: 1 });
    const page = { state: 'page', page: 1, total: 1, items: [older] };
    for (const observedMs of [100, 200]) {
      assert.equal(ledger.recordPage({ expected: ledger.getCursor(), result: page, observedMs }).state,
        'recorded');
    }
    assert.equal(ledger.getFile(10).updated, newer.updated);
    assert.equal(ledger.getFile(10).state, 'linked');
    assert.equal(ledger.getFile(10).observedMs, 1);
    assert.equal(ledger.getFile(11).state, 'unverified');
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('oldest provisional file is offered for a paced recognition recheck', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-provisional-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    ledger.recordFileObservation({ item: { ...provisional, fileId: 11 }, observedMs: 100 });
    ledger.recordFileObservation({ item: { ...provisional, fileId: 10 }, observedMs: 200 });
    assert.equal(ledger.getOldestProvisionalFile({ beforeMs: 99 }), null);
    assert.deepEqual(ledger.getOldestProvisionalFile({ beforeMs: 150 }),
      { fileId: 11, observedMs: 100 });
    ledger.recordProvisionalRecheck({ fileId: 11, attemptedMs: 250 });
    assert.deepEqual(ledger.getOldestProvisionalFile({ beforeMs: 250 }),
      { fileId: 10, observedMs: 200 });
    ledger.recordProvisionalRecheck({ fileId: 10, attemptedMs: 260 });
    assert.equal(ledger.getOldestProvisionalFile({ beforeMs: 200 }), null);
    ledger.recordFileObservation({ item: { ...provisional, fileId: 11 }, observedMs: 300 });
    assert.deepEqual(ledger.getOldestProvisionalFile({ beforeMs: 299 }),
      { fileId: 10, observedMs: 200 });
    assert.deepEqual(ledger.getOldestProvisionalFile({ beforeMs: 400 }),
      { fileId: 11, observedMs: 300 });
    ledger.recordFileObservation({ item: { ...linked, fileId: 10 }, observedMs: 500 });
    ledger.recordFileObservation({ item: { ...linked, fileId: 11 }, observedMs: 500 });
    assert.equal(ledger.getOldestProvisionalFile({ beforeMs: 1_000 }), null);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an excessive omission is identified separately from a transient bad page', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-cap-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    for (let fileId = 1; fileId <= 101; fileId++) {
      ledger.recordFileObservation({ item: { ...linked, fileId }, observedMs: 1 });
    }
    const empty = { state: 'page', page: 1, total: 0, items: [] };
    assert.equal(ledger.recordPage({ expected: ledger.getCursor(),
      result: empty, observedMs: 100 }).state, 'recorded');
    assert.deepEqual(ledger.recordPage({ expected: ledger.getCursor(),
      result: empty, observedMs: 200 }),
    { state: 'held', reason: 'omission_budget_exceeded' });
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 3, pageSize: 100 });
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('bulk omissions make bounded durable progress across reopen and replay held-pass changes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-progress-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger = openShokoInventoryLedger(dbPath);
  const queue = openDirectAvailabilityQueue(dbPath);
  try {
    for (let fileId = 1; fileId <= 201; fileId++) {
      ledger.recordFileObservation({ item: { ...linked, fileId }, observedMs: 1 });
    }
    while (ledger.deliverPendingChanges({ handle: () => {} }).state === 'held') {}
    const target = { anidbId: 42, episodeId: 1001 };
    queue.enqueue({ ...target, observedMs: 2 });
    const claim = queue.claimNext({ nowMs: 2 });
    assert.equal(queue.recordResult({ claim, state: 'available', checkedMs: 2,
      proof: { fileId: 1, libraryId: 1, ratingKey: 1, partId: 1 } }).state, 'recorded');
    const empty = { state: 'page', page: 1, total: 0, items: [] };
    const countLinked = () => Array.from({ length: 201 }, (_, i) =>
      ledger.getFile(i + 1)).filter(file => file.state === 'linked').length;
    for (const [pass, remaining] of [[2, 101], [4, 1], [6, 0]]) {
      assert.equal(ledger.recordPage({ expected: ledger.getCursor(), result: empty,
        observedMs: (pass - 1) * 100 }).state, 'recorded');
      const saved = ledger.recordPage({ expected: ledger.getCursor(), result: empty,
        observedMs: pass * 100 });
      assert.equal(saved.state, remaining > 0 ? 'held' : 'recorded');
      assert.equal(countLinked(), remaining);
      assert.equal(queue.getStatus({ ...target, nowMs: pass * 100 }).state, 'unknown');
      if (remaining > 0) assert.equal(ledger.getCompletedPass(pass), null);
      ledger.close(); ledger = openShokoInventoryLedger(dbPath);
      const delivered = [];
      const worker = createShokoInventoryWorker({ ledger,
        readPage: async () => { throw Error('replay must precede another page'); },
        onChangedFile: change => delivered.push(change) });
      assert.equal((await worker.tick()).state, 'delivered');
      assert.equal(delivered.length, remaining === 0 ? 1 : 100);
      assert(delivered.every(change => change.after.state === 'unverified'));
    }
  } finally { ledger.close(); queue.close(); await rm(dir, { recursive: true, force: true }); }
});

test('bulk omission debt blocks full reconciliation and protects a newer targeted observation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-debt-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  const consumer = createShokoEventConsumer({ refreshFile: async () => ({ state: 'recorded_file' }) });
  consumer.flagReconciliation('feed_disconnected');
  let nowMs = 100;
  const coordinator = createShokoFullReconciliation({ ledger, consumer,
    readConnectionState: () => ({ state: 'connected' }),
    tickPage: async () => ledger.recordPage({ expected: ledger.getCursor(),
      observedMs: nowMs, result: { state: 'page', page: 1, total: 0, items: [] } }) });
  try {
    for (let fileId = 1; fileId <= 102; fileId++) {
      ledger.recordFileObservation({ item: { ...linked, fileId }, observedMs: 1 });
    }
    assert.equal((await coordinator.tick()).state, 'held');
    // A positive exact read newer than the first universe observation survives
    // the next matching universe, despite being absent from those pages.
    ledger.recordFileObservation({ item: { ...linked, fileId: 102 }, observedMs: 150 });
    nowMs = 200;
    assert.equal((await coordinator.tick()).reason, 'omission_budget_exceeded');
    assert.equal(ledger.getFile(102).state, 'linked');
    assert.equal(ledger.getFile(101).state, 'linked');
    assert.equal(consumer.getState().fullReconciliationNeeded, true);
    nowMs = 300;
    assert.equal((await coordinator.tick()).state, 'held');
    assert.equal(consumer.getState().fullReconciliationNeeded, true);
    nowMs = 400;
    assert.equal((await coordinator.tick()).state, 'recorded');
    assert.equal(ledger.getFile(101).state, 'unverified');
    assert.equal(ledger.getFile(102).state, 'unverified');
    assert.equal(consumer.getState().fullReconciliationNeeded, false);
  } finally { await consumer.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('inventory change receipts omit optional source path hints', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-hint-receipt-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const ledger = openShokoInventoryLedger(dbPath);
  try {
    const item = { ...linked, hint: { size: 5,
      sourcePaths: ['/pure/private/episode.mkv'] } };
    assert.equal(ledger.recordFileObservation({ item, observedMs: 100 }).state,
      'recorded_file');
    const changes = [];
    assert.deepEqual(ledger.deliverPendingChanges({
      handle: (change) => changes.push(change) }),
    { state: 'delivered', count: 1 });
    assert.deepEqual(changes[0].after, { ...linked,
      seenPass: 0, observedMs: 100 });
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare(`SELECT after_json AS afterJson
        FROM shoko_file_change_events ORDER BY id DESC LIMIT 1`).get();
      assert.equal(row.afterJson.includes('/pure/private/'), false);
    } finally { db.close(); }
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('reordered Shoko pairs and locations do not announce a file change', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-order-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  const pairs = [{ anidbId: 42, episodeId: 1001 },
    { anidbId: 42, episodeId: 1002 }];
  const sourcePaths = ['/pure/Anime/one.mkv', '/pure/Import/one.mkv'];
  const item = { ...linked, pairs,
    hint: { size: 5, sourcePaths } };
  try {
    ledger.recordFileObservation({ item, observedMs: 100 });
    assert.equal(ledger.deliverPendingChanges({ handle: () => {} }).count, 1);
    ledger.recordFileObservation({ item: { ...item,
      pairs: [...pairs].reverse(),
      hint: { ...item.hint, sourcePaths: [...sourcePaths].reverse() } },
    observedMs: 200 });
    assert.equal(ledger.deliverPendingChanges({ handle: () => {} }).count, 0);
    assert.deepEqual(ledger.getFile(10).pairs, pairs);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('source hints survive restart but are withdrawn when Shoko identity changes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-hint-state-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger = openShokoInventoryLedger(dbPath);
  try {
    const hint = { size: 5, sourcePaths: ['/pure/Anime/episode.mkv'] };
    const withHint = { ...linked, hint };
    assert.equal(ledger.recordFileObservation({ item: withHint,
      observedMs: 100 }).state, 'recorded_file');
    assert.deepEqual(ledger.getFileHint(linked.fileId), { ...hint,
      updated: linked.updated, observedMs: 100 });
    ledger.close();
    ledger = openShokoInventoryLedger(dbPath);
    assert.deepEqual(ledger.getFileHint(linked.fileId), { ...hint,
      updated: linked.updated, observedMs: 100 });
    ledger.recordFileObservation({ item: linked, observedMs: 200 });
    assert.deepEqual(ledger.getFileHint(linked.fileId), { ...hint,
      updated: linked.updated, observedMs: 100 });
    ledger.recordFileObservation({ item: { ...linked,
      updated: '2026-10-31T02:00:00Z' }, observedMs: 300 });
    assert.equal(ledger.getFileHint(linked.fileId), null);
    ledger.recordFileObservation({ item: { ...linked,
      updated: '2026-10-31T02:00:00Z', hint }, observedMs: 400 });
    assert.deepEqual(ledger.getFileHint(linked.fileId), { ...hint,
      updated: '2026-10-31T02:00:00Z', observedMs: 400 });
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`UPDATE shoko_inventory_file_hints SET paths_json=?
        WHERE file_id=?`).run('["/pure/../escape.mkv"]', linked.fileId);
    } finally { db.close(); }
    assert.equal(ledger.getFileHint(linked.fileId), null);
    const damaged = new DatabaseSync(dbPath);
    try { damaged.prepare(`UPDATE shoko_inventory_file_hints SET paths_json=?
      WHERE file_id=?`).run('not-json', linked.fileId); }
    finally { damaged.close(); }
    assert.equal(ledger.recordFileObservation({ item: { ...linked,
      updated: '2026-10-31T02:00:00Z', hint }, observedMs: 500 }).state,
    'recorded_file');
    assert.deepEqual(ledger.getFileHint(linked.fileId), { ...hint,
      updated: '2026-10-31T02:00:00Z', observedMs: 500 });
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('bad or inaccessible source hints cannot survive a newer page', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-hint-invalid-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 1 });
  try {
    const hint = { size: 5, sourcePaths: ['/pure/Anime/episode.mkv'] };
    const page = (item) => ({ state: 'page', page: 1,
      total: 1, items: [item] });
    let expected = ledger.getCursor();
    assert.equal(ledger.recordPage({ expected,
      result: page({ ...linked, hint }), observedMs: 100 }).state, 'recorded');
    assert.equal(ledger.getFileHint(linked.fileId).size, 5);
    expected = ledger.getCursor();
    assert.equal(ledger.recordPage({ expected,
      result: page({ ...linked, hint: null }), observedMs: 200 }).state,
    'recorded');
    assert.equal(ledger.getFileHint(linked.fileId), null);
    expected = ledger.getCursor();
    assert.equal(ledger.recordPage({ expected,
      result: page({ ...linked, hint: { size: 5,
        sourcePaths: ['/pure/../escape.mkv'] } }), observedMs: 300 }).state,
    'recorded');
    assert.equal(ledger.getFileHint(linked.fileId), null);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('linked source hints page by file ID without treating absent hints as deletions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-hint-page-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger = openShokoInventoryLedger(dbPath);
  try {
    const hint = { size: 5, sourcePaths: ['/pure/Anime/episode.mkv'] };
    for (const fileId of [10, 12, 14]) {
      ledger.recordFileObservation({ item: { ...linked, fileId, hint },
        observedMs: 100 + fileId });
    }
    assert.deepEqual(ledger.listFileHintIds({ afterFileId: 0, limit: 2 }),
      [10, 12]);
    ledger.close();
    ledger = openShokoInventoryLedger(dbPath);
    assert.deepEqual(ledger.listFileHintIds({ afterFileId: 12, limit: 2 }),
      [14]);
    ledger.recordFileObservation({ item: { ...linked, fileId: 12,
      hint: null }, observedMs: 200 });
    assert.deepEqual(ledger.listFileHintIds({ afterFileId: 0, limit: 10 }),
      [10, 14]);
    assert.deepEqual(ledger.listFileHintIds({ afterFileId: 14, limit: 10 }), []);
    assert.throws(() => ledger.listFileHintIds({ afterFileId: 0,
      limit: 1000 }), TypeError);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a failed change callback is redelivered after restart before another Shoko page', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-change-replay-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 1 });
    const first = createShokoInventoryWorker({ ledger, now: () => 100,
      readPage: async () => ({ state: 'page', page: 1,
        total: 1, items: [linked] }),
      onChangedFile: () => { throw Error('queue temporarily unavailable'); } });
    assert.deepEqual(await first.tick(),
      { state: 'held', reason: 'change_delivery_failed' });
    assert.equal(ledger.getCursor().pass, 2);
    ledger.close(); ledger = null;
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 1 });
    const delivered = [];
    const resumed = createShokoInventoryWorker({ ledger, now: () => 200,
      readPage: async () => { throw Error('page should not be read first'); },
      onChangedFile: (change) => delivered.push(change) });
    assert.deepEqual(await resumed.tick(), { state: 'delivered', count: 1 });
    assert.deepEqual(delivered, [{ before: null, after: {
      ...linked, seenPass: 1, observedMs: 100 }, observedMs: 100 }]);
    assert.deepEqual(await resumed.tick(),
      { state: 'held', reason: 'file_page_unavailable' });
    assert.equal(delivered.length, 1);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('old change rows remain historical when the delivery receipt is introduced', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-change-upgrade-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    const queue = openDirectAvailabilityQueue(dbPath);
    queue.close();
    const db = new DatabaseSync(dbPath);
    db.prepare(`INSERT INTO shoko_file_change_events
      (file_id,observed_ms) VALUES (10,50)`).run();
    db.close();
    ledger = openShokoInventoryLedger(dbPath);
    const delivered = [];
    const handle = (change) => delivered.push(change);
    assert.deepEqual(ledger.deliverPendingChanges({ handle }),
      { state: 'delivered', count: 0 });
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    assert.deepEqual(ledger.deliverPendingChanges({ handle }),
      { state: 'delivered', count: 1 });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].after.fileId, 10);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an async change handler cannot acknowledge its receipt before completion', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-change-async-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    assert.deepEqual(ledger.deliverPendingChanges({ handle: async () => {} }),
      { state: 'held', reason: 'change_delivery_failed' });
    assert.deepEqual(ledger.deliverPendingChanges({ handle: () => {} }),
      { state: 'delivered', count: 1 });
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a rejected async handler is contained while its change remains pending', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-change-reject-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    assert.deepEqual(ledger.deliverPendingChanges({
      handle: () => Promise.reject(Error('late callback failure')) }),
    { state: 'held', reason: 'change_delivery_failed' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(ledger.deliverPendingChanges({ handle: () => {} }),
      { state: 'delivered', count: 1 });
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a held change handler keeps its receipt for a later retry', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-change-held-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    assert.deepEqual(ledger.deliverPendingChanges({
      handle: () => ({ state: 'held', reason: 'queue_unavailable' }) }),
    { state: 'held', reason: 'change_delivery_failed' });
    assert.deepEqual(ledger.deliverPendingChanges({ handle: () => {} }),
      { state: 'delivered', count: 1 });
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a bounded delivery batch reports backlog instead of acknowledging a later import', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-change-backlog-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'));
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    ledger.recordFileObservation({ item: { ...linked,
      updated: '2026-10-31T02:00:00Z' }, observedMs: 101 });
    const delivered = [];
    const handle = (change) => delivered.push(change);
    assert.deepEqual(ledger.deliverPendingChanges({ handle, limit: 1 }),
      { state: 'held', reason: 'change_delivery_backlog' });
    assert.equal(delivered.length, 1);
    assert.deepEqual(ledger.deliverPendingChanges({ handle, limit: 1 }),
      { state: 'delivered', count: 1 });
    assert.equal(delivered.length, 2);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('durable one-page ticks revisit provisional files without claiming deletion', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-inventory-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 1 });
    const first = createShokoInventoryWorker({ ledger, readPage: async ({ page }) =>
      ({ state: 'page', page, total: 2, items: page === 1 ? [provisional] : [{
        ...linked, fileId: 11 }] }), now: () => 100 });
    assert.deepEqual(await first.tick(), { state: 'recorded', page: 1, pass: 1, nextPage: 2 });
    assert.deepEqual(ledger.getFile(10), { ...provisional, seenPass: 1, observedMs: 100 });
    ledger.close();
    ledger = null;
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 1 });
    const second = createShokoInventoryWorker({ ledger, readPage: async ({ page }) =>
      ({ state: 'page', page, total: 2, items: page === 2 ? [{ ...linked, fileId: 11 }] : [linked] }),
    now: () => 200 });
    assert.deepEqual(await second.tick(), { state: 'recorded', page: 2, pass: 1, nextPage: 1 });
    assert.deepEqual(await second.tick(), { state: 'recorded', page: 1, pass: 2, nextPage: 2 });
    assert.deepEqual(ledger.getFile(10), { ...linked, seenPass: 2, observedMs: 200 });
    assert.equal(ledger.getFile(11).seenPass, 1);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [10, 11]);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('two matching complete omissions retire only the missing file and announce old pairs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
  try {
    let items = [linked, { ...linked, fileId: 11,
      pairs: [{ anidbId: 43, episodeId: 2001 }] }];
    let instant = 100;
    const changes = [];
    const worker = createShokoInventoryWorker({ ledger, now: () => instant,
      readPage: async () => ({ state: 'page', page: 1,
        total: items.length, items }), onChangedFile: (change) => changes.push(change) });
    assert.equal((await worker.tick()).state, 'recorded');
    ledger.close();
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
    items = [linked]; instant = 200;
    const resumed = createShokoInventoryWorker({ ledger, now: () => instant,
      readPage: async () => ({ state: 'page', page: 1,
        total: items.length, items }), onChangedFile: (change) => changes.push(change) });
    assert.equal((await resumed.tick()).state, 'recorded');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 43,
      episodeId: 2001 }), [11]);
    instant = 300;
    assert.equal((await resumed.tick()).state, 'recorded');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 43,
      episodeId: 2001 }), []);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), [10]);
    assert.deepEqual(changes.at(-1).before.pairs,
      [{ anidbId: 43, episodeId: 2001 }]);
    assert.deepEqual(changes.at(-1).after.pairs, []);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('confirmed omission atomically invalidates a proven direct badge without a callback', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const queue = openDirectAvailabilityQueue(dbPath);
  const ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
  try {
    const page = (items, observedMs) => ledger.recordPage({
      expected: ledger.getCursor(), observedMs,
      result: { state: 'page', page: 1, total: items.length, items } });
    page([linked], 100);
    const target = { anidbId: 42, episodeId: 1001 };
    queue.enqueue({ ...target, observedMs: 110 });
    const claim = queue.claimNext({ nowMs: 110 });
    queue.recordResult({ claim, state: 'available', checkedMs: 111,
      proof: { fileId: 10, libraryId: 102, ratingKey: 500,
        partId: 600 } });
    page([], 200);
    assert.equal(queue.getStatus({ ...target, nowMs: 200 }).state, 'available');
    page([], 300);
    assert.deepEqual(queue.getStatus({ ...target, nowMs: 300 }),
      { state: 'unknown' });
    assert.equal(queue.claimNext({ nowMs: 300 }).state, 'claimed');
  } finally {
    ledger.close(); queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a Shoko file change rejects an in-flight proof even when its page timestamp is earlier', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const queue = openDirectAvailabilityQueue(dbPath);
  const ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    const target = { anidbId: 42, episodeId: 1001 };
    queue.enqueue({ ...target, observedMs: 150 });
    const claim = queue.claimNext({ nowMs: 200 });
    ledger.recordFileObservation({ item: { ...linked,
      state: 'unverified', pairs: [] }, observedMs: 190 });
    assert.deepEqual(queue.recordResult({ claim, state: 'available',
      checkedMs: 210, proof: { fileId: 10, libraryId: 102,
        ratingKey: 500, partId: 600 } }),
    { state: 'held', reason: 'shoko_changed' });
    assert.deepEqual(queue.getStatus({ ...target, nowMs: 210 }),
      { state: 'unknown' });
  } finally {
    ledger.close(); queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an explicit Shoko unlink clears its proven badge without waiting for a sweep', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-unlink-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const queue = openDirectAvailabilityQueue(dbPath);
  const ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 100 });
    const target = { anidbId: 42, episodeId: 1001 };
    queue.enqueue({ ...target, observedMs: 110 });
    const claim = queue.claimNext({ nowMs: 110 });
    queue.recordResult({ claim, state: 'available', checkedMs: 111,
      proof: { fileId: 10, libraryId: 102, ratingKey: 500,
        partId: 600 } });
    ledger.recordFileObservation({ item: { ...linked,
      state: 'unverified', pairs: [] }, observedMs: 120 });
    assert.deepEqual(queue.getStatus({ ...target, nowMs: 120 }),
      { state: 'unknown' });
  } finally {
    ledger.close(); queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a lost Shoko source path withdraws a proven badge without unlinking its episode', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-hint-withdraw-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const queue = openDirectAvailabilityQueue(dbPath);
  const ledger = openShokoInventoryLedger(dbPath);
  try {
    const target = { anidbId: 42, episodeId: 1001 };
    const hint = { size: 5, sourcePaths: ['/pure/Anime/episode.mkv'] };
    ledger.recordFileObservation({ item: { ...linked, hint }, observedMs: 100 });
    queue.enqueue({ ...target, observedMs: 110 });
    const claim = queue.claimNext({ nowMs: 110 });
    queue.recordResult({ claim, state: 'available', checkedMs: 111,
      proof: { fileId: 10, libraryId: 102, ratingKey: 500, partId: 600 } });
    assert.equal(queue.getStatus({ ...target, nowMs: 115 }).state, 'available');
    ledger.recordFileObservation({ item: { ...linked, hint: null },
      observedMs: 120 });
    assert.equal(ledger.getFileHint(10), null);
    assert.equal(queue.getStatus({ ...target, nowMs: 120 }).state, 'unknown');
    assert.equal(queue.claimNext({ nowMs: 120 }).state, 'claimed');
  } finally {
    ledger.close(); queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a newer targeted file event prevents two old inventory passes from retiring it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 2 });
  try {
    const page = (items, observedMs) => ledger.recordPage({
      expected: ledger.getCursor(), observedMs,
      result: { state: 'page', page: 1, total: items.length, items } });
    page([linked], 100);
    page([], 200);
    ledger.recordFileObservation({ item: linked, observedMs: 250 });
    page([], 300);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), [10]);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('changed totals within a pass cannot become two-pass deletion evidence', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 1 });
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 50 });
    const page = (pageNum, total, items, observedMs) =>
      ledger.recordPage({ expected: ledger.getCursor(), observedMs,
        result: { state: 'page', page: pageNum, total, items } });
    page(1, 2, [{ ...provisional, fileId: 11 }], 100);
    page(2, 3, [{ ...provisional, fileId: 12 }], 101);
    page(3, 3, [{ ...provisional, fileId: 13 }], 102);
    page(1, 2, [{ ...provisional, fileId: 11 }], 200);
    page(2, 2, [{ ...provisional, fileId: 12 }], 201);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), [10]);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('ascending positive pages progress through tail churn without omission proof, including restart', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-inventory-positive-drift-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 }), clock = 100, response, reads = 0;
  t.after(async () => { ledger.close(); await rm(dir, { recursive: true, force: true }); });
  const make = () => createShokoInventoryWorker({ ledger, now: () => clock++, readPage: async () => { reads++; return response; } });
  const step = (total, ids) => {
    response = { state: 'page', page: ledger.getCursor().page, total, items: ids.map(fileId => ({ ...linked, fileId })) };
    return make().tick();
  };
  ledger.recordFileObservation({ item: linked, observedMs: 50 });
  for (let turn = 0; turn < 5; turn++) {
    const pass = ledger.getCursor().pass;
    assert.equal((await step(6, [1, 2])).state, 'recorded');
    assert.equal((await step(7, [3, 4])).state, 'recorded');
    assert.equal(ledger.getFile(3).state, 'linked', 'valid old IDs must not starve behind an appended tail');
    assert.equal(ledger.getCursor().page, 3);
    ledger.close(); ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
    assert.equal((await step(7, [5, 6])).state, 'recorded');
    assert.equal((await step(7, [7])).reason, 'invalid_file_pass');
    assert.equal(ledger.getCompletedPass(pass), null, 'a drifting pass cannot clear feed-gap or omission debt');
    assert.equal(ledger.getFile(10).state, 'linked', 'no negative inference from drifting totals');
  }
  assert.equal(reads, 20, 'one bounded page per tick');
  for (let turn = 0; turn < 2; turn++) {
    const pass = ledger.getCursor().pass;
    for (const ids of [[1, 2], [3, 4], [5, 6], [7]]) assert.equal((await step(7, ids)).state, 'recorded');
    assert.notEqual(ledger.getCompletedPass(pass), null, 'quiet coherent passes still complete');
  }
  assert.equal(ledger.getFile(10).state, 'unverified', 'only two matching coherent passes authorize omission');
});

test('two complete empty passes retire the final old file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 2 });
  try {
    const page = (items, observedMs) => ledger.recordPage({
      expected: ledger.getCursor(), observedMs,
      result: { state: 'page', page: 1, total: items.length, items } });
    page([linked], 100);
    page([], 200);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), [10]);
    page([], 300);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), []);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('duplicate IDs across offset pages never become deletion evidence', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-omission-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 1 });
  try {
    ledger.recordFileObservation({ item: linked, observedMs: 50 });
    const page = (items, total, observedMs) => ledger.recordPage({
      expected: ledger.getCursor(), observedMs,
      result: { state: 'page', page: ledger.getCursor().page, total, items } });
    page([{ ...provisional, fileId: 11 }], 2, 100);
    page([{ ...provisional, fileId: 11 }], 2, 101);
    page([{ ...provisional, fileId: 11 }], 1, 200);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), [10]);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('outage and stale concurrent page do not advance or erase observations', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-inventory-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 1 });
    const down = createShokoInventoryWorker({ ledger, readPage: async () =>
      ({ state: 'unavailable' }) });
    assert.deepEqual(await down.tick(), { state: 'held', reason: 'file_page_unavailable' });
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 1, pageSize: 1 });
    let release;
    const slow = createShokoInventoryWorker({ ledger, readPage: async () =>
      new Promise((resolve) => { release = resolve; }) });
    const pending = slow.tick();
    await Promise.resolve();
    const fast = createShokoInventoryWorker({ ledger, readPage: async () =>
      ({ state: 'page', page: 1, total: 1, items: [provisional] }) });
    assert.equal((await fast.tick()).state, 'recorded');
    release({ state: 'page', page: 1, total: 1, items: [linked] });
    assert.deepEqual(await pending, { state: 'held', reason: 'stale_cursor' });
    assert.equal(ledger.getFile(10).state, 'provisional');
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an inconsistent second page cannot replace a known file observation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-invalid-page-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 1 });
  try {
    assert.equal(ledger.recordFileObservation({ item: linked,
      observedMs: 50 }).state, 'recorded_file');
    const page = (items) => ledger.recordPage({ expected: ledger.getCursor(),
      observedMs: 100, result: { state: 'page',
        page: ledger.getCursor().page, total: 2, items } });
    assert.equal(page([{ ...provisional, fileId: 11 }]).state, 'recorded');
    assert.deepEqual(page([provisional]),
      { state: 'held', reason: 'invalid_file_pass' });
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 2, pageSize: 1 });
    assert.equal(ledger.getFile(10).state, 'linked');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42,
      episodeId: 1001 }), [10]);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an unverified file is held while the next linked file advances', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-inventory-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
    const worker = createShokoInventoryWorker({ ledger, readPage: async () => ({
      state: 'page', page: 1, total: 2, items: [
        { ...provisional, state: 'unverified' }, { ...linked, fileId: 11 },
      ],
    }) });
    assert.equal((await worker.tick()).state, 'recorded');
    assert.equal(ledger.getFile(10).state, 'unverified');
    assert.deepEqual(ledger.getFile(11).pairs, linked.pairs);
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [11]);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('later unverified evidence withdraws only its own provisional identity index', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-inventory-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 1 });
    let item = linked;
    const worker = createShokoInventoryWorker({ ledger, readPage: async () => ({
      state: 'page', page: 1, total: 1, items: [item],
    }) });
    assert.equal((await worker.tick()).state, 'recorded');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
    item = { ...linked, state: 'unverified', pairs: [] };
    assert.equal((await worker.tick()).state, 'recorded');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), []);
    assert.equal(ledger.getFile(10).state, 'unverified');
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('one event-triggered file observation updates identity without advancing a full scan', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-inventory-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 2 });
    assert.deepEqual(ledger.recordFileObservation({ item: linked, observedMs: 200 }),
      { state: 'recorded_file', fileId: 10 });
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 1, pageSize: 2 });
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
    assert.equal(ledger.getFile(10).seenPass, 0);
    assert.equal(ledger.recordPage({ expected: ledger.getCursor(), observedMs: 200,
      result: { state: 'page', page: 1, total: 1, items: [provisional] } }).state, 'recorded');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a page fetched before a file event cannot overwrite that newer event', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-inventory-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 1 });
  try {
    let release;
    let instant = 100;
    const worker = createShokoInventoryWorker({ ledger, now: () => instant,
      readPage: () => new Promise((resolve) => { release = resolve; }) });
    const pending = worker.tick();
    instant = 200;
    ledger.recordFileObservation({ item: linked, observedMs: instant });
    release({ state: 'page', page: 1, total: 1, items: [provisional] });
    assert.equal((await pending).state, 'recorded');
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
    assert.equal(ledger.getFile(10).state, 'linked');
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('page reconciliation announces changed file identities once, not every pass', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-page-change-'));
  const ledger = openShokoInventoryLedger(path.join(dir, 'inventory.sqlite'),
    { pageSize: 1 });
  try {
    let item = linked;
    let instant = 100;
    const changes = [];
    const worker = createShokoInventoryWorker({ ledger, now: () => instant,
      readPage: async () => ({ state: 'page', page: 1,
        total: 1, items: [item] }),
      onChangedFile: (change) => changes.push(change) });
    assert.equal((await worker.tick()).state, 'recorded');
    instant++;
    assert.equal((await worker.tick()).state, 'recorded');
    item = { ...linked, updated: '2026-10-31T02:00:00Z',
      state: 'unverified', pairs: [] };
    instant++;
    assert.equal((await worker.tick()).state, 'recorded');
    assert.equal(changes.length, 2);
    assert.equal(changes[0].before, null);
    assert.deepEqual(changes[0].after.pairs, linked.pairs);
    assert.deepEqual(changes[1].before.pairs, linked.pairs);
    assert.deepEqual(changes[1].after.pairs, []);
  } finally { ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('new inventory uses 100-file pages while an existing 25-file cursor keeps its position', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-page-size-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath, { pageSize: 25 });
    ledger.close();
    ledger = openShokoInventoryLedger(dbPath);
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 1, pageSize: 25 });
    const items = Array.from({ length: 25 }, (_, index) => ({
      ...provisional, fileId: 100 + index,
    }));
    assert.deepEqual(ledger.recordPage({ expected: ledger.getCursor(),
      observedMs: 100, result: { state: 'page', page: 1, total: 26, items } }),
    { state: 'recorded', page: 1, pass: 1, nextPage: 2 });
    ledger.close();
    ledger = openShokoInventoryLedger(path.join(dir, 'new.sqlite'));
    assert.equal(ledger.getCursor().pageSize, 100);
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('legacy path-sorted cursor restarts its pass before switching to file-ID order', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-shoko-sort-upgrade-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const old = new DatabaseSync(dbPath);
  old.exec(`CREATE TABLE shoko_inventory_cursor (
    id INTEGER PRIMARY KEY CHECK(id=1),
    page INTEGER NOT NULL CHECK(page>0),
    pass INTEGER NOT NULL CHECK(pass>0),
    page_size INTEGER NOT NULL CHECK(page_size BETWEEN 1 AND 50)
  ) STRICT;
  INSERT INTO shoko_inventory_cursor VALUES (1,2,3,25);
  CREATE TABLE shoko_inventory_files (
    file_id INTEGER PRIMARY KEY,
    updated TEXT NOT NULL,
    state TEXT NOT NULL,
    pairs_json TEXT NOT NULL,
    seen_pass INTEGER NOT NULL,
    observed_ms INTEGER NOT NULL
  ) STRICT;
  INSERT INTO shoko_inventory_files VALUES
    (10,'2026-10-31T01:00:00Z','linked','[{"anidbId":42,"episodeId":1001}]',3,100);
  CREATE TABLE shoko_inventory_pairs (
    file_id INTEGER NOT NULL,
    anidb_id INTEGER NOT NULL,
    episode_id INTEGER NOT NULL,
    PRIMARY KEY(file_id,anidb_id,episode_id)
  ) STRICT;
  INSERT INTO shoko_inventory_pairs VALUES (10,42,1001)`);
  old.close();
  let ledger;
  try {
    ledger = openShokoInventoryLedger(dbPath);
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 4, pageSize: 25 });
    assert.deepEqual(ledger.getObservedFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
    ledger.close();
    ledger = openShokoInventoryLedger(dbPath);
    assert.deepEqual(ledger.getCursor(), { page: 1, pass: 4, pageSize: 25 });
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('full reconciliation respects metadata retry deadlines and reads a newly changed file', async () => {
 const dir=await mkdtemp(path.join(os.tmpdir(),'negev-metadata-page-budget-'));
 const dbPath=path.join(dir,'metadata.sqlite'),ledger=openShokoInventoryLedger(dbPath),db=new DatabaseSync(dbPath);
 let clock=300_000,seen=[];
 const old='2026-11-01T00:00:00Z',fresh='2026-11-02T00:00:00Z';
 const files=Array.from({length:5},(_,i)=>({fileId:i+1,state:'linked',updated:old,pairs:[{anidbId:1,episodeId:i+1}]}));
 try{
 for(const item of files)ledger.recordFileObservation({item,observedMs:1});
 const seed=db.prepare('INSERT INTO shoko_inventory_metadata_rechecks(file_id,updated) VALUES(?,?)');
 for(const item of files.slice(0,4))seed.run(item.fileId,item.updated); db.prepare("INSERT INTO shoko_file_metadata_signatures VALUES(5,?,?)").run("a".repeat(64),"{}");
 const readFile=async fileId=>{seen.push(fileId);throw Error('test provider unavailable');};
 const worker=createShokoInventoryWorker({ledger,now:()=>clock,readFile,readPage:async({page})=>({state:'page',page,total:5,items:clock>300000?files.map(item=>item.fileId===5?{...item,updated:fresh}:item):files})});
 await worker.tick();
 const initial=seen.slice();seen=[];
 const dueBefore=db.prepare('SELECT file_id,next_attempt_ms FROM shoko_inventory_metadata_rechecks ORDER BY file_id').all();
 clock+=76000;await worker.tick();const second=seen.slice();
 const premature=second.filter(id=>dueBefore.find(x=>x.file_id===id)?.next_attempt_ms>clock);
 assert.deepEqual(initial,[1,2,3,4]);assert.deepEqual(second,[5]);
   assert.deepEqual(premature,[]);
 }finally{db.close();ledger.close();await rm(dir,{recursive:true,force:true});}
});


test('relinking a page withdraws scalar and sibling multipart proof together', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-proof-bulk-'));
  const dbPath = path.join(dir, 'inventory.sqlite');
  const ledger = openShokoInventoryLedger(dbPath, { pageSize: 4 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE title_check_jobs (
      anidb_id INTEGER PRIMARY KEY, state TEXT, version INTEGER, lease_until_ms INTEGER);
      CREATE TABLE title_check_targets (anidb_id INTEGER, episode_id INTEGER, state TEXT, checked_ms INTEGER,
        PRIMARY KEY(anidb_id, episode_id));
      CREATE TABLE title_check_positive_proofs (anidb_id INTEGER, episode_id INTEGER, proof_json TEXT,
        PRIMARY KEY(anidb_id, episode_id));
      CREATE TABLE file_availability_proofs (
        anidb_id INTEGER, episode_id INTEGER, file_id INTEGER, library_id INTEGER, rating_key INTEGER,
        verified_ms INTEGER, components_json TEXT);
      INSERT INTO title_check_jobs VALUES (42,'done',1,0),(43,'done',1,0);
      INSERT INTO title_check_targets VALUES (42,1001,'available',10),(42,1002,'available',10),
        (43,1003,'available',10);
      INSERT INTO title_check_positive_proofs VALUES (42,1001,'[{"fileId":10}]'),
        (42,1002,'[{"fileId":11},{"fileId":12}]'),(43,1003,'[{"fileId":12}]');
      INSERT INTO file_availability_proofs VALUES (42,1001,10,102,600,10,NULL),
        (42,1002,12,102,601,10,'[{"fileId":12},{"fileId":11}]'),
        (43,1003,12,102,602,10,NULL)`);
    const files = [linked, { ...linked, fileId: 11 }, { ...linked, fileId: 12 }];
    const page = (items, observedMs) => ledger.recordPage({
      expected: ledger.getCursor(), observedMs, result: { state: 'page', page: 1, total: 3, items },
    });
    assert.equal(page(files, 100).state, 'recorded');
    const fence = ledger.getWitnessVersion();
    const updated = '2026-10-31T02:00:00Z';
    assert.equal(page([{ ...files[0], updated }, { ...files[1], updated }, files[2]], 200).state, 'recorded');
    for (const table of ['file_availability_proofs', 'title_check_positive_proofs']) {
      assert.deepEqual(db.prepare('SELECT episode_id FROM ' + table).all().map(row => row.episode_id), [1003]);
    }
    assert.deepEqual(db.prepare('SELECT anidb_id,state,version FROM title_check_jobs ORDER BY anidb_id')
      .all().map(row => [row.anidb_id, row.state, row.version]), [[42, 'checking', 2], [43, 'done', 1]]);
    const part = fileId => ({ fileId, libraryId: 102, ratingKey: 601 });
    assert.equal(ledger.hasWitnessMutation(part(10), fence), true);
    assert.equal(ledger.hasWitnessMutation(part(11), fence), true);
    assert.equal(ledger.hasWitnessMutation(part(12), fence), false);
  } finally { db.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); }
});

test('restart nominates recent delivered reassociations only, despite continually changing totals',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'negev-association-'));
  const dbPath=path.join(dir,'inventory.sqlite');
  let ledger=openShokoInventoryLedger(dbPath,{pageSize:100});
  try{
    ledger.recordFileObservation({item:linked,observedMs:1});
    ledger.recordFileObservation({item:{...linked,fileId:50000},observedMs:2});
    // Add a new file at each offset while the pass runs. The total changes
    // every time, including after the restart. Missing file 50000 must stay.
    let total=16026;
    for(let page=1;page<=200;page++){
      const offset=(page-1)*100;
      const items=Array.from({length:Math.min(100,total-offset)},(_,i)=>({
        ...linked,fileId:offset+i+1,pairs:[{anidbId:42,episodeId:offset+i+2000}]}));
      const saved=ledger.recordPage({expected:ledger.getCursor(),observedMs:page+10,
        result:{state:'page',page,total,items}});
      if(page===1){
        ledger.deliverPendingChanges({handle:()=>{}});
        ledger.close();ledger=openShokoInventoryLedger(dbPath,{pageSize:100});
        assert.deepEqual(ledger.recentRelinks(100),[{fileId:10,observedMs:11}]);
        assert.deepEqual(ledger.recentRelinks(90000000),[]);
      }
      if(items.length<100){
        assert.equal(saved.reason,'invalid_file_pass');
        assert.equal(ledger.getFile(total).state,'linked');
        break;
      }
      assert.equal(saved.state,'recorded');
      total++;
    }
    assert.equal(ledger.getFile(50000).state,'linked');
    assert.equal(ledger.getCompletedPass(1),null);
    assert.ok(ledger.getFile(16026));
  }finally{ledger.close();await rm(dir,{recursive:true,force:true});}
});

test('secondary inventory observations do not monopolize dedicated provisional turns after restart',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'negev-provisional-fair-'));
  const db=path.join(dir,'inventory.sqlite');
  let ledger=openShokoInventoryLedger(db);
  const observe=(id,at)=>ledger.recordFileObservation({item:{...provisional,fileId:id},observedMs:at});
  try{
    for(let i=1;i<=20;i++){
      observe(i,100+i);
      ledger.recordProvisionalRecheck({fileId:i,attemptedMs:1000+i});
    }
    const granted=new Set();
    for(let tick=0;tick<40;tick++){
      if(tick===11){ledger.close();ledger=openShokoInventoryLedger(db);}
      const now=1000000+tick*120000;
      // Every file has the same ten-minute secondary cadence at distinct phases.
      for(let i=1;i<=20;i++)if((i+tick)%5===0)observe(i,now-1);
      const candidate=ledger.getOldestProvisionalFile({beforeMs:now-300000});
      assert.ok(candidate);
      assert.ok(candidate.observedMs<=now-300000);
      granted.add(candidate.fileId);
      ledger.recordProvisionalRecheck({fileId:candidate.fileId,attemptedMs:now});
      observe(candidate.fileId,now+1);
    }
    assert.equal(granted.size,20);
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:100}),null);
  }finally{ledger.close();await rm(dir,{recursive:true,force:true});}
});

test('dedicated provisional order retains both age checks and forgets an old linked generation',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'negev-provisional-age-'));
  const ledger=openShokoInventoryLedger(path.join(dir,'inventory.sqlite'));
  try{
    const observe=(item,time)=>ledger.recordFileObservation({item:{...item,fileId:10},observedMs:time});
    observe(provisional,100);
    ledger.recordProvisionalRecheck({fileId:10,attemptedMs:300});
    ledger.recordProvisionalRecheck({fileId:10,attemptedMs:200});
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:299}),null);
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:300}).fileId,10);
    observe(provisional,500);
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:499}),null);
    observe(linked,600);
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:800}),null);
    observe({...provisional,updated:'2026-11-01T01:00:00Z'},900);
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:899}),null);
    assert.equal(ledger.getOldestProvisionalFile({beforeMs:900}).fileId,10);
  }finally{ledger.close();await rm(dir,{recursive:true,force:true});}
});

test('repeated observations of the same provisional revision cannot mask a dedicated turn',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'negev-stable-age-'));
 const dbPath=path.join(dir,'inventory.sqlite');
 let ledger=openShokoInventoryLedger(dbPath);
 try{
  const observe=(item,time)=>ledger.recordFileObservation({item,observedMs:time});
  const next=nowMs=>ledger.getOldestProvisionalFile({beforeMs:nowMs-300000,nowMs});
  observe(provisional,1000);
  observe(provisional,300000);
  assert.equal(next(300999),null);
  ledger.close();ledger=openShokoInventoryLedger(dbPath);
  assert.deepEqual(next(301000),{fileId:10,observedMs:300000});
  ledger.recordProvisionalRecheck({fileId:10,attemptedMs:301000});
  observe(provisional,600000);
  assert.equal(next(600999),null);
  assert.equal(next(601000)?.fileId,10);
  const newer={...provisional,updated:'2026-11-01T00:00:00Z'};
  observe(newer,610000);
  observe(newer,900000);
  assert.equal(next(909999),null);
  assert.equal(next(910000)?.fileId,10);
  observe(newer,930000);
  assert.equal(next(929999),null);
  observe({...newer,state:'unverified'},940000);
  assert.equal(next(1300000),null);
  observe(newer,1350000);
  observe(newer,1500000);
  assert.equal(next(1649999),null);
  assert.equal(next(1650000)?.fileId,10);
 }finally{ledger.close();await rm(dir,{recursive:true,force:true});}
});

for(const period of [300000,360000,370000])test('ordinary 2-minute provisional turns remain fair under '+period+'ms refresh',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'negev-stable-turns-'));
 const ledger=openShokoInventoryLedger(path.join(dir,'inventory.sqlite'));
 try{
  const times=new Map(),seen=new Map();
  for(let fileId=1;fileId<=6;fileId++)times.set(fileId,10000*fileId);
  for(let nowMs=360000;nowMs<=3600000;nowMs+=120000){
   for(const [fileId,at] of times){
    if(at>nowMs)continue;
    for(let t=at;t<=nowMs;t+=period){
     ledger.recordFileObservation({item:{...provisional,fileId},observedMs:t});
     times.set(fileId,t+period);
    }
   }
   const file=ledger.getOldestProvisionalFile({beforeMs:nowMs-300000,nowMs});
   if(!file)continue;
   const {fileId}=file;
   assert.ok(nowMs-(seen.get(fileId)??10000*fileId)>=300000);
   seen.set(fileId,nowMs);
   ledger.recordProvisionalRecheck({fileId,attemptedMs:nowMs});
   ledger.recordFileObservation({item:{...provisional,fileId},observedMs:nowMs});
  }
  assert.equal(seen.size,6);
  assert.ok([...seen.values()].every(at=>at>=2880000));
 }finally{ledger.close();await rm(dir,{recursive:true,force:true});}
});

test('only the latest matching change can age a provisional revision early',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'negev-change-shape-'));
 const dbPath=path.join(dir,'inventory.sqlite');
 const ledger=openShokoInventoryLedger(dbPath);
 const db=new DatabaseSync(dbPath);
 try{
  const next=()=>ledger.getOldestProvisionalFile({beforeMs:100,nowMs:400});
  ledger.recordFileObservation({item:provisional,observedMs:99});
  const item={...provisional,updated:'2026-11-01T01:00:00Z'};
  ledger.recordFileObservation({item,observedMs:100});
  ledger.recordFileObservation({item,observedMs:400});
  const row=db.prepare('SELECT id,after_json FROM shoko_file_change_events ORDER BY id DESC LIMIT 1').get();
  const change=JSON.parse(row.after_json);
  const set=db.prepare('UPDATE shoko_file_change_events SET after_json=? WHERE id=?');
  assert.equal(next()?.fileId,10);
  for(const value of [null,'{',...[
    {fileId:11},{fileId:'10'},{state:'linked'},{updated:provisional.updated},
    {pairs:'[]'},{pairs:null},{observedMs:'100'},{observedMs:99},{observedMs:true},
  ].map(delta=>JSON.stringify({...change,...delta}))]){
   set.run(value,row.id);
   assert.equal(next(),null,String(value));
  }
  assert.equal(ledger.getOldestProvisionalFile({beforeMs:400})?.fileId,10);
 }finally{db.close();ledger.close();await rm(dir,{recursive:true,force:true});}
});
