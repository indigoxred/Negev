import assert from 'node:assert/strict';
import test from 'node:test';
import { createIndirectInstallmentReader, readRelatedEvidence } from '../src/acquisition/read-related-evidence.mjs';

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

test('finds named installments across a bounded reciprocal chain and shares archive reads', async () => {
  const edge = (id, relation) => ({ anidbId: id, title: `Night Friends ${id}`, relation });
  const direct = { state: 'related_titles', anidbId: 1, items: [edge(2, 'Sequel'), edge(20, 'Side Story')] };
  const calls = [];
  const read = createIndirectInstallmentReader({ readArchive: async ({ anidbId }) => {
    calls.push(anidbId);
    return { state: 'related_titles', anidbId, items: [edge(anidbId - 1, 'Prequel'),
      edge(anidbId + 1, 'Sequel'), edge(30, 'Side Story')] };
  } });
  const results = await Promise.all([read(direct), read(direct)]);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(calls, [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(results[0].indirectInstallments.map(item => item.anidbId), [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(results[0].items, direct.items);
});

test('keeps direct evidence when the archive fails or cannot corroborate the edge', async () => {
  const direct = { state: 'related_titles', anidbId: 1, items: [
    { anidbId: 2, title: 'Second Story', relation: 'Sequel' },
  ] };
  for (const readArchive of [async () => { throw Error('provider offline'); }, async () => ({
    state: 'related_titles', anidbId: 2, items: [{ anidbId: 3, title: 'Uncertain Story', relation: 'Sequel' }],
  })]) {
    const read = createIndirectInstallmentReader({ readArchive });
    assert.equal(await read(direct), direct);
  }
});

test('does not use an indirect endpoint until it confirms the reverse link', async () => {
  const direct = { state: 'related_titles', anidbId: 1, items: [
    { anidbId: 2, title: 'Second Story', relation: 'Sequel' },
  ] };
  const read = createIndirectInstallmentReader({ readArchive: async ({ anidbId }) => ({
    state: 'related_titles', anidbId, items: anidbId === 2 ? [
      { anidbId: 1, title: 'First Story', relation: 'Prequel' },
      { anidbId: 3, title: 'Unconfirmed Story', relation: 'Sequel' },
    ] : [{ anidbId: 10, title: 'Different Story', relation: 'Prequel' }],
  }) });
  assert.equal(await read(direct), direct);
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

test('local contention is retryable only when the archive cannot supply a valid relationship',async()=>{
 const read=readArchive=>readRelatedEvidence({anidbId:42,readLocal:async()=>({state:'busy'}),readArchive});
 const archive={state:'related_titles',anidbId:42,items:[{anidbId:41,title:'Example',relation:'Prequel'}]};
 assert.deepEqual(await read(async()=>archive),archive);
 for(const fallback of [async()=>({...archive,anidbId:99}),async()=>({state:'unavailable'}),async()=>{throw Error()}])
   assert.equal((await read(fallback)).state,'busy');
});
