import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, release } from './helpers/season-workflow.mjs';

test('a related OVA newly owned by Sonarr is excluded from a stopped pack before the season starts', async t => {
  let owner = 'eligible';
  const ova = { anidbId: 43, episodeId: 3001, title: 'Story Bonus' };
  const file = 'Extras/Story Bonus - 01.mkv';
  const fixtureRun = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], groupRelatedExtra: ova,
    ownershipGate: { refresh: async () => ({ state: 'ready' }), status: id => id === 43 ? owner : 'eligible' },
    items: [{ ...release('season-and-ova', '[G] Example Complete Batch 1080p', [1, 2]),
      names: ['Example S01E01.mkv', 'Example S01E02.mkv', file] }] });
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
