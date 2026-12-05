import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { readRequestedReleaseDate } from '../src/requests/story-extras.mjs';
import { requestReleaseState } from '../src/requests/request-release-state.mjs';
import { exceedsLegacyBatchLimit } from '../src/acquisition/torrent-file-limits.mjs';

const asOf = '2026-11-23';
const admit = options => createHeldRequestSubmitter({ confirmKnownTitle: () => true,
  authorizeRequester: () => ({ active: true, adultAllowed: false }),
  now: () => NOW, today: () => asOf, ...options });

test('legacy subtitle admission preserves individual and aggregate handoff byte ceilings', () => {
  const mib = 1024 ** 2;
  assert.equal(exceedsLegacyBatchLimit([1], [{}], [{ size: 16 * mib + 1 }]), true);
  for (const count of [4, 5]) {
    assert.equal(exceedsLegacyBatchLimit([1], [{}], Array.from({ length: count }, () => ({ size:16 * mib }))),
      count === 5);
  }
});

for (const episodeNumber of [1, 2001]) {
  test('large roster saves, previews and starts one dated exact episode '+episodeNumber, async t => {
    const episodeId = episodeNumber + 1000;
    const worker = await fixture(t, { episodes: 2001, requested: [episodeNumber], completed: true, registered: true,
      items: [release('large-exact', '[G] Example - '+String(episodeNumber).padStart(2,'0')+' 1080p', [episodeNumber])],
      saveThrough: async ({ requests, detail }) => {
        const pages = [];
        const submit = admit({ ledger: requests, loadDetail: async ({ page }) => {
          pages.push(page);
          return { ...detail, page, complete: false, nextPage: 2, episodes: detail.episodes.slice(0,100) };
        }, readEpisode: async ({ episodeId }) => detail.episodes.find(row => row.id === episodeId) });
        const saved = await submit({ requesterId: 1, requestKey: 'large-exact-save',
          anidbId: 42, scope: 'episodes', episodeIds: [episodeId] });
        assert.ok(saved.requestId, JSON.stringify(saved));
        assert.deepEqual(pages, [1]);
        return saved;
      },
    });
    const control = worker.requests.getReleaseControl(worker.requestId);
    assert.equal(worker.requests.updateReleaseControl(worker.requestId, control.revision,
      { mode: 'manual', phase: 'selecting' }, NOW).state, 'updated');
    const results = await worker.selection.search(worker.requestId);
    assert.equal(results.state, 'candidates', JSON.stringify(results));
    const preview = await worker.selection.inspect(worker.requestId, results.items[0].token);
    assert.equal(preview.state, 'preflight', JSON.stringify(preview));
    assert.deepEqual(preview.episodeIds, [episodeId]);
    const revision = worker.requests.getReleaseControl(worker.requestId).revision;
    assert.equal((await worker.selection.choose(worker.requestId, results.items[0].token, revision)).state,'updated');
    const run = await worker.run();
    assert.equal(run.state, 'stopped_observed', JSON.stringify(run));
    assert.equal((await worker.runStart(run.attemptId)).state, 'start_unknown');
    assert.equal(worker.started.length, 1);
    assert.ok(worker.metadataPages.every(page => page === 1), JSON.stringify(worker.metadataPages));
  });
}

test('completed regular without a date does not prevent a corrected Special date', async () => {
  const regular = { id: 1, number: 1, type: 'Episode', title: 'Regular', airDate: null };
  const extra = { id: 2, number: 1, type: 'Special', title: 'Special', airDate: '2026-11-21' };
  const detail = { state: 'details', anidbId: 42, page: 1, nextPage: null, complete: true,
    kind: 'series', title: 'Example', restricted: false, total: 2, episodeCount: 1,
    airDate: '2026-01-01', endDate: '2026-02-01', episodes: [regular, extra] };
  const input = { anidbId: 42, episodeIds: [1, 2], today: asOf };
  assert.deepEqual(await readRequestedReleaseDate({ ...input, loadPage: async () => detail }),
    { restricted: false, eligibleAfterMs: null });
  assert.equal(await readRequestedReleaseDate({ ...input,
    loadPage: async () => ({...detail, episodeCount:2}) }), null);
});

test('future main film interest defers through the installment path while direct acquisition stays held', async () => {
  const episode = { id: 1, number: 1, type: 'Episode', title: 'Main film', airDate: '2026-11-24' };
  const detail = { state: 'details', anidbId: 42, page: 1, nextPage: null, complete: true,
    kind: 'movie', title: 'Example', restricted: false, total: 1, episodeCount: 1,
    airDate: '2026-11-24', endDate: null, episodes: [episode] };
  const submit = admit({ loadDetail: async () => detail, ledger: {
    findSubmission: () => null, submit: () => assert.fail('future film must not create an acquisition request'),
  } });
  const base = { requesterId: 1, requestKey: 'future-film', anidbId: 42 };
  assert.equal((await submit({ ...base, scope: 'installment' })).reason, 'release_state_unknown');
  assert.equal((await submit({ ...base, scope: 'episodes', episodeIds: [1] })).reason, 'selected_extra_not_released');
});

test('all collected regular evidence determines complete versus ongoing independently of the first page', () => {
  const rows = Array.from({length:120},(_,i) => ({id:i+1,number:i+1,type:'Episode',airDate:'2026-01-02'}));
  const title = {kind:'series',airDate:'2026-01-01',endDate:'2026-02-01',episodeCount:120,complete:true};
  assert.equal(requestReleaseState({...title,episodes:rows},asOf),'completed');
  assert.equal(requestReleaseState({...title,episodes:rows.slice(0,119)},asOf),'airing');
});
