import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';

const regular = ['Example S01E01.mkv', 'Example S01E02.mkv'];
const wanted = ['Example S00E21.mkv', 'Example S00E22.mkv'];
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
      // Seed the exact journal an older release left before its first add.
      const { candidate, preview } = f.requests.getReleaseControl(parent, NOW).selection;
      const { torrentHash: hash, files: plannedFiles, episodeIds } = preview;
      const reserved = f.acquisitions.reserve({ requestId: parent, candidate, episodeIds,
        preparedHash: hash, plannedFiles, nowMs: NOW });
      assert.equal(reserved.state, 'reserved', JSON.stringify(reserved));
      const { attemptId } = reserved;
      assert.equal(f.acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: NOW }).state, 'prepared');
      assert.equal(f.acquisitions.recordFilePlan({ attemptId, hash, plannedFiles, nowMs: NOW }).state, 'planned');
      const files = f.records[0].metadata.files;
      const file = files.find(row => row.name === wanted[0]);
      const bonusFiles = [{ ...file, anidbId: 42, episodeIds: [2021], kind: 'special', evidence: 'shoko_filename_prediction' }];
      const selection = f.acquisitions.recordTorrentSelection({ attemptId, hash, files, nowMs: NOW,
        groupPack: { requestId: parent, groupId: f.group.id, bonusFiles, requiredExtras: [],
          expectedKeys: [f.group.extras[0].key], excludableVideoNames: wanted } });
      assert.equal(selection.state, 'selection_recorded', JSON.stringify(selection));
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
