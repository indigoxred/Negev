import assert from 'node:assert/strict';
import test from 'node:test';
import { assessRelease } from '../src/acquisition/release-preference.mjs';
import { prepareStoppedCandidate } from '../src/acquisition/prepare-stopped-candidate.mjs';

test('blocks the exact group on seeded listings without blocking similar names', () => {
  const assess = title => assessRelease({ title, seeders: 4 });
  assert.equal(assess('[ SHINcaps ] Example - 01').reason, 'blocked_release_group');
  assert.equal(assess('[shincapsfan] Example - 01').eligible, true);
  assert.equal(assess('[Other] Shincaps Adventures - 01').eligible, true);
});

test('blocks the original group even when the indexer listing lacks the group', async () => {
  const candidate = { guid: 'release-1', indexerId: 3, title: 'Example 01', size: 1000 };
  const baseUrl = 'http://prowlarr.internal:9696/';
  const downloadUrl = baseUrl + '3/download?apikey=syntheticKey&link=abc123&file=Example';
  const originalName = '[shincaps] Example.mkv';
  const bytes = Buffer.from('d4:infod6:lengthi1000e4:name' + originalName.length + ':' +
    originalName + '12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaaee');
  const result = await prepareStoppedCandidate({
    baseUrl, apiKey: 'syntheticKey', query: 'Example', candidate, indexerIds: [3],
    fetchImpl: async url => new URL(url).pathname === '/api/v1/search'
      ? Response.json([{ ...candidate, protocol: 'torrent', downloadUrl }])
      : new Response(bytes, { headers: { 'content-type': 'application/x-bittorrent' } }),
  });
  assert.deepEqual(result, { state: 'held', reason: 'blocked_release_group' });
});
