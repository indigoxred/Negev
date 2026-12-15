import assert from 'node:assert/strict';
import test from 'node:test';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { openCandidateCheckCache } from '../src/acquisition/candidate-check-cache.mjs';

test('a standalone OVA pack retries unavailable evidence for selected episodes and excludes its credits', async () => {
  const title = 'Genshiken (2006)', anidbId = 4782, ids = [66027, 66043, 66767];
  const detail = { state: 'details', title, anidbId, complete: true, total: 3, page: 1,
    nextPage: null, kind: 'series', format: 'OVA', restricted: false,
    episodes: ids.map((id, i) => ({ id, type: 'Episode', number: i + 1, title: 'Episode ' + (i + 1) })) };
  const request = { id: 10, anidbId, status: 'held', kind: 'series', episodeIds: ids.slice(0, 2) };
  const candidate = { guid: 'genshiken', indexerId: 1, title: 'Genshiken OVA VOSTFR+EN [BDRIP]', size: 7000 };
  const files = ['01 VOSTFR+EN', '02 VOSTFR+EN', '03 VOSTFR+EN', 'NCED01', 'NCED02', 'NCED03', 'NCOP']
    .map((label, i) => ({ name: (i < 3 ? '' : 'NCOPED/') + '[Group] Genshiken OVA ' + label +
      ' [BDRIP][1080p x264 Jap FLAC]-[Group].mkv', size: 1000 }));
  const inspect = (response, catalogue = detail) => previewRequestCandidate({ requestId: request.id, candidate,
    readRequest: () => request, loadDetail: async () => catalogue, releaseQueries: async () => ['Genshiken OVA'],
    readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
    offlineLookup: async ({ filename }) => {
      const n = Number(/OVA (0[1-3]) VOSTFR/.exec(filename)?.[1]);
      if (!n) return { status: 503 };
      if (response !== 'exact' && response !== 'wrong') return { status: response };
      const episodeId = response === 'wrong' ? 999 : ids[n - 1];
      return { status: 200, release: { ProviderName: 'Offline Importer', ID: 'offline://' + anidbId + '-' + episodeId,
        IsCorrupted: false, OriginalFilename: filename, CrossReferences: [{ AnidbAnimeID: anidbId,
          AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] } };
    },
    prepare: async () => ({ state: 'prepared_stopped', version: 'v1', expected: { hash: 'a'.repeat(40) },
      totalBytes: 7000, files }) });
  const cache = openCandidateCheckCache(':memory:');
  try {
    const unavailable = await inspect(503);
    assert.equal(unavailable.reason, 'provider_unavailable');
    cache.put({ request, candidate, result: unavailable });
    assert.equal(cache.get({ request, candidate }), null);
    for (const response of [204, 'wrong']) assert.equal((await inspect(response)).reason, 'no_requested_video');
    assert.equal((await inspect(503, { ...detail, format: 'TV' })).reason, 'no_requested_video');
    const recovered = await inspect('exact');
    assert.equal(recovered.state, 'preflight');
    assert.deepEqual(recovered.episodeIds, ids.slice(0, 2));
    assert.deepEqual(recovered.files.map(f => f.name), files.slice(0, 2).map(f => f.name));
    assert.deepEqual(recovered.filesToExclude.map(f => f.name).sort(), files.slice(2).map(f => f.name).sort());
  } finally { cache.close(); }
});

for (const linkedExtraWork of [false, true]) test('dated OVA aliases retry selected files, linked=' + linkedExtraWork, async () => {
  const anidbId = 10162, ids = [154375, 154376];
  const title = 'A Town Where You Live (2014)';
  const aliases = [title, 'A Town Where You Live', 'Kimi no Iru Machi (2014)'];
  const detail = { state: 'details', title, anidbId, complete: true, total: 2, page: 1, nextPage: null,
    kind: 'series', format: 'OVA', restricted: false, episodes: ids.map((id, i) =>
      ({ id, type: 'Episode', number: i + 1, title: ['A Town Where You Live', 'In the Place of Promise'][i] })) };
  const request = { id: 170, anidbId, status: 'held', kind: 'series', linkedExtraWork, episodeIds: ids };
  const listing = '[Metal] Kimi no Iru Machi OVA | A Town Where You Live OVA (AMZN WEB-DL 1080p AVC E-AC3)';
  const files = [
    { name: '[Metal] Kimi no Iru Machi OVA - 01 (AMZN WEB-DL 1080p AVC E-AC3) [A860BB0F].mkv', size: 982330897 },
    { name: '[Metal] Kimi no Iru Machi OVA - 02 (AMZN WEB-DL 1080p AVC E-AC3) [DAC2BA8B].mkv', size: 859135887 },
  ];
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const inspect = (responses, releaseTitle = listing, currentAliases = aliases, episodeIds = ids) => previewRequestCandidate({
    requestId: request.id, candidate: { guid: 'metal', indexerId: 1, size: totalBytes, title: releaseTitle },
    readRequest: () => ({ ...request, episodeIds }), loadDetail: async () => detail, releaseQueries: async () => currentAliases,
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId,
      items: [{ anidbId: 9751, title: 'A Town Where You Live', relation: 'ParentStory' }] }),
    readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
    offlineLookup: async ({ filename }) => {
      const status = Array.isArray(responses) ? responses[files.findIndex(f => f.name === filename)] : responses;
      if (status !== 200) return { status };
      const episodeId = ids[files.findIndex(file => file.name === filename)];
      return { status, release: { ProviderName: 'Offline Importer', ID: 'offline://' + anidbId + '-' + episodeId,
        IsCorrupted: false, OriginalFilename: filename, CrossReferences: [{ AnidbAnimeID: anidbId,
          AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] } };
    },
    prepare: async () => ({ state: 'prepared_stopped', version: 'v1', expected: { hash: 'b0811e14c8717645cce4b2e13cf9d42934ef863b' },
      totalBytes, files }) });
  const cache = openCandidateCheckCache(':memory:');
  const candidate = { guid: 'metal', indexerId: 1, size: totalBytes, title: listing };
  try {
    for (const statuses of [[200, 503], [503, 200], [503, 503]]) {
      const result = await inspect(statuses);
      assert.equal(result.reason, 'provider_unavailable', JSON.stringify([statuses, result.state, result.episodeIds]));
      cache.put({ request, candidate, result });
      assert.equal(cache.get({ request, candidate }), null);
    }
  } finally { cache.close(); }
  const subset = await inspect([200, 503], listing, aliases, ids.slice(0, 1));
  assert.equal(subset.state, 'preflight');
  assert.deepEqual(subset.episodeIds, ids.slice(0, 1));
  const unknown = await inspect(204);
  assert.equal(unknown.state, 'held');
  assert.notEqual(unknown.reason, 'provider_unavailable');
  const otherEdition = [title, 'A Town Where You Live', 'Kimi no Iru Machi (2012)'];
  assert.notEqual((await inspect(503, listing, otherEdition)).reason, 'provider_unavailable');
  assert.equal((await inspect(200, 'A Town Where You Live: Crossing at Twilight 2012 OVA')).reason,
    'related_installment_mismatch');
  const recovered = await inspect(200);
  assert.equal(recovered.state, 'preflight');
  assert.deepEqual(recovered.files.map(file => [file.name, ...file.episodeIds]), files.map((file,i) => [file.name,ids[i]]));
});
