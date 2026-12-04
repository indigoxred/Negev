import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcquisitionAccess, recheckSelectedAcquisitionAccess } from '../src/acquisition/acquisition-access.mjs';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { createDetailEpisodeControls } from '../src/web/public/detail-episodes.mjs';
import { element } from './helpers/controller-dom.mjs';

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
