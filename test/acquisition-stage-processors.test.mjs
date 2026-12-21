import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcquisitionStageProcessors } from
  '../src/acquisition/acquisition-stage-processors.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openHandoffLedger } from '../src/acquisition/handoff-ledger.mjs';
import { openAcquisitionPipeline } from '../src/acquisition/acquisition-pipeline.mjs';
import { openAcquisitionRuntime } from '../src/acquisition/acquisition-runtime.mjs';
import { makeBytePacer } from '../src/identity/read-pacer.mjs';
import { ED2K_CHUNK_SIZE, ed2kBuffer } from '../src/identity/ed2k.mjs';
import { evaluateHandoffEvidence } from '../src/acquisition/handoff-evidence.mjs';

const info = Buffer.from('d6:lengthi1000e4:name6:01.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
const torrentBytes = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
const torrentHash = createHash('sha1').update(info).digest('hex');

const request = { id: 1, status: 'held', anidbId: 42,
  kind: 'movie', episodeIds: [1001] };
const options = (calls) => ({
  requests: { getRequest: (id) => { calls.push(`request:${id}`); return request; } },
  acquisitions: { getAttempt: () => null },
  handoffs: { getHandoff: () => null },
  discoverCandidates: async ({ requestId }) => {
    calls.push('search');
    return { state: 'candidates', requestId, anidbId: 42, items: [] };
  },
  previewCandidate: async () => { throw Error('no candidate'); },
  loadDetail: async () => { throw Error('no detail'); },
  releaseQueries: async () => [],
  readEvidence: async () => { throw Error('no availability read'); },
  readPublicCoverage: () => ({ verifiedTargets: 0, targetCount: 1 }),
  publicSections: { episode: [102], movie: [123] },
  prowlarr: { baseUrl: 'http://prowlarr:9696/', apiKey: 'synthetic',
    indexerIds: [1] },
  stagingHostPath: '/srv/negev/staging',
  holdingRoot: '/srv/negev/holding', importRoot: '/srv/shoko/import',
  inspectMounts: async () => { throw Error('no mount read'); },
  verifyStagingRoot: async () => ({ state: 'verified_staging_root' }),
  ensureImportRoot: async () => ({ state: 'import_child_ready' }),
  verifyShokoSource: async () => ({ state: 'verified_shoko_source' }),
  realpathImpl: async () => { throw Error('no realpath'); },
  shoko: { baseUrl: 'http://shoko:8111/', apiKey: 'synthetic',
    providerId: '11111111-2222-4333-8444-555555555555' },
  now: () => 200,
} );

for (const linked of [false,true]) test('live rescan stage '+(linked?'verifies the journalled public file':'sends one targeted Shoko rescan'), async (t) => {
  const calls = [];
  const root = await mkdtemp(path.join(tmpdir(), 'negev-rescan-stage-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const importRoot = path.join(root, 'handoff', 'source', 'Negev');
  const published=path.join(importRoot,'negev-7-aaaaaaaaaaaaaaaa','group','01.mkv');
  await mkdir(path.dirname(published),{recursive:true});await writeFile(published,Buffer.alloc(1000));
  const physical=await stat(published,{bigint:true});
  const sourcePath = '/pure/.negev-handoff/source/Negev/negev-7-aaaaaaaaaaaaaaaa/group/01.mkv';
  const file = { ID: 81, Size: 1000,
    SeriesIDs: linked ? [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }] : [],
    Locations: [{ FileID: 81, AbsolutePath: sourcePath, IsAccessible: true }] };
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    pureMode: true, importRoot, holdingRoot: path.join(root, 'handoff', 'holding'),
    pureMoves: { getIntent: () => null, recordIntent: () => ({}),
      markPrepared: () => ({}) },
    shokoMount: { localRoot: path.join(root, 'pure'), appRoot: '/pure' },
    shokoSourcePath: '/pure/.negev-handoff/source',
    verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }),
    shokoRescans: {
      getFile: () => ({ fileId: 81, status: 'observed',
        firstSeenMs: 300_209 }),
      beginDispatch: () => ({ state: 'dispatched' }),
      observeFile: () => { throw Error('already observed'); },
      markLinked: () => ({ state: 'linked' }), markUnresolved: () => {},
      delayAttempt: () => {}, endAttempt: () => {},
    },
    observePublicTarget: async (target) => {
      assert.deepEqual(target,{anidbId:42,episodeId:1001,fileId:81,storageKey:`${physical.dev}:${physical.ino}:1000`,kind:'movie'});
      return {state:'available',fileId:81,proof:{fileId:81,storageKey:`${physical.dev}:${physical.ino}:1000`}};
    },
    now: () => 360_209,
    providerFetchImpl: async (url, request) => {
      if (url.pathname === '/api/v3/Queue') return Response.json({
        WaitingCount: 0, BlockedCount: 0, ScheduledCount: 0,
        TotalCount: 0, CurrentlyExecuting: [], Pools: [],
      });
      if (url.pathname === '/api/v3/File/PathEndsWith') {
        const lookup = url.searchParams.get('path');
        assert.ok(lookup === sourcePath || linked && lookup === '/01.mkv');
        return Response.json([file]);
      }
      if (linked && url.pathname === '/api/v3/File/81') return Response.json(file);
      if (linked && url.pathname === '/api/v3/Episode/AniDB/1001/Episode') {
        return Response.json({ IDs: { ID: 555, ParentSeries: 4, AniDB: 1001 }, Files: [file] });
      }
      if (url.pathname === '/api/v3/Episode/AniDB/1001') return Response.json({ID:1001,AnimeID:42});
      assert.equal(url.pathname, '/api/v3/File/81/Rescan');
      assert.equal(request.method, 'POST');
      calls.push('rescan');
      return new Response(null, { status: 200 });
    },
  });
  const result = await stages.processRescan({ item: {
    attemptId: 7, requestId: 1, anidbId: 42, publishedMs: 209,
    manifest: { torrentHash: 'a'.repeat(40), files: [
      { name: 'group/01.mkv', size: 1000, episodeIds: [1001],
        dev:String(physical.dev),ino:String(physical.ino),mtimeNs:String(physical.mtimeNs) },
    ] },
  } });
  assert.equal(result.state, linked ? 'linked' : 'rescan_requested', JSON.stringify(result));
  assert.deepEqual(calls, linked ? ['request:1'] : ['rescan']);
});

test('Sonarr ownership blocks request search and a previously reserved start', async () => {
  const calls = [];
  const guard = { refresh: async () => ({ state: 'ready' }),
    status: () => 'owned' };
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    ownershipGate: guard,
    acquisitions: { getAttempt: () => ({ id: 7, requestId: 1 }) },
  });
  assert.deepEqual(await stages.processRequest({ requestId: 1,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('qBittorrent called'); },
    providerFetchImpl: async () => { throw Error('Prowlarr called'); } }),
  { state: 'held', reason: 'sonarr_title_owned' });
  assert.deepEqual(await stages.processStart({ attemptId: 7,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('qBittorrent called'); } }),
  { state: 'held', reason: 'sonarr_title_owned' });
  assert.ok(!calls.includes('search'));
});

test('construction is inert and a no-candidate request cannot touch download providers', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors(options(calls));
  assert.deepEqual(calls, []);
  const result = await stages.processRequest({ requestId: 1,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('no qBittorrent call'); },
    providerFetchImpl: async () => { throw Error('no Prowlarr call'); } });
  assert.deepEqual(result, { state: 'held', reason: 'no_release_candidates',
    nextCandidateOffset: 0 });
  assert.deepEqual(calls, ['request:1', 'search']);
  assert.deepEqual(await stages.processStart({ attemptId: 999,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('no qBittorrent call'); } }),
  { state: 'held', reason: 'attempt_missing' });
});

test('opt-in pure move mode routes recorded attempts without invoking legacy hashes', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    qbitStagingRoot: '/NegevPure',
    pureMode: true,
    verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }),
    pureMoves: { getIntent: () => ({ status: 'moving' }),
      recordIntent: () => ({ state: 'recorded' }),
      markPrepared: () => ({ state: 'prepared' }) },
    acquisitions: { getAttempt: () => ({ id: 7, requestId: 1 }),
      getStart: () => ({ torrentHash }), getFilePlan: () => [] },
  });
  assert.deepEqual(await stages.processCompletion({ attemptId: 7,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('qBittorrent must not be contacted'); } }),
  { state: 'held', reason: 'handoff_already_recorded' });
});

test('pure completion passes structured staging proof through its inner mount gate', async () => {
  let stagingChecks = 0;
  const stages = createAcquisitionStageProcessors({ ...options([]),
    qbitStagingRoot: '/NegevPure', pureMode: true,
    verifyStagingRoot: async () => { stagingChecks++;
      return { state: 'verified_staging_root' }; },
    verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }),
    pureMoves: { getIntent: () => null,
      recordIntent: () => ({ state: 'recorded' }),
      markPrepared: () => ({ state: 'prepared' }) },
    acquisitions: {
      getAttempt: () => ({ id: 7, status: 'torrent_observed', requestId: 1,
        anidbId: 42, episodeIds: [1001], torrentHash }),
      getStart: () => ({ torrentHash }),
      getFilePlan: () => [{ name: '01.mkv', size: 1000,
        episodeIds: [1001] }],
    },
  });
  assert.deepEqual(await stages.processCompletion({ attemptId: 7,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('provider unavailable'); } }),
  { state: 'held', reason: 'provider_transport' });
  assert.equal(stagingChecks, 2);
});

test('missing safety providers are rejected before any work', () => {
  const calls = [];
  assert.throws(() => createAcquisitionStageProcessors({ ...options(calls),
    readEvidence: undefined }), TypeError);
  assert.deepEqual(calls, []);
  assert.throws(() => createAcquisitionStageProcessors({ ...options(calls),
    readPublicCoverage: undefined }), TypeError);
});

test('recent exact public coverage avoids the indexer in the wired request stage', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    readPublicCoverage: () => ({ verifiedTargets: 1, targetCount: 1 }) });
  const result = await stages.processRequest({ requestId: 1,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('qBittorrent called'); },
    providerFetchImpl: async () => { throw Error('Prowlarr called'); } });
  assert.deepEqual(result, { state: 'held', reason: 'request_fully_available',
    nextCandidateOffset: 0 });
  assert.deepEqual(calls, ['request:1']);
});

test('the wired request stage skips a proven active claim before submission', async () => {
  const calls = [];
  const release = { indexerId: 1, guid: 'owned-elsewhere',
    title: 'Example - 01 1080p', seeders: 5, evidence: 'unverified' };
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    acquisitions: { getAttempt: () => null,
      inspectCandidateTargets: ({ requestId, candidate, episodeIds }) => {
        assert.equal(requestId, 1);
        assert.equal(candidate.guid, release.guid);
        assert.deepEqual(episodeIds, [1001]);
        calls.push('claim');
        return { state: 'skip_active' };
      } },
    discoverCandidates: async ({ requestId }) => ({ state: 'candidates',
      requestId, anidbId: 42, items: [release] }),
    previewCandidate: async ({ requestId }) => ({ state: 'preflight',
      requestId, anidbId: 42, torrentHash,
      episodeIds: [1001], files: [{ name: 'Example - 01.mkv',
        size: 1000, episodeIds: [1001] }] }),
  });
  const result = await stages.processRequest({ requestId: 1,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
    fetchImpl: async () => { throw Error('qBittorrent called'); },
    providerFetchImpl: async () => { throw Error('Prowlarr called'); } });
  assert.equal(result.reason, 'no_safe_release');
  assert.deepEqual(calls, ['request:1', 'claim']);
});

test('completion and publish hold before media work when the own mount is unproved', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    ensureImportRoot: async () => {
      calls.push('ensure-child');
      return { state: 'import_child_ready' };
    },
    verifyHandoffMounts: async () => {
      calls.push('handoff-mount');
      return { state: 'held', reason: 'handoff_mount_unavailable' };
    } });
  assert.deepEqual(await stages.processCompletion({ attemptId: 1 }),
    { state: 'held', reason: 'handoff_mount_unavailable' });
  assert.deepEqual(await stages.processPublish({ attemptId: 1 }),
    { state: 'held', reason: 'handoff_mount_unavailable' });
  assert.deepEqual(calls, ['ensure-child', 'handoff-mount',
    'ensure-child', 'handoff-mount']);
});

test('completion holds when the staging mount changed after torrent start', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    verifyStagingRoot: async () => ({ state: 'held',
      reason: 'staging_root_unverified' }),
    verifyHandoffMounts: async () => {
      calls.push('handoff-mount');
      return { state: 'mounted_handoff_roots' };
    },
    acquisitions: { getAttempt: () => { throw Error('must not read attempt'); },
      getFilePlan: () => { throw Error('must not read file plan'); } },
  });
  assert.deepEqual(await stages.processCompletion({ attemptId: 1 }),
    { state: 'held', reason: 'staging_root_unverified' });
  assert.deepEqual(calls, []);
});

test('completion and publish hold if Shoko no longer watches the dedicated Source', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    verifyShokoSource: async () => ({ state: 'held',
      reason: 'shoko_source_unverified' }),
    ensureImportRoot: async () => { calls.push('child'); throw Error('must not write'); },
  });
  assert.deepEqual(await stages.processCompletion({ attemptId: 1 }),
    { state: 'held', reason: 'handoff_mount_unavailable' });
  assert.deepEqual(await stages.processPublish({ attemptId: 1 }),
    { state: 'held', reason: 'handoff_mount_unavailable' });
  assert.deepEqual(calls, []);
});

test('exact-boundary work holds on Shoko native preference', async () => {
  const calls = [];
  const stages = createAcquisitionStageProcessors({ ...options(calls),
    acquisitions: { getAttempt: () => null,
      getFilePlan: () => [{ name: '01.mkv', size: ED2K_CHUNK_SIZE }] },
    handoffs: { getHandoff: () => ({ manifest: {
      videos: [{ name: '01.mkv', size: ED2K_CHUNK_SIZE }] } }) },
    verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }),
    readEd2kMode: async () => { calls.push('hash-mode');
      return { state: 'mode', mode: 'emule',
        basis: 'configured_native_preference' }; } });
  assert.deepEqual(await stages.processCompletion({ attemptId: 1 }),
    { state: 'held', reason: 'ed2k_boundary_mode_unverified' });
  assert.deepEqual(await stages.processPublish({ attemptId: 1 }),
    { state: 'held', reason: 'ed2k_boundary_mode_unverified' });
  assert.deepEqual(calls, ['hash-mode', 'hash-mode']);
});

test('an already observed boundary handoff needs no fresh Shoko hash-mode read', async () => {
  const evidence = evaluateHandoffEvidence({ anidbId: 42,
    torrentHash: 'a'.repeat(40), files: [{ name: '01.mkv',
      size: ED2K_CHUNK_SIZE, ed2k: 'A'.repeat(32),
      anidbFileId: 51, episodeIds: [1001] }], subtitles: [] });
  const row = { status: 'published_observed',
    holdingPath: '/srv/negev/holding/.negev-prep-example',
    torrentHash: evidence.manifest.torrentHash,
    evidenceDigest: evidence.digest, manifest: evidence.manifest,
    publishName: `negev-1-${evidence.digest.slice(0, 16)}` };
  let modeReads = 0;
  const stages = createAcquisitionStageProcessors({ ...options([]),
    handoffs: { getHandoff: () => row, beginPublish: () => {
      throw Error('already published'); }, markPublishedObserved: () => {
      throw Error('already published'); } },
    verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }),
    readEd2kMode: async () => { modeReads++; return { state: 'unavailable' }; } });
  assert.deepEqual(await stages.processPublish({ attemptId: 1 }),
    { state: 'published_observed' });
  assert.equal(modeReads, 0);
});

test('an observed offline handoff resumes after Shoko moves its watched source', async () => {
  const evidence = evaluateHandoffEvidence({ anidbId: 42,
    torrentHash: 'b'.repeat(40), files: [{ name: '01.mkv', size: 1000,
      ed2k: 'A'.repeat(32), identitySource: 'shoko_offline',
      releaseId: 'offline://42-1001', episodeIds: [1001] }], subtitles: [] });
  const row = { status: 'published_observed',
    holdingPath: '/srv/negev/holding/.negev-prep-example',
    torrentHash: evidence.manifest.torrentHash,
    evidenceDigest: evidence.digest, manifest: evidence.manifest,
    publishName: `negev-1-${evidence.digest.slice(0, 16)}` };
  let mountChecks = 0;
  const stages = createAcquisitionStageProcessors({ ...options([]),
    handoffs: { getHandoff: () => row, beginPublish: () => {
      throw Error('already published'); }, markPublishedObserved: () => {
      throw Error('already published'); } },
    verifyHandoffMounts: async () => { mountChecks++;
      return { state: 'held', reason: 'handoff_mount_unavailable' }; },
    readEd2kMode: async () => { throw Error('no hash-mode read'); } });
  assert.deepEqual(await stages.processPublish({ attemptId: 1 }),
    { state: 'published_observed' });
  assert.equal(mountChecks, 0);
});

test('movie request stage uses both public Plex sections before stopped submission', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-movie-stage-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'movie', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie', title: 'Example',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  let observedLibraries = [102];
  const qbCalls = [];
  const searchedQueries = [];
  const release = { indexerId: 3, guid: 'movie-release',
    title: 'Example 01 1080p', size: 1000, seeders: 5, evidence: 'unverified' };
  const proxy = 'http://prowlarr:9696/3/download?apikey=synthetic&link=abc123&file=Example';
  const savePath = `/Downloads/negev/${torrentHash}`;
  const qbFetch = async (url, init) => {
    const endpoint = new URL(url).pathname;
    qbCalls.push(endpoint);
    if (endpoint === '/api/v2/app/version') return new Response('v5.3.0');
    if (endpoint.endsWith('/add')) return new Response('Ok.');
    if (endpoint.endsWith('/info') &&
        qbCalls.filter((call) => call.endsWith('/info')).length <= 2) {
      return Response.json([]);
    }
    return Response.json(endpoint.endsWith('/files')
      ? [{ index: 0, name: '01.mkv', size: 1000, priority: 1, progress: 0 }]
      : endpoint.endsWith('/properties')
        ? { save_path: savePath, download_path: '' }
        : [{ hash: torrentHash, category: 'negev', save_path: savePath,
          state: 'stoppedDL', progress: 0, downloaded: 0, amount_left: 1000,
          auto_tmm: false, force_start: false }]);
  };
  const prowlarrFetch = async (url) => {
    if (new URL(url).pathname.endsWith('/search')) {
      searchedQueries.push(new URL(url).searchParams.get('query'));
      return Response.json([{ ...release, protocol: 'torrent', downloadUrl: proxy }]);
    }
    return new Response(torrentBytes,
      { headers: { 'content-type': 'application/x-bittorrent' } });
  };
  try {
    const processors = createAcquisitionStageProcessors({ ...options([]),
      requests, acquisitions, handoffs,
      readVideoExtensions: async () => ({ state: 'extensions', values: ['.mkv'] }),
      prowlarr: { ...options([]).prowlarr, indexerIds: [3] },
      discoverCandidates: async ({ requestId }) => ({ state: 'candidates',
        requestId, anidbId: 42, items: [release] }),
      previewCandidate: async ({ requestId }) => ({ state: 'preflight',
        requestId, anidbId: 42, torrentHash, episodeIds: [1001],
        files: [{ name: '01.mkv', size: 1000, episodeIds: [1001] }] }),
      loadDetail: async () => ({ state: 'details', complete: true, total: 1,
        anidbId: 42, kind: 'movie', title: 'Example', restricted: false,
        episodes: [{ id: 1001, number: 1, type: 'Episode' }] }),
      readEvidence: async () => {
        return { anidbId: 42, episodeIds: [1001], observedAtMs: 199,
          importFence: { state: 'settled', anidbId: 42, episodeIds: [1001],
            beforeObservedAtMs: 198, afterObservedAtMs: 199 },
          shoko: { state: 'ok', complete: true, files: [] },
          plex: { state: 'ok', complete: true, sourceVerified: true,
            libraryIds: observedLibraries, parts: [] } };
      },
      readRelatedTitles: async () => ({ state: 'related_titles',
        anidbId: 42, items: [] }),
      inspectMounts: async () => ({ qbittorrent: [
        { Type: 'bind', Source: '/srv/negev/staging',
          Destination: '/Downloads/negev', RW: true }],
      shoko: [{ Type: 'bind', Source: '/srv/library', Destination: '/pure', RW: true }],
      plex: [{ Type: 'bind', Source: '/srv/library',
        Destination: '/source-pure', RW: false }] }),
      realpathImpl: async () => '/srv/negev/staging',
      now: () => 200 });
    const claim = { requestId: saved.requestId,
      qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'synthetic' },
      fetchImpl: qbFetch, providerFetchImpl: prowlarrFetch };
    const incomplete = await processors.processRequest(claim);
    assert.equal(incomplete.state, 'held');
    assert.equal(incomplete.reason, 'target_not_proven_missing');
    assert.equal(qbCalls.length, 0);
    observedLibraries = [102, 123];
    const result = await processors.processRequest(claim);
    assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
    assert.equal(qbCalls.filter((call) => call.endsWith('/add')).length, 1);
    assert.deepEqual(searchedQueries, ['Example', 'Example']);
    assert.deepEqual(acquisitions.getAttempt(result.attemptId).episodeIds, [1001]);
    observedLibraries = [102];
    const start = await processors.processStart({ attemptId: result.attemptId,
      qbittorrent: claim.qbittorrent, fetchImpl: qbFetch });
    assert.equal(start.state, 'held');
    assert.equal(start.reason, 'target_not_proven_missing');
    assert.equal(qbCalls.filter((call) => call.endsWith('/start')).length, 0);
    observedLibraries = [102, 123];
    const started = await processors.processStart({ attemptId: result.attemptId,
      qbittorrent: claim.qbittorrent, fetchImpl: qbFetch });
    assert.equal(started.state, 'start_unknown');
    assert.equal(started.sendNow, true);
    assert.equal(qbCalls.filter((call) => call.endsWith('/start')).length, 1);
    assert.equal((await processors.processStart({ attemptId: result.attemptId,
      qbittorrent: claim.qbittorrent, fetchImpl: qbFetch })).sendNow, false);
    assert.equal(qbCalls.filter((call) => call.endsWith('/start')).length, 1);
  } finally {
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('disabled acquisition runtime never opens journals or reads provider configuration', async () => {
  let reads = 0;
  const input = { enabled: false,
    get dbPath() { reads++; throw Error('no database'); },
    get sessionGate() { reads++; throw Error('no qBittorrent login'); },
    get readEvidence() { reads++; throw Error('no media read'); } };
  const runtime = openAcquisitionRuntime(input);
  assert.equal(reads, 0);
  assert.deepEqual(await runtime.start(),
    { state: 'held', reason: 'runtime_disabled' });
  await runtime.stop();
  assert.equal(reads, 0);
});

test('real journals and stages hold a no-candidate request across restart without provider writes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-stage-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: 1, requestKey: 'film', nowMs: 1,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      episodeIds: [1001], monitorFuture: false } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const calls = [];
  const gate = { get: async () => ({ state: 'authenticated',
    sessionId: 'synthetic' }), invalidate: () => {} };
  const processors = createAcquisitionStageProcessors({ ...options(calls),
    requests, acquisitions, handoffs });
  const open = () => openAcquisitionPipeline({ dbPath, acquisitions,
    qbBaseUrl: 'http://qb:8080/', sessionGate: gate, ...processors,
    fetchImpl: async () => { throw Error('no network'); }, now: () => 200 });
  let pipeline;
  try {
    pipeline = open();
    assert.deepEqual(calls, []);
    assert.deepEqual(await pipeline.tickRequests(),
      { state: 'held', reason: 'reconciliation_required' });
    await pipeline.initialize();
    const first = await pipeline.tickRequests();
    assert.deepEqual(first.results, [{ requestId: 1, state: 'held',
      reason: 'no_release_candidates', nextDueMs: 1_800_200 }]);
    assert.deepEqual(calls, ['search']);
    await pipeline.close();
    pipeline = open();
    await pipeline.initialize();
    assert.deepEqual((await pipeline.tickRequests()).results, []);
    assert.deepEqual(calls, ['search']);
    assert.equal(acquisitions.getAttempt(1), null);
  } finally {
    await pipeline?.close();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('enabled source runtime reconciles before scheduling and closes without provider reads', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-runtime-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const calls = [];
  let runtime;
  try {
    runtime = openAcquisitionRuntime({ ...options(calls), enabled: true,
      dbPath, requests, acquisitions, handoffs,
      qbBaseUrl: 'http://qb:8080/',
      sessionGate: { get: async () => { throw Error('no login'); },
        invalidate: () => {} },
      fetchImpl: async () => { throw Error('no network'); } });
    assert.equal(runtime.getStatus().state, 'not_started');
    const recovery = await runtime.start();
    assert.equal(recovery.state, 'reconciled');
    assert.equal(runtime.getStatus().state, 'waiting');
    assert.deepEqual(calls, []);
  } finally {
    await runtime?.stop();
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
  assert.equal(runtime.getStatus().state, 'stopped');
});


for(const mode of ['subset','full','new_revision','wrong_file','wrong_hash','unobserved','legacy_no_receipt'])test('observed Manual selection consumes only its original full receipt: '+mode,async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-chosen-receipt-')),dbPath=path.join(root,'state.sqlite');
  let requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath);
  const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(dbPath);let searches=[];
  t.after(async()=>{db.close();handoffs.close();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true});});
  const requestId=requests.submit({requesterId:1,requestKey:'manual-pack',nowMs:1,intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001,1002],monitorFuture:false}}).requestId;
  const candidate={indexerId:7,guid:'manual-pack',title:'Example Season 1',size:20,evidence:'unverified'},hash='a'.repeat(40);
  const files=[1,2].map(n=>({name:'Example - 0'+n+'.mkv',size:10,episodeIds:[1000+n]}));
  const control=requests.getReleaseControl(requestId,2);
  assert.equal(requests.updateReleaseControl(requestId,control.revision,{mode:'manual',phase:'chosen',selection:{candidate,preview:{state:'preflight',requestId,anidbId:42,torrentHash:hash,episodeIds:[1001,1002],files}}},2).state,'updated');
  const selected=mode==='full'?files:[files[1]],ids=selected.flatMap(f=>f.episodeIds);
  const reservation=acquisitions.reserve({requestId,candidate,episodeIds:ids,preparedHash:hash,plannedFiles:selected,availableEpisodeIds:mode==='full'?[]:[1001],nowMs:10});
  assert.equal(reservation.state,'reserved',JSON.stringify(reservation));const attemptId=reservation.attemptId;
  acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:11});acquisitions.recordFilePlan({attemptId,hash,plannedFiles:selected,nowMs:12});
  if(mode!=='unobserved'){acquisitions.beginDispatch({attemptId,nowMs:13});acquisitions.recordTorrent({attemptId,hash,nowMs:14});}
  if(['new_revision','wrong_file','wrong_hash'].includes(mode)){
    const c=JSON.parse(db.prepare('SELECT release_control FROM requests WHERE id=?').get(requestId).release_control);
    if(mode==='new_revision')c.revision++;
    if(mode==='wrong_file')c.selection.preview.files[0].size++;
    if(mode==='wrong_hash')c.selection.preview.torrentHash='b'.repeat(40);
    db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(JSON.stringify(c),requestId);
  }
  if(mode==='legacy_no_receipt'&&db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_release_choices'").get())db.exec('DELETE FROM acquisition_release_choices');
  handoffs.close();acquisitions.close();requests.close();requests=openRequestLedger(dbPath);acquisitions=openAcquisitionLedger(dbPath);handoffs=openHandoffLedger(dbPath);
  const stages=createAcquisitionStageProcessors({...options([]),requests,acquisitions,handoffs,
    readPublicCoverage:async()=>({verifiedTargets:0,targetCount:2,availableEpisodeIds:[]}),
    discoverCandidates:async input=>{searches.push(input);return{state:'candidates',requestId,anidbId:42,items:[]};}});
  const result = await stages.processRequest({requestId,qbittorrent:{baseUrl:'http://qb/',sessionId:'synthetic'},fetchImpl:async()=>{throw Error('no downloader write expected');},providerFetchImpl:async()=>{throw Error('no provider read expected');}});
  const expected=['subset','full'].includes(mode)?'consumed':'chosen';
  assert.equal(requests.getReleaseControl(requestId,200).phase,expected);
  assert.equal(requests.getReleaseControl(requestId,200).mode,'manual');
  assert.deepEqual(searches,[]);
  if(expected==='consumed')assert.equal(result.reason,'release_selection_pending');
});

test('Pure stage samples the completion clock after paced publication reads', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'negev-clock-stage-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const hash = 'a'.repeat(40);
  const holdingRoot = path.join(root, 'holding'), importRoot = path.join(root, 'Import');
  const stagingHostPath = path.join(root, 'staging');
  const holdingPath = path.join(holdingRoot, 'negev-1-' + hash.slice(0,16));
  await mkdir(holdingPath, {recursive:true});
  await mkdir(importRoot);
  const bytes = Buffer.alloc(1024 ** 2);
  const filename = path.join(holdingPath, '01.mkv');
  await writeFile(filename, bytes);
  const physical = await stat(filename, {bigint:true});
  const file = {name:'01.mkv', size:bytes.length, episodeIds:[1001], registeredEd2k:ed2kBuffer(bytes),
    dev:String(physical.dev), ino:String(physical.ino), mtimeNs:String(physical.mtimeNs)};
  const manifest = {attemptId:1, torrentHash:hash, stagingRoot:path.join(stagingHostPath, hash),
    holdingPath, files:[file]};
  let clock = 1000, receipt;
  const pacer = makeBytePacer({bytesPerSecond:16 * 1024 ** 2, maxIdleCreditMs:0});
  const stages = createAcquisitionStageProcessors({...options([]), pureMode:true,
    stagingHostPath, holdingRoot, importRoot, now:() => clock,
    acquisitions:{getAttempt:() => ({requestId:1, anidbId:42})},
    pureMoves:{
      getIntent:() => ({status:'prepared', manifest}),
      recordIntent:assert.fail, markPrepared:assert.fail,
      beginPublish:() => ({state:'publish_unknown'}),
      markPublished:input => { receipt = input.nowMs; return {state:'published_observed'}; },
    },
    verifyHandoffMounts:async () => ({state:'mounted_handoff_roots'}),
    providerFetchImpl:assert.fail,
    readPacer:{afterBytes:async n => { await pacer.afterBytes(n); clock += n; }},
  });
  assert.equal((await stages.processPublish({attemptId:1})).state, 'published_observed');
  assert.equal(receipt, 1000 + bytes.length);
});
