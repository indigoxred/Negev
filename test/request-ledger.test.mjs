import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';

const intent = { state: 'ready', anidbId: 1234, kind: 'series',
  episodeIds: [1001, 1002], monitorFuture: true };

async function withPath(run) {
  const base = path.resolve(tmpdir());
  const dir = await mkdtemp(path.join(base, 'negev-requests-'));
  try { await run(path.join(dir, 'requests.sqlite')); }
  finally {
    assert.equal(path.dirname(path.resolve(dir)), base);
    await rm(dir, { recursive: true, force: true });
  }
}

test('an exact request and targets survive restart in a held state', async () => withPath(async (dbPath) => {
  const first = openRequestLedger(dbPath);
  const saved = first.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_000 });
  assert.equal(saved.state, 'held');
  assert.equal(saved.reason, 'awaiting_availability_evidence');
  assert.equal(saved.created, true);
  first.close();
  const second = openRequestLedger(dbPath);
  try {
    assert.deepEqual(second.getRequest(saved.requestId), {
      id: saved.requestId, requesterId: 7, anidbId: 1234, kind: 'series',
      monitorFuture: true, watchClosed: false, canCancel: true,
      episodeIds: [1001, 1002], status: 'held',
      reason: 'awaiting_availability_evidence', createdMs: 1_000,
    });
  } finally { second.close(); }
}));

test('same-owner film controls reuse the exact unfinished edition after restart', async () => withPath(async (dbPath) => {
  let ledger = openRequestLedger(dbPath);
  const film = { ...intent, kind: 'movie', episodeIds: [1001], monitorFuture: false };
  try {
    const upper = ledger.submit({ requesterId: 7, requestKey: 'upper', commandKey: '[1234,"installment",null]',
      intent: film, nowMs: 1_000, releaseMode: 'manual' });
    ledger.close();
    ledger = openRequestLedger(dbPath);
    const lower = ledger.submit({ requesterId: 7, requestKey: 'lower', commandKey: '[1234,"episodes",[1001]]',
      intent: film, nowMs: 1_001 });
    assert.equal(lower.requestId, upper.requestId);
    assert.equal(lower.created, false);
    assert.equal(ledger.getReleaseControl(upper.requestId).mode, 'manual');
    assert.equal(ledger.findSubmission({ requesterId: 7, requestKey: 'lower',
      commandKey: '[1234,"episodes",[1001]]' }).requestId, upper.requestId);
    assert.equal(ledger.submit({ requesterId: 8, requestKey: 'other-owner',
      intent: film, nowMs: 1_002 }).created, true);
    assert.equal(ledger.submit({ requesterId: 7, requestKey: 'different-edition',
      intent: { ...film, episodeIds: [1002] }, nowMs: 1_003 }).created, true);
    assert.equal(ledger.countRequests(), 3);
  } finally { ledger.close(); }
}));

test('an owner can cancel an untouched request without deleting history or shared targets', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const saved = ledger.submit({ requesterId: 7, requestKey: 'cancel-me', intent,
      nowMs: 1_000 });
    assert.deepEqual(ledger.cancelRequest({ requesterId: 8, requestId: saved.requestId,
      nowMs: 2_000 }), { state: 'held', reason: 'request_not_found' });
    assert.deepEqual(ledger.cancelRequest({ requesterId: 7, requestId: saved.requestId,
      nowMs: 2_000 }), { state: 'cancelled', requestId: saved.requestId });
    assert.equal(ledger.getRequest(saved.requestId).status, 'cancelled');
    assert.equal(ledger.listActiveAirings({}).length, 0);
    assert.equal(ledger.listRequests({ requesterId: 7, view: 'watching' }).items.length, 0);
    assert.equal(ledger.listRequests({ requesterId: 7, view: 'history' }).items[0].status,
      'cancelled');
    assert.equal(ledger.countRequests(), 1);
    assert.equal(ledger.countTargets(), 2);
  } finally { ledger.close(); }
}));

test('a request with an acquisition attempt cannot be falsely cancelled', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const saved = ledger.submit({ requesterId: 7, requestKey: 'started', intent,
      nowMs: 1_000 });
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE acquisition_attempts (request_id INTEGER NOT NULL)');
    db.prepare('INSERT INTO acquisition_attempts(request_id) VALUES (?)').run(saved.requestId);
    db.close();
    assert.equal(ledger.getRequest(saved.requestId).canCancel, false);
    assert.equal(ledger.listRequests({ requesterId: 7 }).items[0].canCancel, false);
    assert.deepEqual(ledger.cancelRequest({ requesterId: 7, requestId: saved.requestId,
      nowMs: 2_000 }), { state: 'held', reason: 'acquisition_started' });
    assert.equal(ledger.getRequest(saved.requestId).status, 'held');
  } finally { ledger.close(); }
}));

test('verified title survives restart and a legacy request remains readable', async () => withPath(async (dbPath) => {
  const first = openRequestLedger(dbPath);
  const named = first.submit({ requesterId: 7, requestKey: 'named',
    intent: { ...intent, title: 'A Film & a Series' }, nowMs: 1_000 });
  const legacy = first.submit({ requesterId: 7, requestKey: 'legacy',
    intent: { ...intent, monitorFuture: false }, nowMs: 1_001 });
  first.close();
  const second = openRequestLedger(dbPath);
  try {
    assert.equal(second.getRequest(named.requestId).title, 'A Film & a Series');
    assert.equal('title' in second.getRequest(legacy.requestId), false);
    assert.deepEqual(second.listRequests({ requesterId: 7 }).items.map((item) =>
      item.title ?? null), [null, 'A Film & a Series']);
  } finally { second.close(); }
}));

test('existing database without a title column migrates without losing requests', async () => withPath(async (dbPath) => {
  const old = new DatabaseSync(dbPath);
  old.exec(`CREATE TABLE requests (
    id INTEGER PRIMARY KEY, requester_id INTEGER NOT NULL,
    request_key TEXT NOT NULL, command_key TEXT, anidb_id INTEGER NOT NULL,
    kind TEXT NOT NULL, episode_key TEXT NOT NULL, monitor_future INTEGER NOT NULL,
    watch_closed INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL,
    UNIQUE(requester_id,request_key)) STRICT`);
  old.exec(`INSERT INTO requests VALUES
    (1,7,'old',NULL,1234,'series','1001',0,0,1000,'held','awaiting_availability_evidence')`);
  old.close();
  const ledger = openRequestLedger(dbPath);
  try {
    assert.equal(ledger.getRequest(1).anidbId, 1234);
    assert.equal('title' in ledger.getRequest(1), false);
    const saved = ledger.submit({ requesterId: 7, requestKey: 'new',
      intent: { ...intent, title: 'New Title' }, nowMs: 1_001 });
    assert.equal(ledger.getRequest(saved.requestId).title, 'New Title');
  } finally { ledger.close(); }
}));

test('an active watch rejects a second user without exposing the owner request', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const first = ledger.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_000 });
    const repeat = ledger.submit({ requesterId: 7, requestKey: 'first', intent: { ...intent, episodeIds: [1002, 1001] }, nowMs: 2_000 });
    assert.equal(repeat.requestId, first.requestId);
    assert.equal(repeat.created, false);
    const other = ledger.submit({ requesterId: 8, requestKey: 'first', intent, nowMs: 3_000 });
    assert.deepEqual(other, { state: 'held', reason: 'already_monitored_elsewhere' });
    assert.equal(ledger.countRequests(), 1);
    assert.equal(ledger.countTargets(), 2);
    assert.equal(ledger.findOtherActiveWatch({ requesterId: 8, anidbId: 1234 }), true);
    assert.equal(ledger.findOtherActiveWatch({ requesterId: 7, anidbId: 1234 }), false);
    const anotherInstallment = ledger.submit({ requesterId: 8,
      requestKey: 'different-season', intent: { ...intent, anidbId: 1235 },
      nowMs: 3_001 });
    assert.equal(anotherInstallment.created, true);
    assert.equal(anotherInstallment.requestId !== first.requestId, true);
  } finally { ledger.close(); }
}));

test('request history pages only the authenticated owner and survives restart', async () => withPath(async (dbPath) => {
  const first = openRequestLedger(dbPath);
  first.submit({ requesterId: 7, requestKey: 'one', intent, nowMs: 1_000 });
  first.submit({ requesterId: 8, requestKey: 'other',
    intent: { ...intent, anidbId: 1237 }, nowMs: 1_001 });
  first.submit({ requesterId: 7, requestKey: 'two',
    intent: { ...intent, anidbId: 1235 }, nowMs: 1_002 });
  first.submit({ requesterId: 7, requestKey: 'three',
    intent: { ...intent, anidbId: 1236 }, nowMs: 1_003 });
  first.close();
  const ledger = openRequestLedger(dbPath);
  try {
    const firstPage = ledger.listRequests({ requesterId: 7, limit: 2 });
    assert.deepEqual(firstPage.items.map((item) => item.id), [4, 3]);
    assert.equal(firstPage.nextBeforeId, 3);
    assert.deepEqual(ledger.listRequests({ requesterId: 7,
      beforeId: firstPage.nextBeforeId, limit: 2 }).items.map((item) => item.id), [1]);
    assert.deepEqual(ledger.listRequests({ requesterId: 8 }).items.map((item) => item.id), [2]);
    assert.deepEqual(ledger.listRequests({ requesterId: 7, scope: 'all' }).items.map((item) => item.id), [4, 3, 2, 1]);
    assert.deepEqual(ledger.listRequests({ requesterId: 7, scope: 'all', limit: 2,
      beforeId: 3 }).items.map((item) => item.id), [2, 1]);
    assert.throws(() => ledger.listRequests({ requesterId: 7, scope: 'bogus' }), TypeError);
    assert.throws(() => ledger.listRequests({ requesterId: 0 }), TypeError);
    assert.throws(() => ledger.listRequests({ requesterId: 7, limit: 1000 }), TypeError);
  } finally { ledger.close(); }
}));

test('active Airing watches and other requests page separately', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const oneTime = { ...intent, monitorFuture: false };
    const first = ledger.submit({ requesterId: 7, requestKey: 'watch-a', intent, nowMs: 1_000 });
    const older = ledger.submit({ requesterId: 7, requestKey: 'one-time',
      intent: oneTime, nowMs: 1_001 });
    const second = ledger.submit({ requesterId: 7, requestKey: 'watch-b',
      intent: { ...intent, anidbId: 1235 },
      nowMs: 1_002 });
    ledger.submit({ requesterId: 8, requestKey: 'other', intent, nowMs: 1_003 });
    const third = ledger.submit({ requesterId: 7, requestKey: 'watch-c',
      intent: { ...intent, anidbId: 1236 },
      nowMs: 1_004 });
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE requests SET watch_closed=1 WHERE id=?').run(second.requestId);
    db.close();
    const watching = ledger.listRequests({ requesterId: 7, view: 'watching', limit: 1 });
    assert.deepEqual(watching.items.map((item) => item.id), [third.requestId]);
    assert.deepEqual(ledger.listRequests({ requesterId: 7, view: 'watching',
      beforeId: watching.nextBeforeId, limit: 1 }).items.map((item) => item.id),
    [first.requestId]);
    assert.deepEqual(ledger.listRequests({ requesterId: 7, view: 'history' }).items.map(
      (item) => item.id), [second.requestId, older.requestId]);
    assert.throws(() => ledger.listRequests({ requesterId: 7, view: 'bogus' }), TypeError);
  } finally { ledger.close(); }
}));

test('overlapping scopes share only common episode targets', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const first = ledger.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_000 });
    const second = ledger.submit({ requesterId: 8, requestKey: 'second', intent: { ...intent,
      episodeIds: [1002, 1003], monitorFuture: false }, nowMs: 2_000 });
    assert.equal(first.targetIds[1], second.targetIds[0]);
    assert.equal(ledger.countTargets(), 3);
  } finally { ledger.close(); }
}));

test('malformed intent or requester is rejected before writes', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    for (const input of [
      { requesterId: 0, intent },
      { requesterId: 7, requestKey: '', intent },
      { requesterId: 7, intent: { ...intent, episodeIds: [1001, 1001] } },
      { requesterId: 7, intent: { ...intent, kind: 'movie', monitorFuture: true } },
      { requesterId: 7, intent: { ...intent, anidbId: null } },
      { requesterId: 7, intent: { ...intent, title: 'bad\nname' } },
    ]) assert.throws(() => ledger.submit({ requestKey: 'first', ...input, nowMs: 1_000 }), TypeError);
    assert.equal(ledger.countRequests(), 0);
  } finally { ledger.close(); }
}));

test('two connections cannot create duplicate rows for the same submission key', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const two = openRequestLedger(dbPath);
  try {
    const a = one.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_000 });
    const b = two.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_001 });
    assert.equal(a.requestId, b.requestId);
    assert.equal(one.countRequests(), 1);
    assert.equal(two.countTargets(), 2);
  } finally { one.close(); two.close(); }
}));

test('two connections cannot create a second active watch with different submission keys', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const two = openRequestLedger(dbPath);
  try {
    const first = one.submit({ requesterId: 7, requestKey: 'first', intent,
      nowMs: 1_000 });
    const repeated = two.submit({ requesterId: 7, requestKey: 'second', intent,
      nowMs: 1_001 });
    assert.equal(repeated.requestId, first.requestId);
    assert.equal(repeated.reason, 'already_monitored');
    assert.equal(two.countRequests(), 1);
    const otherUser = two.submit({ requesterId: 8, requestKey: 'third', intent,
      nowMs: 1_002 });
    assert.deepEqual(otherUser,
      { state: 'held', reason: 'already_monitored_elsewhere' });
    assert.equal(two.countRequests(), 1);
  } finally { one.close(); two.close(); }
}));

test('a new submission key returns the existing active watch without creating another request', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const first = ledger.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_000 });
    const later = ledger.submit({ requesterId: 7, requestKey: 'later', intent, nowMs: 2_000 });
    assert.equal(first.requestId, later.requestId);
    assert.equal(later.reason, 'already_monitored');
    assert.equal(later.created, false);
    assert.deepEqual(first.targetIds, later.targetIds);
    assert.equal(ledger.countRequests(), 1);
    assert.equal(ledger.findActiveWatch({ requesterId: 7, anidbId: 1234 }), first.requestId);
    assert.equal(ledger.findActiveWatch({ requesterId: 8, anidbId: 1234 }), null);
    const conflict = ledger.submit({ requesterId: 7, requestKey: 'first',
      intent: { ...intent, episodeIds: [1001] }, nowMs: 3_000 });
    assert.deepEqual(conflict, { state: 'held', reason: 'idempotency_key_conflict' });
    assert.equal(ledger.countRequests(), 1);
  } finally { ledger.close(); }
}));

test('a cancelled watch can be replaced and a completed watch only reopens for new scope', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const first = ledger.submit({ requesterId: 7, requestKey: 'first', intent, nowMs: 1_000 });
    ledger.cancelRequest({ requesterId: 7, requestId: first.requestId, nowMs: 2_000 });
    assert.equal(ledger.findActiveWatch({ requesterId: 7, anidbId: 1234 }), null);
    assert.equal(ledger.findOtherActiveWatch({ requesterId: 8, anidbId: 1234 }), false);
    const second = ledger.submit({ requesterId: 7, requestKey: 'second', intent, nowMs: 3_000 });
    assert.notEqual(second.requestId, first.requestId);
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE requests SET watch_closed=1 WHERE id=?').run(second.requestId);
    db.close();
    const duplicate = ledger.submit({ requesterId: 7, requestKey: 'duplicate', intent, nowMs: 4_000 });
    assert.equal(duplicate.requestId, second.requestId);
    assert.equal(duplicate.reason, 'watch_already_completed');
    const third = ledger.submit({ requesterId: 7, requestKey: 'third', nowMs: 4_001,
      intent: { ...intent, announcedEpisodeIds: [9001] } });
    assert.notEqual(third.requestId, second.requestId);
    assert.equal(ledger.getRequest(third.requestId).episodeIds.includes(9001), false);
  } finally { ledger.close(); }
}));

test('airing watch adds only aired regular episodes and survives restart', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const saved = one.submit({ requesterId: 7, requestKey: 'airing', intent,
    nowMs: 1_000 });
  const detail = { state: 'details', anidbId: 1234, kind: 'series',
    complete: true, total: 5, episodes: [
      { id: 1001, type: 'Episode', airDate: '2026-01-01' },
      { id: 1002, type: 'Episode', airDate: '2026-01-08' },
      { id: 1003, type: 'Episode', airDate: '2026-01-15' },
      { id: 1004, type: 'Episode', airDate: '2026-02-01' },
      { id: 1099, type: 'Special', airDate: '2026-01-15' },
    ] };
  assert.deepEqual(one.advanceAiring({ requestId: saved.requestId,
    detail, releaseState: 'airing', today: '2026-01-20' }),
  { state: 'advanced', addedEpisodeIds: [1003], deferredEpisodeIds: [1004], watchClosed: false });
  one.close();
  const two = openRequestLedger(dbPath);
  try {
    assert.deepEqual(two.getRequest(saved.requestId).episodeIds, [1001, 1002, 1003]);
    assert.deepEqual(two.listActiveAirings(), [{ requestId: saved.requestId,
      anidbId: 1234, requesterId: 7 }]);
    assert.deepEqual(two.advanceAiring({ requestId: saved.requestId,
      detail, releaseState: 'airing', today: '2026-01-20' }).addedEpisodeIds, []);
    assert.equal(two.countTargets(), 3);
    const retry = two.submit({ requesterId: 7, requestKey: 'airing', intent, nowMs: 2_000 });
    assert.equal(retry.created, false);
    assert.equal(retry.targetIds.length, 3);
  } finally { two.close(); }
}));

test('future-only Airing request waits durably without an acquisition target', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const futureIntent = { ...intent, episodeIds: [] };
  const saved = one.submit({ requesterId: 7, requestKey: 'future',
    intent: futureIntent, nowMs: 1_000 });
  assert.equal(saved.created, true);
  assert.deepEqual(saved.targetIds, []);
  assert.equal(one.countTargets(), 0);
  one.close();
  const two = openRequestLedger(dbPath);
  try {
    assert.deepEqual(two.getRequest(saved.requestId).episodeIds, []);
    assert.deepEqual(two.listActiveAirings(), [{ requestId: saved.requestId,
      anidbId: 1234, requesterId: 7 }]);
    const detail = { state: 'details', anidbId: 1234, kind: 'series',
      complete: true, total: 1, episodes: [
        { id: 1001, type: 'Episode', airDate: '2026-11-01' },
      ] };
    assert.deepEqual(two.advanceAiring({ requestId: saved.requestId,
      detail, releaseState: 'airing', today: '2026-10-31' }).addedEpisodeIds, []);
    assert.deepEqual(two.advanceAiring({ requestId: saved.requestId,
      detail, releaseState: 'airing', today: '2026-11-01' }).addedEpisodeIds, [1001]);
    assert.deepEqual(two.getRequest(saved.requestId).episodeIds, [1001]);
    assert.equal(two.countTargets(), 1);
    assert.equal(two.submit({ requesterId: 7, requestKey: 'future',
      intent: futureIntent, nowMs: 2_000 }).created, false);
    assert.throws(() => two.submit({ requesterId: 8, requestKey: 'empty-film',
      intent: { ...futureIntent, kind: 'movie', monitorFuture: false },
      nowMs: 3_000 }), TypeError);
  } finally { two.close(); }
}));

test('completed detail adds final episodes once and closes only that airing watch', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const airing = one.submit({ requesterId: 7, requestKey: 'airing', intent, nowMs: 1_000 });
  const completed = one.submit({ requesterId: 8, requestKey: 'completed',
    intent: { ...intent, monitorFuture: false }, nowMs: 1_001 });
  const detail = { state: 'details', anidbId: 1234, kind: 'series',
    complete: true, total: 3, episodeCount: 3, episodes: [
      { id: 1001, type: 'Episode' }, { id: 1002, type: 'Episode' },
      { id: 1003, type: 'Episode' },
    ] };
  try {
    assert.deepEqual(one.advanceAiring({ requestId: airing.requestId,
      detail, releaseState: 'completed', today: '2026-02-01' }),
    { state: 'advanced', addedEpisodeIds: [1003], deferredEpisodeIds: [], watchClosed: true });
    assert.deepEqual(one.listActiveAirings(), []);
    assert.equal(one.getRequest(airing.requestId).watchClosed, true);
    assert.equal(one.listRequests({ requesterId: 7 }).items[0].watchClosed, true);
    assert.equal(one.getRequest(completed.requestId).watchClosed, false);
    assert.deepEqual(one.getRequest(completed.requestId).episodeIds, [1001, 1002]);
    assert.deepEqual(one.advanceAiring({ requestId: airing.requestId,
      detail, releaseState: 'airing', today: '2026-02-02' }),
    { state: 'held', reason: 'watch_closed' });
  } finally { one.close(); }
}));

test('incomplete or wrong-title detail cannot add watched targets', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  const saved = ledger.submit({ requesterId: 7, requestKey: 'airing', intent,
    nowMs: 1_000 });
  const detail = { state: 'details', anidbId: 1234, kind: 'series',
    complete: true, total: 3, episodes: [
      { id: 1001, type: 'Episode' }, { id: 1002, type: 'Episode' },
      { id: 1003, type: 'Episode', airDate: '2026-01-15' },
    ] };
  try {
    for (const changed of [{ ...detail, anidbId: 9999 },
      { ...detail, complete: false }, { ...detail, kind: 'movie' }]) {
      assert.equal(ledger.advanceAiring({ requestId: saved.requestId,
        detail: changed, releaseState: 'airing', today: '2026-02-01' }).state, 'held');
    }
    assert.equal(ledger.countTargets(), 2);
  } finally { ledger.close(); }
}));

test('a changed catalogue cannot erase known episodes or close an airing watch', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const saved = ledger.submit({ requesterId: 7, requestKey: 'airing', intent, nowMs: 1_000 });
    const detail = { state: 'details', anidbId: 1234, kind: 'series',
      complete: true, total: 2, episodes: [
        { id: 1001, type: 'Episode' },
        { id: 1003, type: 'Episode' },
      ] };
    assert.deepEqual(ledger.advanceAiring({ requestId: saved.requestId, detail,
      releaseState: 'completed', today: '2026-02-01' }),
    { state: 'held', reason: 'catalogue_regression' });
    assert.deepEqual(ledger.listActiveAirings(), [{ requestId: saved.requestId,
      anidbId: 1234, requesterId: 7 }]);
    assert.equal(ledger.countTargets(), 2);
  } finally { ledger.close(); }
}));

test('a completed season with a long backlog advances in bounded batches before closing', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const saved = ledger.submit({ requesterId: 7, requestKey: 'airing', intent, nowMs: 1_000 });
    const episodes = Array.from({ length: 32 }, (_, i) => ({ id: 1001 + i, type: 'Episode' }));
    const detail = { state: 'details', anidbId: 1234, kind: 'series',
      complete: true, total: episodes.length, episodeCount: episodes.length, episodes };
    const first = ledger.advanceAiring({ requestId: saved.requestId, detail,
      releaseState: 'completed', today: '2026-02-01' });
    assert.equal(first.addedEpisodeIds.length, 25);
    assert.equal(first.watchClosed, false);
    const second = ledger.advanceAiring({ requestId: saved.requestId, detail,
      releaseState: 'completed', today: '2026-02-01' });
    assert.deepEqual(second.addedEpisodeIds, [1028, 1029, 1030, 1031, 1032]);
    assert.equal(second.watchClosed, true);
    assert.equal(ledger.countTargets(), 32);
    assert.deepEqual(ledger.listActiveAirings(), []);
  } finally { ledger.close(); }
}));

test('invalid or unknown air dates stay deferred while later valid episodes advance', async () => withPath(async (dbPath) => {
  const ledger = openRequestLedger(dbPath);
  try {
    const saved = ledger.submit({ requesterId: 7, requestKey: 'airing', intent, nowMs: 1_000 });
    const detail = { state: 'details', anidbId: 1234, kind: 'series',
      complete: true, total: 5, episodes: [
        { id: 1001, type: 'Episode' }, { id: 1002, type: 'Episode' },
        { id: 1003, type: 'Episode', airDate: null },
        { id: 1004, type: 'Episode', airDate: '2026-02-99' },
        { id: 1005, type: 'Episode', airDate: '2026-01-20' },
      ] };
    assert.deepEqual(ledger.advanceAiring({ requestId: saved.requestId, detail,
      releaseState: 'airing', today: '2026-02-01' }),
    { state: 'advanced', addedEpisodeIds: [1005],
      deferredEpisodeIds: [1003, 1004], watchClosed: false });
    assert.throws(() => ledger.advanceAiring({ requestId: saved.requestId,
      detail, releaseState: 'airing', today: '2026-02-99' }), TypeError);
  } finally { ledger.close(); }
}));

test('two ledger connections cannot append the same airing episode twice', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const two = openRequestLedger(dbPath);
  try {
    const saved = one.submit({ requesterId: 7, requestKey: 'airing', intent, nowMs: 1_000 });
    const detail = { state: 'details', anidbId: 1234, kind: 'series',
      complete: true, total: 3, episodes: [
        { id: 1001, type: 'Episode' }, { id: 1002, type: 'Episode' },
        { id: 1003, type: 'Episode', airDate: '2026-01-20' },
      ] };
    const first = one.advanceAiring({ requestId: saved.requestId, detail,
      releaseState: 'airing', today: '2026-02-01' });
    const second = two.advanceAiring({ requestId: saved.requestId, detail,
      releaseState: 'airing', today: '2026-02-01' });
    assert.deepEqual(first.addedEpisodeIds, [1003]);
    assert.deepEqual(second.addedEpisodeIds, []);
    assert.equal(one.countTargets(), 3);
    assert.deepEqual(two.getRequest(saved.requestId).episodeIds, [1001, 1002, 1003]);
  } finally { one.close(); two.close(); }
}));

test('airing page cursor survives restart and rejects stale concurrent advancement', async () => withPath(async (dbPath) => {
  const one = openRequestLedger(dbPath);
  const two = openRequestLedger(dbPath);
  let oneClosed = false;
  try {
    assert.equal(one.getAiringCursor(), 0);
    assert.deepEqual(one.advanceAiringCursor({ expectedAfterId: 0, nextAfterId: 17 }),
      { state: 'advanced', afterId: 17 });
    assert.deepEqual(two.advanceAiringCursor({ expectedAfterId: 0, nextAfterId: 23 }),
      { state: 'held', reason: 'stale_cursor' });
    assert.equal(two.getAiringCursor(), 17);
    one.close();
    oneClosed = true;
    const reopened = openRequestLedger(dbPath);
    try {
      assert.equal(reopened.getAiringCursor(), 17);
      assert.deepEqual(reopened.advanceAiringCursor({ expectedAfterId: 17, nextAfterId: 0 }),
        { state: 'advanced', afterId: 0 });
    } finally { reopened.close(); }
  } finally { if (!oneClosed) one.close(); two.close(); }
}));

test('paused watch has an actionable hold and enabling its owner retains the single watch',()=>withPath(async dbPath=>{
 const ledger=openRequestLedger(dbPath),db=new DatabaseSync(dbPath);
 try{
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY,disabled INTEGER NOT NULL);INSERT INTO users VALUES(7,0),(8,0)');
  const first=ledger.submit({requesterId:7,requestKey:'owner',intent,nowMs:1000});
  db.exec('UPDATE users SET disabled=1 WHERE id=7');
  assert.equal(ledger.submit({requesterId:8,requestKey:'member',intent,nowMs:2000}).reason,'watch_paused_elsewhere');
  assert.equal(ledger.findOtherPausedWatch({requesterId:8,anidbId:1234}),true);
  db.exec('UPDATE users SET disabled=0 WHERE id=7');
  assert.equal(ledger.findOtherPausedWatch({requesterId:8,anidbId:1234}),false);
  assert.equal(ledger.submit({requesterId:8,requestKey:'member',intent,nowMs:3000}).reason,'already_monitored_elsewhere');
  assert.equal(ledger.findActiveWatch({requesterId:7,anidbId:1234}),first.requestId);
  assert.equal(db.prepare('SELECT count(*) n FROM requests').get().n,1);
 }finally{db.close();ledger.close()}
}));

test('an Auto episode request can reuse only the same member’s unfinished season',()=>withPath(async p=>{
 const ledger=openRequestLedger(p);
 try{
 const parent=ledger.submit({requesterId:7,requestKey:'watch',intent,nowMs:100});
 const one={requesterId:7,requestKey:'single',intent:{...intent,monitorFuture:false,episodeIds:[1002]},reuseActiveEpisode:true,nowMs:101};
 for(let i=0;i<2;i++){const r=ledger.submit(one);assert.equal(r.requestId,parent.requestId);assert.deepEqual(r.targetIds,parent.targetIds.slice(1))}
 assert.notEqual(ledger.submit({...one,requesterId:8}).requestId,parent.requestId);
 }finally{ledger.close()}
}));
test('a closed but unfinished watch still covers a missing episode',()=>withPath(async p=>{
 const l=openRequestLedger(p);
 try{
  const parent=l.submit({requesterId:7,requestKey:'watch',intent,nowMs:100});
  const detail={state:'details',kind:'series',anidbId:1234,complete:true,total:3,episodeCount:3,
    episodes:[1001,1002,1003].map(id=>({id,type:'Episode'}))};
  assert.equal(l.advanceAiring({requestId:parent.requestId,detail,releaseState:'completed',today:'2026-02-01'}).watchClosed,true);
  const single=l.submit({requesterId:7,requestKey:'after',intent:{...intent,monitorFuture:false,episodeIds:[1002]},reuseActiveEpisode:true,nowMs:103});
  assert.equal(single.requestId,parent.requestId);
 }finally{l.close()}
}));

test('covering Manual request keeps its chooser and tells the episode caller on replay',()=>withPath(async p=>{
 const l=openRequestLedger(p);
 try{
  const parent=l.submit({requesterId:7,requestKey:'manual',intent:{...intent,monitorFuture:false},releaseMode:'manual',nowMs:100});
  const one={requesterId:7,requestKey:'one',commandKey:'test',intent:{...intent,monitorFuture:false,episodeIds:[1002]},reuseActiveEpisode:true,nowMs:101};
  for(const r of [l.submit(one),l.submit(one),l.findSubmission(one)]){
   assert.equal(r.requestId,parent.requestId);
   assert.equal(r.manualChoiceRequired,true);
  }
 }finally{l.close()}
}));

test('pausing leaves explicit targets alone, resume only or catch up after restart',async()=>withPath(async dbPath=>{
 const one=openRequestLedger(dbPath);
 const {requestId}=one.submit({requesterId:7,requestKey:'pausable',intent,nowMs:1000});
 const detail={state:'details',anidbId:1234,kind:'series',complete:true,total:4,episodes:[1,2,3,4].map(i=>({id:1000+i,type:'Episode',airDate:'2026-01-0'+i}))};
 const control={requestId,requesterId:7,today:'2026-01-03',revision:0,action:'pause'};
 const observation={requestId,detail,releaseState:'airing',today:'2026-01-04'};
 assert.equal(one.setMonitoring({...control,requesterId:8}).state,'held');
 assert.equal(one.setMonitoring(control).state,'paused');
 one.close();
 const two=openRequestLedger(dbPath);
 try{
 assert.deepEqual(two.ownTargets(7,1234).map(t=>t.episodeId),[1001,1002]);
 assert.deepEqual(two.ownTargets(8,1234),[]);
 assert.equal(two.allManuallyPaused(1234),true);
 assert.equal(two.submit({requesterId:8,requestKey:'another-watch',intent,nowMs:1200}).reason,'watch_manually_paused');
 assert.deepEqual(two.advanceAiring(observation).addedEpisodeIds,[]);
 assert.deepEqual(two.getRequest(requestId).episodeIds,[1001,1002]);
 assert.equal(two.setMonitoring({...control,action:'resume'}).state,'held');
 assert.equal(two.setMonitoring({...control,action:'resume',revision:1}).state,'watching');
 assert.equal(two.allManuallyPaused(1234),false);
 assert.deepEqual(two.advanceAiring(observation).addedEpisodeIds,[1004]);
 assert.equal(two.setMonitoring({...control,action:'catch-up',revision:2}).state,'watching');
 assert.deepEqual(two.advanceAiring(observation).addedEpisodeIds,[1003]);
 }finally{two.close()}
}));

for(const mode of ['resume','catch-up']) test('completed watch closes after '+mode+' without losing explicit selections',async()=>withPath(async dbPath=>{
 let l=openRequestLedger(dbPath);
 const {requestId}=l.submit({requesterId:7,requestKey:'completion',intent,nowMs:1000});
 const detail={state:'details',anidbId:1234,kind:'series',complete:true,total:4,episodes:[1,2,3,4].map(i=>({id:1000+i,type:'Episode',airDate:'2026-01-0'+i}))};
 detail.episodeCount=4;
 const advance=()=>l.advanceAiring({requestId,detail,releaseState:'completed',today:'2026-01-04'});
 const control={requestId,requesterId:7,today:'2026-01-03'};
 try{
 for(const rev of [0,2]){
 assert.equal(l.setMonitoring({...control,action:'pause',revision:rev}).state,'paused');
 assert.equal(advance().watchClosed,false);
 assert.equal(l.setMonitoring({...control,action:mode,revision:rev+1}).state,'watching');
 }
 if(mode==='resume'){
 delete detail.episodes[2].airDate;
 assert.equal(advance().watchClosed,false);
 detail.episodes[2].airDate='2026-01-03';
 }
 l.close();l=openRequestLedger(dbPath);
 assert.equal(advance().watchClosed,true);
 assert.deepEqual(l.getRequest(requestId).episodeIds,mode==='resume'?[1001,1002,1004]:[1001,1002,1003,1004]);
 assert.equal(advance().reason,'watch_closed');
 assert.equal(l.listRequests({requesterId:7,view:'watching'}).items.length,0);
 assert.equal(l.listRequests({requesterId:7,view:'history'}).items[0].watchClosed,true);
 if(mode==='resume'){
 const skipped=l.submit({requesterId:7,requestKey:'skipped',intent:{...intent,monitorFuture:false,episodeIds:[1003]},nowMs:2000});
 assert.deepEqual(l.getRequest(skipped.requestId).episodeIds,[1003]);
 }
 }finally{l.close()}
}));
