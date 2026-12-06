import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcquisitionAccess, recheckSelectedAcquisitionAccess } from '../src/acquisition/acquisition-access.mjs';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { readRequestedReleaseDate } from '../src/requests/story-extras.mjs';
import { createDetailEpisodeControls } from '../src/web/public/detail-episodes.mjs';
import { descendants, element } from './helpers/controller-dom.mjs';

const detail = { state: 'details', anidbId: 42, title: 'Example', kind: 'series', restricted: false,
  complete: true, page: 1, total: 2, nextPage: null, airDate: '2025-11-01', endDate: '2025-11-01',
  episodeCount: 1, episodes: [{ id: 101, number: 1, type: 'Episode', title: 'First', airDate: '2025-11-01' },
    { id: 221, number: 21, type: 'Special', title: 'Special', airDate: '2026-12-22' }] };

test('direct Special interest persists its due day and avoids acquisition claims until then', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-direct-special-'));
  const dbPath = path.join(root, 'requests.sqlite');
  const requests = openRequestLedger(dbPath);
  const queue = openAcquisitionRequestQueue(dbPath);
  t.after(async () => { queue.close(); requests.close(); await rm(root, { recursive: true, force: true }); });
  const input = { requesterId: 7, anidbId: 42, scope: 'episodes', episodeIds: [221], requestKey: 'direct-special' };
  const submit = createHeldRequestSubmitter({ ledger: requests, confirmKnownTitle: async () => true,
    loadDetail: async () => detail, now: () => Date.parse('2026-12-01'), today: () => '2026-12-01',
    authorizeRequester: () => ({ active: true, adultAllowed: false }) });
  const saved = await submit(input);
  assert.equal(saved.eligibleAfterMs, Date.parse('2026-12-22'));
  assert.deepEqual(requests.getRequest(saved.requestId).episodeIds, [221]);
  assert.equal((await submit(input)).eligibleAfterMs, saved.eligibleAfterMs);
  assert.equal(queue.claimNext({ priorityRequestId: saved.requestId, nowMs: saved.eligibleAfterMs - 1 }).state, 'pass_complete');
  assert.equal(queue.claimNext({ priorityRequestId: saved.requestId, nowMs: saved.eligibleAfterMs }).requestId, saved.requestId);
});

test('durable sends also enforce a changed release date for a direct Special', async () => {
  let airDate = '2026-12-02';
  const request = { id: 1, status: 'held', requesterId: 7, anidbId: 42,
    kind: 'series', monitorFuture: false, episodeIds: [221] };
  const authorize = createAcquisitionAccess({ readRequest: () => request, readAttempt: () => ({ requestId: 1 }),
    readBonuses: () => [], readUser: () => ({ id: 7, adultAllowed: false }), today: () => '2026-12-03',
    loadDetail: async () => ({ ...detail, episodes: [detail.episodes[0], { ...detail.episodes[1], airDate }] }) });
  assert.equal((await authorize({ requestId: 1 })).state, 'authorized');
  airDate = '2026-12-24';
  assert.equal((await authorize({ requestId: 1 })).reason, 'selected_extra_not_released');
  const ledger = { getSelectedExtraTargets: () => [] };
  assert.equal((await recheckSelectedAcquisitionAccess(authorize, ledger, { requestId: 1 }))?.reason,
    'selected_extra_not_released');
});

test('a corrected Special date releases the persisted acquisition gate after restart', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-corrected-date-'));
  const dbPath = path.join(root, 'requests.sqlite');
  let requests = openRequestLedger(dbPath);
  let queue;
  t.after(async () => { queue?.close(); requests.close(); await rm(root, { recursive: true, force: true }); });
  let day = '2026-12-01';
  let airDate = '2026-12-22';
  const loadPage = async () => ({ ...detail, episodes: [detail.episodes[0], { ...detail.episodes[1], airDate }] });
  const submit = createHeldRequestSubmitter({ ledger: requests, confirmKnownTitle: async () => true,
    loadDetail: loadPage, now: () => Date.parse(day), today: () => day,
    authorizeRequester: () => ({ active: true, adultAllowed: false }) });
  const saved = await submit({ requesterId: 7, anidbId: 42, scope: 'episodes', episodeIds: [221], requestKey: 'advanced' });
  const recheck = async () => {
    const candidate = requests.claimReleaseDateRecheck(Date.parse(day));
    assert.equal(candidate.requestId, saved.requestId);
    return requests.saveReleaseDateRecheck(candidate, await readRequestedReleaseDate({ ...candidate, loadPage, today: day }));
  };
  day = '2026-12-07'; airDate = null;
  assert.equal(await recheck(), false, 'lost date cannot clear a confirmed future release');
  assert.equal(requests.getRequest(saved.requestId).eligibleAfterMs, Date.parse('2026-12-22'));
  assert.equal(requests.claimReleaseDateRecheck(Date.parse(day) + 1000), null);
  day = '2026-12-08'; airDate = '2026-12-08';
  assert.equal(await recheck(), true);
  requests.close();
  requests = openRequestLedger(dbPath);
  queue = openAcquisitionRequestQueue(dbPath);
  assert.equal(requests.getRequest(saved.requestId).eligibleAfterMs, undefined);
  assert.equal(queue.claimNext({ priorityRequestId: saved.requestId, nowMs: Date.parse(day) }).requestId, saved.requestId);
});

test('a local date rollover does not advance an unchanged persisted not-before time', async () => {
  const input = { anidbId: 42, episodeIds: [221], loadPage: async () => detail,
    today: '2026-12-22', nowMs: Date.parse('2026-12-21T13:01:00Z') };
  assert.deepEqual(await readRequestedReleaseDate(input),
    { restricted: false, eligibleAfterMs: Date.parse('2026-12-22') });
});

test('a future complete film edition cannot start from a direct exact-entry request', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-direct-film-edition-'));
  const requests = openRequestLedger(path.join(root, 'requests.sqlite'));
  t.after(async () => { requests.close(); await rm(root, { recursive: true, force: true }); });
  const film = { ...detail, kind: 'movie', endDate: null, episodes: [detail.episodes[0],
    { id: 221, number: 2, type: 'Episode', title: 'Extended edition', airDate: '2026-12-22' }] };
  let day = '2026-12-03';
  const loadDetail = async () => film;
  const input = { requesterId: 7, anidbId: 42, scope: 'episodes', episodeIds: [221], requestKey: 'direct-film' };
  const submit = createHeldRequestSubmitter({ ledger: requests, confirmKnownTitle: async () => true,
    loadDetail, now: () => Date.parse(day), today: () => day,
    authorizeRequester: () => ({ active: true, adultAllowed: false }) });
  assert.deepEqual(await submit(input), { state: 'held', reason: 'selected_extra_not_released' });
  day = '2026-12-22';
  const saved = await submit(input);
  assert.ok(saved.requestId);
  film.episodes[1].airDate = '2026-12-24';
  const authorize = createAcquisitionAccess({ readRequest: id => requests.getRequest(id), readAttempt: () => null,
    readBonuses: () => [], readUser: () => ({ id: 7, adultAllowed: false }), today: () => day, loadDetail });
  assert.equal((await authorize({ requestId: saved.requestId })).reason, 'selected_extra_not_released');
});

test('each exact film edition uses its own release date independently of other editions', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-direct-film-dates-'));
  const requests = openRequestLedger(path.join(root, 'requests.sqlite'));
  t.after(async () => { requests.close(); await rm(root, { recursive: true, force: true }); });
  const film = { ...detail, kind: 'movie', total: 3, episodes: [detail.episodes[0],
    { id: 221, number: 2, type: 'Episode', title: 'Restored edition', airDate: '2027-02' },
    { id: 222, number: 3, type: 'Episode', title: 'Part 2 of 2', airDate: '2027-04-01' }] };
  const submit = createHeldRequestSubmitter({ ledger: requests, confirmKnownTitle: async () => true,
    loadDetail: async () => film, now: () => Date.parse('2026-12-03'), today: () => '2026-12-03',
    authorizeRequester: () => ({ active: true, adultAllowed: false }) });
  const choose = episodeId => submit({ requesterId: 7, anidbId: 42, scope: 'episodes',
    episodeIds: [episodeId], requestKey: `film-${episodeId}` });
  assert.ok((await choose(101)).requestId);
  assert.deepEqual(await choose(221), { state: 'held', reason: 'selected_extra_not_released' });
  assert.deepEqual(await choose(222), { state: 'held', reason: 'selected_extra_not_released' });
});

test('the send boundary rechecks even an ordinary episode if its date has moved', async () => {
  const request = { id: 1, status: 'held', requesterId: 7, anidbId: 42,
    kind: 'series', monitorFuture: true, episodeIds: [101] };
  const authorize = createAcquisitionAccess({ readRequest: () => request, readAttempt: () => ({ requestId: 1, episodeIds: [101] }),
    readBonuses: () => [], readUser: () => ({ id: 7, adultAllowed: false }), today: () => '2026-12-03',
    loadDetail: async () => ({ ...detail, episodes: [{ ...detail.episodes[0], airDate: '2026-12-24' }, detail.episodes[1]] }) });
  assert.deepEqual(await recheckSelectedAcquisitionAccess(authorize, { getSelectedExtraTargets: () => [] },
    { requestId: 1, attemptId: 1 }), { state: 'held', reason: 'episode_not_aired' });
});

test('narrow sends resolve the selected id without walking all of a 2001-entry series', async () => {
  const request = { id: 1, status: 'held', requesterId: 7, anidbId: 42,
    kind: 'series', monitorFuture: false, episodeIds: [101, 2201] };
  const pageReads = [], episodeReads = [];
  const authorize = createAcquisitionAccess({ readRequest: () => request,
    readAttempt: attemptId => ({ requestId: 1, episodeIds: [attemptId === 1 ? 101 : 2201] }),
    readBonuses: () => [], readUser: () => ({ id: 7, adultAllowed: false }), today: () => '2026-12-03',
    loadDetail: async ({ page }) => {
      pageReads.push(page);
      return { ...detail, total: 2001, page, complete: false, nextPage: page + 1, episodes: [detail.episodes[0]] };
    },
    readEpisode: async input => {
      episodeReads.push(input);
      return { ...detail.episodes[0], id: input.episodeId };
    },
  });
  assert.equal((await authorize({ attemptId: 1 })).state, 'authorized');
  assert.equal((await authorize({ attemptId: 2 })).state, 'authorized');
  assert.deepEqual(pageReads, [1, 1]);
  assert.deepEqual(episodeReads, [{ anidbId: 42, episodeId: 2201 }]);
});

test('an upcoming Special row shows its date and allows saving interest', async () => {
  const panel = element(), sent = [], messages = [];
  createDetailEpisodeControls({ data: { ...detail, scheduleAsOf: '2026-12-03' }, element, panel,
    api: async (url, init) => {
      sent.push([url, JSON.parse(init.body)]);
      return { requestId: 1, eligibleAfterMs: Date.parse('2026-12-22') };
    }, isCurrentDetail: () => true, state: { user: { id: 7, role: 'admin' } }, item: { anidbId: 42 },
    notReleased: false, pager: { episodes: [detail.episodes[1]], nextPage: null },
    requestKeys: { pending: () => 'test', saved() {} }, currentAcquisitionNotice: () => '',
    message: text => messages.push(text), loadRequests() {} });
  const row = panel.querySelector('.episode-entry[data-episode-id="221"]');
  assert.match(row.textContent, /Upcoming.*2026-12-22/);
  const button = row.querySelectorAll('button')[1];
  assert.equal(button.disabled, false);
  await button.click();
  assert.deepEqual(sent, [['/api/requests', { anidbId: 42, episodeIds: [221], scope: 'episodes', requestKey: 'test' }]]);
  assert.match(messages[0], /2026-12-22/);
});

test('only a finished installment can request an undated ordinary episode', () => {
  for (const releaseState of ['airing', 'completed']) {
    const panel = element();
    createDetailEpisodeControls({ data: { ...detail, releaseState, scheduleAsOf: '2026-12-03' },
      element, panel, item: { anidbId: 42 }, state: { user: { id: 7, role: 'member' } },
      pager: { nextPage: null, episodes: [{ ...detail.episodes[0], airDate: null }] },
      isCurrentDetail: () => true });
    const request = descendants(panel).find(node => node.tag === 'button' && node.textContent === 'Request episode');
    assert.equal(request.disabled, releaseState === 'airing');
  }
});

test('selected extra authorization receives the exact subset at reservation and start', async () => {
  const request = { id: 1, status: 'held', requesterId: 7, anidbId: 42,
    kind: 'series', monitorFuture: false, episodeIds: [101, 221] };
  const authorize = createAcquisitionAccess({ readRequest: () => request,
    readAttempt: () => ({ requestId: 1, episodeIds: [101] }), readBonuses: () => [],
    readUser: () => ({ id: 7, adultAllowed: false }), loadDetail: async () => detail,
    checkSelectedExtras: ({ episodeIds }) => episodeIds?.includes(221) || !episodeIds
      ? { state: 'held', reason: 'selected_extra_not_released' } : null,
  });
  assert.equal((await authorize({ requestId: 1, episodeIds: [101] })).state, 'authorized');
  assert.equal((await authorize({ attemptId: 2 })).state, 'authorized');
  assert.equal((await authorize({ requestId: 1 })).reason, 'selected_extra_not_released');
});
