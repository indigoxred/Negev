import assert from 'node:assert/strict';
import test from 'node:test';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';

const ids = [42121, 42122];
const files = [
  { name: '[Exiled-Destiny]_School_Rumble_OVA_Ep01_(1727D6D2).mkv', size: 355926362 },
  { name: '[Exiled-Destiny]_School_Rumble_OVA_Ep02_(AC7E8395).mkv', size: 355936924 },
];
const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
async function inspect({ status = 200, wrong = false, format = 'OVA', folder = '', candidateTitle,
  selected = ids } = {}) {
  const anidbId = 3643, title = 'School Rumble: Extra Class';
  const request = { id: 147, anidbId, status: 'held', kind: 'series', episodeIds: selected };
  const detail = { state: 'details', title, anidbId, complete: true, total: 2, page: 1, nextPage: null,
    kind: 'series', format, restricted: false, episodes: ids.map((id, i) =>
      ({ id, type: 'Episode', number: i + 1, title: 'Story ' + (i + 1) })) };
  return previewRequestCandidate({ requestId: request.id, readRequest: () => request, loadDetail: async () => detail,
    candidate: { indexerId: 1, guid: 'school-ova', title: candidateTitle ?? '[Exiled-Destiny] School Rumble OVA (Dual Audio)', size: totalBytes },
    releaseQueries: async () => ['School Rumble: Extra Class', 'School Rumble: Ichi Gakki Hoshuu', 'School Rumble OVA'],
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId,
      items: [{ anidbId: 2165, title: 'School Rumble', relation: 'ParentStory' },
        { anidbId: 4222, title: 'School Rumble: 2nd Semester', relation: 'Other' }] }),
    offlineLookup: async ({ filename }) => {
      if (status !== 200) return { status };
      const index = files.findIndex(file => file.name === filename);
      const episodeId = ids[wrong ? 1 - index : index];
      return { status, release: { ProviderName: 'Offline Importer', ID: 'offline://' + anidbId + '-' + episodeId,
        IsCorrupted: false, OriginalFilename: filename, CrossReferences: [{ AnidbAnimeID: anidbId,
          AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] } };
    },
    prepare: async () => ({ state: 'prepared_stopped', version: 'v1', expected: { hash: '8d9b3dcffcb3a1bab01dae053e869dd8deb7ade2' },
      totalBytes, files: files.map(file => ({ ...file, name: folder + file.name })) }),
  });
}

test('standalone checksum-labelled OVA files require exact title, episode and Shoko agreement', async () => {
  const whole = await inspect();
  assert.equal(whole.state, 'preflight', JSON.stringify(whole));
  assert.deepEqual(whole.files.map(file => [file.name, ...file.episodeIds]), files.map((file, i) => [file.name, ids[i]]));
  const subset = await inspect({ selected: ids.slice(1) });
  assert.deepEqual(subset.files.map(file => file.name), [files[1].name]);
  assert.deepEqual(subset.filesToExclude.map(file => file.name), [files[0].name]);
  for (const options of [{ wrong: true }, { status: 204 }, { format: 'TV' }, { folder: 'Extras/' },
    { candidateTitle: 'School Rumble: 2nd Semester Complete' }]) {
    assert.equal((await inspect(options)).state, 'held', JSON.stringify(options));
  }
  assert.equal((await inspect({ status: 503 })).reason, 'provider_unavailable');
});
