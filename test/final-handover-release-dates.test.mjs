import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAcquisitionAccess } from '../src/acquisition/acquisition-access.mjs';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import { createStartWorker, openStartQueue } from '../src/acquisition/start-queue.mjs';
import { createFastDetailReader } from '../src/catalogue/fast-detail-reader.mjs';
import { createMetadataLimiter } from '../src/web/metadata-limiter.mjs';
import { checkDirectStoryRelease } from '../src/requests/story-extras.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';

const date = '2026-12-10';
const today = () => date;
const request = { id: 1, requesterId: 7, status: 'held', anidbId: 42,
  kind: 'series', episodeIds: [101], monitorFuture: false };
const title = { state: 'details', anidbId: 42, title: 'Example', kind: 'series',
  restricted: false, airDate: '2026-11-01', endDate: '2026-11-30', episodeCount: 1 };
const one = { id: 101, number: 1, type: 'Episode', title: 'Episode 1', airDate: '2026-11-21' };
const page = (episode = one) => ({ ...title, page: 1, total: 1, complete: true,
  nextPage: null, episodes: [episode] });

function createReaders(loadDetail, readEpisode) {
  const authorize = createAcquisitionAccess({ readRequest: () => request,
    readAttempt: () => ({ requestId: request.id, episodeIds: request.episodeIds }),
    readUser: () => ({ id: request.requesterId, adultAllowed: false }),
    readBonuses: () => [], loadDetail, readEpisode, today });
  const submit = createHeldRequestSubmitter({ confirmKnownTitle: () => true,
    loadDetail, readEpisode, ledger: { findSubmission: () => null, submit: ({ intent }) => intent },
    authorizeRequester: () => ({ active: true, adultAllowed: false }),
    now: () => Date.parse(date), today });
  return {
    authorize: () => authorize({ attemptId: 1 }),
    save: () => submit({ requesterId: request.requesterId, anidbId: request.anidbId,
      scope: 'episodes', episodeIds: request.episodeIds, requestKey: 'exact' }),
    preview: prepare => previewRequestCandidate({ requestId: request.id,
      readRequest: () => request, loadDetail, readEpisode, today, prepare,
      candidate: { guid: 'example', title: 'Example - 01', indexerId: 1, size: 1000 } }),
  };
}

test('a Shoko outage cannot use an older archive date for a fresh send, including after restart', async () => {
  let shokoResult = page({ ...one, airDate: '2026-12-24' }), archiveReads = 0;
  const readers = () => createReaders(createFastDetailReader({ prefer: 'shoko',
    fallbackOnExplicitMissing: true,
    shoko: async () => shokoResult,
    archive: async () => { archiveReads++; return page(); } }));
  assert.notEqual((await readers().authorize()).state, 'authorized');
  shokoResult = { state: 'unavailable' };
  assert.notEqual((await readers().authorize()).state, 'authorized');
  assert.equal(archiveReads, 0);
  shokoResult = page();
  assert.equal((await readers().authorize()).state, 'authorized');
  shokoResult = { state: 'detail_pending', anidbId: 42, titleMissing: true };
  assert.equal((await readers().authorize()).state, 'authorized');
  assert.equal(archiveReads, 1);
});

test('a busy Shoko date lookup leaves Manual inspection retryable without consulting the archive', async () => {
  const metadata = createMetadataLimiter();
  let reads = 0, archiveReads = 0, descriptorReads = 0;
  const loadDetail = createFastDetailReader({ prefer: 'shoko', fallbackOnExplicitMissing: true,
    shoko: () => metadata.run(async () => { reads++; return page(); }),
    archive: async () => { archiveReads++; return page(); } });
  const { preview, authorize } = createReaders(loadDetail);
  const blocker = Promise.withResolvers();
  const occupied = metadata.run(() => blocker.promise);
  const prepare = () => {
    descriptorReads++;
    return { state: 'prepared_stopped', expected: { hash: 'a'.repeat(40) },
      version: 'v1', totalBytes: 1000,
      files: [{ name: 'Example - 01.mkv', size: 1000 }] };
  };
  try {
    assert.equal((await preview(prepare)).reason, 'metadata_reader_busy');
    assert.equal((await authorize()).reason, 'metadata_reader_busy');
    assert.equal(reads, 0);
    assert.equal(descriptorReads, 0);
  } finally { blocker.resolve(); await occupied; }
  const retried = await preview(prepare);
  assert.equal(retried.state, 'preflight', JSON.stringify(retried));
  assert.equal(descriptorReads, 1);
  assert.equal(archiveReads, 0);
  assert.equal((await loadDetail({ anidbId: 42 })).state, 'details');
});

for (const source of ['exact episode', 'later roster page']) {
  test(`busy authoritative ${source} remains a retryable release-date check`, async () => {
    const first = { ...page({ ...one, id: 999, type: 'Trailer' }), total: 2, complete: false, nextPage: 2 };
    const readEpisode = source === 'exact episode' ? async () => ({ state: 'busy' }) : undefined;
    const result = await checkDirectStoryRelease({ detail: first, episodeIds: [101],
      readEpisode, loadPage: async () => ({ state: 'busy' }), today: date });
    assert.deepEqual(result, { state: 'held', reason: 'metadata_reader_busy' });
  });
}

for (const total of [2000, 2001]) {
  for (const late of [false, true]) {
    test(`save, preflight and sends reject impossible dates at ${total} rows, ${late ? 'later' : 'first'} page`, async () => {
      let episode = { ...one, airDate: '2026-11-31' };
      const rows = Array.from({ length: total - 1 }, (_, n) => ({ id: n + 500,
        number: n + 1, type: 'Trailer', title: 'Trailer', airDate: 'invalid trailer date' }));
      const list = () => late ? [...rows, episode] : [episode, ...rows];
      const load = async ({ page }) => ({ ...title, page, total, complete: false,
        nextPage: page * 100 < total ? page + 1 : null, episodes: list().slice((page - 1) * 100, page * 100) });
      const x = createReaders(load, async () => episode);
      assert.equal((await x.save()).state, 'held');
      let downloads = 0;
      const prepared = () => { downloads++; return { state: 'prepared_stopped',
        expected: { hash: 'a'.repeat(40) }, files: [{ name: 'Example - 01.mkv', size: 1000 }] }; };
      assert.equal((await x.preview(prepared)).reason, 'episode_not_aired');
      assert.equal(downloads, 0);
      assert.equal((await x.authorize()).reason, 'episode_not_aired');
      episode = one;
      assert.equal((await x.authorize()).state, 'authorized');
      assert.equal((await x.save()).state, 'ready');
    });
  }
}

test('an exact first-page episode cannot authorize a request with reversed series dates', async () => {
  const x = createReaders(async () => ({ ...page(), airDate: '2026-11-24', endDate: '2026-11-01' }));
  assert.equal((await x.save()).state, 'held');
  assert.equal((await x.authorize()).reason, 'episode_not_aired');
  assert.equal((await x.preview(() => assert.fail('unsafe date reached metainfo'))).reason, 'episode_not_aired');
});

test('a cached Manual inspection must recheck a corrected date before saving the choice', async t => {
  const worker = await fixture(t, { items: [release('one', '[G] Example - 01 1080p')] });
  let blocked = false, inspections = 0;
  const selection = createReleaseSelection({ requests: worker.requests,
    discoverCandidates: async () => ({ state: 'candidates', releaseState: 'completed',
      items: [{ guid: 'one', indexerId: 3, title: '[G] Example - 01 1080p', seeders: 10, size: 1000 }] }),
    previewCandidate: async () => {
      inspections++;
      return { state: 'preflight', torrentHash: 'a'.repeat(40), episodeIds: [1001],
        files: [{ name: 'Example - 01.mkv', size: 1000, episodeIds: [1001] }] };
    },
    verifyReleaseDates: async () => blocked ? { state: 'held', reason: 'episode_not_aired' } : null,
    readPublicCoverage: async () => ({ availableEpisodeIds: [], uncertainEpisodeIds: [] }),
    loadDetail: async () => worker.detail,
  });
  const initial = selection.snapshot(worker.requestId);
  const manual = selection.begin(worker.requestId, 'manual', initial.revision);
  const { items: [{ token }] } = await selection.search(worker.requestId);
  assert.equal((await selection.inspect(worker.requestId, token)).state, 'preflight');
  blocked = true;
  assert.deepEqual(await selection.choose(worker.requestId, token, manual.control.revision),
    { state: 'held', reason: 'episode_not_aired' });
  assert.equal(selection.snapshot(worker.requestId).phase, 'selecting');
  blocked = false;
  assert.equal((await selection.choose(worker.requestId, token, manual.control.revision)).state, 'updated');
  assert.equal(inspections, 1);
});

for (const boundary of ['Add', 'Start']) {
  test(`a postponed episode cannot cross ${boundary} during a Shoko outage after restart`, async t => {
    let status = 'airing', worker;
    const historical = () => structuredClone(worker.detail);
    const archive = async () => historical();
    const shoko = async () => status === 'unavailable' ? { state: 'unavailable' } : historical();
    let loadDetail = createFastDetailReader({ archive, shoko, prefer: 'shoko', fallbackOnExplicitMissing: true });
    const authorize = createAcquisitionAccess({ readRequest: id => worker.requests.getRequest(id),
      readAttempt: id => worker.acquisitions.getAttempt(id), readBonuses: () => [],
      readUser: () => ({ id: 1, adultAllowed: true }), today: () => '2026-11-23',
      loadDetail: input => loadDetail(input) });
    worker = await fixture(t, { items: [release('one', '[G] Example - 01 1080p')], authorizeRequest: authorize });
    worker.detail.episodes[0].airDate = '2026-11-22';
    let attemptId;
    if (boundary === 'Start') {
      const added = await worker.run();
      assert.equal(added.state, 'stopped_observed');
      attemptId = added.attemptId;
    }
    const episode = worker.detail.episodes[0];
    const oldDate = episode.airDate;
    episode.airDate = '2026-12-24';
    assert.equal((await authorize({ requestId: worker.requestId })).reason, 'episode_not_aired');
    episode.airDate = oldDate;
    status = 'unavailable';
    worker.reopen();
    loadDetail = createFastDetailReader({ archive, shoko, prefer: 'shoko', fallbackOnExplicitMissing: true });
    const refused = boundary === 'Add' ? await worker.run() : await worker.runStart(attemptId);
    assert.equal(refused.reason, 'restricted_or_unverified');
    assert.deepEqual(worker.added, boundary === 'Add' ? [] : ['one']);
    assert.deepEqual(worker.started, []);
    status = 'airing';
    if (boundary === 'Add') assert.equal((await worker.run()).state, 'stopped_observed');
    else assert.equal((await worker.runStart(attemptId)).state, 'start_unknown');
  });
}

test('a twice-postponed future-only stopped torrent recovers through the persisted start queue', async t => {
  const initial = NOW + 2 * 86_400_000;
  let tick = initial;
  const worker = await fixture(t, { owned: [1], registered: true,
    items: [release('two', '[G] Example - 02 1080p', [2])] });
  const second = worker.detail.episodes[1];
  second.airDate = '2026-11-24';
  const before = worker.requests.getReleaseControl(worker.requestId);
  const manual = worker.requests.updateReleaseControl(worker.requestId, before.revision,
    { mode: 'manual', phase: 'selecting' }, NOW);
  assert.equal(manual.state, 'updated');
  const selections = createReleaseSelection({ requests: worker.requests, now: () => NOW,
    today: () => '2026-11-23', loadDetail: async () => worker.detail,
    readPublicCoverage: async () => ({ targetCount: 1, verifiedTargets: 1, availableEpisodeIds: [1001] }) });
  assert.equal((await selections.autoPickFuture(worker.requestId, manual.control.revision)).state, 'updated');
  worker.requests.advanceAiring({ requestId: worker.requestId, detail: worker.detail,
    releaseState: 'airing', today: '2026-11-25' });
  worker.setClock(tick);
  const added = await worker.run();
  assert.equal(added.state, 'stopped_observed', JSON.stringify(added));
  second.airDate = '2026-12-24';
  let queue = openStartQueue(worker.dbPath);
  worker.cleanup(() => queue.close());
  const run = () => createStartWorker({ queue, now: () => tick,
    processAttempt: ({ attemptId }) => worker.runStart(attemptId) }).runOnce();
  for (let repeat = 0; repeat < 2; repeat++) {
    worker.setClock(tick);
    const attempt = await run();
    assert.equal(attempt.result?.state, 'held', JSON.stringify(attempt));
    const due = queue.getResult(added.attemptId).nextDueMs;
    assert.ok(due > tick, JSON.stringify(queue.getResult(added.attemptId)));
    tick = due;
  }
  assert.deepEqual(worker.started, []);
  second.airDate = '2026-11-24';
  worker.setClock(tick);
  worker.reopen();
  // Replay the deployed queue shape for an already parked stopped torrent.
  queue.close();
  const legacy = new DatabaseSync(worker.dbPath);
  try {
    legacy.prepare("UPDATE start_checks SET reason='release_selection_pending',next_due_ms=NULL,selection_policy_revision=3 WHERE attempt_id=?")
      .run(added.attemptId);
  } finally { legacy.close(); }
  queue = openStartQueue(worker.dbPath);
  assert.ok(queue.getResult(added.attemptId).nextDueMs <= tick);
  await run();
  assert.deepEqual(worker.started, ['two']);
  assert.deepEqual(worker.added, ['two']);
});
