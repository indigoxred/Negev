import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, release } from './helpers/season-workflow.mjs';

for (const [name, valid] of [
  ['Example OVA21.mkv', true], ['Example OVA 21.mkv', true],
  ['Example OVA22.mkv', false], ['Example OVA 21 [OVA22].mkv', false],
  ['Example OVA22 1080p.mkv', false], ['Example OVA21 1080p.mkv', true],
  ['Example NCOP.mkv', false], ['Example - Trailer.mkv', false],
  ['Example NCOP - OVA 21.mkv', false], ['Example S00E21 [Trailer].mkv', false],
  ['Example S00E21 [S22].mkv', false], ['Example S00E21 - 22.mkv', false],
]) {
  test(`a direct Special request ${valid ? 'accepts' : 'rejects'} ${name}`, async t => {
    const f = await fixture(t, { completed: true, registered: true, requested: [],
      requestedSpecials: [21], specials: [21, 22],
      prediction: filename => ({ status: 200, release: {
        ProviderName: 'Offline Importer', IsCorrupted: false, ID: 'offline://42-2021', OriginalFilename: filename,
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 2021, PercentageStart: 0, PercentageEnd: 100 }],
      } }), items: [{ ...release('show', '[G] Example OVA 21 1080p', [21]), names: [name] }] });
    const result = await f.run();
    if (valid) {
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.ok(f.acquisitions.getFilePlan(result.attemptId).some(file => file.name === name && file.episodeIds.includes(2021)));
    } else {
      assert.notEqual(result.state, 'stopped_observed', 'the conflicting file cannot satisfy Special 21');
    }
  });
}
