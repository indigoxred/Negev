import assert from 'node:assert/strict';
import test from 'node:test';
import { trustedReleaseQueries, trustedTargetedQueries } from '../src/acquisition/trusted-release-queries.mjs';
import { planSingleLetterEpisode, singleLetterEpisodeNumber } from '../src/acquisition/single-letter-release.mjs';
import { MAX_VIDEO_BYTES } from '../src/acquisition/plan-torrent-targets.mjs';
import { fixture, release } from './helpers/season-workflow.mjs';

test('a single-letter canonical series supplies only a trusted numbered query when no longer name is known', () => {
  assert.deepEqual(trustedReleaseQueries('K'), []);
  assert.deepEqual(trustedTargetedQueries('K', [], 1), ['K 01']);
  assert.deepEqual(trustedTargetedQueries('K', ['K Project'], 1), ['K Project 01']);
  assert.deepEqual(trustedTargetedQueries('K', [], undefined), []);
});

test('the one-letter planner enforces the ordinary per-video size boundary', () => {
  const target = { title: 'K', episode: { id: 1001, number: 11 } };
  const plan = (size) => planSingleLetterEpisode(target, [{ name: 'K - 11.mkv', size }]);
  assert.equal(plan(MAX_VIDEO_BYTES).state, 'planned_targets');
  assert.equal(plan(MAX_VIDEO_BYTES + 1).state, 'held');
});

test('a one-letter listing accepts its video extension while preserving title and suffix checks', () => {
  assert.equal(singleLetterEpisodeNumber('K - 11.mkv', 'K'), 11);
  assert.equal(singleLetterEpisodeNumber('K - 11 (1080p).MKV', 'K'), 11);
  assert.equal(singleLetterEpisodeNumber('K - 11 another work.mkv', 'K'), null);
  assert.equal(singleLetterEpisodeNumber('K - 11.mkv.exe', 'K'), null);
  assert.equal(singleLetterEpisodeNumber('J - 11.mkv', 'K'), null);
});

function releaseFor(guid, title, names) {
  return { ...release(guid, title), names };
}

test('a single-letter series can add and start a verified standalone regular episode', async t => {
  const worker = await fixture(t, { title: 'K', registered: true,
    items: [releaseFor('episode-one', '[Group] K - 01 (1080p)', ['[Group] K - 01 (1080p).mkv'])] });
  const stopped = await worker.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
  assert.deepEqual(worker.added, ['episode-one']);
  worker.reopen();
  assert.equal((await worker.runStart(stopped.attemptId)).state, 'start_unknown');
  assert.deepEqual(worker.started, ['episode-one']);
});

for (const [reason, title, filenames, prediction] of [
  ['a different release title', '[K] Another - 01 (1080p)', ['K - 01.mkv'], true],
  ['a different filename title', '[Group] K - 01 (1080p)', ['Another - 01.mkv'], true],
  ['an unrelated containing folder', '[Group] K - 01 (1080p)', ['Another/K - 01.mkv', 'Another/K - 01.eng.ass'], true],
  ['an episode range', '[Group] K - 01-02 (1080p)', ['K - 01-02.mkv'], true],
  ['a second video', '[Group] K - 01 (1080p)', ['K - 01.mkv', 'K - 02.mkv'], true],
  ['an unverified prediction', '[Group] K - 01 (1080p)', ['K - 01.mkv'], false],
]) test(`a single-letter series never reserves from ${reason}`, async t => {
  const worker = await fixture(t, { title: 'K', registered: true, prediction,
    items: [releaseFor('episode', title, filenames)] });
  const result = await worker.run();
  assert.equal(result.state, 'held');
  assert.equal(worker.acquisitions.getAttempt(1), null);
  assert.deepEqual(worker.added, []);
});

test('a single-letter episode needs a fresh exact prediction at Add', async t => {
  let exact = true;
  const worker = await fixture(t, { title: 'K', registered: true, prediction: () => exact,
    items: [releaseFor('episode-one', '[Group] K - 01 (1080p)', ['K - 01.mkv'])],
    readVersion: () => { exact = false; return new Response('v5.3.0'); } });
  const result = await worker.run();
  assert.equal(result.state, 'held');
  assert.equal(worker.acquisitions.getAttempt(1)?.status, 'reserved');
  assert.deepEqual(worker.added, []);
});

test('a single-letter episode needs a fresh exact prediction at Start', async t => {
  let exact = true;
  const worker = await fixture(t, { title: 'K', registered: true, prediction: () => exact,
    items: [releaseFor('episode-one', '[Group] K - 01 (1080p)', ['K - 01.mkv'])] });
  const stopped = await worker.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
  exact = false;
  worker.reopen();
  assert.equal((await worker.runStart(stopped.attemptId)).state, 'held');
  assert.deepEqual(worker.started, []);
});

test('Manual Pick shows a completed single-letter episode and retains its numbered retrieval query', async t => {
  const worker = await fixture(t, { title: 'K', completed: true, registered: true,
    items: [releaseFor('episode-one', '[Group] K - 01 (1080p)', ['K - 01.mkv'])] });
  const found = await worker.selection.search(worker.requestId);
  assert.equal(found.items?.length, 1, JSON.stringify(found));
  const control = worker.requests.getReleaseControl(worker.requestId);
  const choice = await worker.selection.choose(worker.requestId, found.items[0].token, control.revision);
  assert.equal(choice.state, 'updated', JSON.stringify(choice));
  assert.equal(choice.control.selection.preview.searchQuery, 'K 01');
  assert.equal((await worker.run()).state, 'stopped_observed');
});

test('a valid longer same-ID name prevents fallback to a one-letter title', async t => {
  const worker = await fixture(t, { title: 'K', aliases: ['K Project'], registered: true,
    items: [releaseFor('short', '[Group] K - 01 (1080p)', ['K - 01.mkv']),
      releaseFor('longer', '[Group] K Project - 01 (1080p)', ['K Project - 01.mkv'])] });
  const stopped = await worker.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
  assert.deepEqual(worker.added, ['longer']);
  assert.equal((await worker.runStart(stopped.attemptId)).state, 'start_unknown');
});

test('a one-letter title hit whose filename prediction maps to a different episode stays unreserved', async t => {
  const worker = await fixture(t, { title: 'K', registered: true,
    prediction: filename => ({ status: 200, release: { ProviderName: 'Offline Importer', IsCorrupted: false,
      OriginalFilename: filename, ID: 'offline://42-1002', CrossReferences: [{
        AnidbAnimeID: 42, AnidbEpisodeID: 1002, PercentageStart: 0, PercentageEnd: 100,
      }] } }),
    items: [releaseFor('episode-one', '[Group] K - 01 (1080p)', ['K - 01.mkv'])] });
  assert.equal((await worker.run()).state, 'held');
  assert.equal(worker.acquisitions.getAttempt(1), null);
  assert.deepEqual(worker.added, []);
});
