import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import * as requestProgress from '../src/web/public/request-progress-text.mjs';

const loadDetail = async () => ({ state: 'details', kind: 'series', anidbId: 42,
  title: 'Example', total: 1, page: 1, complete: true, nextPage: null,
  episodes: [{ id: 101, number: 1, title: 'Episode 1', type: 'Episode', airDate: '1970-01-01' }] });

test('a caught-up Manual watch can enable Auto before the next release without searching', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'manual-future-watch-'));
  const requests = openRequestLedger(path.join(root, 'requests.sqlite'));
  t.after(async () => { requests.close(); await rm(root, { recursive: true, force: true }); });
  const { requestId } = requests.submit({ requesterId: 7, requestKey: 'watch', nowMs: 5000,
    releaseMode: 'manual', intent: { state: 'ready', kind: 'series', anidbId: 42,
      episodeIds: [101], monitorFuture: true } });
  const chosen = requests.updateReleaseControl(requestId, 1, { mode: 'manual', phase: 'chosen',
    selection: { candidate: { guid: 'existing', indexerId: 1 }, preview: {
      torrentHash: 'a'.repeat(40), episodeIds: [101],
      files: [{ name: 'Example - 01.mkv', size: 100, episodeIds: [101] }] } } }, 6000);
  assert.equal(chosen.state, 'updated');
  assert.equal(requests.consumeReleaseChoice(requestId, chosen.control.revision), true);
  const revision = requests.getReleaseControl(requestId).revision;
  const item = { ...requests.getRequest(requestId), releaseSelection: { mode: 'manual', phase: 'consumed' },
    progress: { state: 'saved', targetCount: 1, publicAvailability: 'verified_recently', publicVerifiedTargets: 1 } };
  assert.equal(requestProgress.requestCanAutoPickFutureEpisodes?.(item), true);
  const waiting = { ...item, progress: { ...item.progress, publicVerifiedTargets: 0 } };
  assert.equal(requestProgress.requestCanAutoPickFutureEpisodes?.(waiting), false);
  assert.equal(requestProgress.requestCanAutoPickFutureEpisodes?.({ ...item, watchClosed: true }), false);
  let availableEpisodeIds = [];
  const selection = createReleaseSelection({ requests, loadDetail,
    discoverCandidates: () => assert.fail('enabling Auto on a caught-up watch must not search'),
    readPublicCoverage: async () => ({ targetCount: 1, verifiedTargets: availableEpisodeIds.length,
      availableEpisodeIds }), now: () => 7000 });
  assert.equal((await selection.autoPickFuture(requestId, revision)).reason, 'current_episodes_pending');
  availableEpisodeIds = [101];
  assert.equal((await selection.autoPickFuture(requestId, revision, async () =>
    ({ state: 'held', reason: 'account_access_changed' }))).reason, 'account_access_changed');
  assert.equal(requests.getReleaseControl(requestId).mode, 'manual');
  const switched = await selection.autoPickFuture(requestId, revision);
  assert.deepEqual(switched.control, { mode: 'auto', phase: 'consumed', revision: revision + 1,
    futureOnlyOptedInOn: '1970-01-01', futureOnlyExcludedEpisodeIds: [101] });
  assert.deepEqual(requests.getRequest(requestId).episodeIds, [101]);
  assert.equal((await selection.autoPickFuture(requestId, revision)).reason, 'stale_release_selection');
});

test('an unchosen Manual watch can switch after its current episode becomes available in Plex', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'manual-caught-up-before-choice-'));
  const requests = openRequestLedger(path.join(root, 'requests.sqlite'));
  t.after(async () => { requests.close(); await rm(root, { recursive: true, force: true }); });
  const { requestId } = requests.submit({ requesterId: 7, requestKey: 'watch', nowMs: 5000,
    releaseMode: 'manual', intent: { state: 'ready', kind: 'series', anidbId: 42,
      episodeIds: [101], monitorFuture: true } });
  const selection = createReleaseSelection({ requests, loadDetail, now: () => 7000,
    readPublicCoverage: async () => ({ targetCount: 1, verifiedTargets: 1, availableEpisodeIds: [101] }) });
  const result = await selection.autoPickFuture(requestId, 1);
  assert.deepEqual(result.control, { mode: 'auto', phase: 'consumed', revision: 2,
    futureOnlyOptedInOn: '1970-01-01', futureOnlyExcludedEpisodeIds: [101] });
});
