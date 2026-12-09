import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fixture, NOW, release, seedLegacyBoundPack } from './helpers/season-workflow.mjs';
import { checkSelectedExtraOwnership } from '../src/web/story-extras-service.mjs';

function seedPendingLegacyPack(workflow, extras) {
  const { hash, files } = workflow.records[0].metadata;
  const plannedFiles = files.slice(0, 2).map((file, index) => ({ ...file, episodeIds: [1001 + index] }));
  const bonusFiles = extras.map((extra, index) => ({ ...files[index + 2], ...extra,
    episodeIds: [extra.episodeId], evidence: 'shoko_filename_prediction' }));
  seedLegacyBoundPack(workflow, { candidate: { indexerId: 3, guid: workflow.records[0].guid }, hash, files,
    plannedFiles, bonusFiles, excludableVideoNames: bonusFiles.map(file => file.name) });
  workflow.reopen(true);
}

test('a related OVA newly owned by Sonarr is excluded from a stopped pack before the season starts', async t => {
  let owner = 'eligible';
  const ova = { anidbId: 43, episodeId: 3001, title: 'Story Bonus' };
  const file = 'Extras/Story Bonus - 01.mkv';
  const fixtureRun = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], groupRelatedExtra: ova,
    ownershipGate: { refresh: async () => ({ state: 'ready' }), status: id => id === 43 ? owner : 'eligible' },
    items: [{ ...release('season-and-ova', '[G] Example Complete Batch 1080p', [1, 2]),
      names: ['Example S01E01.mkv', 'Example S01E02.mkv', file] }] });
  seedPendingLegacyPack(fixtureRun, [{ ...ova, kind: 'ova' }]);
  const stopped = await fixtureRun.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
  assert.deepEqual(fixtureRun.acquisitions.getBonusPlan(stopped.attemptId).map(row => row.name), [file]);
  owner = 'owned';
  const started = await fixtureRun.runStart(stopped.attemptId);
  assert.equal(started.state, 'start_unknown', JSON.stringify(started));
  assert.equal(fixtureRun.startPriorities[0].find(row => row.name === file).priority, 0);
  assert.deepEqual(fixtureRun.started, ['season-and-ova']);
  assert.equal(fixtureRun.requests.getRequestGroup(1, fixtureRun.group.id).extras[0].packStatus, 'skipped');
});

test('postponing one selected Special preserves the season and the other Special in a stopped pack', async t => {
  let postponed = false;
  const checked = [];
  const fixtureRun = await fixture(t, { completed: true, registered: true, requested: [1, 2],
    specials: [21, 22], groupSpecials: [21, 22],
    readSelectedBonusRelease: async targets => {
      checked.push(targets.map(row => row.episodeId));
      return new Map(targets.map(({ episodeId }) => [episodeId, postponed && episodeId === 2021
        ? { state: 'held', reason: 'selected_extra_not_released' } : { state: 'authorized', restricted: false }]));
    },
    items: [{ ...release('season-and-specials', '[G] Example Complete Batch 1080p', [1, 2]),
      names: ['Example S01E01.mkv', 'Example S01E02.mkv', 'Example S00E21.mkv', 'Example S00E22.mkv'] }] });
  seedPendingLegacyPack(fixtureRun, [2021, 2022].map(episodeId => ({ anidbId: 42, episodeId, kind: 'special' })));
  const stopped = await fixtureRun.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
  postponed = true;
  checked.length = 0;
  const started = await fixtureRun.runStart(stopped.attemptId);
  assert.equal(started.state, 'start_unknown', JSON.stringify(started));
  assert.deepEqual(checked, [[2021, 2022]]);
  assert.deepEqual(fixtureRun.startPriorities[0].filter(row => row.priority === 0).map(row => row.name),
    ['Example S00E21.mkv']);
  assert.deepEqual(fixtureRun.acquisitions.getBonusPlan(stopped.attemptId).map(row => row.episodeIds), [[2022]]);
});

for (const stage of ['add', 'start']) {
  test(`related title ownership rechecks at the final grouped ${stage} journal boundary`, async t => {
    let fixtureRun;
    let owner = 'eligible';
    let finalManifest = false;
    let starting = false;
    const ova = { anidbId: 43, episodeId: 3001, title: 'Story Bonus' };
    const file = 'Extras/Story Bonus - 01.mkv';
    const ownershipGate = { refresh: async () => ({ state: 'ready' }),
      status: id => id === 43 ? owner : 'eligible' };
    fixtureRun = await fixture(t, { completed: true, registered: true,
      requested: [1, 2], groupRelatedExtra: ova, ownershipGate,
      authorizeRequest: async ({ requestId, attemptId }) => {
        const id = requestId ?? fixtureRun.acquisitions.getAttempt(attemptId).requestId;
        const extras = fixtureRun.acquisitions.getSelectedExtraTargets({ requestId: id, attemptId });
        const denied = await checkSelectedExtraOwnership(extras.map(row => row.anidbId),
          { allowedAnidbIds: null, ownershipGate });
        if (starting && !denied) finalManifest = true;
        return denied ?? { state: 'authorized', restricted: false };
      },
      onQbitFetch: url => {
        if (stage === 'add' && url.pathname.endsWith('/version') ||
            stage === 'start' && finalManifest && url.pathname.endsWith('/files')) owner = 'owned';
      },
      items: [{ ...release('season-and-ova', '[G] Example Complete Batch 1080p', [1, 2]),
        names: ['Example S01E01.mkv', 'Example S01E02.mkv', file] }] });
    seedPendingLegacyPack(fixtureRun, [{ ...ova, kind: 'ova' }]);
    const stopped = await fixtureRun.run();
    if (stage === 'add') {
      assert.equal(stopped.reason, 'title_sonarr_owned');
      assert.deepEqual(fixtureRun.added, []);
      assert.equal(fixtureRun.acquisitions.getAttempt(1).status, 'reserved');
      const retried = await fixtureRun.run({ pass: 2 });
      assert.equal(retried.state, 'stopped_observed', JSON.stringify(retried));
      assert.deepEqual(fixtureRun.added, ['season-and-ova']);
      assert.deepEqual(fixtureRun.acquisitions.getBonusPlan(1), []);
      return;
    }
    assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
    starting = true;
    const started = await fixtureRun.runStart(stopped.attemptId);
    assert.equal(started.reason, 'title_sonarr_owned');
    assert.deepEqual(fixtureRun.started, []);
    assert.equal(fixtureRun.acquisitions.getStart(stopped.attemptId), null);
    const retried = await fixtureRun.runStart(stopped.attemptId);
    assert.equal(retried.state, 'start_unknown', JSON.stringify(retried));
    assert.equal(fixtureRun.startPriorities[0].find(row => row.name === file).priority, 0);
  });
}

test('an advancing clock records a resumed legacy add after the final authorization', async t => {
  let fixtureRun;
  fixtureRun = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21], groupSpecials: [21],
    authorizeRequest: async () => ({ state: 'authorized', restricted: false }),
    onQbitFetch: url => {
      if (url.pathname.endsWith('/version')) fixtureRun.setClock(NOW + 5);
      if (url.pathname.endsWith('/add')) fixtureRun.setClock(NOW + 10);
    },
    items: [{ ...release('season-and-extra', '[G] Example Complete Batch 1080p', [1, 2]),
      names: ['Example S01E01.mkv', 'Example S01E02.mkv', 'Example S00E21.mkv'] }] });
  seedPendingLegacyPack(fixtureRun, [{ anidbId: 42, episodeId: 2021, kind: 'special' }]);
  const stopped = await fixtureRun.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify(stopped));
  assert.deepEqual(fixtureRun.added, ['season-and-extra']);
  const db = new DatabaseSync(fixtureRun.dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT updated_ms FROM acquisition_attempts WHERE id=?')
      .get(stopped.attemptId).updated_ms, NOW + 10);
  } finally { db.close(); }
});
