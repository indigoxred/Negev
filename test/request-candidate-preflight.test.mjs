import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';
import { prepareStoppedCandidate } from '../src/acquisition/prepare-stopped-candidate.mjs';
import { createAniDbCorrespondence } from '../src/identity/anidb-correspondence.mjs';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';

const candidate = { guid: 'release-1', indexerId: 7,
  title: 'Example - 01', size: 1_000 };
const request = { id: 4, status: 'held', anidbId: 42,
  kind: 'series', episodeIds: [1001, 1002] };
const detail = { state: 'details', complete: true, total: 2, page: 1,
  nextPage: null,
  anidbId: 42, title: 'Example', kind: 'series', restricted: false,
  episodes: [{ id: 1001, number: 1, type: 'Episode', title: 'First' },
    { id: 1002, number: 2, type: 'Episode', title: 'Second' }] };
const prepared = { state: 'prepared_stopped', expected: { hash: 'a'.repeat(40) },
  version: 'v1', totalBytes: 1_000,
  files: [{ name: 'Example - 01.mkv', size: 1_000 }],
  form: new FormData() };

const firstSeasonFiles = ['Season 1/Example S01E01.mkv', 'Season 1/Example S01E02.mkv'];
const secondSeasonFiles = ['Season 2/Example S02E01.mkv', 'Season 2/Example S02E02.mkv'];
const mixedSeasonFiles = [...firstSeasonFiles, ...secondSeasonFiles, 'Specials/Example S00E03.mkv'];

test('a watch can resolve a stale previous-season filename guess only with an exact pinned release',async()=>{
  const filename='Example - 01 [12345678].mkv';
  const check=(proof,pinned)=>previewRequestCandidate({requestId:4,candidate,
    readRequest:()=>({...request,monitorFuture:true}),loadDetail:async()=>detail,
    registeredEpisodeIds:pinned,prepare:async()=>({...prepared,files:[{name:filename,size:1000}]}),
    offlineLookup:async()=>({status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,
      OriginalFilename:filename,ID:'offline://41-900',CrossReferences:[{AnidbAnimeID:41,
        AnidbEpisodeID:900,PercentageStart:0,PercentageEnd:100}]}}),
    readRegisteredIdentity:async({file,anidbId})=>anidbId===42&&file.episodeIds[0]===1001?proof:null});
  assert.equal((await check(null)).reason,'shoko_preview_wrong_identity');
  assert.equal((await check({state:'held',reason:'provider_unavailable'})).reason,'provider_unavailable');
  for(const pinned of [undefined,[1001]]){
    const x=await check('A'.repeat(32),pinned);
    assert.equal(x.state,'preflight',JSON.stringify(x));
    assert.equal(x.files[0].registeredEd2k,'A'.repeat(32));
    assert.deepEqual(x.episodeIds,[1001]);
  }
});

test('film edition preflight accepts exact residual parts and rejects a competing cut', async () => {
  const film = { ...detail, kind: 'movie', title: 'Example',
    airDate: '2026-12-01', episodes: detail.episodes.map((episode, index) => ({
      ...episode, title: `Extended Cut - Part ${index + 1} of 2`, airDate: '2026-12-01',
    })) };
  const second = 'Example - Extended Cut - Part 2 of 2.mkv';
  const preview = files => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example Extended Cut BD' },
    readRequest: () => ({ ...request, kind: 'movie' }), loadDetail: async () => film,
    prepare: async () => ({ ...prepared, files: files.map(name => ({ name, size: 1_000 })),
      totalBytes: files.length * 1_000 }),
    today: () => '2026-12-10',
    offlineLookup: async ({ filename }) => ({ status: 200, release: {
      ProviderName: 'Offline Importer', IsCorrupted: false, OriginalFilename: filename,
      ID: 'offline://42-1002', CrossReferences: [{ AnidbAnimeID: 42,
        AnidbEpisodeID: 1002, PercentageStart: 0, PercentageEnd: 100 }],
    } }),
  });
  const exact = await preview([second]);
  assert.equal(exact.state, 'preflight', JSON.stringify(exact));
  assert.deepEqual(exact.episodeIds, [1002]);
  assert.equal((await preview([second.replace('Extended Cut', 'Theatrical Cut')])).state, 'held');
});

function previewSeasonPartition({ season = 1, files = mixedSeasonFiles, picks = [1, 2],
  releaseTitle = '[Group] Example - S01-S02+OVA [BD]', predict, withRelations = true,
  withBonusOwnership = false, packExtras, conflictingSpecial = false } = {}) {
  const animeId = season === 1 ? 42 : 43;
  const title = season === 1 ? 'Example' : 'Example Season 2';
  const episodes = detail.episodes.map(row => ({ ...row, id: season * 1000 + row.number }));
  if (withBonusOwnership) episodes.push({ id: 1023, number: 3, type: 'Special', title: 'Story extra' });
  return previewRequestCandidate({ requestId: 4, candidate: { ...candidate, title: releaseTitle },
    readRequest: () => ({ ...request, anidbId: animeId, episodeIds: picks.map(n => season * 1000 + n) }),
    loadDetail: async () => ({ ...detail, anidbId: animeId, total: episodes.length, title, episodes }),
    releaseQueries: async () => [],
    ...(withBonusOwnership ? { readBonusOwnership: async () => ({ state: 'missing' }),
      readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }) } : {}),
    packExtras,
    ...(withRelations ? { readRelatedTitles: async () => ({ state: 'related_titles', anidbId: animeId,
      items: [season === 1 ? { anidbId: 43, title: 'Example Season 2', relation: 'Sequel' } :
        { anidbId: 42, title: 'Example', relation: 'Prequel' }] }) } : {}),
    prepare: async () => ({ ...prepared, files: files.map(name => ({ name, size: 1000 })) }),
    offlineLookup: async ({ filename }) => {
      const [, s, e] = /(?:S(0[012]))?E(0[123])/iu.exec(filename) ?? [];
      const source = s ? Number(s) : season;
      const id = source === 0 ? 1023 : source * 1000 + Number(e);
      if (predict) return predict({ filename, id });
      const owner = source === 2 || source === 0 && conflictingSpecial ? 43 : 42;
      return { status: 200, release: { ProviderName: 'Offline Importer', IsCorrupted: false,
        OriginalFilename: filename, ID: `offline://${owner}-${id}`,
        CrossReferences: [{ AnidbAnimeID: owner, AnidbEpisodeID: id, PercentageStart: 0, PercentageEnd: 100 }] } };
    } });
}

test('a mixed franchise descriptor plans only the independently corroborated season', async () => {
  for (const season of [1, 2]) {
    const result = await previewSeasonPartition({ season });
    assert.equal(result.state, 'preflight', JSON.stringify(result));
    const planned = season === 1 ? firstSeasonFiles : secondSeasonFiles;
    assert.deepEqual(result.files.map(file => file.name), planned);
    assert.deepEqual(result.episodeIds, [season * 1000 + 1, season * 1000 + 2]);
    assert.deepEqual(result.filesToExclude.map(file => file.name),
      mixedSeasonFiles.filter(name => !planned.includes(name)));
  }
});

test('mixed franchise coverage excludes even exact optional bonuses without explicit selection', async () => {
  const names = [...mixedSeasonFiles, 'Specials/Example S00E03.ass'];
  const ordinary = await previewSeasonPartition({ files: names, withBonusOwnership: true });
  assert.equal(ordinary.state, 'preflight', JSON.stringify(ordinary));
  assert.deepEqual(ordinary.bonusFiles ?? [], []);
  assert.deepEqual(ordinary.filesToExclude.map(file => file.name), names.slice(2));
  const chosen = await previewSeasonPartition({ files: names, withBonusOwnership: true,
    packExtras: [{ key: '42:1023', anidbId: 42, episodeId: 1023, kind: 'special' }] });
  assert.equal(chosen.state, 'preflight', JSON.stringify(chosen));
  assert.deepEqual(chosen.bonusFiles.map(file => file.episodeIds), [[1023]]);
  assert.deepEqual(chosen.filesToExclude.map(file => file.name), secondSeasonFiles);
  assert.equal((await previewSeasonPartition({ files: names, withBonusOwnership: true,
    conflictingSpecial: true })).state, 'preflight');
});

test('season partitions keep extras and requested subsets physically separate', async () => {
  const files = ['Season 1/Example E01.mkv', 'Season 1/Example E02.mkv',
    'Specials/Example S00E03.mkv', 'Specials/Example S00E03.ass'];
  const result = await previewSeasonPartition({ files, picks: [2], releaseTitle: 'Example Season 1 [BD]' });
  assert.equal(result.state, 'preflight', JSON.stringify(result));
  assert.deepEqual(result.files.map(file => file.name), [files[1]]);
  assert.deepEqual(result.filesToExclude.map(file => file.name), [files[0], files[2], files[3]]);
});

test('a season partition cannot clear ambiguous scope or missing independent evidence', async () => {
  for (const input of [
    { files: [...mixedSeasonFiles, 'Season 1/Example S02E01.mkv'] },
    { files: [...mixedSeasonFiles, 'Season 1/[Other] Example S01E01.mkv'] },
    { files: [...mixedSeasonFiles, 'Example - 01.mkv'] },
    { files: [...mixedSeasonFiles, 'Season 1/Example S01E01-E02.mkv'] },
    { files: [...mixedSeasonFiles, 'readme.exe'] },
    { withRelations: false },
    { predict: () => ({ status: 204 }) },
    { releaseTitle: 'Example Season 2 [BD]' },
  ]) {
    assert.equal((await previewSeasonPartition(input)).state, 'held', JSON.stringify(input));
  }
});

test('a busy torrent metadata reader is retried without classifying the release', async () => {
  const result = await previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => ({ state: 'busy' }) });
  assert.equal(result.reason, 'metadata_reader_busy');
  assert.equal(result.readerBusy,true);
});

test('an explicit edition conflict also blocks independently registered candidates', async () => {
  let registeredReads = 0;
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example 2012 OVA' },
    readRequest: () => ({ ...request, episodeIds: [1001] }),
    loadDetail: async () => ({ ...detail, title: 'Example (2014)', format: 'OVA' }),
    prepare: async () => ({ ...prepared, files: [{ name: 'Example 2012 OVA - 01 [AABBCCDD].mkv', size: 1000 }] }),
    readRegisteredIdentity: async () => { registeredReads++; return 'A'.repeat(32); },
  });
  assert.equal(result.reason, 'related_installment_mismatch');
  assert.equal(registeredReads, 0);
});

test('one original pack can reserve all independently registered OVA files and exclude the season', async () => {
  const names = ['Example OVA - 01 [AABBCCDD].mkv', 'Example OVA - 02 [AABBCCEE].mkv', 'Season/Example - 01.mkv'];
  const run = async (owned = [], failure = false) => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example TV and OVA' },
    readRequest: () => ({ ...request, linkedExtraWork: true, packOwnedEpisodeIds: owned }),
    loadDetail: async () => ({ ...detail, title: 'Example: Side Story', format: 'OVA' }),
    prepare: async () => ({ ...prepared, totalBytes: 3000, files: names.map(name => ({ name, size: 1000 })) }),
    readRegisteredIdentity: async ({ file, checkingPack }) => {
      assert.equal(checkingPack, true);
      const i = names.indexOf(file.name);
      if (i === 1 && failure) return { state: 'held', reason: 'provider_unavailable' };
      return i < 2 && file.episodeIds[0] === 1001 + i ? (i === 0 ? 'A' : 'B').repeat(32) : null;
    },
  });
  const result = await run();
  assert.equal(result.state, 'preflight', JSON.stringify(result));
  assert.deepEqual(result.files.map(({ name, episodeIds, registeredEd2k }) => [name, episodeIds[0], registeredEd2k]),
    [[names[0], 1001, 'A'.repeat(32)], [names[1], 1002, 'B'.repeat(32)]]);
  assert.deepEqual(result.filesToExclude.map(f => f.name), [names[2]]);
  const remainder = await run([1001]);
  assert.deepEqual(remainder.files.map(f => f.name), [names[1]]);
  assert.deepEqual(remainder.filesToExclude.map(f => f.name), [names[0], names[2]]);
  assert.equal((await run([], true)).reason, 'provider_unavailable');
});

test('a registered remainder pack can omit an episode already assigned or publicly playable', async () => {
  const filenames = ['Example OVA 02 [AABBCCDD].mkv', 'Example OVA 03 [AABBCCEE].mkv'];
  const episodeIds = [1001, 1002, 1003];
  const inspect = (packOwnedEpisodeIds = [], verifiedAvailableEpisodeIds = [], registeredEpisodeIds) =>
    previewRequestCandidate({ requestId: 4, candidate: { ...candidate, title: 'Example OVA' },
      readRequest: () => ({ ...request, episodeIds, packOwnedEpisodeIds, linkedExtraWork: true }),
      loadDetail: async () => ({ ...detail, title: 'Example: Side Story', format: 'OVA', total: 3,
        episodes: [...detail.episodes, { id: 1003, number: 3, type: 'Episode', title: 'Third' }] }),
      prepare: async () => ({ ...prepared, files: filenames.map(name => ({ name, size: 1000 })) }),
      readRegisteredIdentity: async ({ file }) =>
        file.episodeIds[0] === 1002 + filenames.indexOf(file.name) ? 'A'.repeat(32) : null,
      verifiedAvailableEpisodeIds, registeredEpisodeIds });
  assert.equal((await inspect()).state, 'held');
  for (const result of [await inspect([1001]), await inspect([], [1001]),
    await inspect([], [], [1002, 1003])]) {
    assert.equal(result.state, 'preflight', JSON.stringify(result));
    assert.deepEqual(result.files.map(file => file.episodeIds[0]), [1002, 1003]);
  }
});

test('a labelled SP in a season pack requires its own exact Shoko prediction', async () => {
  const special = { id: 2001, number: 1, type: 'Special', title: 'Bonus episode' };
  const filename = 'Example SP01.mkv';
  const input = { requestId: 4, candidate: { ...candidate, title: 'Example Complete' },
    readRequest: () => ({ ...request, episodeIds: [special.id] }),
    loadDetail: async () => ({ ...detail, total: 3, episodes: [...detail.episodes, special] }),
    prepare: async () => ({ ...prepared, files: ['Example - 01.mkv', 'Example - 02.mkv', filename]
      .map(name => ({ name, size: 1000 })) }) };
  const offline = episodeId => ({ status: 200, release: { ProviderName: 'Offline Importer',
    ID: 'offline://42-' + episodeId, OriginalFilename: filename, IsCorrupted: false,
    CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] } });
  const result = await previewRequestCandidate({ ...input, offlineLookup: async () => offline(2001) });
  assert.equal(result.state, 'preflight', JSON.stringify(result));
  assert.deepEqual(result.files.map(file => file.name), [filename]);
  assert.equal(result.filesToExclude.length, 2);
  assert.equal((await previewRequestCandidate({ ...input,
    offlineLookup: async () => offline(1001) })).reason, 'shoko_preview_wrong_identity');
  assert.equal((await previewRequestCandidate({ ...input,
    offlineLookup: async () => ({ status: 503 }) })).reason, 'provider_unavailable');
});

test('partial OVA filename success cannot turn a second file outage into a cached rejection', async () => {
  const names = ['Example OVA 01.mkv', 'Example OVA 02.mkv'];
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example OVA' },
    readRequest: () => ({ ...request, linkedExtraWork: true }),
    loadDetail: async () => ({ ...detail, format: 'OVA' }),
    readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
    prepare: async () => ({ ...prepared, files: names.map(name => ({ name, size: 1000 })) }),
    offlineLookup: async ({ filename }) => filename === names[1] ? { status: 503 } : ({
      status: 200, release: { ProviderName: 'Offline Importer', ID: 'offline://42-1001',
        OriginalFilename: filename, IsCorrupted: false,
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001, PercentageStart: 0, PercentageEnd: 100 }] },
    }),
  });
  assert.equal(result.reason, 'provider_unavailable');
});

test('Manual Pick preserves the verified retrieval query for a candidate absent from the canonical window', async () => {
  const special = { id: 2001, number: 1, type: 'Special', title: 'Picture Drama' };
  const catalogue = { ...detail, total: 3, episodes: [...detail.episodes, special] };
  const scope = { ...request, episodeIds: [2001] };
  const loadDetail = async () => catalogue;
  const wantedQuery = 'Example Picture Drama';
  const discover = createRequestCandidateDiscovery({ readRequest: () => scope, loadDetail, pause: async () => {},
    searchReleases: async ({ query }) => ({ state: 'candidates', items: query === wantedQuery
      ? [{ ...candidate, title: 'Example Picture Drama', evidence: 'unverified' }] : [] }) });
  const result = await discover({ requestId: 4, interactive: true });
  assert.equal(result.items[0].sourceQuery, wantedQuery);
  const verdict = await previewRequestCandidate({ requestId: 4, candidate: result.items[0],
    readRequest: () => scope, loadDetail, prepare: async ({ query }) => {
      assert.equal(query, wantedQuery);
      return { ...prepared, files: [{ name: 'Example Picture Drama [AABBCCDD].mkv', size: 1000 }] };
    }, readRegisteredIdentity: async () => 'A'.repeat(32) });
  assert.equal(verdict.state, 'preflight', JSON.stringify(verdict));
});

test('one-off franchise numbering uses exact registered evidence across release labels', async () => {
  const oneOff = { ...request, episodeIds: [1001] };
  const catalogue = { ...detail, title: 'Example: Side Story', format: 'OVA',
    total: 1, episodes: [detail.episodes[0]] };
  for (const [label, file] of [
    ['Episode 25 (OVA)', 'Example - 25 (OVA) [AABBCCDD].mkv'],
    ['OVA', 'Example - OVA [AABBCCDD].mkv'],
    ['Special 13', 'Example Special 13 [AABBCCDD].mkv'],
    ['S00E01', 'Example.S00E01 [AABBCCDD].mkv'],
    ['Special 25', 'Specials/Example - 25 (OVA) [AABBCCDD].mkv'],
    ['Episode 13', 'Example - 13 [AABBCCDD].mkv'],
  ]) {
    const input = { requestId: 4, candidate: { ...candidate, title: 'Example - ' + label },
      readRequest: () => oneOff, loadDetail: async () => catalogue,
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
        items: [{ anidbId: 41, title: 'Example', relation: 'ParentStory' }] }),
      offlineLookup: async () => ({ status: 200, release: { CrossReferences: [] } }),
      prepare: async () => ({ ...prepared, files: [{ name: file, size: 1_000 }] }) };
    const registeredEd2k = 'A'.repeat(32);
    const result = await previewRequestCandidate({ ...input,
      readRegisteredIdentity: async ({ anidbId, file: video }) => {
        assert.deepEqual([anidbId, video.name, video.size, ...video.episodeIds],
          [42, file, 1_000, 1001]);
        return registeredEd2k;
      } });
    assert.equal(result.state, 'preflight');
    assert.deepEqual(result.files, [{ name: file, size: 1_000,
      episodeIds: [1001], registeredEd2k }]);
    assert.equal((await previewRequestCandidate({ ...input,
      readRegisteredIdentity: async () => null })).state, 'held');
  }
});

test('a registered alternate coordinate is independently confirmed before automatic submission', async () => {
  const oneOff = { ...request, title: 'Example: Side Story', episodeIds: [1001] };
  const catalogue = { ...detail, title: oneOff.title, format: 'OVA',
    total: 1, episodes: [detail.episodes[0]] };
  const listing = { ...candidate, title: 'Example - 25 (OVA) 1080p',
    seeders: 10, evidence: 'unverified' };
  const ready = { ...prepared, files: [{ name: 'Example - 25 (OVA) [AABBCCDD].mkv', size: 1_000 }] };
  for (const changed of [false, true]) {
    let reads = 0, submits = 0;
    const readRegisteredIdentity = async () => (++reads === 1 || !changed) ? 'A'.repeat(32) : 'B'.repeat(32);
    const process = createAcquisitionRequestProcessor({
      readRequest: () => oneOff, loadDetail: async () => catalogue,
      readRegisteredIdentity, requireReleasePolicy: true, preferShokoPreview: true,
      discoverCandidates: async () => ({ state: 'candidates', requestId: 4, anidbId: 42, items: [listing] }),
      previewCandidate: input => previewRequestCandidate({ ...input,
        readRequest: () => oneOff, loadDetail: async () => catalogue,
        prepare: async () => ready, readRegisteredIdentity }),
      submitCandidate: async ({ plannedFiles }) => {
        submits++;
        assert.equal(plannedFiles[0].registeredEd2k, 'A'.repeat(32));
        return { state: 'stopped_observed', attemptId: 11 };
      },
    });
    const result = await process({ requestId: 4 });
    assert.equal(reads, 2);
    assert.equal(submits, changed ? 0 : 1);
    assert.equal(result.state, changed ? 'held' : 'stopped_observed');
    if (changed) assert.equal(result.reason, 'preflight_mapping_changed');
  }
});

test('an advertised checksum must resolve to one exact registered file with complete coverage', async () => {
  const digest = 'A'.repeat(32);
  const row = { anidb_file_id: 70, anidb_id: 42, anidb_episode_id: 1001,
    size: 1000, crc32: 'AABBCCDD', ed2k: digest };
  const file = { name: 'Example - 13 (Special) [AABBCCDD].mkv', size: 1000, episodeIds: [1001] };
  const valid = { state: 'accepted', fileId: 70, isCorrupted: false,
    coverage: [{ episodeId: 1001, start: 0, end: 100 }] };
  for (const [rows, registration, accepted, providerReads] of [
    [[row], valid, true, 1],
    [[row, { ...row, anidb_file_id: 71 }], valid, false, 0],
    [[{ ...row, anidb_episode_id: 1002 }], valid, false, 0],
    [[{ ...row, size: 1001 }], valid, false, 0],
    [[row], { ...valid, coverage: [{ episodeId: 1001, start: 0, end: 50 }] }, false, 1],
    [[row], { ...valid, isCorrupted: true }, false, 1],
    [[row], { ...valid, fileId: 71 }, false, 1],
  ]) {
    let reads = 0;
    const inspect = createAniDbCorrespondence({ fetchImpl: async () => Response.json(rows) });
    const identity = await inspect.readRegisteredIdentity({ anidbId: 42, file, verify: async expected => {
      reads++;
      assert.deepEqual(expected, { animeId: 42, episodeIds: [1001], size: 1000, ed2k: digest });
      return registration;
    } });
    assert.equal(identity, accepted ? digest : null);
    assert.equal(reads, providerReads);
  }
});

test('repeat checks for identical registered bytes share short-lived proof and recheck after expiry', async () => {
  const ed2k = 'A'.repeat(32);
  const file = { name: 'Franchise - 25 (OVA) [AABBCCDD].mkv', size: 1000, episodeIds: [1001] };
  const row = { anidb_file_id: 70, anidb_id: 42, anidb_episode_id: 1001,
    size: file.size, crc32: 'AABBCCDD', ed2k };
  let now = 1, reads = 0;
  const inspect = createAniDbCorrespondence({ now: () => now, fetchImpl: async () => Response.json([row]) });
  const input = { anidbId: 42, file, verify: async () => ++reads === 1
    ? { state: 'accepted', fileId: 70, isCorrupted: false, coverage: [{ episodeId: 1001, start: 0, end: 100 }] }
    : { state: 'held', reason: 'provider_unavailable' } };
  assert.equal(await inspect.readRegisteredIdentity(input), ed2k);
  assert.equal(await inspect.readRegisteredIdentity(input), ed2k);
  assert.equal(reads, 1);
  assert.equal(await inspect.readRegisteredIdentity({ ...input, file: { ...file, episodeIds: [1002] } }), null);
  now += 61_000;
  assert.deepEqual(await inspect.readRegisteredIdentity(input), { state: 'held', reason: 'provider_unavailable' });
  assert.equal(reads, 2);
});

test('a cold registration outage defers an alternate coordinate instead of rejecting the listing', async () => {
  const oneOff = { ...request, episodeIds: [1001] };
  const catalogue = { ...detail, title: 'Example: Side Story', format: 'OVA',
    total: 1, episodes: [detail.episodes[0]] };
  const file = { name: 'Franchise - 25 (OVA) [AABBCCDD].mkv', size: 1000, episodeIds: [1001] };
  const row = { anidb_file_id: 70, anidb_id: 42, anidb_episode_id: 1001,
    size: file.size, crc32: 'AABBCCDD', ed2k: 'A'.repeat(32) };
  const inspect = createAniDbCorrespondence({ fetchImpl: async () => Response.json([row]) });
  const listing = { ...candidate, title: 'Franchise - 25 (OVA) 1080p',
    seeders: 10, evidence: 'unverified' };
  const previewCandidate = input => previewRequestCandidate({ ...input,
    readRequest: () => oneOff, loadDetail: async () => catalogue,
    prepare: async () => ({ ...prepared, files: [{ name: file.name, size: file.size }] }),
    readRegisteredIdentity: input => inspect.readRegisteredIdentity({ ...input,
      verify: async () => ({ state: 'held', reason: 'provider_unavailable' }) }) });
  const result = await previewCandidate({ requestId: 4, candidate: listing });
  assert.deepEqual(result, { state: 'held', reason: 'provider_unavailable' });
  let submits = 0;
  const process = createAcquisitionRequestProcessor({
    readRequest: () => oneOff, loadDetail: async () => catalogue, requireReleasePolicy: true,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4, anidbId: 42, items: [listing] }),
    previewCandidate, submitCandidate: async () => { submits++; },
  });
  assert.equal((await process({ requestId: 4 })).reason, 'release_preflight_unavailable');
  assert.equal(submits, 0);
});

test('preflight exposes per-file correspondence without making it an acquisition gate', async () => {
  for (const throws of [false, true]) {
    let calls = 0;
    const result = await previewRequestCandidate({ requestId: 4, candidate,
      readRequest: () => request, loadDetail: async () => detail,
      prepare: async () => prepared,
      inspectCorrespondence: async ({ anidbId, torrentHash, files }) => {
        calls++;
        assert.equal(anidbId, 42);
        assert.equal(torrentHash, 'a'.repeat(40));
        assert.equal(files[0].episodeIds[0], 1001);
        if (throws) throw Error('lookup unavailable');
        return { state: 'likely', files: [{ name: files[0].name, state: 'likely' }] };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.state, 'preflight');
    assert.equal(result.registeredInAniDb, false);
    assert.equal(result.correspondence.state, throws ? 'unknown' : 'likely');
  }
});

test('an AniMap outage still permits normal automatic acquisition of an eligible release', async () => {
  let submitted = 0;
  const inspectCorrespondence = createAniDbCorrespondence({
    fetchImpl: async () => new Response(null, { status: 429 }) });
  const process = createAcquisitionRequestProcessor({
    readRequest: () => request, requireReleasePolicy: true, preferShokoPreview: true,
    loadDetail: async () => detail,
    discoverCandidates: async () => ({ state: 'candidates', requestId: 4,
      anidbId: 42, items: [{ ...candidate, title: 'Example - 01 1080p',
        seeders: 10, evidence: 'unverified' }] }),
    previewCandidate: (input) => previewRequestCandidate({ ...input,
      readRequest: () => request, loadDetail: async () => detail,
      prepare: async () => ({ ...prepared,
        files: [{ ...prepared.files[0], name: 'Example - 01 [AABBCCDD].mkv' }] }),
      inspectCorrespondence }),
    submitCandidate: async ({ preflight }) => {
      submitted++;
      return { state: 'stopped_observed', attemptId: 11 };
    },
  });
  assert.equal((await process({ requestId: 4 })).state, 'stopped_observed');
  assert.equal(submitted, 1);
});

test('preflight returns only provisional file and target evidence', async () => {
  let preparedCalls = 0;
  const result = await previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async ({ query, candidate: selected }) => {
      preparedCalls++;
      assert.equal(query, 'Example');
      assert.deepEqual(selected, candidate);
      return prepared;
    } });
  assert.equal(preparedCalls, 1);
  assert.deepEqual(result, { state: 'preflight', requestId: 4,
    anidbId: 42, identityTitle: 'Example', searchQuery: 'Example',
    torrentHash: 'a'.repeat(40), version: 'v1',
    totalBytes: 1_000, episodeIds: [1001],
    files: [{ name: 'Example - 01.mkv', size: 1_000,
      episodeIds: [1001] }], subtitles: [], filesToExclude: [],
    registeredInAniDb: false,
    downloadStarted: false });
  assert.equal(JSON.stringify(result).includes('form'), false);
});

test('an exact-episode result is rechecked with its original trusted query', async () => {
  const queried = [];
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, sourceQuery: 'Example 01',
      targetEpisodeId: 1001, targetedEpisode: true },
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async ({ query }) => { queried.push(query); return prepared; } });
  assert.equal(result.state, 'preflight');
  assert.deepEqual(queried, ['Example 01']);
  assert.equal(result.searchQuery, 'Example 01');
});

test('a long same-ID main title keeps its exact search query through preflight', async () => {
  const japanese = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu';
  const selected = { ...candidate,
    title: '[Group] Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01 1080p',
    sourceQuery: `${japanese} 01`, targetEpisodeId: 1001,
    targetedEpisode: true };
  const queried = [];
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: selected, readRequest: () => request,
    loadDetail: async () => ({ ...detail,
      title: `${japanese}: ${'Long subtitle '.repeat(12)}` }),
    releaseQueries: async () => ['Magic Repo Man'],
    prepare: async ({ query }) => {
      queried.push(query);
      return { ...prepared, files: [{
        name: 'Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01.mkv',
        size: 1_000 }] };
    },
  });
  assert.equal(result.state, 'preflight');
  assert.equal(result.searchQuery, `${japanese} 01`);
  assert.equal(result.identityTitle, japanese);
  assert.deepEqual(queried, [`${japanese} 01`]);
});

test('a broad long-title search prefix cannot establish a different title identity', async () => {
  const longTitle = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu: ' +
    'Long subtitle '.repeat(12);
  let preparedCalls = 0;
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate,
      title: '[Group] Kashita Maryoku wa A Completely Different Tale - 01',
      sourceQuery: 'Kashita Maryoku wa 01', targetEpisodeId: 1001,
      targetedEpisode: true },
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: longTitle }),
    releaseQueries: async () => ['Magic Repo Man'],
    prepare: async () => { preparedCalls++; return prepared; },
  });
  assert.deepEqual(result, { state: 'held', reason: 'release_title_mismatch' });
  assert.equal(preparedCalls, 0);
});

test('a broad search hit needs an independent exact Shoko episode prediction', async () => {
  const longTitle = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu: ' +
    'Long subtitle '.repeat(12);
  const filename = 'Kashita Maryoku wa A Completely Different Tale - 01.mkv';
  const input = { requestId: 4,
    candidate: { ...candidate,
      title: '[Group] Kashita Maryoku wa A Completely Different Tale - 01',
      sourceQuery: 'Kashita Maryoku wa 01', targetEpisodeId: 1001,
      targetedEpisode: true },
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: longTitle }),
    releaseQueries: async () => ['Magic Repo Man'],
    prepare: async () => ({ ...prepared, files: [{ name: filename, size: 1_000 }] }),
  };
  assert.deepEqual(await previewRequestCandidate({ ...input,
    offlineLookup: async () => ({ status: 204 }) }),
  { state: 'held', reason: 'release_title_mismatch' });
  const result = await previewRequestCandidate({ ...input,
    offlineLookup: async () => ({ status: 200, release: {
      ProviderName: 'Offline Importer', IsCorrupted: false,
      ID: 'offline://42-1001', OriginalFilename: filename,
      CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
        PercentageStart: 0, PercentageEnd: 100 }],
    } }) });
  assert.equal(result.state, 'preflight');
  assert.equal(result.shokoPreview, 'exact');
});

test('a short same-ID query keeps a seeded 1080p title eligible for exact file checks', async () => {
  const japanese = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu';
  const selected = { ...candidate,
    title: '[SubsPlease] Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01 (1080p)',
    sourceQuery: 'Kashita Maryoku wa 01', targetEpisodeId: 1001,
    targetedEpisode: true };
  const queried = [];
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: selected, readRequest: () => request,
    loadDetail: async () => ({ ...detail,
      title: `${japanese}: ${'Long subtitle '.repeat(12)}` }),
    releaseQueries: async () => ['Magic Repo Man'],
    prepare: async ({ query }) => {
      queried.push(query);
      return { ...prepared, files: [{
        name: 'Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01.mkv',
        size: 1_000 }] };
    },
  });
  assert.equal(result.state, 'preflight');
  assert.equal(result.searchQuery, 'Kashita Maryoku wa 01');
  assert.equal(result.identityTitle, japanese);
  assert.deepEqual(queried, ['Kashita Maryoku wa 01']);
});

test('a release absent from broad top 50 survives discovery and preflight', async () => {
  const exact = { ...candidate, title: 'Example - 01 WEB 1080p',
    seeders: 100, evidence: 'unverified' };
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail: async () => detail,
    pause: async () => {},
    searchReleases: async ({ query }) => ({ state: 'candidates',
      items: query === 'Example 01' ? [exact] :
        Array.from({ length: 50 }, (_, index) => ({ ...exact,
          guid: `decoy-${index}`, title: `Example - ${index + 2} WEB 1080p` })) }),
  });
  const found = await discover({ requestId: 4,
    searchTargetEpisodeId: 1001 });
  const selected = found.items.find((item) => item.guid === exact.guid);
  assert.equal(selected.sourceQuery, 'Example 01');
  const queried = [];
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: selected, readRequest: () => request,
    loadDetail: async () => detail,
    prepare: async ({ query }) => {
      queried.push(query);
      return query === 'Example 01' ? prepared :
        { state: 'held', reason: 'candidate_changed' };
    } });
  assert.equal(result.state, 'preflight');
  assert.deepEqual(queried, ['Example 01']);
});

test('an untrusted query or fuzzy other-episode result cannot pass preflight', async () => {
  let preparedCalls = 0;
  const run = (selected, files) => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, sourceQuery: selected,
      targetEpisodeId: 1001, targetedEpisode: true },
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => { preparedCalls++; return { ...prepared, files }; } });
  assert.deepEqual(await run('Other Anime 01', prepared.files),
    { state: 'held', reason: 'untrusted_release_query' });
  assert.equal(preparedCalls, 0);
  assert.deepEqual(await run('Example 01',
    [{ name: 'Example - 02.mkv', size: 1_000 }]),
    { state: 'held', reason: 'targeted_result_wrong_episode' });
});

test('preflight refuses a video excluded by Shoko and waits if settings cannot be read', async () => {
  const run = (extensions) => previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => request, loadDetail: async () => detail,
    readVideoExtensions: async () => extensions,
    prepare: async () => ({ ...prepared,
      files: [{ name: 'Example - 01.webm', size: 1_000 }] }) });
  assert.deepEqual(await run({ state: 'extensions', values: ['.mkv'] }),
    { state: 'held', reason: 'shoko_video_format_unsupported' });
  assert.deepEqual(await run({ state: 'unavailable' }),
    { state: 'held', reason: 'shoko_settings_unavailable' });
});

test('Shoko filename preview marks exact identity and refuses a different episode', async () => {
  const release = (episodeId) => ({ status: 200, release: {
    ProviderName: 'Offline Importer', IsCorrupted: false,
    ID: `offline://42-${episodeId}`,
    OriginalFilename: 'Example - 01.mkv',
    CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episodeId,
      PercentageStart: 0, PercentageEnd: 100 }],
  } });
  const run = (episodeId) => previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => prepared,
    offlineLookup: async () => release(episodeId),
  });
  assert.equal((await run(1001)).shokoPreview, 'exact');
  assert.deepEqual(await run(1002),
    { state: 'held', reason: 'shoko_preview_wrong_identity' });
});

test('a normalized absolute season pack retains exact Shoko identity checks and provisional labels', async () => {
  const files = [{ name: 'Example - 25.mkv', size: 1000 },
    { name: 'Example - 26.mkv', size: 1000 }];
  const run = (wrongIdentity) => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example (2025) Season 2' },
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => ({ ...prepared, totalBytes: 2000, files }),
    offlineLookup: async ({ filename }) => {
      const episodeId = filename === 'Example - 25.mkv' ? 1001 : 1002;
      return { status: 200, release: { ProviderName: 'Offline Importer',
        IsCorrupted: false, ID: `offline://${wrongIdentity ? 43 : 42}-${episodeId}`,
        OriginalFilename: filename,
        CrossReferences: [{ AnidbAnimeID: wrongIdentity ? 43 : 42,
          AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] } };
    },
  });
  const result = await run(false);
  assert.equal(result.state, 'preflight');
  assert.deepEqual(result.files.map((file) => file.episodeIds), [[1001], [1002]]);
  assert.deepEqual(result.mappingFiles, files,
    'absolute numbering keeps the complete checked main-file context');
  assert.equal(result.shokoPreview, 'exact');
  assert.equal(result.registeredInAniDb, false);
  assert.equal(result.downloadStarted, false);
  assert.deepEqual(await run(true), { state: 'held', reason: 'shoko_preview_wrong_identity' });
});

test('a numbered release for an unrelated title cannot become a preflight', async () => {
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Different Anime - 01' },
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => prepared });
  assert.deepEqual(result,
    { state: 'held', reason: 'release_title_mismatch' });
});

test('a release group named after the request does not admit another anime', async () => {
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: '[Example] Fate Extra Last Encore - 01' },
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => ({ ...prepared,
      files: [{ name: '[Example] Fate Extra Last Encore - 01.mkv', size: 1_000 }] }),
  });
  assert.deepEqual(result, { state: 'held', reason: 'release_title_mismatch' });
});

test('a second-season request accepts its AniDB alias and S02 files but not S01', async () => {
  const title = 'Itai no wa Iya nano de Bougyoryoku ni Kyokufuri Shitai to Omoimasu. 2';
  const alias = 'Bofuri: I Don`t Want to Get Hurt, So I`ll Max Out My Defense. 2';
  const second = { ...detail, anidbId: 15464, title, total: 1,
    episodes: [{ id: 260001, number: 1, type: 'Episode', title: 'First' }] };
  const selected = { ...request, anidbId: 15464, episodeIds: [260001] };
  const make = (season) => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title:
      `Bofuri.I.Don't.Want.to.Get.Hurt.So.I'll.Max.Out.My.Defense.S0${season}.1080p` },
    readRequest: () => selected, loadDetail: async () => second,
    releaseQueries: async () => [title, alias],
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 15464,
      items: [{ anidbId: 14523,
        title: 'Itai no wa Iya nano de Bougyoryoku ni Kyokufuri Shitai to Omoimasu.',
        relation: 'Prequel' }] }),
    prepare: async () => ({ ...prepared, files: [{
      name: `Bofuri.S0${season}E01.mkv`, size: 1_000 }] }) });
  const yes = await make(2);
  assert.equal(yes.state, 'preflight', JSON.stringify(yes));
  assert.deepEqual(yes.episodeIds, [260001]);
  assert.equal(yes.searchQuery, alias);
  const no = await make(1);
  assert.equal(no.state, 'held');
});

test('a separately listed side story is held before it can become a preflight', async () => {
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example: Side Story - 01' },
    readRequest: () => request, loadDetail: async () => detail,
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
      items: [{ anidbId: 43, title: 'Example: Side Story', relation: 'SideStory' }] }),
    prepare: async () => ({ ...prepared,
      files: [{ name: 'Example - Side Story - 01.mkv', size: 1_000 }] }),
  });
  assert.deepEqual(result, { state: 'held', reason: 'related_installment_mismatch' });
});

test('a related installment under its English alias is held before a torrent is submitted', async () => {
  const original = { ...detail, anidbId: 461,
    title: 'Kanojo to Kanojo no Neko', total: 1,
    episodes: [{ id: 5336, number: 1, type: 'Episode', title: 'OVA' }] };
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate,
      title: '[Commie] She and Her Cat ~Everything Flows~ - 01' },
    readRequest: () => ({ ...request, anidbId: 461, episodeIds: [5336] }),
    loadDetail: async () => original,
    releaseQueries: async () => ['She and Her Cat'],
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 461,
      items: [{ anidbId: 11874,
        title: 'Kanojo to Kanojo no Neko: Everything Flows',
        aliases: ['She and Her Cat: Everything Flows'], relation: 'Sequel' }] }),
    prepare: async () => ({ ...prepared,
      files: [{ name: '[Commie] She and Her Cat ~Everything Flows~ - 01.mkv',
        size: 1_000 }] }),
  });
  assert.deepEqual(result, { state: 'held', reason: 'related_installment_mismatch' });
});

test('a singularized related subtitle is held before a torrent is submitted', async () => {
  const original = { ...detail, anidbId: 461,
    title: 'Kanojo to Kanojo no Neko', total: 1,
    episodes: [{ id: 5336, number: 1, type: 'Episode', title: 'OVA' }] };
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate,
      title: '[Draguila] Kanojo to Kanojo no Neko - Everything Flow - 01' },
    readRequest: () => ({ ...request, anidbId: 461, episodeIds: [5336] }),
    loadDetail: async () => original,
    releaseQueries: async () => ['She and Her Cat'],
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 461,
      items: [{ anidbId: 11874,
        title: 'Kanojo to Kanojo no Neko: Everything Flows',
        aliases: ['She and Her Cat: Everything Flows'], relation: 'Sequel' }] }),
    prepare: async () => ({ ...prepared,
      files: [{ name: '[Draguila] Kanojo to Kanojo no Neko - Everything Flow - 01.mkv',
        size: 1_000 }] }),
  });
  assert.deepEqual(result, { state: 'held', reason: 'related_installment_mismatch' });
});

test('an unnumbered one-episode series remains provisional before exact AniDB admission', async () => {
  const single = { ...detail, total: 1,
    episodes: [detail.episodes[0]] };
  const result = await previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => ({ ...request, episodeIds: [1001] }),
    loadDetail: async () => single,
    prepare: async () => ({ ...prepared,
      files: [{ name: '[Group] Example (2005).mkv', size: 1_000 }] }),
  });
  assert.equal(result.state, 'preflight');
  assert.deepEqual(result.episodeIds, [1001]);
  assert.deepEqual(result.files[0].episodeIds, [1001]);
  assert.equal(result.registeredInAniDb, false);
  assert.equal(result.downloadStarted, false);
});

test('an alias-only hit is revalidated through a trusted same-anime title', async () => {
  const queries = [];
  const result = await previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => request, loadDetail: async () => detail,
    releaseQueries: async ({ anidbId }) => {
      assert.equal(anidbId, 42);
      return ['English Alias'];
    },
    pause: async () => {},
    prepare: async ({ query }) => {
      queries.push(query);
      return query === 'English Alias' ? prepared :
        { state: 'held', reason: 'candidate_changed' };
    },
  });
  assert.deepEqual(queries, ['Example', 'English Alias']);
  assert.equal(result.state, 'preflight');
  assert.equal(result.searchQuery, 'English Alias');
  assert.equal(result.identityTitle, 'Example');
});

test('a long canonical title preflights only its verified short alias', async () => {
  const queries = [];
  const aliasCandidate = { ...candidate,
    title: 'Short Alias - 01' };
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: aliasCandidate, readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: 'L'.repeat(121) }),
    releaseQueries: async ({ anidbId }) => {
      assert.equal(anidbId, 42);
      return ['Short Alias'];
    },
    prepare: async ({ query }) => {
      queries.push(query);
      return { ...prepared, files: [{ name: 'Short Alias - 01.mkv', size: 1_000 }] };
    },
  });
  assert.deepEqual(queries, ['Short Alias']);
  assert.equal(result.state, 'preflight');
  assert.equal(result.searchQuery, 'Short Alias');
  assert.deepEqual(result.episodeIds, [1001]);
});

test('a long canonical title without a verified short alias cannot fetch a torrent', async () => {
  let providerCalls = 0;
  const result = await previewRequestCandidate({ requestId: 4,
    candidate, readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: 'L'.repeat(121) }),
    releaseQueries: async () => ['X', 'Y'.repeat(121)],
    prepare: async () => { providerCalls++; return prepared; },
  });
  assert.deepEqual(result, { state: 'held', reason: 'release_title_mismatch' });
  assert.equal(providerCalls, 0);
});

test('preflight labels passive extras as exclusions, not episode evidence', async () => {
  const result = await previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => ({ ...prepared, files: [...prepared.files,
      { name: 'Example/readme.nfo', size: 20 },
      { name: 'Example/cover.jpg', size: 100 },
      { name: 'Example/01.ass', size: 80 }] }),
  });
  assert.equal(result.state, 'preflight');
  assert.deepEqual(result.episodeIds, [1001]);
  assert.deepEqual(result.subtitles, [{ name: 'Example/01.ass', size: 80 }]);
  assert.deepEqual(result.filesToExclude, [
    { name: 'Example/readme.nfo', size: 20 },
    { name: 'Example/cover.jpg', size: 100 },
  ]);
});

test('changed request or catalogue blocks before torrent-byte retrieval', async () => {
  let calls = 0;
  for (const change of [{ request: null },
    { request: { ...request, status: 'cancelled' } },
    { detail: { ...detail, restricted: null } },
    { detail: { ...detail, episodes: detail.episodes.slice(1), total: 1 } }]) {
    const result = await previewRequestCandidate({ requestId: 4, candidate,
      readRequest: () => change.request === undefined ? request : change.request,
      loadDetail: async () => change.detail ?? detail,
      prepare: async () => { calls++; return prepared; } });
    assert.equal(result.state, 'held');
  }
  assert.equal(calls, 0);
});

test('real metainfo path reads only Prowlarr and never submits the prepared form', async () => {
  const info = Buffer.from('d6:lengthi1000e4:name11:Example.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
  const torrent = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
  const movieCandidate = { guid: 'release-1', indexerId: 3,
    title: 'Example Movie', size: 1000 };
  const proxy = 'http://prowlarr.internal:9696/3/download?apikey=syntheticKey&link=abc123&file=Example';
  const calls = [];
  const result = await previewRequestCandidate({ requestId: 4,
    candidate: movieCandidate,
    readRequest: () => ({ ...request, kind: 'movie', episodeIds: [1001] }),
    loadDetail: async () => ({ ...detail, kind: 'movie' }),
    prepare: (input) => prepareStoppedCandidate({
      baseUrl: 'http://prowlarr.internal:9696/', apiKey: 'syntheticKey',
      indexerIds: [3], ...input,
      fetchImpl: async (url) => {
        calls.push(new URL(url).pathname);
        return calls.length === 1
          ? Response.json([{ ...movieCandidate, protocol: 'torrent', downloadUrl: proxy }])
          : new Response(torrent, { headers: { 'content-type': 'application/x-bittorrent' } });
      },
    }),
  });
  assert.deepEqual(calls, ['/api/v1/search', '/3/download']);
  assert.equal(result.state, 'preflight');
  assert.equal(result.torrentHash, createHash('sha1').update(info).digest('hex'));
  assert.equal(result.downloadStarted, false);
  assert.equal(result.registeredInAniDb, false);
  assert.equal(JSON.stringify(result).includes('form'), false);
});

test('complete absolute packs treat a consistent same-anime preview shift as uncertain, never registered', async()=>{
 for(const [count,start]of [[4,25],[6,101]]){
  const episodes=Array.from({length:count},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Episode '+(i+1)}));
  const files=episodes.map((ep,i)=>({name:`Example - ${start+i}.mkv`,size:1000}));
  const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example Season 2'},
   readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id)}),
   readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===42?[{anidbId:43,title:'Earlier Example',relation:'prequel'}]:[]}),
   loadDetail:async({anidbId})=>anidbId===42?({...detail,total:count,episodes}):({...detail,anidbId:43,title:'Earlier Example',total:start-1,episodes:Array.from({length:start-1},(_,i)=>({id:5001+i,number:i+1,type:'Episode',title:'Earlier '+(i+1)}))}),
   prepare:async()=>({...prepared,totalBytes:count*1000,files}),
   offlineLookup:async({filename})=>{const number=Number(/- (\d+)/.exec(filename)[1])-start+1-2;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,
    ID:number>0?`offline://42-${1000+number}`:null,CrossReferences:number>0?[{AnidbAnimeID:42,AnidbEpisodeID:1000+number,PercentageStart:0,PercentageEnd:100}]:[]}};}});
  assert.equal(result.state,'preflight',JSON.stringify(result));assert.equal(result.shokoPreview,'uncertain');assert.equal(result.shokoPreviewConflict,'absolute_number_offset');assert.equal(result.registeredInAniDb,false);
  assert.deepEqual(result.files.map(f=>f.episodeIds),episodes.map(e=>[e.id]));
 }
});

test('absolute preview conflicts still reject different anime, mixed shifts and invalid evidence',async()=>{
 const episodes=Array.from({length:4},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Episode '+(i+1)}));
 for(const mode of ['different_anime','mixed_shift','wrong_filename','unknown_episode','special_episode','single_prediction']){
 const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example Season 2'},
  readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id)}),loadDetail:async()=>({...detail,total:mode==='special_episode'?5:4,episodes:mode==='special_episode'?[...episodes,{id:2001,number:1,type:'Special',title:'Special'}]:episodes}),
  prepare:async()=>({...prepared,totalBytes:4000,files:episodes.map((e,i)=>({name:`Example - ${25+i}.mkv`,size:1000}))}),
  offlineLookup:async({filename})=>{const n=Number(/- (\d+)/.exec(filename)[1])-24;if(mode==='single_prediction'&&n<4)return{status:200,release:{CrossReferences:[]}};const id=mode==='unknown_episode'?9999:mode==='special_episode'?2001:1000+(mode==='mixed_shift'&&n===4?2:Math.max(1,n-2));const anime=mode==='different_anime'?43:42;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:mode==='wrong_filename'?'Other.mkv':filename,ID:`offline://${anime}-${id}`,CrossReferences:[{AnidbAnimeID:anime,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};}});
 assert.equal(result.state,'held',mode);assert.equal(result.reason,'shoko_preview_wrong_identity',mode);
 }
});


test('a first installment cannot infer an absolute offset from count and base title alone', async()=>{
 const ids=Array.from({length:12},(_,i)=>1001+i);
 const first={...detail,total:12,episodes:ids.map((id,i)=>({id,number:i+1,type:'Episode',title:'Episode '+(i+1)}))};
 const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example 13-24 Complete Batch WEB 1080p',size:12000},
 readRequest:()=>({...request,episodeIds:ids}),loadDetail:async()=>first,
 readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:43,title:'Example Second Season',relation:'sequel'}]}),
 prepare:async()=>({...prepared,totalBytes:12000,files:ids.map((_,i)=>({name:'Example - '+(13+i)+'.mkv',size:1000}))}),
 offlineLookup:async()=>({status:200,release:{CrossReferences:[]}})});
 assert.equal(result.state,'held');assert.equal(result.reason,'absolute_numbering_unverified');
});

test('optional pack bonuses have their own identity while ambiguous extras do not block the season',async()=>{
 const meta={...detail,total:3,episodes:[...detail.episodes,{id:2001,number:1,type:'Special',title:'OVA'}]};
 const files=[...prepared.files,{name:'Extras/Example OVA 1.mkv',size:5},{name:'Extras/Unknown OVA 2.mkv',size:5}];
 const result=await previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,loadDetail:async()=>meta,
  readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),readBonusOwnership:async()=>({state:'missing'}),
  prepare:async()=>({...prepared,files}),offlineLookup:async({filename})=>filename.includes('Unknown')?{status:204}:{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:`offline://42-${filename.includes('OVA')?2001:1001}`,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:filename.includes('OVA')?2001:1001,PercentageStart:0,PercentageEnd:100}]}}});
 assert.equal(result.state,'preflight',JSON.stringify(result));assert.deepEqual(result.episodeIds,[1001]);assert.equal(result.files.length,1);assert.equal(result.bonusFiles.length,1);assert.equal(result.bonusFiles[0].anidbId,42);assert.deepEqual(result.bonusFiles[0].episodeIds,[2001]);assert.equal(result.skippedBonuses[0].name,'Extras/Unknown OVA 2.mkv');
});

test('a separately numbered Special has the same optional proof at the pack root and under Extras', async () => {
  const metadata = { ...detail, total: 3, episodes: [...detail.episodes,
    { id: 2021, number: 21, type: 'Special', title: 'Special 21' }] };
  for (const folder of ['', 'Extras/']) {
    const bonusName = folder + 'Example.S00E21v2.mkv';
    const files = [...prepared.files, { name: bonusName, size: 100 }];
    const result = await previewRequestCandidate({ requestId: 4, candidate,
      readRequest: () => request, loadDetail: async () => metadata,
      prepare: async () => ({ ...prepared, files, totalBytes: 1_100 }),
      readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
      readBonusOwnership: async () => ({ state: 'missing' }),
      offlineLookup: async ({ filename }) => {
        const episode = filename.includes('S00E21') ? 2021 : 1001;
        return { status: 200, release: { ProviderName: 'Offline Importer',
          IsCorrupted: false, OriginalFilename: filename, ID: `offline://42-${episode}`,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episode,
            PercentageStart: 0, PercentageEnd: 100 }] } };
      },
    });
    assert.equal(result.state, 'preflight', JSON.stringify(result));
    assert.deepEqual(result.episodeIds, [1001]);
    assert.deepEqual(result.bonusFiles?.map(({ name, episodeIds }) => [name, episodeIds]),
      [[bonusName, [2021]]]);
  }
});

test('only independently separable, noncontradictory numbered Specials can be excluded', async () => {
  const metadata = { ...detail, total: 4, episodes: [...detail.episodes,
    { id: 2021, number: 21, type: 'Special', title: 'Special 21' },
    { id: 2022, number: 22, type: 'Special', title: 'Special 22' }] };
  for (const [name, prediction, expected] of [
    ['Example.S00E21.mkv', null, 'preflight'],
    ['Example.S00E21.mkv', 2022, 'shoko_preview_wrong_identity'],
    ['Extras/Example.S00E21.mkv', 2022, 'shoko_preview_wrong_identity'],
    ['Specials/Example.S00E21.mkv', 2022, 'shoko_preview_wrong_identity'],
    ['Example.S00E21-22.mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Example.S00E21.E02.mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Example.S00E99.mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Example.S00E21 [S21E01].mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Example.S00E21 [S00E22].mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Extras/Example.S00E21 [S00E22].mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Specials/Example.S00E21-22.mkv', 2021, 'ambiguous_or_unrequested_video'],
    ['Season 21/Example.S00E21.mkv', 2021, 'related_installment_mismatch'],
    ['Extras/Season 21/Example.S00E21.mkv', null, 'related_installment_mismatch'],
  ]) {
    const files = [...prepared.files, { name, size: 100 }, { name: name.replace('.mkv', '.en.ass'), size: 10 }];
    const result = await previewRequestCandidate({ requestId: 4, candidate,
      readRequest: () => request, loadDetail: async () => metadata,
      prepare: async () => ({ ...prepared, files, totalBytes: 1_110 }),
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
        items: [{ anidbId: 43, title: 'Example Second Season', relation: 'Sequel' }] }),
      readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
      readBonusOwnership: async () => ({ state: 'missing' }),
      offlineLookup: async ({ filename }) => {
        const episode = filename === name.split('/').at(-1) ? prediction : 1001;
        return episode === null ? { status: 204 } : { status: 200, release: { ProviderName: 'Offline Importer',
          IsCorrupted: false, OriginalFilename: filename, ID: `offline://42-${episode}`,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episode,
            PercentageStart: 0, PercentageEnd: 100 }] } };
      },
    });
    assert.equal(result.state === 'preflight' ? result.state : result.reason, expected, name);
    if (expected === 'preflight') {
      assert.deepEqual(result.episodeIds, [1001]);
      assert.deepEqual(result.filesToExclude.map(file => file.name), files.slice(1).map(file => file.name));
    }
  }
});

test('a complete requested OVA pack survives bonus-looking regular filenames',async()=>{const meta={...detail,format:'OVA'};const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example OVA Complete Batch'},readRequest:()=>request,loadDetail:async()=>meta,readVideoExtensions:async()=>({state:'extensions',values:['.mkv']}),readBonusOwnership:async()=>{throw Error('main episodes are not bonuses')},prepare:async()=>({...prepared,totalBytes:2000,files:[{name:'Example OVA 01.mkv',size:1000},{name:'Example OVA 02.mkv',size:1000}]}),offlineLookup:async({filename})=>({status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+(filename.includes('01')?1001:1002),CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:filename.includes('01')?1001:1002,PercentageStart:0,PercentageEnd:100}]}})});assert.equal(result.state,'preflight',JSON.stringify(result));assert.deepEqual(result.episodeIds,[1001,1002]);assert.equal(result.files.length,2);assert.equal(result.bonusFiles,undefined);});


test('manual file inspection lists metainfo despite a rejected title without granting preflight',async()=>{
 let prepares=0;
 const options={requestId:4,candidate:{...candidate,title:'Different installment batch 1080p'},readRequest:()=>request,loadDetail:async()=>detail,prepare:async()=>{prepares++;return prepared;}};
 const ordinary=await previewRequestCandidate(options);assert.equal(ordinary.reason,'release_title_mismatch');assert.equal(prepares,0);
 const inspected=await previewRequestCandidate({...options,includeFileListing:true});
 assert.equal(inspected.state,'held');assert.equal(inspected.reason,'release_title_mismatch');assert.equal(prepares,1);
 assert.deepEqual(inspected.inspectedFiles,[{name:'Example - 01.mkv',size:1000,type:'video'}]);
 assert.equal(JSON.stringify(inspected).includes('FormData'),false);assert.equal(inspected.episodeIds,undefined);
});


test('season labels between a translated title and year need exact per-file Shoko identity',async()=>{
 const files=[{name:'Secret Shop S02E01.mkv',size:500},{name:'Secret Shop S02E02.mkv',size:500}];
 for(const mode of ['exact','missing','wrong_second']){
  let calls=0;const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'[Group] Secret Shop : Season 02 S02 [2025] Complete 1080p'},readRequest:()=>request,
   loadDetail:async()=>({...detail,title:'Himitsu no Mise (2025)'}),releaseQueries:async()=>['Himitsu no Mise (2025)','Secret Shop (2025)'],prepare:async()=>({...prepared,files}),
   offlineLookup:async({filename})=>{calls++;const id=filename.includes('01')?1001:mode==='wrong_second'?9999:1002;return mode==='missing'?{status:204}:{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};}});
  assert.equal(result.state,mode==='exact'?'preflight':'held',JSON.stringify(result));assert.equal(calls,2);if(mode==='exact'){assert.equal(result.shokoPreview,'exact');assert.deepEqual(result.episodeIds,[1001,1002]);}
 }
});

test('batch search hints pass preflight only when derived from the same-ID title',async()=>{
 for(const [sourceQuery,expected] of [['Example batch','preflight'],['Other Title batch','held']]){
  const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,sourceQuery},readRequest:()=>request,loadDetail:async()=>detail,prepare:async()=>prepared});
  assert.equal(result.state,expected);
  if(expected==='held')assert.equal(result.reason,'untrusted_release_query');
 }
});

test('a year-labelled installment uses same-ID season aliases before accepting a pack',async()=>{
  const second={...detail,title:'The Apothecary Diaries (2025)'};
  const make=title=>previewRequestCandidate({requestId:4,candidate:{...candidate,title},
    readRequest:()=>request,loadDetail:async()=>second,
    releaseQueries:async()=>['Kusuriya no Hitorigoto (2025)','Kusuriya no Hitorigoto 2nd Season','The Apothecary Diaries S2','The Apothecary Diaries'],
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:43,title:'Kusuriya no Hitorigoto',relation:'Prequel'}]}),
    prepare:async()=>({...prepared,files:[{name:'Kusuriya no Hitorigoto - 01.mkv',size:1000}]}),
    offlineLookup:async()=>({status:0})});
  const rejected=await make('[EMBER] The Apothecary Diaries (2023) (Season 1) [BDRip] [1080p]');
  assert.equal(rejected.reason,'related_installment_mismatch');
});

test('season-one labels remain valid for a first installment with a sequel',()=>{
  // Related-title matching is exercised through the full preflight.
  return previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example Season 1'},readRequest:()=>request,loadDetail:async()=>detail,
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:43,title:'Example Season 2',relation:'Sequel'}]}),prepare:async()=>prepared}).then(result=>assert.equal(result.state,'preflight'));
});

for(const [title,alias]of [['Example Season 2','Example Second Season'],['Example Final Season','Example Season 4']])test(`preflight accepts trusted textual season pack: ${title}`,async()=>{
 const stem=title.includes('Final')?title:alias;let predictions=0;const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:alias+' [1080p] [Batch]',size:2000},readRequest:()=>request,loadDetail:async()=>({...detail,title}),releaseQueries:async()=>[alias],readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{anidbId:41,title:'Example',relation:'Prequel'}]}),prepare:async()=>({...prepared,totalBytes:2000,files:[1,2].map(n=>({name:`${stem} - 0${n}.mkv`,size:1000}))}),offlineLookup:async({filename})=>{predictions++;const id=filename.includes('01')?1001:1002;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:`offline://42-${id}`,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};}});
 assert.equal(result.state,'preflight',JSON.stringify(result));assert.equal(predictions,2);assert.deepEqual(result.episodeIds,[1001,1002]);
});

test('sub-limit long-title retrieval reaches the real recovery worker only with exact episode prediction', async () => {
  const title = 'Distinctive Journey Across the Faraway Kingdom with Companions and Unexpected Adventures';
  const filename = 'Journey - 01.mkv';
  const selected = { ...candidate, title: '[Group] Distinctive Journey Across Alternate Spacing - 01 1080p Multi-Subs',
    seeders: 80, evidence: 'unverified' };
  for (const prediction of ['exact', 'unknown', 'wrong']) {
    let submitted = 0;
    const discover = createRequestCandidateDiscovery({ readRequest: () => request,
      loadDetail: async () => ({ ...detail, title }), pause: async () => {},
      searchReleases: async ({ query }) => ({ state: 'candidates',
        items: query === 'Distinctive Journey Across 01' ? [selected] : [] }) });
    const process = createAcquisitionRequestProcessor({ readRequest: () => request,
      requireReleasePolicy: true, preferShokoPreview: true,
      readRecoveredTargets: () => [1001], loadDetail: async () => ({ ...detail, title }),
      discoverCandidates: discover,
      previewCandidate: input => previewRequestCandidate({ ...input,
        readRequest: () => request, loadDetail: async () => ({ ...detail, title }),
        prepare: async () => ({ ...prepared, files: [{ name: filename, size: 1_000 }] }),
        offlineLookup: async () => prediction === 'unknown' ? { status: 204 } :
          { status: 200, release: { ProviderName: 'Offline Importer', IsCorrupted: false,
            ID: 'offline://42-1001', OriginalFilename: filename,
            CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: prediction === 'exact' ? 1001 : 1002,
              PercentageStart: 0, PercentageEnd: 100 }] } } }),
      submitCandidate: async () => { submitted++; return { state: 'stopped_observed', attemptId: 11 }; },
    });
    const result = await process({ requestId: 4 });
    assert.equal(submitted, prediction === 'exact' ? 1 : 0, prediction);
    if (prediction === 'exact') assert.equal(result.state, 'stopped_observed');
  }
});

test('broad query provenance permits only independently requested files and rejects untrusted provenance',async()=>{
 const input={requestId:4,candidate:{...candidate,title:'Example Special - 01',sourceQuery:'Example 01',targetEpisodeId:1001,targetedEpisode:true},
  readRequest:()=>({...request,episodeIds:[1001,2001]}),loadDetail:async()=>({...detail,total:3,episodes:[...detail.episodes,{id:2001,number:1,type:'Special',title:'OVA'}]}),
  prepare:async()=>({...prepared,files:[{name:'Example S00E01.mkv',size:1000}]})};
 assert.equal((await previewRequestCandidate(input)).reason,'targeted_result_wrong_episode');
 const broad=await previewRequestCandidate({...input,candidate:{...input.candidate,broadSourceQuery:'Example'}});
 assert.equal(broad.state,'preflight');assert.deepEqual(broad.episodeIds,[2001]);
 assert.equal((await previewRequestCandidate({...input,candidate:{...input.candidate,broadSourceQuery:'Other Show'}})).reason,'untrusted_release_query');
 const outside=await previewRequestCandidate({...input,candidate:{...input.candidate,broadSourceQuery:'Example'},readRequest:()=>({...request,episodeIds:[1001]})});
 assert.equal(outside.state,'held');
});

test('a filename outage never masks confirmed contradictory absolute predictions',async()=>{
 const episodes=Array.from({length:5},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Episode '+(i+1)}));
 const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example Season 2'},readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id)}),loadDetail:async()=>({...detail,total:5,episodes}),
  prepare:async()=>({...prepared,totalBytes:5000,files:episodes.map((_,i)=>({name:'Example - '+(25+i)+'.mkv',size:1000}))}),
  offlineLookup:async({filename})=>{const n=Number(/- (\d+)/.exec(filename)[1]);if(n===29)return{status:503};if(n<27)return{status:204};const id=1001;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}}}});
 assert.equal(result.reason,'shoko_preview_wrong_identity');
});

test('a canonical title change after preview retains the checked identity and retrieval query', async () => {
  const english = {...detail, title:'Voices of a Distant Star', total:1,
    episodes:[detail.episodes[0]]};
  const japanese = {...english, title:'Hoshi no Koe'};
  const single = {...request, episodeIds:[1001]};
  const selected = {...candidate, title:'Voices of a Distant Star [2002] 1080p',
    evidence:'unverified', seeders:20};
  const torrent = {...prepared, files:[{name:'Voices of a Distant Star [2002].mkv',size:1000}]};
  for (const persisted of [false,true]) {
    const saved = await previewRequestCandidate({requestId:4,candidate:selected,
      readRequest:()=>single,loadDetail:async()=>english,prepare:async()=>torrent});
    let submitted;
    const process=createAcquisitionRequestProcessor({readRequest:()=>single,
      ...(persisted?{readReleaseControl:()=>({phase:'chosen',revision:2,
        selection:{candidate:selected,preview:JSON.parse(JSON.stringify(saved))}})}:{}),
      discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,items:[selected]}),
      previewCandidate:async()=>JSON.parse(JSON.stringify(saved)),
      loadDetail:async()=>japanese,
      submitCandidate:async input=>{submitted=input;return {state:'stopped_observed',attemptId:11};}});
    assert.equal((await process({requestId:4})).state,'stopped_observed');
    assert.equal(saved.identityTitle,english.title);
    assert.equal(submitted.searchQuery,english.title);
    assert.deepEqual(submitted.plannedFiles,saved.files);
    assert.equal(submitted.expectedHash,saved.torrentHash);
  }
});

test('hydration cannot change the chosen hash, file plan or episode consent', async () => {
 const english={...detail,title:'Voices of a Distant Star',total:1,episodes:[detail.episodes[0]]};
 const selected={...candidate,title:'Voices of a Distant Star 1080p',evidence:'unverified'};
 const single={...request,episodeIds:[1001]};
 const saved=await previewRequestCandidate({requestId:4,candidate:selected,
  readRequest:()=>single,loadDetail:async()=>english,prepare:async()=>({...prepared,
   files:[{name:'Voices of a Distant Star.mkv',size:1000}]})});
 assert.equal(saved.state,'preflight');
 for(const change of [
  value=>({...value,torrentHash:'b'.repeat(40)}),
  value=>({...value,files:[{...value.files[0],size:1001}]}),
  value=>({...value,files:[{...value.files[0],name:'Another movie.mkv'}]}),
  value=>({...value,episodeIds:[1002]}),
 ]) {
  let submits=0;
  const process=createAcquisitionRequestProcessor({readRequest:()=>single,
   readReleaseControl:()=>({phase:'chosen',revision:2,selection:{candidate:selected,preview:saved}}),
   previewCandidate:async()=>change(saved),loadDetail:async()=>({...english,title:'Hoshi no Koe'}),
   discoverCandidates:async()=>{throw Error('Chosen release must stay pinned');},
   submitCandidate:async()=>{submits++;}});
  assert.equal((await process({requestId:4})).reason,'release_choice_changed');
  assert.equal(submits,0);
 }
});

test('a whole linked OVA can use a registered individual release for its exact uncovered target', async () => {
  const work = { ...request, linkedExtraWork: true };
  const catalogue = { ...detail, title: 'Example: Side Story', format: 'OVA' };
  const input = { requestId: 4, candidate: { ...candidate, title: 'Example - 25 (OVA)' },
    readRequest: () => work, loadDetail: async () => catalogue,
    prepare: async () => ({ ...prepared, files: [{ name: 'Example - 25 (OVA) [AABBCCDD].mkv', size: 1000 }] }),
    readRegisteredIdentity: async ({ file }) => file.episodeIds[0] === 1002 ? 'A'.repeat(32) : null };
  const checked = await previewRequestCandidate(input);
  assert.equal(checked.state, 'preflight', JSON.stringify(checked));
  assert.deepEqual(checked.episodeIds, [1002]);
  assert.equal(checked.files[0].registeredEd2k, 'A'.repeat(32));
  assert.equal((await previewRequestCandidate({ ...input,
    readRequest: () => ({ ...work, linkedExtraWork: false }) })).state, 'held');
});

test('fallback preflight excludes the exact files already assigned to the parent pack', async () => {
  const titles = ['Example - 01.mkv', 'Example - 02.mkv'];
  const input = { requestId: 4, candidate: { ...candidate, title: 'Example Complete Batch' },
    readRequest: () => ({ ...request, linkedExtraWork: true, packOwnedEpisodeIds: [1001] }),
    loadDetail: async () => detail,
    prepare: async () => ({ ...prepared, files: titles.map(name => ({ name, size: 500 })) }) };
  const checked = await previewRequestCandidate(input);
  assert.equal(checked.state, 'preflight', JSON.stringify(checked));
  assert.deepEqual(checked.episodeIds, [1002]);
  assert.deepEqual(checked.files.map(file => file.name), [titles[1]]);
  assert.deepEqual(checked.filesToExclude.map(file => file.name), [titles[0]]);
  const combined = await previewRequestCandidate({ ...input,
    prepare: async () => ({ ...prepared, files: [{ name: 'Example - 01-02.mkv', size: 1000 }] }) });
  assert.equal(combined.state, 'held');
});

test('a dated linked OVA rejects an explicitly different OVA edition from the same franchise', async () => {
  const input = { requestId: 4, candidate: { ...candidate,
      title: 'Example (2013) - Twilight Crossing 2012 OVA [1080p]' },
    readRequest: () => ({ ...request, linkedExtraWork: true }),
    loadDetail: async () => ({ ...detail, title: 'Example (2014)', format: 'OVA' }),
    prepare: async () => ({ ...prepared, files: [1,2].map(n => ({
      name: 'Example - 0' + n + '.mkv', size: 500,
    })) }) };
  const rejected = await previewRequestCandidate(input);
  assert.equal(rejected.state, 'held', JSON.stringify(rejected));
  for (const label of ['2012_OVA_Complete', 'OVA_2012_Complete', '2014 OVA + 2012 OVA']) {
    const verdict = await previewRequestCandidate({ ...input,
      candidate: { ...input.candidate, title: 'Example (2013) - ' + label } });
    assert.equal(verdict.state, 'held', JSON.stringify(verdict));
  }
  const accepted = await previewRequestCandidate({ ...input,
    candidate: { ...input.candidate, title: 'Example (2013) - 2014 OVA Complete [1080p]' } });
  assert.equal(accepted.state, 'preflight', JSON.stringify(accepted));
});

test('a film cannot be planned from a similarly named bonus OVA', async () => {
  const film = { ...detail, title: 'Example der Film', format: 'Movie',
    kind: 'movie', episodes: [detail.episodes[0]], total: 1 };
  const inspect = suffix => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example der Film' + suffix + ' [BD 1080p]' },
    readRequest: () => ({ ...request, kind: 'movie', episodeIds: [1001] }),
    loadDetail: async () => film,
    prepare: async () => ({ ...prepared,
      files: [{ name: 'Example der Film' + suffix + ' [AABBCCDD].mkv', size: 1000 }] }) });
  assert.equal((await inspect(' OVA')).state, 'held');
  assert.equal((await inspect('')).state, 'preflight');
});

test('an advertised exact file record for a different work blocks an otherwise matching extra', async () => {
  const otherRelease = { anidb_id: 43, anidb_episode_id: 2001, anidb_file_id: 9,
    crc32: 'AABBCCDD', ed2k: 'A'.repeat(32), size: 1000 };
  const inspectCorrespondence = createAniDbCorrespondence({
    fetchImpl: async () => Response.json([otherRelease]),
    verifyContradiction: async (expected) => {
      assert.equal(expected.animeId, 43);
      assert.deepEqual(expected.episodeIds, [2001]);
      return { state: 'accepted', fileId: 9, isCorrupted: false, coverage: [{ start: 0, end: 100 }] };
    },
  });
  const result = await previewRequestCandidate({ requestId: 4, candidate,
    readRequest: () => ({ ...request, episodeIds: [1001] }),
    loadDetail: async () => detail,
    prepare: async () => ({ ...prepared, files: [{ name: 'Example Later Work - 01 [AABBCCDD].mkv', size: 1000 }] }),
    inspectCorrespondence });
  assert.deepEqual(result, { state: 'held', reason: 'file_wrong_identity' });
});

test('a shared listing alias can be resolved by exact registration of every regular season file', async () => {
  const files = ['Example - 01 [AABBCCDD].mkv', 'Example - 02 [AABBCCEE].mkv']
    .map(name => ({ name, size: 1000 }));
  const run = (title, proof = true, verifiedAvailableEpisodeIds = []) => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title }, readRequest: () => request, loadDetail: async () => detail,
    releaseQueries: async () => ['Shared Name (2020)'],
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
      items: [{ anidbId: 43, title: 'Shared Name', aliases: ['Shared Name OAD'], relation: 'Side Story' }] }),
    prepare: async () => ({ ...prepared, files, totalBytes: 2000 }),
    verifiedAvailableEpisodeIds,
    readRegisteredIdentity: async ({ file }) => proof && file.episodeIds[0] === 1001 + files.findIndex(f => f.name === file.name)
      ? 'A'.repeat(32) : null,
  });
  const title = '[Group] Example (2020) Season 1 | Shared Name';
  const result = await run(title);
  assert.equal(result.state, 'preflight');
  assert.ok(result.files.every(file => file.registeredEd2k === 'A'.repeat(32)));
  assert.equal((await run(title, false)).reason, 'related_installment_mismatch');
  assert.equal((await run('[Group] Example (2020) Season 1 | Shared Name OAD')).reason, 'related_installment_mismatch');
  assert.equal((await run('[Group] Shared Name (2020)')).state, 'preflight');
  const remainder = await run(title, true, [1001]);
  assert.deepEqual(remainder.episodeIds, [1002]);
  assert.deepEqual(remainder.filesToExclude, [files[0]]);
  assert.deepEqual(remainder.mappingFiles, files);
});

test('a saved registered pack retains fresh digest proof when related metadata no longer collides', async () => {
  const files = ['Example - 01 [AABBCCDD].mkv', 'Example - 02 [AABBCCEE].mkv']
    .map(name => ({ name, size: 1000 }));
  const run = (proof, related = { state: 'related_titles', anidbId: 42, items: [] }, title = candidate.title) =>
    previewRequestCandidate({ requestId: 4, candidate: { ...candidate, title },
    readRequest: () => request, loadDetail: async () => detail,
    prepare: async () => ({ ...prepared, files, totalBytes: 2000 }),
    readRelatedTitles: async () => related,
    registeredEpisodeIds: [1001, 1002],
    readRegisteredIdentity: async ({ file }) => proof && file.episodeIds[0] === 1001 + files.findIndex(row => row.name === file.name)
      ? 'A'.repeat(32) : null,
  });
  const result = await run(true);
  assert.equal(result.state, 'preflight', JSON.stringify(result));
  assert.ok(result.files.every(file => file.registeredEd2k === 'A'.repeat(32)));
  assert.equal((await run(false)).reason, 'provider_unavailable');
  assert.equal((await run(true, { state: 'unavailable' })).reason, 'related_title_unavailable');
  assert.equal((await run(true, { state: 'related_titles', anidbId: 42,
    items: [{ anidbId: 43, title: 'Other Story', relation: 'Side Story' }] },
  'Example | Other Story')).reason, 'related_installment_mismatch');
});

test('standalone short work can use exact registered files from a larger franchise torrent', async () => {
  const chosen = ['Example - 13 (OVA) [AABBCCDD].mkv', 'Example - 14 (OVA) [AABBCCEE].mkv'];
  const soundtrack = { name: 'CD/Original soundtrack/01.flac', size: 500 };
  const unrequested = Array.from({ length: 31 }, (_, i) => ({
    name: 'TV/Example - ' + (i + 1) + ' [000000AA].mkv', size: 1000,
  }));
  const run = (proof = true) => previewRequestCandidate({ requestId: 4,
    candidate: { ...candidate, title: 'Example: TV and OVA Collection' },
    readRequest: () => request, loadDetail: async () => ({ ...detail, format: 'OVA' }),
    prepare: async () => ({ ...prepared, totalBytes: 33_500, files: [
      ...unrequested, ...chosen.map(name => ({ name, size: 1000 })), soundtrack,
    ] }),
    readRegisteredIdentity: async ({ file }) => {
      assert.ok(chosen.includes(file.name), 'ambiguous ordinary series files are never nominated');
      return proof && file.episodeIds[0] === 1001 + chosen.indexOf(file.name) ? 'A'.repeat(32) : null;
    },
  });
  const accepted = await run();
  assert.equal(accepted.state, 'preflight', JSON.stringify(accepted));
  assert.deepEqual(accepted.files.map(file => file.name), chosen);
  assert.deepEqual(accepted.filesToExclude.map(file => file.name), [...unrequested, soundtrack].map(file => file.name));
  assert.equal((await run(false)).state, 'held');
});

test('an exact regular residual can use a mixed pack without claiming the other files', async () => {
  const chosen = { name: '[Group] Example 01v2 [DVD][AABBCCDD].mkv', size: 1000 };
  const others = [
    { name: '[Group] Example 02 [DVD][AABBCCEE].mkv', size: 1100 },
    { name: '[Group] Example 02 alternate [DVD][AABBCCFF].mkv', size: 1200 },
    { name: '[Group] Other Story OVA [DVD][AABBCCAA].mkv', size: 1300 },
    { name: '[Group] Example Season 1 + OVA [DVD][AABBCCAB].mkv', size: 1400 },
  ];
  const run = (scope, proof, files = [chosen, ...others]) => previewRequestCandidate({
    requestId: 4, candidate: { ...candidate, title: '[Group] Example Season 1 + OVA',
      targetEpisodeId: 1001, sourceQuery: 'Example 01 DVD' },
    readRequest: () => request, loadDetail: async () => detail,
    readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42,
      items: [{ anidbId: 43, title: 'Other Story', relation: 'Side Story' }] }),
    prepare: async () => ({ ...prepared, totalBytes: files.reduce((sum, file) => sum + file.size, 0), files }),
    readRegisteredIdentity: async ({ file }) => {
      assert.ok(!others.slice(2).some(extra => extra.name === file.name), 'excluded OVA files need no registry read');
      return file.episodeIds[0] === 1001 && file.name.includes('01v2') ? proof : null;
    },
    ...scope,
  });
  const scope = { verifiedAvailableEpisodeIds: [1002] };
  for (const result of [await run(scope, 'A'.repeat(32)),
    await run({ registeredEpisodeIds: [1001] }, 'A'.repeat(32))]) {
    assert.equal(result.state, 'preflight', JSON.stringify(result));
    assert.deepEqual(result.files, [{ ...chosen, episodeIds: [1001], registeredEd2k: 'A'.repeat(32) }]);
    assert.deepEqual(result.filesToExclude, others);
  }
  assert.equal((await run({}, 'A'.repeat(32))).state, 'held');
  assert.equal((await run(scope, null)).state, 'held');
  assert.equal((await run(scope, { state: 'held', reason: 'provider_unavailable' })).reason, 'provider_unavailable');
  const duplicate = { ...chosen, name: '[Other] Example 01v2 [DVD][AABBCCBB].mkv' };
  assert.equal((await run(scope, 'A'.repeat(32), [chosen, duplicate, ...others])).reason,
    'ambiguous_or_unrequested_video');
});

test('an optional registry outage cannot veto an independently verified short-work preflight', async () => {
  const title = 'Example (2020)';
  const filename = 'Example (2020) - 01 [AABBCCDD].mkv';
  const inputs = {
    requestId: 4, candidate: { ...candidate, title: '[G] Example (2020) - 01 1080p' },
    readRequest: () => ({ ...request, episodeIds: [1001] }),
    loadDetail: async () => ({
      ...detail, title, format: 'OVA', airDate: '2020-01-01', endDate: '2020-01-01',
    }),
    readRelatedTitles: async () => ({
      state: 'related_titles', anidbId: 42,
      items: [{ anidbId: 43, title: 'Example (2021)', relation: 'SideStory' }],
    }),
    prepare: async () => ({ ...prepared, files: [{ name: filename, size: 1000 }] }),
  };
  const filenameProof = episodeId => async ({ filename: original }) => ({
    status: 200, release: { ProviderName: 'Offline Importer', IsCorrupted: false,
      ID: 'offline://42-' + episodeId, OriginalFilename: original,
      CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] },
  });
  const baseline = await previewRequestCandidate({ ...inputs, offlineLookup: filenameProof(1001) });
  assert.equal(baseline.state, 'preflight', JSON.stringify(baseline));
  let registryReads = 0;
  const readRegisteredIdentity = async () => {
    registryReads++;
    return { state: 'held', reason: 'provider_unavailable' };
  };
  const verified = await previewRequestCandidate({ ...inputs, readRegisteredIdentity, offlineLookup: filenameProof(1001) });
  assert.equal(registryReads, 1);
  assert.deepEqual(verified, baseline);
  const conflicts=[];
  const contradicted = await previewRequestCandidate({ ...inputs, readRegisteredIdentity,
    onPreviewConflict:ids=>conflicts.push(ids),offlineLookup: filenameProof(1002) });
  assert.equal(contradicted.reason, 'shoko_preview_wrong_identity');
  assert.deepEqual(conflicts,[[42,1001,42,1002]]);
  const inconclusive = await previewRequestCandidate({ ...inputs, readRegisteredIdentity, offlineLookup: async () => ({ status: 204 }) });
  assert.equal(inconclusive.reason, 'provider_unavailable');
  const pinned = await previewRequestCandidate({ ...inputs, readRegisteredIdentity,
    registeredEpisodeIds: [1001], offlineLookup: filenameProof(1001) });
  assert.equal(pinned.reason, 'provider_unavailable');
  for (const [state, reason] of [
    ['contradicted', 'file_wrong_identity'], ['unavailable', 'provider_unavailable'],
  ]) {
    const checked = await previewRequestCandidate({ ...inputs, readRegisteredIdentity,
      offlineLookup: filenameProof(1001), inspectCorrespondence: async () => ({ state }) });
    assert.equal(checked.reason, reason);
  }
});

for (const format of ['OVA', 'OAD', 'ONA']) {
  test(`a ${format} cannot accept a regular season file on the franchise alias alone`, async () => {
    const work = { ...detail, title: 'Example: Snowy Day', format, total: 1, episodes: detail.episodes.slice(0, 1) };
    const base = { requestId: 4, readRequest: () => ({ ...request, episodeIds: [1001] }),
      loadDetail: async () => work, releaseQueries: async () => ['Example'],
      readRelatedTitles: async () => ({ state: 'related_titles', anidbId: 42, items: [] }) };
    const preview = (name, releaseTitle, lookup = async () => ({ status: 204 })) =>
      previewRequestCandidate({ ...base, candidate: { ...candidate, title: releaseTitle },
        prepare: async () => ({ ...prepared, files: [{ name, size: 1000 }] }), offlineLookup: lookup });
    const foreign = await preview('Example.S07E01.Another.Story.mkv', 'Example S07E01 Another Story');
    assert.equal(foreign.reason, 'related_installment_mismatch', JSON.stringify(foreign));
    const listingCoordinate = await preview('Example Snowy Day - 01.mkv', 'Example S07E01');
    assert.equal(listingCoordinate.reason, 'related_installment_mismatch', JSON.stringify(listingCoordinate));
    const containingCoordinate = await preview('Example Season 7/Example Snowy Day - 01.mkv', 'Example Snowy Day - 01');
    assert.equal(containingCoordinate.reason, 'related_installment_mismatch', JSON.stringify(containingCoordinate));
    const listingSeason = await preview('Example Snowy Day - 01.mkv', 'Example S07');
    assert.equal(listingSeason.reason, 'related_installment_mismatch', JSON.stringify(listingSeason));
    const containingSeason = await preview('Example S7/Example Snowy Day - 01.mkv', 'Example Snowy Day - 01');
    assert.equal(containingSeason.reason, 'related_installment_mismatch', JSON.stringify(containingSeason));
    const titleProof = await preview('Example.Snowy.Day.S01E01.mkv', 'Example Snowy Day S01E01');
    assert.equal(titleProof.state, 'preflight', JSON.stringify(titleProof));
    const namedExtra = await preview('Example Snowy Day - 01.mkv', 'Example Snowy Day - 01');
    assert.equal(namedExtra.state, 'preflight', JSON.stringify(namedExtra));
    const verifiedCoordinate = await preview('Example.S02E01.mkv', 'Example S02E01', async ({ filename }) => ({
      status: 200, release: { ID: 'offline://42-1001', ProviderName: 'Offline Importer',
        IsCorrupted: false, OriginalFilename: filename,
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001, PercentageStart: 0, PercentageEnd: 100 }] },
    }));
    assert.equal(verifiedCoordinate.state, 'preflight', JSON.stringify(verifiedCoordinate));
  });
}
test('regular pack preflight drops explicit menu and promo clips but keeps contradictory coordinates', async () => {
  for (const [name, expected] of [
    ['Example - Menu 01.mkv', 'preflight'],
    ['Preview 01.mkv', 'preflight'],
    ['CM 01.mkv', 'preflight'],
    ['Example - S01E02 - Menu 01.mkv', 'held'],
    ['Example - 03 - Menu 01.mkv', 'held'],
    ['Example - 03.mkv', 'held'],
  ]) {
    const result = await previewRequestCandidate({ requestId: 4, candidate,
      readRequest: () => request, loadDetail: async () => detail,
      prepare: async () => ({ ...prepared, totalBytes: 1100,
        files: [...prepared.files, { name, size: 100 }] }),
      offlineLookup: async ({ filename }) => ({ status: 200, release: {
        ProviderName: 'Offline Importer', IsCorrupted: false, OriginalFilename: filename,
        ID: 'offline://42-1001', CrossReferences: [{
          AnidbAnimeID: 42, AnidbEpisodeID: 1001, PercentageStart: 0, PercentageEnd: 100,
        }],
      } }),
    });
    assert.equal(result.state, expected, name + ' ' + JSON.stringify(result));
    if (expected === 'preflight') assert.deepEqual(result.files.map(file => file.name), prepared.files.map(file => file.name));
  }
});

test('a tagged enclosing title does not misclassify a numbered Special as credits', async () => {
  const title = 'Takt Op. Destiny';
  const regular = { name: '[Group] Takt Op. Destiny [1080p]/Takt Op. Destiny - 01.mkv', size: 1000 };
  const metadata = { ...detail, title, total: 3, episodes: [...detail.episodes,
    { id: 2021, number: 21, type: 'Special', title: 'Special 21' }] };
  for (const [folder, expected] of [
    ['[Group] Takt Op. Destiny [1080p]', 'preflight'],
    ['[Group] Wrong Op. Destiny [1080p]', 'held'],
    ['[Group] Takt Op. Destiny [NCOP]', 'held'],
  ]) {
    const name = folder + '/Takt Op. Destiny.S00E21.mkv';
    const result = await previewRequestCandidate({ requestId: 4, candidate: { ...candidate, title: '[Group] ' + title },
      readRequest: () => request, loadDetail: async () => metadata,
      prepare: async () => ({ ...prepared, totalBytes: 1100, files: [regular, { name, size: 100 }] }),
      offlineLookup: async ({ filename }) => filename.includes('S00E21') ? { status: 204 } : { status: 200,
        release: { ProviderName: 'Offline Importer', IsCorrupted: false, OriginalFilename: filename,
          ID: 'offline://42-1001', CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
            PercentageStart: 0, PercentageEnd: 100 }] } },
    });
    assert.equal(result.state, expected, name + ' ' + JSON.stringify(result));
    if (expected === 'preflight') assert.deepEqual(result.files.map(file => file.name), [regular.name]);
  }
});
test('legacy preflight applies video and subtitle limits to the verified missing scope', async () => {
  const count = 51;
  const episodeIds = Array.from({ length: count }, (_, index) => 1001 + index);
  const catalogue = { ...detail, airDate: '2010-01-01', endDate: '2011-01-01', total: count, episodes: episodeIds.map((id, index) => ({
    id, number: index + 1, type: 'Episode', airDate: '2010-01-01', title: 'Episode ' + (index + 1),
  })) };
  const files = episodeIds.flatMap((_, index) => {
    const stem = 'Example - ' + (index + 1);
    return [{ name: stem + '.mkv', size: 1000 }, { name: stem + '.eng.ass', size: 100 }];
  });
  const options = { requestId: 4, candidate: { ...candidate, title: 'Example Complete Batch', size: 1100 * count },
    readRequest: () => ({ ...request, episodeIds }), loadDetail: async () => catalogue, today: () => '2026-12-10',
    prepare: async () => ({ ...prepared, files, totalBytes: 1100 * count }) };
  const ordinary = await previewRequestCandidate({ ...options, legacyCopy: false });
  assert.equal(ordinary.state, 'preflight', JSON.stringify(ordinary));
  assert.equal((await previewRequestCandidate({ ...options, legacyCopy: true })).reason, 'legacy_batch_limit_exceeded');
  const narrowed = await previewRequestCandidate({ ...options, legacyCopy: true,
    legacyAvailableEpisodeIds: [episodeIds[0]] });
  assert.equal(narrowed.state, 'preflight', JSON.stringify(narrowed));
  assert.deepEqual(narrowed.episodeIds, episodeIds, 'retain exact descriptor mapping for subsequent comparison');
});
test('monitored cour requires exact year, series and cour or independently verified coordinates',async()=>{
 const names=['Example Family (2026 2 Cour)','夜桜さんちの大作戦 (2026 2クール)'];
 const preview=title=>previewRequestCandidate({requestId:4,candidate:{...candidate,title,sourceQuery:'Example Family'},
   readRequest:()=>({...request,monitorFuture:true}),loadDetail:async()=>({...detail,title:names[0]}),
   releaseQueries:async()=>names,
   prepare:async()=>({...prepared,files:[{name:title+'.mkv',size:1000}]}),
   offlineLookup:async({filename})=>({status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,
      OriginalFilename:filename,ID:'offline://42-1001',CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:0,PercentageEnd:100}]}})});
 for(const name of ['Example Family (2026 2 Cour) - 01','Example Family (2026 Cour 2) - 01','[Group] Example.Family.2026.Cour.2 - 01 [1080p]','夜桜さんちの大作戦 (2026 2クール) - 01']){
   const result=await preview(name);assert.equal(result.state,'preflight',name+': '+result.reason);
   assert.deepEqual(result.episodeIds,[1001]);
 }
 for(const name of ['Example Family - 01','Example Family (2026 1 Cour) - 01','Example Family (2025 2 Cour) - 01',
   'Example Family S02E01','Example Family - 28','Example Family (2026 2 Cour) - 39','Different Sequel (2026 2 Cour) - 01']){
    assert.notEqual((await preview(name)).state,'preflight',name);
 }
});

import { openCandidateCheckCache } from '../src/acquisition/candidate-check-cache.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const seeders of [3,4,5,10]) for (const count of [1,4,12]) {
  test('completed pack retains threshold across worker restart '+seeders+'/'+count, async t=>{
    const episodes=Array.from({length:12},(_,i)=>({id:1001+i,type:'Episode',number:i+1,title:'Story '+(i+1)}));
    const full={...detail,total:12,episodes,airDate:'2020-01-01',endDate:'2020-04-01'};
    const req={...request,episodeIds:episodes.slice(0,count).map(e=>e.id)};
    const pack={...candidate,title:'Example (01-12) [Batch] 1080p',size:12000,evidence:'unverified',seeders};
    const files=episodes.map(e=>({name:'Example - '+String(e.number).padStart(2,'0')+'.mkv',size:1000}));
    const dir=mkdtempSync(join(tmpdir(),'pack-'));
    const open=()=>openCandidateCheckCache(join(dir,'cache.sqlite'));
    let cache=open(),submitted,hits=0;
    t.after(()=>{cache.close();rmSync(dir,{recursive:true,force:true});});
    const input={request:req,candidate:pack};
    const inspect=async()=>{
      const hit=cache.get(input);
      if(hit){hits++;return {...hit,cacheHit:true};}
      const result=await previewRequestCandidate({requestId:4,candidate:pack,readRequest:()=>req,
        loadDetail:async()=>full,prepare:async()=>({...prepared,files,totalBytes:12000})});
      cache.put({...input,result});
      return result;
    };
    const turn=createAcquisitionRequestProcessor({readRequest:()=>req,requireReleasePolicy:true,
      preferShokoPreview:true,preferRegisteredCorrespondence:true,loadDetail:async()=>full,
      discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',
        seasonPolicy:{older:true},items:[pack]}),previewCandidate:inspect,
      submitCandidate:async x=>{submitted=x;return {state:'stopped_observed',attemptId:1};}});
    let result=await turn({requestId:4});
    cache.close();cache=open();
    for(let i=0;i<4&&!submitted;i++)result=await turn({requestId:4,candidateOffset:result.nextCandidateOffset??0,
      candidateFingerprint:result.nextCandidateFingerprint});
    assert.ok(hits,JSON.stringify(result));
    assert.equal(submitted?.minimumSeeders,3,JSON.stringify(result));
    assert.equal(submitted.requireCompleteSeason,true);
    assert.deepEqual(submitted.episodeIds,req.episodeIds);
    assert.equal(submitted.plannedFiles.length,count);
  });
}
for(const label of ['[NCED]','[NCOP]','[Sample]','[Trailer]','[Preview]','- Creditless Opening',
  '(Textless Ending)','- Promotional Video','[Menu]','- Sample','- Preview','- PV']) {
  test('ordinary numbered release excludes '+label,async()=>{
    const result=await previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,
      loadDetail:async()=>detail,prepare:async()=>({...prepared,files:[{name:'Example - 01 '+label+'.mkv',size:1000}]})});
    assert.equal(result.state,'held',JSON.stringify(result));
  });
}

for(const [states,expected] of [[['likely','previously_verified'],'second'],[['unknown','partial'],'second'],[['unknown','likely'],'second']]){
 test('worker recognition tier '+states.join('/'),async()=>{
   let chosen;
   const items=states.map((_,i)=>({...candidate,title:'Example 01-02 [Batch] 1080p',
     guid:i?'second':'first',seeders:i?10:15,evidence:'unverified'}));
   const process=createAcquisitionRequestProcessor({readRequest:()=>request,requireReleasePolicy:true,
     preferShokoPreview:true,preferRegisteredCorrespondence:true,loadDetail:async()=>detail,
     discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:42,releaseState:'completed',items}),
     previewCandidate:async({candidate:c})=>{
       const state=states[c.guid==='first'?0:1];
       const files=request.episodeIds.map((id,i)=>({name:'Example - 0'+(i+1)+'.mkv',size:500,episodeIds:[id]}));
       return {state:'preflight',requestId:4,anidbId:42,episodeIds:request.episodeIds,files,
         torrentHash:'a'.repeat(40),completeSeason:true,correspondence:{files:files.map((f,i)=>({...f,
           state:state==='partial'?(i?'unknown':'likely'):state}))}};
     },submitCandidate:async x=>{chosen=x.candidate.guid;return {state:'stopped_observed',attemptId:1};}});
   const first=await process({requestId:4});
   if(!chosen)await process({requestId:4,candidateFingerprint:first.nextCandidateFingerprint});
   assert.equal(chosen,expected);
 });
}

test('clip labels are excluded without dropping story captions or the regular episode',async()=>{
  for (const title of ['A Preview of Tomorrow','The Trailer Park','Menu for Two','Sample Collection']) {
    const name='Example - 01 - '+title+'.mkv';
    const result=await previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,
      loadDetail:async()=>detail,prepare:async()=>({...prepared,totalBytes:1100,files:[
        {name,size:1000},{name:'Example - 01 [Trailer].mkv',size:100}]})});
    assert.equal(result.state,'preflight',JSON.stringify(result));
    assert.deepEqual(result.files.map(f=>f.name),[name]);
  }
});
test('a positive filename prediction cannot convert credits into a regular episode',async()=>{
  const filename='Example - 01 [NCOP].mkv';
  const result=await previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,
    loadDetail:async()=>detail,prepare:async()=>({...prepared,files:[{name:filename,size:1000}]}),
    offlineLookup:async()=>({status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,
      OriginalFilename:filename,ID:'offline://42-1001',CrossReferences:[{AnidbAnimeID:42,
        AnidbEpisodeID:1001,PercentageStart:0,PercentageEnd:100}]}})});
  assert.equal(result.state,'held');
});

test('season search hint can be replayed only at the requested coordinate and never proves the file',async()=>{
  const releaseQueries=async()=>[];
  releaseQueries.linkedNames=()=>['Example.S02E02.mkv','Example.S02E03.mkv'];
  const run=(query,file,title=candidate.title)=>previewRequestCandidate({requestId:4,candidate:{...candidate,title,
    targetEpisodeId:1001,sourceQuery:query},readRequest:()=>request,
    loadDetail:async()=>({...detail,format:'TV Series'}),releaseQueries,
    offlineLookup:async({filename})=>({status:200,release:{ProviderName:'Offline Importer',
      IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-1001',CrossReferences:[{
        AnidbAnimeID:filename===prepared.files[0].name?42:41,AnidbEpisodeID:1001,PercentageStart:0,PercentageEnd:100}]}}),
    prepare:async()=>({...prepared,files:[{name:file,size:1000}]})});
  const good=await run('Example S02E01','Example - 01.mkv');assert.equal(good.state,'preflight',JSON.stringify(good));
  assert.equal((await run('Example S01E01','Example - 01.mkv')).reason,'untrusted_release_query');
  assert.equal((await run('Example S02E01','Different Show - 01.mkv')).reason,'shoko_preview_wrong_identity');
  assert.notEqual((await run('Example S02E01','Different Show - 01.mkv','Different Show - 01')).state,'preflight');
});

import {createMetadataLimiter} from '../src/web/metadata-limiter.mjs';

for (const stage of ['extensions','related','prediction']) test('local reader contention is not a provider verdict at '+stage,async()=>{
  const limiter=createMetadataLimiter(),cache=new Map();
  let release,reads=0;
  const occupied=limiter.run(()=>new Promise(resolve=>{release=resolve}));
  const read=(name,value)=>stage===name ? limiter.run(()=>{reads++;return value}) : value;
  const run=()=>previewRequestCandidate({requestId:4,candidate,
    readRequest:()=>request,loadDetail:async()=>detail,prepare:async()=>prepared,
    readVideoExtensions:()=>read('extensions',{state:'extensions',values:['.mkv']}),
    readRelatedTitles:()=>read('related',{state:'related_titles',anidbId:42,items:[]}),
    offlineCache:cache,offlineLookup:()=>read('prediction',{status:204})});
  const denied=await run();
  release();await occupied;
  assert.equal(denied.reason,'metadata_reader_busy',JSON.stringify(denied));
  assert.equal(denied.readerBusy,true);
  assert.equal(reads,0);
  assert.equal((await run()).state,'preflight');
  assert.equal(reads,1);
});
test('a real settings error still counts as an unavailable provider',async()=>{
  const result=await previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,
    loadDetail:async()=>detail,prepare:async()=>prepared,readVideoExtensions:async()=>({state:'unavailable'})});
  assert.equal(result.reason,'shoko_settings_unavailable');
  assert.ok(!result.readerBusy);
});

test('extension admission keeps the same candidate on the fifteen-second durable retry', async t=>{
  const fs=await import('node:fs/promises');
  const root=await fs.mkdtemp((await import('node:path')).join((await import('node:os')).tmpdir(),'negev-extension-'));
  const file=root+'/test.sqlite';
  const {openRequestLedger}=await import('../src/requests/request-ledger.mjs');
  const {openAcquisitionRequestQueue,createAcquisitionPageWorker}=await import('../src/acquisition/acquisition-request-queue.mjs');
  const ledger=openRequestLedger(file);
  const {requestId}=ledger.submit({requesterId:1,requestKey:'admit',nowMs:1,intent:{state:'ready',
    anidbId:42,kind:'series',episodeIds:[1001],monitorFuture:false}});
  let queue=openAcquisitionRequestQueue(file),time=1000,release,reads=0;
  t.after(async()=>{queue.close();ledger.close();await fs.rm(root,{recursive:true,force:true})});
  const limiter=createMetadataLimiter(),block=limiter.run(()=>new Promise(resolve=>{release=resolve}));
  const seen=[],chosen=[];
  const readRequest=()=>({...request,id:requestId,episodeIds:[1001]});
  const offer={...candidate,title:'[Team] Example - 01 [1080p]',seeders:10,evidence:'unverified'};
  const run=()=>createAcquisitionPageWorker({queue,limit:1,now:()=>time,
    processRequest:createAcquisitionRequestProcessor({adaptive:true,requireReleasePolicy:true,
      readRequest,loadDetail:async()=>detail,discoverCandidates:async()=>({state:'candidates',requestId,anidbId:42,
        releaseState:'airing',items:[offer]}),
      previewCandidate:async({candidate:c})=>{
        seen.push(c.guid);
        return previewRequestCandidate({requestId,candidate:c,readRequest,loadDetail:async()=>detail,
          prepare:async()=>prepared,readVideoExtensions:()=>limiter.run(()=>{
            reads++;return {state:'extensions',values:['.mkv']}}),offlineLookup:async()=>({status:204})});
      },submitCandidate:async({candidate:c})=>{chosen.push(c.guid);return {state:'held',reason:'shoko_metadata_missing'}}})
    }).runOnce({priorityRequestId:requestId});
  const first=await run();release();await block;
  assert.equal(first.results[0].reason,'metadata_reader_busy',JSON.stringify(first));
  queue.close();queue=openAcquisitionRequestQueue(file);
  assert.equal(queue.getResult(requestId).nextDueMs,16000);
  time=15999;await run();assert.equal(seen.length,1);assert.equal(reads,0);
  time=16000;const final=await run();
  assert.deepEqual(seen,[offer.guid,offer.guid]);
  assert.equal(reads,1);
  assert.deepEqual(chosen,[offer.guid],JSON.stringify(final));
});

test('exact single mapping skips predictions only under a current claim',async()=>{
 const {openCandidateCheckCache}=await import('../src/acquisition/candidate-check-cache.mjs');
 const cache=openCandidateCheckCache(':memory:');
 try{
  let owned=true,reads=0, descriptor=prepared,numbering,current=detail;
  const run=()=>previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,
    loadDetail:async()=>current,prepare:async()=>descriptor,
    skipDescriptor:(prepared,stamp)=>{numbering=stamp;return cache.singleTarget({request,candidate,prepared,numbering})===1001&&owned},
    readVideoExtensions:async()=>{reads++;return {state:'extensions',values:['.mkv']}},
    offlineLookup:async()=>({status:204})});
  const result=await run();
  assert.equal(result.state,'preflight',result.reason);
  cache.invalidateTitle(42);
  cache.rememberSingle({request,candidate,result,numbering});
  assert.equal((await run()).reason,'single_already_owned');
  assert.equal(reads,1);
  owned=false;
  assert.equal((await run()).state,'preflight');
  owned=true;
  descriptor={...prepared,expected:{hash:'b'.repeat(40)}};
  assert.equal((await run()).state,'preflight');
  assert.equal(reads,3);
  descriptor=prepared;current={...detail,episodes:detail.episodes.map(e=>({...e,number:3-e.number}))};
  assert.deepEqual((await run()).episodeIds,[1002]);
 }finally{cache.close()}
});

test('claimed immutable singles survive restart without repeated metainfo, changed scope still inspects',async t=>{
 const {openCandidateCheckCache}=await import('../src/acquisition/candidate-check-cache.mjs');
 const {searchReleaseCandidates}=await import('../src/acquisition/prowlarr-search.mjs');
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'owned-preview-')),path=join(dir,'checks.sqlite');
 let now=100,cache=openCandidateCheckCache(path,{now:()=>now});
 t.after(async()=>{cache.close();await rm(dir,{recursive:true,force:true})});
 const items=Array.from({length:14},(_,i)=>({...candidate,guid:'team-'+i,protocol:'torrent',
   seeders:9,infoHash:(i+10).toString(16).padStart(40,'A')}));
 const listings=async()=> (await searchReleaseCandidates({query:'Example',indexerIds:[7],baseUrl:'http://prowlarr.internal:9696',
   apiKey:'synthetic',includeProxyUrl:true,fetchImpl:async()=>Response.json(items)})).items;
 let owned=true,reads=0,extensions=0,current=detail;
 async function run(offer){
   let numbering;
   const result=await previewRequestCandidate({requestId:4,candidate:offer,readRequest:()=>request,
    loadDetail:async()=>current,prepare:async()=>{reads++;return {...prepared,expected:{hash:items.find(r=>r.guid===offer.guid)?.infoHash.toLowerCase()??prepared.expected.hash}}},
    skipDescriptor:(prepared,stamp)=>{numbering=stamp;return cache.singleTarget({request,candidate:offer,prepared,numbering})===1001&&owned},
    readVideoExtensions:async()=>{extensions++;return {state:'extensions',values:['.mkv']}},
    offlineLookup:async()=>({status:204})});
   if(result.state==='preflight')cache.rememberSingle({request,candidate:offer,result,numbering});
   return result;
 }
 for(const offer of await listings())assert.equal((await run(offer)).state,'preflight');
 assert.equal(reads,14);
 cache.close();cache=openCandidateCheckCache(path,{now:()=>now});
 now+=1800000;
 for(const offer of (await listings()).reverse())assert.equal((await run(offer)).reason,'single_already_owned');
 assert.equal(extensions,14);assert.equal(reads,14);
 const [offer]=await listings();
 owned=false;assert.equal((await run(offer)).state,'preflight');owned=true;
 current={...detail,episodes:detail.episodes.map(e=>({...e,number:3-e.number}))};
 assert.deepEqual((await run(offer)).episodeIds,[1002]);current=detail;
 for(const infoHash of [undefined,'b'.repeat(40),'malformed'])await run({...offer,infoHash});
 assert.equal(reads,19);
 cache.invalidateTitle(42);await run(offer);assert.equal(reads,20);
});

test('inspection diagnostics keep descriptor coverage separate from listing hints',async()=>{
 const rows=[];
 const inspect=async(files,report=(...data)=>rows.push(data))=>previewRequestCandidate({
   requestId:4,candidate,readRequest:()=>request,loadDetail:async()=>detail,
   prepare:async()=>({...prepared,files}),onDescriptor:report});
 const one=await inspect(prepared.files);
 assert.equal(one.state,'preflight');
 assert.deepEqual(rows[0],[1,1,0,1000,1,1]);
 const unrelated=[{name:'Other S01E08.mkv',size:950},{name:'Other S01E08.ass',size:50}];
 const held=await inspect(unrelated);
 assert.equal(held.state,'held');
 assert.deepEqual(rows[1],[2,1,1,1000,8,0]);
 assert.deepEqual(await inspect(unrelated,()=>{throw Error('not recorded')}),held);
 await inspect([{name:'01.mkv',size:500},{name:'02.mkv',size:500}]);
 assert.deepEqual(rows[2],[2,2,0,1000,0,0]);
});

test('fresh title holds separate member conflicts from pack labels without reporting names',async()=>{
 const inspect=async(title,names,callback)=>{
  const observations=[];
  const value=await previewRequestCandidate({requestId:4,candidate:{...candidate,title},
    readRequest:()=>request,loadDetail:async()=>({...detail,format:'TV Series',episodeCount:2,airDate:'2023-01-01'}),
    prepare:async()=>({...prepared,files:names.map(name=>({name,size:1000/names.length}))}),
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
    offlineLookup:async()=>({status:204}),
    onTitleHold:callback??((...counts)=>observations.push(counts))});
  return [value,observations];
 };
 for(const [title,names,shape] of [
   ['Example S01E01',['Different Name S01E01.mkv'],[6,1,1,1,1,0,2]],
   ['Example S01E01 WEB-DL',['Example S01E01 BluRay.mkv'],[4,1,1,1,1,1,2]],
   ['Example Rival S01 (01-02) [1080p]',['Example S01E02.mkv','Example S01E01.mkv'],[3,2,2,1,2,2,0]]
 ]){
   const [value,observations]=await inspect(title,names);
   assert.equal(value.reason,'release_title_mismatch',JSON.stringify(value));
   assert.deepEqual(observations,[shape],title);
   assert.deepEqual((await inspect(title,names,()=>{throw Error('ignore')}))[0],value);
 }
 const [ok,events]=await inspect('Example S01E01',['Example S01E01.mkv']);
 assert.equal(ok.state,'preflight');
 assert.deepEqual(events,[]);
});

for (const first of [1,7]) test('multi-file title veto reports its exact stage before prediction, first='+first,async()=>{
 const episodes=Array.from({length:12},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson'}));
 const pad=n=>String(n).padStart(2,'0');
 for(const [prefix,source,phase] of [['Different Name','',6],['Example (2021)','',5],['Example',' BluRay',4]]){
  const files=Array.from({length:6},(_,i)=>({name:prefix+' S01E'+pad(first+i)+source+'.mkv',size:1000}));
  let calls=0;
  const check=onTitleHold=>previewRequestCandidate({requestId:4,onTitleHold,
    candidate:{...candidate,size:6000,title:'Example S01 ('+pad(first)+'-'+pad(first+5)+') [1080p WEB-DL]'},
    readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id)}),
    loadDetail:async()=>({...detail,episodes,total:12,format:'TV Series',episodeCount:12,airDate:'2023-01-01'}),
    prepare:async()=>({...prepared,totalBytes:6000,files}),
    readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),
    offlineLookup:async()=>{calls++;return {status:204}}});
  const rows=[];
  const value=await check((...counts)=>rows.push(counts));
  assert.equal(value.reason,'release_title_mismatch',prefix);
  assert.deepEqual(rows,[[phase,6,6,first,first+5,phase===4?6:0,0]],prefix);
  assert.deepEqual(await check(()=>{throw Error('ignore')}),value);
  assert.equal(calls,0);
 }
});

test('single video ambiguity records a bounded shape without changing the decision',async()=>{
 for(const [name,shape] of [['Anonymous.mkv',1],['S00E02.mkv',2],['S01E02 S01E09.mkv',3],
   ['02 [2A42F123].mkv',4],['01-02.mkv',5],['02 [NOTACRC].mkv',1]]){
   let row;
   const inspect=onDescriptor=>previewRequestCandidate({requestId:4,candidate,readRequest:()=>request,
     loadDetail:async()=>detail,prepare:async()=>({...prepared,files:[{name,size:1000}]}),onDescriptor});
   const result=await inspect((...args)=>{row=args;});
   assert.deepEqual(row,[1,1,0,1000,0,0,shape],name);
   assert.deepEqual(await inspect(()=>{throw Error('diagnostic unavailable')}),result);
 }
});
for(const [label,reason,english] of [
 ['English Dub Only','english_dub_only',false],
 ['Dual Audio] [English Dub Only','english_dub_only',false],
 ['No Japanese Audio','incompatible_audio',false],
 ['No English Subs','no_english_subtitles',true],
 ['English Dub Only',null,true],
 ['Dual Audio',null,false]
])test('manual inspection and automatic preflight share the listing verdict '+label+' consent '+english,async()=>{
 for(const includeFileListing of [true,false]){
  const result=await previewRequestCandidate({requestId:4,candidate:{...candidate,title:'Example - 01 ['+label+']',
    selectionPolicy:{allowEnglishDub:english}},readRequest:()=>request,loadDetail:async()=>detail,
    prepare:async()=>prepared,includeFileListing,offlineLookup:async()=>({status:204})});
  assert.equal(result.state,reason?'held':'preflight',JSON.stringify(result));
  if(reason)assert.equal(result.reason,reason);
  if(includeFileListing&&reason)assert.ok(result.inspectedFiles?.length);
 }
});

test('a corrective preflight excludes unrelated opaque descriptors before identity work',async()=>{
  let probes=0,predictions=0;
  const check=correctionHash=>previewRequestCandidate({requestId:4,candidate,
    readRequest:()=>request,loadDetail:async()=>detail,correctionHash,registeredEpisodeIds:[1001],
    prepare:async()=>({...prepared,files:[{name:'Example - 01 [12345678].mkv',size:1000}]}),
    offlineLookup:async()=>{predictions++;return {status:204}},
    readRegisteredIdentity:async()=>{probes++;return 'A'.repeat(32)}});
  assert.equal((await check('b'.repeat(40))).reason,'preflight_torrent_changed');
  assert.deepEqual([probes,predictions],[0,0]);
  const result=await check(prepared.expected.hash);
  assert.equal(result.state,'preflight',JSON.stringify(result));
  assert.equal(probes,1);
  assert.equal(result.files[0].registeredEd2k,'A'.repeat(32));
});
