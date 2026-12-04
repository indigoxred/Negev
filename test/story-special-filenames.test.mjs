import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, release } from './helpers/season-workflow.mjs';

for (const [name, valid, groupedOnly] of [
  ['Example OVA21.mkv', true], ['Example OVA 21.mkv', true],
  ['Example S02/Example S00E21.mkv', true, true],
  ['Example OVA22.mkv', false], ['Example OVA 21 [OVA22].mkv', false],
  ['Example OVA22 1080p.mkv', false], ['Example OVA21 1080p.mkv', true],
  ['Extras/Example NCOP.mkv', false], ['Extras/Example - Trailer.mkv', false],
  ['Example NCOP - OVA 21.mkv', false], ['Example S00E21 [Trailer].mkv', false],
  ['Example S00E21 [S22].mkv', false], ['Example S00E21 - 22.mkv', false],
]) {
  for (const grouped of groupedOnly ? [true] : [false, true]) {
    test(`${grouped ? 'grouped' : 'standalone'} Special filename ${valid ? 'accepts' : 'rejects'} ${name}`, async t => {
      const regular = grouped ? ['Example S01E01.mkv', 'Example S01E02.mkv'] : [];
      const fileName = grouped ? name : name.split('/').at(-1);
      const f = await fixture(t, { completed: true, registered: true,
        requested: grouped ? [1, 2] : [], requestedSpecials: grouped ? [] : [21],
        specials: [21, 22], groupSpecials: grouped ? [21] : undefined,
        prediction: filename => regular.includes(filename) ? true : ({ status: 200, release: {
          ProviderName: 'Offline Importer', IsCorrupted: false, ID: 'offline://42-2021', OriginalFilename: filename,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 2021, PercentageStart: 0, PercentageEnd: 100 }],
        } }), items: [{ ...release('show', grouped ? '[G] Example Complete Batch 1080p' : '[G] Example OVA 21 1080p',
          grouped ? [1, 2] : [21]), names: [...regular, fileName] }] });
      const result = await f.run();
      if (valid) {
        assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
        const files = grouped ? f.acquisitions.getBonusPlan(result.attemptId) : f.acquisitions.getFilePlan(result.attemptId);
        assert.ok(files.some(file => file.name === fileName && file.episodeIds.includes(2021)));
      } else {
        assert.ok(result.state !== 'stopped_observed' || (grouped && !f.acquisitions.getBonusPlan(result.attemptId)
          .some(file => file.name === name)), 'the conflicting file cannot satisfy Special 21');
      }
    });
  }
}
