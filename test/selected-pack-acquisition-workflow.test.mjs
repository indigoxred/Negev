import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';
import { createStoryRelationReader } from '../src/catalogue/story-relations.mjs';
import { createStartWorker, openStartQueue } from '../src/acquisition/start-queue.mjs';

const regular = ['Example S01E01.mkv', 'Example S01E02.mkv'];
const wanted = ['Example S00E21.mkv', 'Example S00E22.mkv'];
const surplus = ['Example S00E23.mkv', 'Example - NCOP1.mkv', 'Example - NCOP1.en.ass'];
const season = (guid, names, seeders) => ({
  ...release(guid, '[G] Example Complete Batch 1080p', [1, 2], seeders), names,
});

test('a Shoko filename prediction alone cannot authorize a numbered SP pack', async t => {
  const names = ['[G] Example - SP21 [1080p].mkv', '[G] Example - SP22 [1080p].mkv'];
  const f = await fixture(t, { completed: true, registered: true, requested: [],
    requestedSpecials: [22], specials: [21, 22],
    prediction: filename => ({ status: 200, release: {
      ProviderName: 'Offline Importer', IsCorrupted: false, ID: 'offline://42-2022',
      OriginalFilename: filename, CrossReferences: [
        { AnidbAnimeID: 42, AnidbEpisodeID: 2022, PercentageStart: 0, PercentageEnd: 100 }],
    } }),
    items: [{ ...release('numbered-specials', '[G] Example BD Specials [1080p]', [], 20), names }] });
  // Release numbers do not necessarily use AniDB's numbering even when
  // the offline filename prediction agrees with the AniDB coordinate.
  const result = await f.run();
  assert.equal(result.state, 'held');
  assert.equal(f.previews[0].reason, 'ambiguous_or_unrequested_video');
  assert.deepEqual(f.added, []);
});

for (const mode of ['auto', 'manual', 'changed prediction', 'changed at submit']) {
  test(`an exact standalone OVA can satisfy a Special in ${mode} mode`, async t => {
    let exact = true, savedChoice = false, postChoiceReads = 0;
    const name = 'Example OVA 21.mkv';
    const f = await fixture(t, { completed: true, registered: true, requested: [], requestedSpecials: [21],
      specials: [21, 22], prediction: filename => {
        if (savedChoice && mode === 'changed at submit' && ++postChoiceReads === 2) exact = false;
        return { status: 200, release: {
          ProviderName: 'Offline Importer', IsCorrupted: false, ID: `offline://42-${exact ? 2021 : 2022}`, OriginalFilename: filename,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: exact ? 2021 : 2022,
            PercentageStart: 0, PercentageEnd: 100 }],
        } };
      }, items: [{ ...release('standalone', '[G] Example OVA 21 1080p', [21], 20), names: [name] }] });
    if (mode !== 'auto') {
      const control = f.selection.snapshot(f.requestId);
      assert.equal(f.selection.begin(f.requestId, 'manual', control.revision).state, 'updated');
      const found = await f.selection.search(f.requestId);
      const choice = await f.selection.choose(f.requestId, found.items[0].token, f.selection.snapshot(f.requestId).revision);
      assert.equal(choice.state, 'updated', JSON.stringify(choice));
      savedChoice = true;
      if (mode === 'changed prediction') exact = false;
    }
    const result = await f.run();
    if (mode.startsWith('changed')) {
      assert.equal(exact, false);
      assert.equal(result.state, 'held');
      assert.deepEqual(f.added, []);
      return;
    }
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    assert.deepEqual(f.acquisitions.getFilePlan(result.attemptId).map(file => [file.name, ...file.episodeIds]), [[name, 2021]]);
    assert.deepEqual(f.added, ['standalone']);
  });
}

test('standalone OVA prediction cannot override another explicit episode coordinate', async t => {
  for (const name of ['Example OVA 21 [S02E01].mkv', 'Example [E02] OVA 21.mkv',
    'Example OVA 21 [E02].mkv', 'Example OVA 21 [02x03].mkv', 'Example OVA 21 [S22].mkv']) {
    const f = await fixture(t, { completed: true, registered: true, requested: [], requestedSpecials: [21],
      specials: [21], prediction: filename => ({ status: 200, release: {
        ProviderName: 'Offline Importer', IsCorrupted: false, ID: 'offline://42-2021', OriginalFilename: filename,
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 2021, PercentageStart: 0, PercentageEnd: 100 }],
      } }), items: [{ ...release('conflict', '[G] Example OVA 21 1080p', [21], 20), names: [name] }] });
    assert.equal((await f.run()).state, 'held', name);
    assert.deepEqual(f.added, [], name);
  }
});

for (const [title, name, rows] of [
  ['Side Story', 'Side Story New Arc - 01.mkv', [{ anidbId: 44, title: 'Side Story New Arc', relation: 'Sequel' }]],
  ['Bonus Tales Season 2', 'Bonus Tales Season 2 S03E01.mkv', []],
]) test(`selected pack does not add a conflicting extra: ${name}`, async t => {
  const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
    groupRelatedExtra: { anidbId: 43, episodeId: 3001, title, kind: 'ova' },
    relatedRows: id => id === 42 ? rows : [],
    items: [season('conflicting', [...regular, name], 20)] });
  // Inspect the actual production preflight, including the nominal exact prediction.
  await f.run();
  assert.equal(f.previews[0].state, 'held');
  assert.equal(f.previews[0].reason, 'related_installment_mismatch');
  assert.deepEqual(f.added, []);
});

test('a stopped selected pack rechecks the extra against newly known title conflicts', async t => {
  let known = false;
  const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
    groupRelatedExtra: { anidbId: 43, episodeId: 3001, title: 'Side Story', kind: 'ova' },
    relatedRows: id => known && id === 43 ? [{ anidbId: 44, title: 'Side Story New Arc', relation: 'Sequel' }] : [],
    items: [season('late-conflict', [...regular, 'Side Story New Arc - 01.mkv'], 20)] });
  const bound = await f.run();
  assert.equal(bound.state, 'stopped_observed');
  known = true;
  f.reopen();
  const result = await f.runStart(bound.attemptId);
  assert.equal(result.reason, 'related_installment_mismatch');
  assert.deepEqual(f.started, []);
});

test('archive-only Side Story film is rebound at submission and starts with its independently identified file', async t => {
  const film = { anidbId: 8090, episodeId: 3001, title: 'The Sacred Star of Milos',
    kind: 'movie', archiveOnly: true };
  const name = film.title+'.mkv';
  for (const changedRole of [false, true]) {
    let archiveReads = 0;
    const readStoryRelations = createStoryRelationReader({
      readLocal: async () => ({ state: 'held', reason: 'relation_review_required' }),
      readArchive: async ({ anidbId }) => ({ state: 'related_titles', anidbId,
        items: [{ anidbId: film.anidbId, title: film.title,
          relation: ++archiveReads > 1 && changedRole ? 'Alternative Setting' : 'Side Story' }] }),
    });
    const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
      groupRelatedExtra: film, readStoryRelations, items: [season('film-pack', [...regular, name], 20)] });
    const result = await f.run();
    assert.equal(archiveReads, 2);
    assert.equal(f.previews[0]?.state, 'preflight');
    if (changedRole) {
      assert.equal(result.state, 'held');
      assert.deepEqual(f.added, []);
      assert.equal(f.acquisitions.inspectRequestAttempts(f.requestId).state, 'no_attempt');
      continue;
    }
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId).map(file => [file.name, file.kind]), [[name, 'movie']]);
    f.reopen();
    const started = await f.runStart(result.attemptId);
    assert.equal(started.state, 'start_unknown', JSON.stringify(started));
    assert.deepEqual(f.startPriorities[0].filter(file => file.priority > 0)
      .map(file => file.name).sort(), [...regular, name].sort());
    assert.deepEqual(f.added, ['film-pack']);
    assert.deepEqual(f.started, ['film-pack']);
  }
});

test('a vanished listing safely reopens a provably unsent selected pack after restart', async t => {
  let firstVisible = true, available = false;
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21, 23], groupSpecials: [21],
    visibleCandidate: row => firstVisible || row.guid !== 'vanished',
    readVersion: () => available ? new Response('v5.3.0') : new Response(null, { status: 503 }),
    items: [season('vanished', [...regular, wanted[0]], 50),
      season('replacement', [...regular, wanted[0], ...surplus], 10)] });
  const held = await f.run();
  assert.equal(held.reason, 'provider_unavailable');
  assert.equal(f.requests.getRequestGroup(1, f.group.id).packState, 'bound');
  assert.deepEqual(f.added, []);
  firstVisible = false;
  available = true;
  f.reopen();
  const recovered = await f.run({ pass: 2 });
  assert.equal(recovered.state, 'stopped_observed', JSON.stringify({ recovered, previews: f.previews }));
  assert.equal(recovered.attemptId, 2);
  assert.deepEqual(f.added, ['replacement']);
  assert.deepEqual(f.acquisitions.getBonusPlan(2).map(file => file.name), wanted.slice(0, 1));
  assert.equal(f.requests.getRequestGroup(1, f.group.id).packState, 'bound');
  assert.deepEqual(f.started, []);
});

for (const [outcome, remaining] of [['no_release_candidates', []],
  ['no_safe_release', [{ ...season('policy-rejected', [...regular, wanted[0]], 10), title: 'Example Complete Batch 2160p' }]]]) {
  test(`a complete ${outcome} search settles an unsent vanished pack and releases its extra`, async t => {
    let visible = true;
    const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
      specials: [21], groupSpecials: [21],
      visibleCandidate: row => (row.guid === 'vanished') === visible,
      readVersion: () => new Response(null, { status: 503 }),
      items: [season('vanished', [...regular, wanted[0]], 50), ...remaining] });
    assert.equal((await f.run()).reason, 'provider_unavailable');
    assert.equal(f.requests.getRequestGroup(1, f.group.id).packState, 'bound');
    visible = false;
    const nowMs = NOW + 20 * 60_000;
    f.setClock(nowMs);
    f.reopen();
    assert.equal((await f.run({ pass: 2 })).reason, outcome);
    const group = f.requests.getRequestGroup(1, f.group.id);
    assert.equal(group.packState, 'fallback');
    assert.equal(group.extras[0].packAttemptId, null);
    assert.equal(f.acquisitions.reserve({ requestId: group.extras[0].requestId,
      candidate: { indexerId: 3, guid: 'separate' }, episodeIds: [2021], nowMs }).state, 'reserved');
    assert.deepEqual(f.added, []);
  });
}

test('a vanished listing with a prior dispatch intent keeps the original group claims fenced', async t => {
  let firstVisible = true, available = false;
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21], groupSpecials: [21],
    visibleCandidate: row => firstVisible || row.guid !== 'vanished',
    readVersion: () => available ? new Response('v5.3.0') : new Response(null, { status: 503 }),
    items: [season('vanished', [...regular, wanted[0]], 50),
      season('replacement', [...regular, wanted[0]], 10)] });
  assert.equal((await f.run()).reason, 'provider_unavailable');
  assert.equal(f.records[1].metadata.hash, f.acquisitions.getTorrentSelection(1).torrentHash);
  assert.equal(f.acquisitions.beginDispatch({ attemptId: 1, nowMs: NOW,
    restricted: false }).sendNow, true);
  firstVisible = false;
  available = true;
  f.reopen();
  assert.equal((await f.run({ pass: 2 })).state, 'held');
  assert.deepEqual(f.added, []);
  assert.equal(f.acquisitions.getAttempt(1).status, 'dispatch_unknown');
  assert.equal(f.acquisitions.getAttempt(2), null);
  const [extra] = f.requests.getRequestGroup(1, f.group.id).extras;
  assert.equal(extra.packAttemptId, 1);
});

for (const mode of ['unsent', 'observed', 'narrowed', 'dispatch_unknown']) {
  test(`season playback settles extras with an exact ${mode} pack`, async t => {
    const observed = ['observed', 'narrowed'].includes(mode);
    const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
      specials: [21], groupSpecials: [21],
      readVersion: () => observed ? new Response('v5.3.0') : new Response(null, { status: 503 }),
      items: [season('pack', [...regular, wanted[0]], 20)] });
    const first = await f.run();
    assert.equal(observed ? first.state : first.reason, observed ? 'stopped_observed' : 'provider_unavailable');
    if (mode === 'dispatch_unknown') {
      assert.equal(f.acquisitions.beginDispatch({ attemptId: 1, nowMs: NOW, restricted: false }).sendNow, true);
    }
    f.available.add(1001);
    if (mode === 'narrowed') {
      assert.equal((await f.runStart(1)).reason, 'file_selection_changed');
      assert.deepEqual(f.acquisitions.getAttempt(1).episodeIds, [1002]);
    }
    f.available.add(1002);
    let nowMs = NOW + 20 * 60_000;
    f.setClock(nowMs);
    f.reopen();
    assert.equal((await f.run({ pass: 2 })).reason, 'request_fully_available');
    const extra = () => f.requests.getRequestGroup(1, f.group.id).extras[0];
    const reserve = () => f.acquisitions.reserve({ requestId: extra().requestId,
      candidate: { indexerId: 3, guid: 'separate' }, episodeIds: [2021], nowMs });
    if (mode === 'unsent') {
      assert.equal(extra().packAttemptId, null);
      assert.equal(reserve().state, 'reserved');
    } else {
      assert.equal(reserve().reason, 'selected_extra_waiting');
      if (mode === 'dispatch_unknown') return;
      let deletes = 0, absent = false;
      const hash = f.records[0].metadata.hash;
      const fetch = async (url, options) => {
        if (url.pathname.endsWith('/delete')) {
          assert.equal(options.body.get('hashes'), hash);
          assert.equal(options.body.get('deleteFiles'), 'false');
          deletes++;
          return new Response('Ok.');
        }
        if (absent && url.pathname.endsWith('/info')) return Response.json([]);
        return f.qbitFetch(url, options);
      };
      const start = async () => {
        const queue = openStartQueue(f.dbPath, { acquisitions: f.acquisitions });
        try {
          return await createStartWorker({ queue, now: () => nowMs,
            processAttempt: ({ attemptId }) => f.runStart(attemptId, fetch) }).runOnce();
        } finally { queue.close(); }
      };
      assert.equal((await start()).result?.reason, 'torrent_still_present');
      assert.equal(reserve().reason, 'selected_extra_waiting');
      absent = true;
      nowMs += 60_001;
      f.setClock(nowMs);
      f.reopen();
      assert.equal((await start()).result?.state, 'retired_prestart_mismatch');
      assert.equal(reserve().state, 'reserved');
      assert.equal(deletes, 1);
      assert.deepEqual(f.started, []);
    }
  });
}

for (const mode of ['auto', 'manual']) {
  test(`a stopped partial ${mode} pack releases its special when all of its own regular episodes are playable`, async t => {
    let retired = false;
    const extraRelease = season('standalone', [wanted[0]], 10);
    const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
      specials: [21], groupSpecials: [21], groupParentMode: mode, groupResidualMode: mode,
      items: [season('partial', [regular[0], wanted[0]], 20), extraRelease],
      visibleCandidate: item => retired ? item.guid === 'standalone' : item.guid === 'partial' });
    const choose = async requestId => {
      const found = await f.selection.search(requestId);
      assert.equal((await f.selection.choose(requestId, found.items[0].token,
        f.selection.snapshot(requestId).revision)).state, 'updated');
    };
    if (mode === 'manual') await choose(f.requestId);
    let result = await f.run();
    for (let pass = 2; pass <= 6 && ['season_pack_scan_complete', 'season_pack_search_pending',
      'season_pack_uncertain_complete'].includes(result.reason); pass++) {
      result = await f.run({ pass, candidateOffset: result.nextCandidateOffset,
        candidateFingerprint: result.nextCandidateFingerprint });
    }
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    const { attemptId } = result;
    const extra = () => f.requests.getRequestGroup(1, f.group.id).extras[0];
    assert.equal(extra().packAttemptId, attemptId);
    assert.deepEqual(f.acquisitions.getAttempt(attemptId).episodeIds, [1001]);
    f.available.add(1001);
    let nowMs = NOW + 20 * 60_000;
    let deletes = 0;
    const fetch = async (url, options) => {
      if (url.pathname.endsWith('/delete')) {
        assert.equal(options.body.get('hashes'), f.records[0].metadata.hash);
        assert.equal(options.body.get('deleteFiles'), 'false');
        deletes++;
        return new Response('Ok.');
      }
      if (retired && url.pathname.endsWith('/info')) return Response.json([]);
      return f.qbitFetch(url, options);
    };
    f.setClock(nowMs);
    assert.equal((await f.runStart(attemptId, fetch)).reason, 'torrent_still_present');
    assert.equal(extra().packAttemptId, attemptId);
    assert.equal(deletes, 1);
    retired = true;
    nowMs += 60_001;
    f.setClock(nowMs);
    f.reopen();
    assert.equal((await f.runStart(attemptId, fetch)).state, 'retired_prestart_mismatch');
    assert.equal(deletes, 1);
    assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds, [1001, 1002]);
    assert.equal(f.requests.getReleaseControl(extra().requestId, nowMs).mode, mode);
    if (mode === 'manual') {
      assert.equal((await f.run({ requestId: extra().requestId })).reason, 'release_selection_pending');
      await choose(extra().requestId);
    }
    const child = await f.run({ requestId: extra().requestId });
    assert.equal(child.state, 'stopped_observed', JSON.stringify(child));
    assert.deepEqual(f.acquisitions.getAttempt(child.attemptId).episodeIds, [2021]);
    assert.deepEqual(f.added, ['partial', 'standalone']);
    assert.deepEqual(f.started, []);
  });
}

for (const residualMode of ['manual', 'auto']) {
  test(`a Manual season already playable releases a saved ${residualMode} fallback`, async t => {
    const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
      specials: [21], groupSpecials: [21], groupParentMode: 'manual', groupResidualMode: residualMode,
      items: [season('pack', [...regular, wanted[0]], 20), season('separate', [wanted[0]], 10)] });
    const extra = f.requests.getRequestGroup(1, f.group.id).extras[0];
    if (residualMode === 'manual') {
      const listing = await f.selection.search(extra.requestId);
      const saved = await f.selection.choose(extra.requestId, listing.items[0].token,
        f.selection.snapshot(extra.requestId).revision);
      assert.equal(saved.state, 'updated');
    }
    assert.equal((await f.run()).reason, 'release_selection_pending');
    f.available.add(1001);
    f.available.add(1002);
    f.reopen();
    assert.equal((await f.run()).reason, 'request_fully_available');
    assert.equal(f.requests.getRequestGroup(1, f.group.id).packState, 'fallback');
    assert.equal(f.requests.getReleaseControl(extra.requestId, NOW).mode, residualMode);
    if (residualMode === 'manual') assert.equal(f.requests.getReleaseControl(extra.requestId, NOW).phase, 'chosen');
    assert.deepEqual(f.added, []);
    const child = await f.run({ requestId: extra.requestId });
    assert.equal(child.state, 'stopped_observed', JSON.stringify(child));
    assert.equal(f.added.length, 1);
    assert.deepEqual(f.acquisitions.getFilePlan(child.attemptId).map(file => file.name), wanted.slice(0, 1));
  });
}

test('an unsent selected pack relisted under another GUID can reuse its exact hash', async t => {
  let firstVisible = true, available = false;
  const names = [...regular, wanted[0]];
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21], groupSpecials: [21],
    visibleCandidate: row => firstVisible || row.guid !== 'old-guid',
    readVersion: () => available ? new Response('v5.3.0') : new Response(null, { status: 503 }),
    items: [season('old-guid', names, 50), season('new-guid', names, 10)] });
  assert.equal((await f.run()).reason, 'provider_unavailable');
  assert.deepEqual(f.added, []);
  const originalHash = f.acquisitions.getTorrentSelection(1).torrentHash;
  assert.equal(f.records[1].metadata.hash, originalHash);
  firstVisible = false;
  available = true;
  f.reopen();
  const recovered = await f.run({ pass: 2 });
  assert.equal(recovered.state, 'stopped_observed', JSON.stringify(recovered));
  assert.equal(recovered.attemptId, 2);
  assert.equal(f.acquisitions.getAttempt(2).torrentHash, originalHash);
  assert.equal(f.added.length, 1);
  assert.equal(f.requests.getRequestGroup(1, f.group.id).extras[0].packAttemptId, 2);
});

test('the complete selected pack beats a more seeded partial pack and resumes its frozen selection after reopen', async t => {
  let available = false;
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21, 22, 23], groupSpecials: [21, 22],
    readVersion: () => available ? new Response('v5.3.0') : new Response(null, { status: 503 }),
    items: [season('partial', [...regular, wanted[0]], 30),
      season('complete', [...regular, ...wanted, ...surplus], 10)] });
  const failed = await f.run();
  assert.deepEqual(failed, { state: 'held', reason: 'provider_unavailable' });
  assert.deepEqual(f.added, []);
  const receipt = f.requests.getRequestGroup(1, f.group.id);
  assert.equal(receipt.packState, 'bound');
  assert.deepEqual(f.acquisitions.getBonusPlan(1).map(file => file.name), wanted);
  assert.deepEqual(f.acquisitions.getTorrentSelection(1).excludedFileNames, [...surplus].sort());
  for (const extra of receipt.extras) {
    const rival = f.acquisitions.reserve({ requestId: extra.requestId, episodeIds: [extra.episodeId],
      candidate: { indexerId: 3, guid: 'must-not-double-acquire' }, nowMs: NOW });
    assert.equal(rival.reason, 'selected_extra_waiting');
  }
  f.reopen();
  available = true;
  const stopped = await f.run({ pass: 2 });
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify({ stopped, previews: f.previews }));
  assert.equal(stopped.attemptId, 1);
  assert.deepEqual(f.added, ['complete']);
  const started = await f.runStart(stopped.attemptId);
  assert.equal(started.state, 'start_unknown', JSON.stringify(started));
  assert.deepEqual(f.startPriorities[0].filter(file => file.priority > 0).map(file => file.name).sort(),
    [...regular, ...wanted].sort());
  assert.deepEqual(f.started, ['complete']);
});

for (const retained of [1, 0]) {
  test(`a selected pack covering ${retained} extras falls back only for uncovered children`, async t => {
    const f = await fixture(t, { completed: true, registered: true,
      requested: [1, 2], specials: [21, 22, 23], groupSpecials: [21, 22],
      items: [season('ordinary', [...regular, ...wanted.slice(0, retained), ...surplus], 20)] });
    const scanned = await f.run();
    assert.equal(scanned.reason, 'season_pack_scan_complete');
    const stopped = await f.run({ pass: 2, candidateOffset: scanned.nextCandidateOffset,
      candidateFingerprint: scanned.nextCandidateFingerprint });
    assert.equal(stopped.state, 'stopped_observed', JSON.stringify({ stopped, previews: f.previews }));
    assert.deepEqual(f.added, ['ordinary']);
    const receipt = f.requests.getRequestGroup(1, f.group.id);
    assert.equal(receipt.packState, retained ? 'bound' : 'fallback');
    for (const [index, extra] of receipt.extras.entries()) {
      const result = f.acquisitions.reserve({ requestId: extra.requestId, episodeIds: [extra.episodeId],
        candidate: { indexerId: 3, guid: 'independent-'+extra.episodeId }, nowMs: NOW });
      if (index < retained) assert.equal(result.reason, 'selected_extra_waiting');
      else assert.equal(result.state, 'reserved');
    }
  });
}

test('Manual runs the exact saved pack even when another covers more extras, and leaves a choice for its residual', async t => {
  let available = false;
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21, 22], groupSpecials: [21, 22],
    groupParentMode: 'manual', groupResidualMode: 'manual',
    readVersion: () => available ? new Response('v5.3.0') : new Response(null, { status: 503 }),
    items: [{ ...season('explicit-pick', [...regular, wanted[0]], 10),
      title: '[Manual] Example Complete Batch 1080p' },
      season('complete-unselected', [...regular, ...wanted], 50)] });
  f.setClock(NOW + 30 * 60_000);
  const before = await f.run();
  assert.equal(before.reason, 'release_selection_pending');
  assert.equal(f.requests.getRequestGroup(1, f.group.id).packState, 'searching');
  const initial = f.selection.snapshot(f.requestId);
  const listed = await f.selection.search(f.requestId);
  const picked = listed.items.find(item => item.title.startsWith('[Manual]'));
  assert.ok(picked);
  const choice = await f.selection.choose(f.requestId, picked.token, initial.revision);
  assert.equal(choice.state, 'updated', JSON.stringify(choice));
  assert.equal((await f.run()).reason, 'provider_unavailable');
  assert.equal(f.acquisitions.recoverUnlistedRequestGroupPack({ requestId: f.requestId,
    candidates: [{ indexerId: 3, guid: 'complete-unselected' }], nowMs: NOW+30*60_000 }), null);
  assert.equal(f.acquisitions.getAttempt(1).status, 'reserved');
  available = true;
  f.reopen();
  const stopped = await f.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify({ stopped, previews: f.previews }));
  assert.deepEqual(f.added, ['explicit-pick']);
  assert.deepEqual(f.acquisitions.getBonusPlan(stopped.attemptId).map(file => file.name), [wanted[0]]);
  const receipt = f.requests.getRequestGroup(1, f.group.id);
  const residual = receipt.extras[1];
  assert.equal(f.requests.getReleaseControl(residual.requestId, NOW+30*60_000).phase, 'selecting');
});

test('a Manual subset already satisfied before dispatch releases the separately opted-in Auto extra', async t => {
  const choice = release('regular', '[G] Example - 01 1080p', [1]);
  const bonus = { ...release('extra', '[G] Example Special 21 1080p', [21]),
    names: [wanted[0]] };
  const f = await fixture(t, { completed: true, registered: true, requested: [1, 2],
    specials: [21], groupSpecials: [21], groupParentMode: 'manual', groupResidualMode: 'auto',
    items: [choice, bonus] });
  const control = f.selection.snapshot(f.requestId);
  const releases = await f.selection.search(f.requestId, undefined, 0, null);
  const matching = releases.items.find(item => item.title === choice.title);
  assert.ok(matching);
  assert.equal((await f.selection.choose(f.requestId, matching.token, control.revision)).state, 'updated');
  f.available.add(1001);
  assert.equal((await f.run()).reason, 'release_selection_pending');
  assert.deepEqual(f.added, []);
  f.reopen();
  const extraId = f.requests.getRequestGroup(1, f.group.id).extras[0].requestId;
  const result = await f.run({ requestId: extraId });
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.deepEqual(f.acquisitions.getAttempt(result.attemptId).episodeIds, [2021]);
  assert.deepEqual(f.added, ['extra']);
  assert.equal(f.requests.getReleaseControl(f.requestId, NOW).mode, 'manual');
});

test('a selected extra canceled while submit refreshes ownership rolls back bonus claims and manifest before add', async t => {
  let reads = 0, cancelled;
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21], groupSpecials: [21],
    items: [season('candidate', [...regular, wanted[0]], 10)],
    onGroupBonusRead: ({ episodeId, requests, group }) => {
      assert.equal(episodeId, 2021);
      if (++reads === 2) cancelled = requests.cancelRequest({ requesterId: 1,
        requestId: group.extras[0].requestId, nowMs: NOW });
    },
  });
  const result = await f.run();
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(result.reason, 'selected_extra_group_changed');
  assert.deepEqual(f.added, []);
  assert.deepEqual(f.acquisitions.getBonusPlan(1), []);
  assert.equal(f.acquisitions.getTorrentSelection(1), null);
  const retried = await f.run({ pass: 2 });
  assert.equal(retried.state, 'stopped_observed');
  assert.deepEqual(f.added, ['candidate']);
  assert.deepEqual(f.acquisitions.getBonusPlan(1), []);
  assert.deepEqual(f.acquisitions.getTorrentSelection(1).excludedFileNames, wanted.slice(0, 1));
});

test('an unsafe surplus file blocks a selected comprehensive pack before claiming or adding it', async t => {
  const f = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21], groupSpecials: [21],
    items: [season('unsafe-supplier', [...regular, wanted[0], 'unexpected.exe'], 10)] });
  const result = await f.run();
  assert.equal(result.reason, 'season_pack_scan_complete');
  assert.equal(f.previews[0]?.reason, 'unsafe_or_unselected_file');
  assert.equal(f.acquisitions.inspectRequestAttempts(f.requestId).state, 'no_attempt');
  assert.deepEqual(f.added, []);
});

for (const mode of ['auto', 'manual']) {
  for (const [selected, owned] of [[[1, 2, 3, 4, 5], []], [[1, 2, 3, 4, 5], [1]], [[2, 4], []]]) {
    const ovaFile = number => 'Example - 0' + number + '.mkv';
    test(`a linked OVA starts one pack in ${mode} for ${selected.join(',')} (already playable: ${owned.join(',') || 'none'})`, async t => {
      const missing = selected.filter(number => !owned.includes(number));
      const f = await fixture(t, { completed: true, episodes: 5, owned, registered: true, pureMode: true,
        items: [{ ...release('whole-ova', '[G] Example Complete Batch 1080p', [1, 2, 3, 4, 5]), names: [1, 2, 3, 4, 5].map(ovaFile) }],
        saveThrough({ requests, detail, available }) {
          const result = requests.submitGroup({ ownerUserId: 1, requestKey: 'linked-ova',
            commandKey: 'linked-ova-sample', anidbId: 41, nowMs: NOW, residualMode: mode,
            extras: selected.map(number => {
              const episodeId = 1000 + number;
              const playable = available.has(episodeId);
              return { key: 'extra_' + number, anidbId: detail.anidbId, episodeId, title: detail.title,
                label: 'Episode ' + number, kind: 'ova', workKey: 'title:' + detail.anidbId,
                availability: playable ? 'available' : 'missing',
                ...(playable ? {} : { request: { intent: { state: 'ready', anidbId: detail.anidbId,
                  episodeIds: [episodeId], title: detail.title, kind: 'series', monitorFuture: false, restricted: false } } }) };
            }) });
          const ids = new Set(result.group.extras.filter(row => row.requestId).map(row => row.requestId));
          assert.equal(ids.size, 1);
          return { requestId: [...ids][0] };
        },
      });
      if (mode === 'manual') {
        const found = await f.selection.search(f.requestId);
        const choice = await f.selection.choose(f.requestId, found.items[0].token, f.selection.snapshot(f.requestId).revision);
        assert.equal(choice.state, 'updated', JSON.stringify(choice));
      }
      f.reopen();
      const result = await f.run();
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.deepEqual(f.acquisitions.getFilePlan(result.attemptId).flatMap(row => row.episodeIds),
        missing.map(number => 1000 + number));
      await f.runStart(result.attemptId);
      assert.deepEqual(f.added, ['whole-ova']);
      assert.deepEqual(f.started, ['whole-ova']);
      assert.deepEqual(f.startPriorities[0].filter(row => row.priority > 0).map(row => row.name),
        missing.map(ovaFile));
    });
  }
}

test('an independently queued season completes while its exact Special remains unresolved', async t => {
  const f = await fixture(t, { completed: true, pureMode: true, registered: true, legacySeasonPacks: false,
    requested: [1, 2], specials: [21], groupSpecials: [21], groupParentMode: 'manual',
    items: [season('season-without-the-special', regular, 12)] });
  const extra = f.group.extras[0].requestId;
  assert.notEqual(f.group.parentRequestId, extra);
  const releases = await f.selection.search(f.group.parentRequestId);
  const choice = await f.selection.choose(f.group.parentRequestId, releases.items[0].token,
    f.selection.snapshot(f.group.parentRequestId).revision);
  assert.equal(choice.state, 'updated');
  const acquired = await f.run({ requestId: f.group.parentRequestId });
  assert.equal(acquired.state, 'stopped_observed', JSON.stringify({ acquired, previews: f.previews }));
  assert.deepEqual(f.acquisitions.getFilePlan(acquired.attemptId).map(file => file.episodeIds), [[1001], [1002]]);
  assert.deepEqual(f.acquisitions.getBonusPlan(acquired.attemptId), []);
  assert.equal(f.requests.getRequest(extra).canCancel, true);
  f.available.add(1001);
  f.available.add(1002);
  f.reopen();
  assert.equal((await f.run({ requestId: f.group.parentRequestId })).reason, 'request_fully_available');
  assert.notEqual((await f.run({ requestId: extra })).reason, 'request_fully_available');
  assert.deepEqual(f.requests.getRequest(extra).episodeIds, [2021]);
  assert.deepEqual(f.added, ['season-without-the-special']);
});

test('an independently confirmed season and Special use one compatible stopped transfer', async t => {
  const f = await fixture(t, { completed: true, pureMode: true, registered: true, legacySeasonPacks: false,
    requested: [1, 2], specials: [21, 22], groupSpecials: [21], groupParentMode: 'manual', groupResidualMode: 'manual',
    items: [season('both-independent-choices', [...regular, ...wanted], 12)] });
  const requestIds = [f.group.parentRequestId, f.group.extras[0].requestId];
  for (const requestId of requestIds) {
    const candidates = await f.selection.search(requestId);
    assert.ok(candidates.items[0]?.token, JSON.stringify(candidates));
    assert.equal((await f.selection.choose(requestId, candidates.items[0].token,
      f.selection.snapshot(requestId).revision)).state, 'updated');
  }
  f.reopen();
  const childFirst = await f.run({ requestId: requestIds[1] });
  assert.equal(childFirst.reason, 'compatible_transfer_pending', JSON.stringify(childFirst));
  assert.deepEqual(f.added, []);
  const result = await f.run({ requestId: requestIds[0] });
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId).map(row => row.episodeIds), [[2021]]);
  assert.equal((await f.runStart(result.attemptId)).state, 'start_unknown');
  assert.deepEqual(f.startPriorities[0].map(row => row.priority), [1, 1, 1, 0]);
  assert.deepEqual(f.added, ['both-independent-choices']);
});

test('a bound independent season and Special preserve their exact manifest across a pre-send restart', async t => {
  let ready = false;
  let ownershipReady = true;
  const f = await fixture(t, { completed: true, pureMode: true, registered: true, legacySeasonPacks: false,
    requested: [1, 2], specials: [21, 22], groupSpecials: [21], groupParentMode: 'manual', groupResidualMode: 'manual',
    items: [season('shared-restart', [...regular, ...wanted], 12)],
    readVersion: () => ready ? new Response('v5.3.0') : new Response(null, { status: 503 }),
    onGroupBonusRead: () => { if (!ownershipReady) throw Error('temporary provider failure'); } });
  const [parent, extra] = [f.group.parentRequestId, f.group.extras[0].requestId];
  for (const id of [parent, extra]) {
    const releases = await f.selection.search(id);
    assert.equal((await f.selection.choose(id, releases.items[0].token, f.selection.snapshot(id).revision)).state, 'updated');
  }
  assert.equal((await f.run({ requestId: parent })).state, 'held');
  assert.equal(f.acquisitions.getBonusPlan(1).length, 1);
  assert.deepEqual(f.added, []);
  f.reopen();
  ready = true;
  ownershipReady = false;
  assert.equal((await f.run({ requestId: parent })).reason, 'provider_unavailable');
  assert.deepEqual(f.added, []);
  ownershipReady = true;
  const resumed = await f.run({ requestId: parent });
  assert.equal(resumed.state, 'stopped_observed', JSON.stringify(resumed));
  assert.equal(resumed.attemptId, 1);
  assert.deepEqual(f.acquisitions.getBonusPlan(1).map(file => file.episodeIds), [[2021]]);
  assert.deepEqual(f.added, ['shared-restart']);
  f.reopen();
  ownershipReady = false;
  assert.equal((await f.runStart(1)).reason, 'provider_unavailable');
  assert.equal(f.acquisitions.getBonusPlan(1).length, 1);
  assert.deepEqual(f.started, []);
  ownershipReady = true;
  assert.equal((await f.runStart(1)).state, 'start_unknown');
  assert.deepEqual(f.startPriorities[0].map(file => file.priority), [1, 1, 1, 0]);
});

for (const bound of [false, true]) {
  test(`a legacy Manual mixed choice survives upgrading an ${bound ? 'unsent bound' : 'unbound'} receipt`, async t => {
    let ready = false;
    const f = await fixture(t, { completed: true, pureMode: true, registered: true,
      requested: [1, 2], specials: [21, 22], groupSpecials: [21], groupParentMode: 'manual', groupResidualMode: 'auto',
      items: [season('legacy-mixed', [...regular, ...wanted], 12)],
      readVersion: () => ready ? new Response('v5.3.0') : new Response(null, { status: 503 }) });
    const parent = f.group.parentRequestId;
    const extra = f.group.extras[0].requestId;
    const releases = await f.selection.search(parent);
    assert.equal((await f.selection.choose(parent, releases.items[0].token, f.selection.snapshot(parent).revision)).state, 'updated');
    if (bound) {
      assert.equal((await f.run({ requestId: parent })).reason, 'provider_unavailable');
      assert.equal(f.requests.getRequestGroup(1, f.group.id).packState, 'bound');
    }
    f.reopen(true);
    ready = true;
    const resumed = await f.run({ requestId: parent });
    assert.equal(resumed.state, 'stopped_observed', JSON.stringify(resumed));
    assert.equal(resumed.attemptId, 1);
    assert.equal(f.requests.getRequest(extra).canCancel, !bound);
    assert.equal((await f.runStart(resumed.attemptId)).state, 'start_unknown');
    assert.deepEqual(f.startPriorities[0].map(file => file.priority), bound ? [1, 1, 1, 0] : [1, 1, 0, 0]);
    assert.deepEqual(f.added, ['legacy-mixed']);
  });
}

test('an unreachable compatible season does not keep its Special waiting indefinitely', async t => {
  const f = await fixture(t, { completed: true, pureMode: true, registered: true, legacySeasonPacks: false,
    requested: [1, 2], specials: [21], groupSpecials: [21], groupParentMode: 'manual', groupResidualMode: 'manual',
    items: [season('finite-share-window', [...regular, wanted[0]], 12)] });
  const [parent, extra] = [f.group.parentRequestId, f.group.extras[0].requestId];
  for (const id of [parent, extra]) {
    const releases = await f.selection.search(id);
    assert.equal((await f.selection.choose(id, releases.items[0].token, f.selection.snapshot(id).revision)).state, 'updated');
  }
  assert.equal((await f.run({ requestId: extra })).reason, 'compatible_transfer_pending');
  f.reopen();
  f.setClock(NOW + 120_000);
  const result = await f.run({ requestId: extra });
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.deepEqual(f.acquisitions.getFilePlan(result.attemptId).map(file => file.episodeIds), [[2021]]);
  assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId), []);
});
