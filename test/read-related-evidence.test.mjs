import assert from 'node:assert/strict';
import test from 'node:test';
import { readRelatedEvidence } from '../src/acquisition/read-related-evidence.mjs';

test('uses a resolved AniDB relation when Shoko has not cached an unowned title', async () => {
  const result = await readRelatedEvidence({ anidbId: 15464,
    readLocal: async () => ({ state: 'detail_pending' }),
    readArchive: async () => ({ state: 'related_titles', anidbId: 15464,
      completeness: 'unproven', items: [{ anidbId: 14523,
        title: 'Itai no wa Iya nano de Bougyoryoku ni Kyokufuri Shitai to Omoimasu.',
        relation: 'Prequel' }] }) });
  assert.equal(result.state, 'related_titles');
  assert.equal(result.items[0].anidbId, 14523);
});

test('an unresolved fallback relation remains unavailable', async () => {
  const result = await readRelatedEvidence({ anidbId: 15464,
    readLocal: async () => ({ state: 'detail_pending' }),
    readArchive: async () => ({ state: 'related_titles', anidbId: 15464,
      items: [{ anidbId: 14523, title: 'AniDB 14523' }] }) });
  assert.deepEqual(result, { state: 'unavailable' });
});

test('keeps Shoko relations when available', async () => {
  let archiveRead = false;
  const local = { state: 'related_titles', anidbId: 15464, items: [] };
  const result = await readRelatedEvidence({ anidbId: 15464,
    readLocal: async () => local,
    readArchive: async () => { archiveRead = true; return null; } });
  assert.equal(result, local);
  assert.equal(archiveRead, false);
});

test('adds cached AniDB aliases to a local relation for acquisition checks', async () => {
  const result = await readRelatedEvidence({ anidbId: 461,
    readLocal: async () => ({ state: 'related_titles', anidbId: 461,
      items: [{ anidbId: 11874,
        title: 'Kanojo to Kanojo no Neko: Everything Flows',
        relation: 'Sequel' }] }),
    readArchive: async () => { throw new Error('unneeded'); },
    aliasesForId: (id) => id === 11874
      ? ['Kanojo to Kanojo no Neko: Everything Flows',
        'She and Her Cat: Everything Flows'] : [] });
  assert.deepEqual(result.items[0].aliases,
    ['She and Her Cat: Everything Flows']);
});

test('an unusable optional alias cannot discard a resolved related title', async () => {
  const title = 'A'.repeat(154);
  const local = { state: 'related_titles', anidbId: 461, items: [{ anidbId: 123, title }] };
  const result = await readRelatedEvidence({ anidbId: 461, readLocal: async () => local,
    readArchive: async () => { throw new Error('unneeded'); },
    aliasesForId: () => [title, 'K', 'Usable alias', 'Usable alias'] });
  assert.deepEqual(result.items, [{ anidbId: 123, title, aliases: ['Usable alias'] }]);
});

test('a failed alias provider still holds acquisition evidence', async () => {
  const local = { state: 'related_titles', anidbId: 461,
    items: [{ anidbId: 123, title: 'Known related work' }] };
  for (const aliasesForId of [() => null, () => { throw new Error('Provider unavailable'); }]) {
    assert.deepEqual(await readRelatedEvidence({ anidbId: 461, readLocal: async () => local,
      readArchive: async () => { throw new Error('unneeded'); }, aliasesForId }), { state: 'unavailable' });
  }
});
