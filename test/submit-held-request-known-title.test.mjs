import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';

const authorized = () => ({ active: true, adultAllowed: true });

test('zero-target Manual rejects while Auto review saves an automatic future watch', async () => {
  let saved = 0;
  const submit = createHeldRequestSubmitter({ authorizeRequester: authorized,
    confirmKnownTitle: async () => true,
    loadDetail: async () => ({ state: 'details', anidbId: 42, title: 'Airing series',
      kind: 'series', restricted: false, complete: true, page: 1, total: 1,
      nextPage: null, airDate: '2026-11-01', endDate: null, episodeCount: 12,
      episodes: [{ id: 99, number: 1, type: 'Episode', title: 'First', airDate: '2026-11-01' }] }),
    recentlyAvailable: () => true,
    ledger: { findSubmission: () => null, submit: () => { saved++; return { state: 'held', requestId: 1 }; } },
    now: () => 1, today: () => '2026-11-03',
  });
  for (const releaseMode of ['manual']) assert.deepEqual(await submit({
    requesterId: 1, anidbId: 42, scope: 'installment', requestKey: releaseMode, releaseMode,
  }), { state: 'held', reason: 'release_selection_requires_targets' });
  assert.equal(saved, 0);
  assert.equal((await submit({ requesterId: 1, anidbId: 42, scope: 'installment', requestKey: 'review', releaseMode: 'auto_review' })).requestId, 1);
  assert.equal(saved, 1);
  assert.equal((await submit({ requesterId: 1, anidbId: 42, scope: 'installment', requestKey: 'auto' })).requestId, 1);
});

test('held submission requires an explicit account policy', () => {
  assert.throws(() => createHeldRequestSubmitter({
    confirmKnownTitle: async () => true,
    loadDetail: async () => ({ state: 'detail_pending' }),
    ledger: { findSubmission: () => null, submit: () => null },
    now: () => 1, today: () => '2026-11-09',
  }), /Invalid held-request configuration/);
});

test('request submission checks validated catalogue after observed search expires', async () => {
  const checked = [];
  const submit = createHeldRequestSubmitter({
    authorizeRequester: authorized,
    titleRegistry: { isKnownTitle: () => false },
    confirmKnownTitle: async ({ anidbId }) => {
      checked.push(anidbId);
      return anidbId === 42;
    },
    loadDetail: async ({ anidbId }) => ({ state: 'detail_pending', anidbId }),
    ledger: { findSubmission: () => null, submit: () => {
      throw new Error('Pending detail must not submit');
    } },
    now: () => 1, today: () => '2026-11-03',
  });
  const command = { requesterId: 1, scope: 'installment', requestKey: 'valid' };
  assert.deepEqual(await submit({ ...command, anidbId: 42 }),
    { state: 'held', reason: 'detail_pending' });
  assert.deepEqual(await submit({ ...command, anidbId: 99 }),
    { state: 'held', reason: 'unknown_title' });
  assert.deepEqual(checked, [42, 99]);
});

test('a recently verified whole installment is held before a duplicate request is saved', async () => {
  let saved = 0;
  const detail = { state: 'details', anidbId: 42, title: 'Known film',
    kind: 'movie', restricted: false, complete: true, page: 1, total: 1,
    nextPage: null, airDate: '2020-01-01', endDate: '2020-01-01',
    episodeCount: 1, episodes: [{ id: 99, number: 1, type: 'Episode',
      title: 'Film', airDate: '2020-01-01' }] };
  const submit = createHeldRequestSubmitter({
    authorizeRequester: authorized,
    confirmKnownTitle: async () => true,
    loadDetail: async () => detail,
    recentlyAvailable: ({ episodeId }) => episodeId === 99,
    ledger: { findSubmission: () => null, submit: () => { saved++; } },
    now: () => 1, today: () => '2026-11-08',
  });
  assert.deepEqual(await submit({ requesterId: 1, anidbId: 42,
    scope: 'installment', requestKey: 'available' }),
  { state: 'held', reason: 'already_available' });
  assert.equal(saved, 0);
});

test('adult access restriction does not block an ordinary pending title', async () => {
  let saved = 0;
  const detail = { state: 'details', anidbId: 42, title: 'Ordinary film',
    kind: 'movie', restricted: false, complete: true, page: 1, total: 1,
    nextPage: null, airDate: '2020-01-01', endDate: '2020-01-01',
    episodeCount: 1, episodes: [{ id: 99, number: 1, type: 'Episode',
      title: 'Film', airDate: '2020-01-01' }] };
  const submit = createHeldRequestSubmitter({
    confirmKnownTitle: async () => true,
    loadDetail: async () => detail,
    authorizeRequester: () => ({ active: true, adultAllowed: false }),
    ledger: { findSubmission: () => null, submit: () => {
      saved++;
      return { state: 'held', requestId: saved };
    } },
    now: () => 1, today: () => '2026-11-09',
  });
  const command = { requesterId: 1, anidbId: 42,
    scope: 'installment', requestKey: 'ordinary' };
  assert.deepEqual(await submit(command), { state: 'held', requestId: 1 });
  detail.restricted = true;
  assert.deepEqual(await submit({ ...command, requestKey: 'restricted' }),
    { state: 'held', reason: 'adult_access_disabled' });
  assert.equal(saved, 1);
});

test('a fully aired and available series without an end date is not watched again', async () => {
  let saved = 0;
  const detail = { state: 'details', anidbId: 44, title: 'Completed installment',
    kind: 'series', restricted: false, complete: true, page: 1, total: 2,
    nextPage: null, airDate: '2026-10-01', endDate: null,
    episodeCount: 2, episodes: [1, 2].map((number) => ({
      id: 300 + number, number, type: 'Episode', title: `Episode ${number}`,
      airDate: `2026-10-0${number}` })) };
  const submit = createHeldRequestSubmitter({
    authorizeRequester: authorized,
    confirmKnownTitle: async () => true, loadDetail: async () => detail,
    recentlyAvailable: async () => true,
    ledger: { findSubmission: () => null, submit: () => { saved++; } },
    now: () => 1, today: () => '2026-11-08',
  });
  assert.deepEqual(await submit({ requesterId: 1, anidbId: 44,
    scope: 'installment', requestKey: 'already-here' }),
  { state: 'held', reason: 'already_available' });
  assert.equal(saved, 0);
});

test('a partial installment request saves only episodes without recent playable proof', async () => {
  const detail = { state: 'details', anidbId: 42, title: 'Three episode show',
    kind: 'series', restricted: false, complete: true, page: 1, total: 3,
    nextPage: null, airDate: '2020-01-01', endDate: '2020-01-15',
    episodeCount: 3, episodes: [1, 2, 3].map((number) => ({
      id: 100 + number, number, type: 'Episode', title: `Part ${number}`,
      airDate: `2020-01-${String(number).padStart(2, '0')}` })) };
  let saved;
  const submit = createHeldRequestSubmitter({
    authorizeRequester: authorized,
    confirmKnownTitle: async () => true,
    loadDetail: async () => detail,
    recentlyAvailable: ({ episodeId }) => episodeId !== 103,
    ledger: { findSubmission: () => null, submit: (input) => {
      saved = input;
      return { state: 'saved' };
    } },
    now: () => 1, today: () => '2026-11-08',
  });
  assert.deepEqual(await submit({ requesterId: 1, anidbId: 42,
    scope: 'installment', requestKey: 'missing-one' }), { state: 'saved' });
  assert.deepEqual(saved.intent.episodeIds, [103]);
  assert.equal(saved.intent.monitorFuture, false);
});

test('an Airing request can watch future episodes without reacquiring verified current ones', async () => {
  const detail = { state: 'details', anidbId: 43, title: 'Airing show',
    kind: 'series', restricted: false, complete: true, page: 1, total: 1,
    nextPage: null, airDate: '2026-11-01', endDate: null,
    episodeCount: 12, episodes: [{ id: 201, number: 1, type: 'Episode',
      title: 'First', airDate: '2026-11-01' }] };
  let saved;
  const submit = createHeldRequestSubmitter({
    authorizeRequester: authorized,
    confirmKnownTitle: async () => true,
    loadDetail: async () => detail,
    recentlyAvailable: async () => true,
    ledger: { findSubmission: () => null, submit: (input) => {
      saved = input;
      return { state: 'saved' };
    } },
    now: () => 1, today: () => '2026-11-08',
  });
  assert.deepEqual(await submit({ requesterId: 1, anidbId: 43,
    scope: 'installment', requestKey: 'watch-future' }), { state: 'saved' });
  assert.deepEqual(saved.intent.episodeIds, []);
  assert.equal(saved.intent.monitorFuture, true);
});

test('submitter distinguishes a paused other-owner watch before reporting monitoring',async()=>{
 const submit=createHeldRequestSubmitter({authorizeRequester:authorized,confirmKnownTitle:async()=>true,
  loadDetail:async()=>{throw Error('no catalogue read needed')},now:()=>1000,today:()=> '2026-11-28',
  ledger:{findSubmission:()=>null,findOtherActiveWatch:()=>true,findOtherPausedWatch:()=>true,submit:()=>{throw Error('no competing watch')}}});
 assert.equal((await submit({requesterId:8,anidbId:42,scope:'installment',requestKey:'member'})).reason,'watch_paused_elsewhere');
});

test('same-account exact Specials reuse the active request and keep its due time and key history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-exact-special-'));
  const file = join(root, 'state.sqlite');
  let ledger = openRequestLedger(file);
  t.after(async () => { ledger.close(); await rm(root, { recursive: true, force: true }); });
  let now = 5_000;
  const input = { requesterId: 7, intent: { state: 'ready', kind: 'series',
    anidbId: 42, monitorFuture: false, episodeIds: [221] }, restricted: false,
    reuseActiveEpisode: true };
  const save = (requestKey, eligibleAfterMs, requesterId = 7) =>
    ledger.submit({ ...input, requestKey, eligibleAfterMs, requesterId, nowMs: now++ });
  const first = save('first', 30_000);
  ledger.close();
  ledger = openRequestLedger(file);
  const duplicate = save('second-device', 70_000);
  assert.equal(duplicate.requestId, first.requestId);
  assert.equal(duplicate.eligibleAfterMs, 30_000);
  assert.equal(duplicate.created, false);
  const other = save('first', 30_000, 8);
  assert.notEqual(other.requestId, first.requestId);
  assert.equal(ledger.cancelRequest({ requestId: first.requestId, requesterId: 7, nowMs: now++ }).state, 'cancelled');
  assert.equal(save('second-device', 30_000).reason, 'request_cancelled');
  assert.notEqual(save('deliberate-new', 30_000).requestId, first.requestId);
  assert.equal(ledger.countRequests(), 3);
});
