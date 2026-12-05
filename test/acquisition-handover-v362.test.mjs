import assert from 'node:assert/strict';
import test from 'node:test';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';

for (const [title, name, accepted] of [
  ['Example', 'Example S00E21 [1920x1080].mkv', true],
  ['Example', '1920x1080/Example S00E21.mkv', true],
  ['Example', 'Example S00E21.mkv', true],
  ['Takt Op. Destiny', 'Takt Op. Destiny S00E21.mkv', true],
  ['Takt Op. Destiny', 'Takt Op. Destiny/Takt Op. Destiny S00E21 [1920x1080].mkv', true],
  ['Takt Op. Destiny', 'Takt Op. Destiny/NCOP1/Takt Op. Destiny S00E21.mkv', false],
  ['Takt Op. Destiny', 'Takt Op. Destiny/S01E02/Takt Op. Destiny S00E21.mkv', false],
  ['Takt Op. Destiny', 'Other Op. Track/Takt Op. Destiny S00E21.mkv', false],
  ['Takt Op. Destiny', 'Takt Op. Destiny S00E21 [NCOP1].mkv', false],
  ['Example', 'Example S00E21 [2x01].mkv', false],
  ['Example', 'Example - NCOP1.mkv', true],
]) test(`ordinary pack classifies Special or clip safely: ${name}`, async t => {
  const worker = await fixture(t, { title, completed: true, registered: true, specials: [21], requested: [1, 2], items: [{
    ...release('batch', `[G] ${title} Complete Batch 1080p`),
    names: [`${title} S01E01.mkv`, `${title} S01E02.mkv`, name],
  }] });
  const outcome = await worker.run();
  if (!accepted) {
    assert.equal(outcome.state, 'held');
    assert.deepEqual(worker.added, []);
    assert.deepEqual(worker.started, []);
    return;
  }
  assert.equal(outcome.state, 'stopped_observed', JSON.stringify({ outcome, previews: worker.previews }));
  worker.reopen();
  assert.equal((await worker.runStart(outcome.attemptId)).state, 'start_unknown');
  assert.equal(worker.startPriorities[0].find(file => file.name === name).priority, 0);
});

test('a disappeared sole release restores cancellation and releases the proven-unsent target after reopen', async t => {
  let visible = true;
  const worker = await fixture(t, { items: [release('old', '[G] Example - 01 1080p')],
    visibleCandidate: () => visible, readVersion: () => { throw new TypeError('synthetic connection failure'); },
  });
  const first = await worker.run();
  assert.equal(first.state, 'held');
  const reserved = worker.acquisitions.getAttempt(1);
  assert.equal(reserved.status, 'reserved');
  assert.equal(reserved.torrentHash, null);
  assert.deepEqual(worker.added, []);
  visible = false;
  worker.reopen();
  for (let pass = 1; pass <= 3; pass++) {
    worker.setClock(NOW + pass * 300_000);
    const result = await worker.run({ pass });
    assert.equal(result.reason, 'no_release_candidates');
  }
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
  assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId, nowMs: NOW + 900_000 }).state, 'cancelled');
  const another = worker.requests.submit({ requesterId: 2, requestKey: 'other', nowMs: NOW + 900_000,
    intent: { state: 'ready', kind: 'series', anidbId: 42, title: 'Example', monitorFuture: false, episodeIds: [1001] } });
  assert.equal(worker.acquisitions.reserve({ requestId: another.requestId, episodeIds: [1001], nowMs: NOW + 900_000,
    candidate: { indexerId: 3, guid: 'other-release' } }).state, 'reserved');
});


for (const dispatch of ['unsent', 'unknown']) test(`vanished ordinary completed pack only releases unsent reservations (${dispatch})`, async t => {
  let visible = true;
  const worker = await fixture(t, { completed: true, registered: true, requested: [1, 2],
    items: [release('old-season', '[G] Example Complete Batch 1080p', [1, 2])],
    visibleCandidate: () => visible, readVersion: () => { throw new TypeError('controlled connection failure'); },
  });
  assert.equal((await worker.run()).state, 'held');
  const attempt = worker.acquisitions.getAttempt(1);
  assert.equal(attempt.status, 'reserved');
  if (dispatch === 'unknown') {
    assert.equal(worker.acquisitions.beginDispatch({ attemptId: 1, nowMs: NOW + 1 }).state, 'dispatch_unknown');
  }
  assert.deepEqual(worker.added, []);
  visible = false;
  worker.reopen();
  for (let pass = 1; pass <= 3; pass++) {
    worker.setClock(NOW + pass * 300_000);
    assert.equal((await worker.run({ pass })).reason, 'no_release_candidates');
  }
  assert.equal(worker.acquisitions.getAttempt(1).status,
    dispatch === 'unknown' ? 'dispatch_unknown' : 'released_pre_dispatch');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, dispatch === 'unsent');
});

test('an empty cached search from before a reservation cannot release that reservation', async t => {
  const worker = await fixture(t, {
    items: [release('vanished', '[G] Example - 01 1080p')], visibleCandidate: () => false,
  });
  assert.equal((await worker.run()).reason, 'no_release_candidates');
  worker.setClock(NOW + 1);
  const reserved = worker.acquisitions.reserve({ requestId: worker.requestId,
    candidate: { indexerId: 3, guid: 'vanished' }, episodeIds: [1001], nowMs: NOW + 1 });
  assert.equal(reserved.state, 'reserved');
  worker.setClock(NOW + 2);
  assert.equal((await worker.run({ pass: 2 })).reason, 'no_release_candidates');
  assert.equal(worker.acquisitions.getAttempt(reserved.attemptId).status, 'reserved');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
  worker.setClock(NOW + 20_001);
  assert.equal((await worker.run({ pass: 3 })).reason, 'no_release_candidates');
  assert.equal(worker.acquisitions.getAttempt(reserved.attemptId).status, 'released_pre_dispatch');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
});


test('cancelling while the returning release is being checked leaves no new claim or stopped add', async t => {
  let visible = true, pause = false, preflightRead = false;
  let waiting, finish;
  const blocked = new Promise(resolve => { waiting = resolve; });
  const unblock = new Promise(resolve => { finish = resolve; });
  const worker = await fixture(t, {
    items: [release('resurfaced', '[G] Example - 01 1080p')], visibleCandidate: () => visible,
    readVersion: () => {
      if (!pause) throw new TypeError('controlled early connection failure');
      return new Response('v5.3.0');
    },
    onQbitFetch: url => {
      if (pause && url.pathname.endsWith('/info') && url.searchParams.has('hashes')) preflightRead = true;
    },
    coverageReader: async request => {
      if (preflightRead) { waiting(); await unblock; }
      return { targetCount: request.episodeIds.length, verifiedTargets: 0, availableEpisodeIds: [] };
    },
  });
  await worker.run();
  assert.equal(worker.acquisitions.getAttempt(1).status, 'reserved');
  worker.setClock(NOW + 300_000);
  visible = false;
  worker.reopen();
  assert.equal((await worker.run()).reason, 'no_release_candidates');
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');

  visible = true;
  pause = true;
  worker.reopen();
  worker.setClock(NOW + 600_000);
  const pending = worker.run();
  try {
    assert.equal(await Promise.race([blocked, pending]), undefined);
    assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
    assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId,
      nowMs: NOW + 600_001 }).state, 'cancelled');
  } finally { finish(); }
  await pending;
  assert.equal(worker.acquisitions.getAttempt(2), null);
  assert.deepEqual(worker.added, []);
  const next = worker.requests.submit({ requesterId: 2, requestKey: 'new-client', nowMs: NOW + 600_002,
    intent: { state: 'ready', kind: 'series', anidbId: 42, episodeIds: [1001], monitorFuture: false } });
  assert.equal(worker.acquisitions.reserve({ requestId: next.requestId,
    candidate: { indexerId: 3, guid: 'other' }, episodeIds: [1001], nowMs: NOW + 600_003 }).state, 'reserved');
});


test('an incomplete search cannot release an unsent reservation, and a returning release gets one fresh attempt', async t => {
  let visible = true, connected = false;
  const worker = await fixture(t, { items: [release('returning', '[G] Example - 01 1080p')],
    visibleCandidate: () => visible, readVersion: () => {
      if (!connected) throw new TypeError('synthetic connection failure');
      return new Response('v5.3.0');
    },
  });
  await worker.run();
  assert.equal(worker.acquisitions.getAttempt(1).status, 'reserved');
  visible = false;
  worker.reopen();
  let recoveryCalls = 0;
  const incomplete = createAcquisitionRequestProcessor({
    readRequest: id => worker.requests.getRequest(id),
    readReleaseControl: worker.requests.getReleaseControl.bind(worker.requests),
    discoverCandidates: async ({ requestId }) => ({ state: 'candidates', requestId,
      anidbId: 42, items: [], searchIncomplete: true }),
    previewCandidate: async () => { throw Error('unexpected inspection'); },
    loadDetail: async () => worker.detail,
    submitCandidate: async () => { throw Error('unexpected submit'); },
    releaseUnlistedRequestReservations: input => {
      recoveryCalls++;
      return worker.acquisitions.releaseUnlistedRequestReservations(input);
    }, now: () => NOW + 1,
  });
  await incomplete({ requestId: worker.requestId });
  assert.equal(recoveryCalls, 0);
  assert.equal(worker.acquisitions.getAttempt(1).status, 'reserved');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
  worker.setClock(NOW + 300_000);
  assert.equal((await worker.run({ pass: 2 })).reason, 'no_release_candidates');
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
  worker.reopen();
  visible = connected = true;
  worker.setClock(NOW + 600_000);
  const result = await worker.run({ pass: 3 });
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.notEqual(result.attemptId, 1);
  assert.equal(worker.added.length, 1);
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, false);
});
async function enableFutureOnly(worker) {
  const { requestId, requests } = worker;
  const current = requests.getReleaseControl(requestId);
  assert.equal(requests.updateReleaseControl(requestId, current.revision,
    { mode: 'manual', phase: 'selecting' }, NOW).state, 'updated');
  const selection = createReleaseSelection({ requests, now: () => NOW,
    loadDetail: async () => worker.detail,
    readPublicCoverage: async request => {
      const availableEpisodeIds = request.episodeIds.filter(id => worker.available.has(id));
      return { targetCount: request.episodeIds.length,
        verifiedTargets: availableEpisodeIds.length, availableEpisodeIds };
    },
  });
  const switched = await selection.autoPickFuture(requestId, requests.getReleaseControl(requestId).revision);
  assert.equal(switched.state, 'updated', JSON.stringify(switched));
  return switched.control.futureOnlyExcludedEpisodeIds;
}

test('legacy copy bypasses a subtitle-heavy pack and starts the 50-subtitle control', async t => {
  const numbers = Array.from({ length: 26 }, (_, index) => index + 1);
  const names = numbers.flatMap(number => {
    const stem = 'Example S01E' + String(number).padStart(2, '0');
    return [stem + '.mkv', stem + '.eng.ass', stem + '.jpn.ass'];
  });
  const worker = await fixture(t, { episodes: 26, requested: numbers, completed: true, registered: true,
    items: [
      { ...release('too-many-subs', '[G] Example Complete Batch 1080p', numbers, 50), names },
      { ...release('within-budget', '[G] Example Complete Batch 1080p', numbers, 20), names: names.slice(0, -2) },
    ] });
  const result = await worker.run();
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.deepEqual(worker.added, ['within-budget']);
  assert.equal((await worker.runStart(result.attemptId)).state, 'start_unknown');
  assert.equal(worker.startPriorities[0].filter(row => row.name.endsWith('.ass') && row.priority > 0).length, 50);
});

for (const oldChoice of [false, true]) test(
  'legacy Auto selects a usable fallback around a 51-video pack, old choice=' + oldChoice, async t => {
  const numbers = Array.from({ length: 51 }, (_, index) => index + 1);
  const worker = await fixture(t, { episodes: 51, requested: numbers, completed: true, registered: true,
    items: [release('large', '[G] Example Complete Batch 1080p', numbers, 50),
      release('one', '[G] Example - 01 1080p')],
  });
  const before = worker.requests.getReleaseControl(worker.requestId);
  if (oldChoice) {
    const { metadata, guid, title, indexerId, size, seeders, protocol, downloadUrl } = worker.records[0];
    const episodeIds = numbers.map(number => 1_000 + number);
    const files = metadata.files.map(({ name, size }, index) => ({ name, size, episodeIds: [episodeIds[index]] }));
    const saved = worker.requests.updateReleaseControl(worker.requestId, before.revision,
      { mode: 'auto', phase: 'chosen', selection: {
        candidate: { guid, title, indexerId, size, seeders, protocol, downloadUrl },
        preview: { state: 'preflight', episodeIds, files, torrentHash: metadata.hash },
      } }, NOW);
    assert.equal(saved.state, 'updated', JSON.stringify(saved));
  } else {
    const begun = worker.selection.begin(worker.requestId, 'auto', before.revision);
    assert.equal(begun.state, 'updated');
    const result = await worker.selection.auto(worker.requestId, begun.control.revision);
    assert.equal(result.state, 'updated', JSON.stringify(result));
    assert.notEqual(result.control.selection?.candidate.guid, 'large');
    assert.ok(worker.previews.some(row => row.reason === 'legacy_batch_limit_exceeded'));
  }
  let attempt, candidateOffset, candidateFingerprint;
  const outcomes = [];
  for (let pass = 1; pass <= 5 && !attempt; pass++) {
    const outcome = await worker.run({pass,candidateOffset,candidateFingerprint});
    outcomes.push(outcome);
    candidateOffset = outcome.nextCandidateOffset;
    candidateFingerprint = outcome.nextCandidateFingerprint;
    if (outcome.state === 'stopped_observed') attempt = outcome.attemptId;
  }
  assert.ok(attempt, JSON.stringify(outcomes));
  assert.deepEqual(worker.added, ['one']);
});

test('Future Auto-Pick excludes an aired episode omitted from the original watch even after ownership is withdrawn', async t => {
  const worker = await fixture(t, { wholeShow: true, episodes: 1, owned: [1],
    items: [release('old', '[G] Example - 01 1080p')] });
  assert.deepEqual(worker.requests.getRequest(worker.requestId).episodeIds, []);
  assert.deepEqual(await enableFutureOnly(worker), [1001]);
  worker.requests.advanceAiring({ requestId: worker.requestId,
    detail: worker.detail, releaseState: 'airing', today: '2026-11-23' });
  worker.reopen();
  worker.available.delete(1001);
  assert.equal((await worker.run()).state, 'held');
  assert.deepEqual(worker.added, []);
  assert.deepEqual(worker.started, []);
});

for (const [layout, names, expected] of [
  ['separate files', ['Example S01E01.mkv', 'Example S01E02.mkv'], true],
  ['standalone', ['Example S01E02.mkv'], true],
  ['joined file', ['Example - 01-02.mkv'], false],
]) test(`Future Auto-Pick keeps its original consent with ${layout}`, async t => {
  const worker = await fixture(t, { owned: [1], registered: true,
    items: [{ ...release('new', '[G] Example - 02 1080p'), names }] });
  worker.detail.episodes[1].airDate = '2026-11-24';
  assert.deepEqual(await enableFutureOnly(worker), [1001]);
  assert.deepEqual(worker.requests.advanceAiring({ requestId: worker.requestId, detail: worker.detail,
    releaseState: 'airing', today: '2026-11-23' }).addedEpisodeIds, []);
  assert.deepEqual(worker.requests.advanceAiring({ requestId: worker.requestId, detail: worker.detail,
    releaseState: 'airing', today: '2026-11-24' }).addedEpisodeIds, [1002]);
  worker.reopen();
  worker.available.delete(1001);
  worker.setClock(NOW + 86_400_000);
  const outcome = await worker.run();
  if (!expected) {
    assert.equal(outcome.state, 'held', JSON.stringify(outcome));
    assert.deepEqual(worker.added, []);
    assert.deepEqual(worker.started, []);
    return;
  }
  assert.equal(outcome.state, 'stopped_observed', JSON.stringify({ outcome, previews: worker.previews }));
  assert.equal((await worker.runStart(outcome.attemptId)).state, 'start_unknown');
  assert.deepEqual(worker.startPriorities[0],
    names.map(name => ({ name, priority: name.includes('E02') ? 1 : 0 })));
});
