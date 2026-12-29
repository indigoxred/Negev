import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPlexAvailabilityService } from '../src/availability/plex-availability-service.mjs';
import { readShokoEpisodeFiles } from '../src/availability/shoko-episode-files.mjs';
import { openPlexCardIndex } from '../src/availability/plex-card-index.mjs';
import {openFileProofLedger} from '../src/availability/file-proof-ledger.mjs';
import {openDirectAvailabilityQueue} from '../src/availability/direct-availability-queue.mjs';
import { probePhysicalCandidate } from '../src/availability/physical-plex-part.mjs';
import { readShokoFileCandidate } from '../src/availability/shoko-file-candidate.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';

const cleanup = [];
afterEach(async () => Promise.all(cleanup.splice(0).map((dir) => rm(dir,
  { recursive: true, force: true }))));
const digest = 'A'.repeat(32);

test('service rejects combined public sections beyond the final observer bound', async () => {
  const { config } = await fixture();
  assert.throws(() => createPlexAvailabilityService({ ...config, publicSections: {
    episode: Array.from({ length: 20 }, (_, i) => i + 1), movie: [21],
  } }), TypeError);
});

async function fixture({ detailedPage = false, densePage = false,
  userRelease = false, flaggedRelease = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'negev-plex-service-'));
  cleanup.push(root);
  await mkdir(path.join(root, 'Anime'), { recursive: true });
  await writeFile(path.join(root, 'Anime', 'one.mkv'), 'video');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(`${url.hostname}${url.pathname}`);
    if (url.hostname === 'plex' && url.pathname === '/library/sections') {
      return Response.json({ MediaContainer: { size: 1, Directory: [{
        key: '102', type: 'show', agent: 'tv.plex.agents.custom.shoko',
        scanner: 'Plex TV Series',
        Location: [{ path: '/anime-native/Relay' }],
      }] } });
    }
    if (url.hostname === 'plex' && url.pathname === '/library/sections/102') {
      return Response.json({ MediaContainer: { librarySectionID: 102,
        Directory: [{ type: '4', key: '/library/sections/102/all?type=4' }] } });
    }
    if (url.hostname === 'plex' && url.pathname === '/library/sections/102/all') {
      if (url.searchParams.has('guid')) {
        return Response.json({ MediaContainer: { librarySectionID: 102,
          offset: 0, totalSize: 1, size: 1,
          Metadata: [{ ratingKey: '500', type: 'episode',
            librarySectionID: 102, guid: url.searchParams.get('guid') }] } });
      }
      if (densePage) {
        const metadata = Array.from({ length: 5 }, (_, card) => ({
          ratingKey: String(500 + card), type: 'episode', librarySectionID: 102,
          guid: `tv.plex.agents.custom.shoko://episode/e${555 + card}`,
          grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
          Media: [{ Part: Array.from({ length: 20 }, (_, part) => ({
            id: 900 + card * 20 + part, size: 5,
            file: '/source-pure/Anime/one.mkv',
          })) }],
        }));
        return Response.json({ MediaContainer: { librarySectionID: 102,
          offset: 0, totalSize: 5, size: 5, Metadata: metadata } });
      }
      return Response.json({ MediaContainer: { librarySectionID: 102, offset: 0,
        totalSize: 1, size: 1, Metadata: [{ ratingKey: '500', type: 'episode',
          librarySectionID: 102,
          ...(detailedPage ? { guid: 'tv.plex.agents.custom.shoko://episode/e555',
            grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
            Media: [{ Part: [{ id: 900, size: 5,
              file: '/source-pure/Anime/one.mkv' }] }] } : {}) }] } });
    }
    if (url.hostname === 'plex' && url.pathname === '/library/metadata/500') {
      return Response.json({ MediaContainer: { size: 1, Metadata: [{
        ratingKey: '500', type: 'episode', librarySectionID: 102,
        guid: 'tv.plex.agents.custom.shoko://episode/e555',
        grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
        Media: [{ Part: [{ id: 900, size: 5,
          file: '/source-pure/Anime/one.mkv' }] }],
      }] } });
    }
    if (url.hostname === 'shoko' && url.pathname ===
        '/api/v3/Episode/AniDB/1001/Episode') {
      return Response.json({ IDs: { ID: 555, ParentSeries: 99,
        AniDB: 1001 }, Files: [{ ID: 51,
        Size: 5, IsIgnored: false, Hashes: [{ Type: 'ED2K', Value: digest }],
        Release: userRelease ? { ID: null, ProviderName: 'User',
          IsCorrupted: false,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
            PercentageStart: 0, PercentageEnd: 100 }] } :
        { ID: `anidb://${digest}+5`, ProviderName: 'AniDB',
          ReleaseURI: 'https://anidb.net/file/800', FileSize: 5,
          IsCorrupted: flaggedRelease,
          Hashes: [{ Type: 'ED2K', Value: digest }],
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
            PercentageStart: null, PercentageEnd: null }] },
        Locations: [{ FileID: 51, IsAccessible: true,
          AbsolutePath: '/pure/Anime/one.mkv' }],
      }] });
    }
    return new Response(null, { status: 404 });
  };
  const config = { dbPath: path.join(root, 'negev.sqlite'),
    shokoBaseUrl: 'http://shoko:8111/', shokoApiKey: 'synthetic',
    plexBaseUrl: 'http://plex:32400/', plexToken: 'synthetic',
    publicSections: { episode: [102], movie: [] },
    shokoMount: { appRoot: '/pure', localRoot: root },
    plexMount: { appRoot: '/source-pure', localRoot: root },
    fetchImpl, now: () => 100 };
  return { config, calls };
}

for(const kind of ['series','movie']) for(const alternate of [[false,true],[true,false],[true,true]]){
  test('scalar presentation must agree on both exact reads '+kind+' '+alternate,async()=>{
    const {config}=await fixture();
    let reads=0;
    const service=createPlexAvailabilityService({...config,guidProbe:true,fetchImpl:async url=>{
      const response=await config.fetchImpl(url);
      if(url.pathname!=='/library/metadata/500'||!alternate[reads++])return response;
      return Response.json(JSON.parse((await response.text()).replace('/episode/e555','/episode/e556')));
    }});
    try{
      const result=await service.observeTarget({anidbId:42,episodeId:1001,kind},undefined,{includeProof:true});
      assert.equal(reads,2);
      if(alternate.every(Boolean))assert.equal(result.proof?.presentation,'alternate_card');
      else assert.notEqual(result.state,'available');
    }finally{service.close()}
  });
}

for(const kind of ['series','movie']) for(const renewalFirst of [true,false,'unavailable','secondMove','changedGuid','changedParent','changedPart'])test('acquisition recheck preserves only an independently revalidated move of the exact scalar witness '+kind+' '+renewalFirst,async()=>{
  const {config}=await fixture();
  let time=100,reads=0;
  const fetch=config.fetchImpl;
  config.fetchImpl=async url=>{
    if(time>60000 && url.pathname==='/library/metadata/500' && ++reads===2){
      if(renewalFirst==='changedParent'||renewalFirst==='changedPart'){
        const payload=await (await fetch(url)).json();
        const card=payload.MediaContainer.Metadata[0];
        if(renewalFirst==='changedParent')card.grandparentGuid='tv.plex.agents.custom.shoko://show/100';
        else card.Media[0].Part[0].id=901;
        return Response.json(payload);
      }
      if(renewalFirst==='changedGuid'){
        const response=await fetch(url);
        return Response.json(JSON.parse((await response.text()).replace('/episode/e555','/episode/e556')));
      }
      if(renewalFirst==='unavailable')return new Response(null,{status:503});
      if(renewalFirst==='secondMove'){
        const file=path.join(config.shokoMount.localRoot,'Anime','one.mkv');
        await (await import('node:fs/promises')).rename(file,file+'.moved');
        await writeFile(file,'third');
      }
    }
    return fetch(url);
  };
  const service=createPlexAvailabilityService({...config,guidProbe:true,now:()=>time++});
  const files=openFileProofLedger(config.dbPath,{positiveLifetimeMs:3600000,now:()=>time});
  const queue=openDirectAvailabilityQueue(config.dbPath);
  const target={anidbId:42,episodeId:1001,kind};
  const observe=async()=>service.observeTarget(target,await readShokoEpisodeFiles({
    baseUrl:config.shokoBaseUrl,apiKey:config.shokoApiKey,...target,purpose:'availability',
    fetchImpl:config.fetchImpl}),{includeProof:true});
  try{
    const initial=await observe();
    assert.equal(initial.state,'available');
    const {proof}=initial;
    queue.enqueue({...target,observedMs:time++});
    const claim=queue.claimNext({nowMs:time++});
    queue.recordResult({claim,state:'available',proof,checkedMs:time++});
    files.observe({...target,proof,checkedMs:time++});
    assert.equal(files.getCurrent(target).state,'available');
    const file=path.join(config.shokoMount.localRoot,'Anime','one.mkv');
    const {rename}=await import('node:fs/promises');
    const {DatabaseSync}=await import('node:sqlite');
    const {physicalRenewal}=await import('../src/availability/physical-renewal.mjs');
    const db=new DatabaseSync(config.dbPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS shoko_inventory_pairs(file_id,anidb_id,episode_id); CREATE TABLE IF NOT EXISTS file_backfill_priority(file_id INTEGER PRIMARY KEY)');
      const tick=physicalRenewal({db,plex:config,now:()=>time,invalidate:()=>assert.fail('unexpected withdrawal')});
      await tick(); // Establish a healthy singleton mount before movement.
      await rename(file,file+'.old');
      await writeFile(file,'video');
      time+=60000;
      if(renewalFirst){
        await tick();
        const renewal=queue.claimNext({nowMs:time++});
        assert.equal(renewal.state,'claimed');
        assert.equal(renewal.target.episodeId,target.episodeId);
        const refreshed=await service.observeTarget(target,undefined,{includeProof:true});
        if(typeof renewalFirst==='string'){
          assert.equal(reads,2);
          assert.notEqual(refreshed.state,'available');
          assert.notEqual(files.getCurrent(target)?.state,'available');
          return;
        }
        const first=queue.recordResult({claim:renewal,state:'available',proof:refreshed.proof,checkedMs:time++});
        assert.equal(first.reason,'source_generation_changed',JSON.stringify(first));
        assert.equal(files.getCurrent(target).state,'available');
        const retry=queue.claimNext({nowMs:time+=20000});
        const confirmed=await service.observeTarget(target,undefined,{includeProof:true});
        assert.equal(queue.recordResult({claim:retry,state:'available',proof:confirmed.proof,checkedMs:time++}).state,'recorded');
      }
      const moved=await observe();
      time+=60000;
      await tick();
      assert.equal(db.prepare('SELECT count(*) n FROM physical_pending').get().n,0);
      assert.equal(files.getCurrent(target).state,'available');
      assert.equal(queue.getStatus({...target,nowMs:time}).state,'available');
      assert.equal(moved.state,'available');
      assert.notEqual(moved.proof.storageKey,proof.storageKey);
    }finally{db.close()}
  }finally{files.close();queue.close();service.close()}
});

test('first-time section probe reports only Plex health even when a card exists', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService(config);
  assert.deepEqual(await service.probeFirstTimeSections({ kind: 'series' }),
    { state: 'healthy_unconfirmed', libraryIds: [102], parts: [],
      complete: false, probeCoverage: 'health_only', sourceVerified: false });
  assert.deepEqual(calls, ['plex/library/sections/102',
    'plex/library/sections/102/all']);
  service.close();
});

test('first-time source policy verifies the public Plex library before page reads', async () => {
  const { config, calls } = await fixture();
  config.sourcePolicy = [{ libraryId: 102, type: 'show',
    agent: 'tv.plex.agents.custom.shoko', scanner: 'Plex TV Series',
    roots: ['/anime-native/Relay'] }];
  const service = createPlexAvailabilityService(config);
  assert.deepEqual(await service.probeFirstTimeSections({ kind: 'series' }),
    { state: 'healthy_unconfirmed', libraryIds: [102], parts: [],
      complete: false, probeCoverage: 'health_only', sourceVerified: true });
  assert.deepEqual(calls.slice(0, 2),
    ['plex/library/sections', 'plex/library/sections/102']);
  service.close();
});

test('a direct Shoko import becomes Available only after public Plex card discovery', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService(config);
  const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
  assert.deepEqual(await service.observeTarget(target),
    { state: 'unknown', reason: 'not_indexed' });
  assert.deepEqual(await service.tick({ libraryId: 102, kind: 'episode' }),
    { state: 'page_indexed', processed: 1, nextOffset: 0 });
  assert.deepEqual(await service.observeTarget(target),
    { state: 'available', fileId: 51 });
  const exact = await service.observeTarget(target, undefined,
    { includeProof: true });
  const { cardRevision, ...exactBody } = exact;
  assert.equal(cardRevision.observedMs, 100);
  assert.equal(typeof cardRevision.identitySignature, 'string');
  const { storageKey, ...proof } = exact.proof;
  assert.match(storageKey, /^\d+:\d+:5$/);
  assert.deepEqual({ ...exactBody, proof }, { state: 'available', fileId: 51,
    proof: { fileId: 51, libraryId: 102, ratingKey: 500, partId: 900 } });
  assert.deepEqual(await service.observeTarget({ ...target, kind: 'movie' }),
    { state: 'available', fileId: 51 });
  assert.deepEqual(await service.scanRecent({ libraryId: 102, kind: 'episode' }),
    { state: 'page_indexed', processed: 1, nextOffset: 0 });
  assert.equal(calls.filter((call) => call === 'plex/library/metadata/500').length, 5);
  service.close();
});

test('one fresh file candidate verifies its public card without a second Shoko episode read', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService(config);
  try {
    await service.tick({ libraryId: 102, kind: 'episode' });
    const candidate = { state: 'candidate', fileId: 51, size: 5,
      anidbFileId: null, releaseEvidence: 'shoko_user_link',
      pairs: [{ anidbId: 42, episodeId: 1001 }],
      identities: [{ anidbId: 42, episodeId: 1001,
        shokoSeriesId: 99, shokoEpisodeId: 555, tmdbMovieIds: [] }],
      sourcePaths: ['/pure/Anime/one.mkv'] };
    const exact = await service.observeFileCandidate({ candidate,
      target: { anidbId: 42, episodeId: 1001, kind: 'series' } });
    const { cardRevision, ...exactBody } = exact;
    assert.equal(cardRevision.observedMs, 100);
    assert.equal(typeof cardRevision.identitySignature, 'string');
    const { storageKey, ...proof } = exact.proof;
    assert.match(storageKey, /^\d+:\d+:5$/);
    assert.deepEqual({ ...exactBody, proof },
    { state: 'available', fileId: 51,
      proof: { fileId: 51, libraryId: 102, ratingKey: 500, partId: 900 } });
    assert.equal(calls.some((call) => call.startsWith('shoko/')), false);
  } finally { service.close(); }
});

test('file candidates share one capped Plex card budget across a batch', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService(config);
  try {
    await service.tick({ libraryId: 102, kind: 'episode' });
    const candidate = { state: 'candidate', fileId: 51, size: 5,
      anidbFileId: null, releaseEvidence: 'shoko_user_link',
      pairs: [{ anidbId: 42, episodeId: 1001 }],
      identities: [{ anidbId: 42, episodeId: 1001,
        shokoSeriesId: 99, shokoEpisodeId: 555, tmdbMovieIds: [] }],
      sourcePaths: ['/pure/Anime/one.mkv'] };
    const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
    const budget = { cardReads: 9, physicalProbes: 0 };
    const before = calls.filter((call) =>
      call === 'plex/library/metadata/500').length;
    assert.equal((await service.observeFileCandidate({ candidate, target,
      budget })).state, 'available');
    assert.equal(budget.cardReads, 10);
    const probesAtLimit = budget.physicalProbes;
    assert.equal((await service.observeFileCandidate({ candidate, target,
      budget })).state, 'unknown');
    assert.equal(budget.physicalProbes, probesAtLimit);
    assert.equal(calls.filter((call) =>
      call === 'plex/library/metadata/500').length - before, 1);
  } finally { service.close(); }
});

test('an exhausted physical probe budget stops before another card read', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService(config);
  try {
    await service.tick({ libraryId: 102, kind: 'episode' });
    const candidate = { state: 'candidate', fileId: 51, size: 5,
      anidbFileId: null, releaseEvidence: 'shoko_user_link',
      pairs: [{ anidbId: 42, episodeId: 1001 }],
      identities: [{ anidbId: 42, episodeId: 1001,
        shokoSeriesId: 99, shokoEpisodeId: 555, tmdbMovieIds: [] }],
      sourcePaths: ['/pure/Anime/one.mkv'] };
    const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
    const budget = { cardReads: 0, physicalProbes: 63 };
    assert.equal((await service.observeFileCandidate({ candidate, target,
      budget })).state, 'available');
    assert.deepEqual(budget, { cardReads: 1, physicalProbes: 64 });
    const before = calls.length;
    assert.equal((await service.observeFileCandidate({ candidate, target,
      budget })).state, 'unknown');
    assert.equal(calls.length, before);
  } finally { service.close(); }
});

test('an opt-in index tick reports bounded provider and filesystem probe counts', async () => {
  const { config } = await fixture({ detailedPage: true });
  const service = createPlexAvailabilityService(config);
  try {
    const result = await service.tick({ libraryId: 102, kind: 'episode',
      includeLoad: true });
    assert.equal(result.state, 'page_indexed');
    assert.deepEqual({ ...result.load, elapsedMs: null }, { sectionPages: 1,
      exactCardReads: 0, candidateProbes: 1, elapsedMs: null });
    assert.equal(Number.isSafeInteger(result.load.elapsedMs) &&
      result.load.elapsedMs >= 0, true);
  } finally { service.close(); }
});

test('one dense Plex index tick covers every part in its bounded page', async () => {
  const { config } = await fixture({ densePage: true });
  const service = createPlexAvailabilityService(config);
  try {
    const result = await service.tick({ libraryId: 102, kind: 'episode',
      includeLoad: true });
    assert.equal(result.state, 'page_indexed');
    assert.equal(result.processed, 5);
    assert.equal(result.load.candidateProbes, 100);
    const db = new DatabaseSync(config.dbPath);
    try {
      const rows = db.prepare(`SELECT candidate_key AS candidateKey
        FROM plex_part_candidates WHERE library_id=102`).all();
      assert.equal(rows.length, 100);
      assert.equal(rows.filter((row) => row.candidateKey !== null).length, 100);
    } finally { db.close(); }
  } finally { service.close(); }
});

test('index load counts exact-card fallback when a page omits media', async () => {
  const { config } = await fixture();
  const service = createPlexAvailabilityService(config);
  try {
    const result = await service.tick({ libraryId: 102, kind: 'episode',
      includeLoad: true });
    assert.deepEqual({ ...result.load, elapsedMs: null }, { sectionPages: 1,
      exactCardReads: 1, candidateProbes: 1, elapsedMs: null });
  } finally { service.close(); }
});

test('paced Plex card scan stores a scoped physical identity hint', async () => {
  const { config } = await fixture();
  const service = createPlexAvailabilityService(config);
  assert.equal((await service.tick({ libraryId: 102,
    kind: 'episode' })).state, 'page_indexed');
  service.close();
  const db = new DatabaseSync(config.dbPath);
  const row = db.prepare(`SELECT candidate_key AS candidateKey
    FROM plex_part_candidates WHERE library_id=102 AND rating_key=500`).get();
  assert.match(row.candidateKey, /^\d+:\d+:5$/);
  db.close();
});

test('detailed page indexes without card GET but availability rechecks the exact card', async () => {
  const { config, calls } = await fixture({ detailedPage: true });
  const service = createPlexAvailabilityService(config);
  assert.deepEqual(await service.tick({ libraryId: 102, kind: 'episode' }),
    { state: 'page_indexed', processed: 1, nextOffset: 0 });
  assert.equal(calls.filter((call) => call === 'plex/library/metadata/500').length, 0);
  assert.deepEqual(await service.observeTarget({ anidbId: 42,
    episodeId: 1001, kind: 'series' }),
  { state: 'available', fileId: 51 });
  assert.equal(calls.filter((call) => call === 'plex/library/metadata/500').length, 1);
  service.close();
});

test('a stale indexed card is directly rechecked when a growing-library sweep cannot retire it', async () => {
  const { config, calls } = await fixture();
  let clock = 100;
  let removed = false;
  const originalFetch = config.fetchImpl;
  config.now = () => clock;
  config.fetchImpl = (url, options) => {
    if (removed && url.pathname === '/library/sections/102/all') {
      return Response.json({ MediaContainer: { librarySectionID: 102,
        offset: 0, totalSize: 2, size: 2,
        Metadata: [501, 502].map((ratingKey) => ({
          ratingKey: String(ratingKey), type: 'episode', librarySectionID: 102,
          guid: `tv.plex.agents.custom.shoko://episode/e${ratingKey}`,
          grandparentGuid: 'tv.plex.agents.custom.shoko://show/99',
          Media: [{ Part: [{ id: ratingKey + 400, size: 5,
            file: '/source-pure/Anime/one.mkv' }] }],
        })) } });
    }
    if (removed && url.pathname === '/library/metadata/500') {
      calls.push('plex/library/metadata/500');
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return originalFetch(url, options);
  };
  const service = createPlexAvailabilityService(config);
  try {
    assert.equal((await service.tick({ libraryId: 102, kind: 'episode' })).state,
      'page_indexed');
    const cardReadsBeforeRemoval = calls.filter((call) =>
      call === 'plex/library/metadata/500').length;
    removed = true;
    clock = 20 * 60 * 60_000;
    const result = await service.tick({ libraryId: 102, kind: 'episode',
      includeLoad: true });
    assert.equal(result.retry, 'retry_missing');
    assert.equal(result.load.exactCardReads, 1);
    assert.equal(calls.filter((call) =>
      call === 'plex/library/metadata/500').length - cardReadsBeforeRemoval, 1);
  } finally { service.close(); }
});

test('exact file key selects a playable episode among twelve same-size cards', async () => {
  const { config, calls } = await fixture();
  const source = path.join(config.shokoMount.localRoot, 'Anime', 'one.mkv');
  const identity = await probePhysicalCandidate({ filePath: source,
    allowedRoot: config.shokoMount.localRoot, expectedSize: 5 });
  assert.equal(identity.state, 'candidate');
  const index = openPlexCardIndex(config.dbPath);
  for (let ratingKey = 500; ratingKey < 512; ratingKey++) {
    index.recordCard({ libraryId: 102, ratingKey, kind: 'episode',
      observedMs: 10, parts: [{ libraryId: 102, partId: ratingKey + 400,
        size: 5, plexPath: `/source-pure/Anime/${ratingKey}.mkv`,
        ...(ratingKey === 500 ? { candidateKey: identity.candidateKey } : {}) }] });
  }
  assert.equal(index.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).state, 'held');
  index.close();
  const service = createPlexAvailabilityService(config);
  assert.deepEqual(await service.observeTarget({ anidbId: 42,
    episodeId: 1001, kind: 'series' }),
  { state: 'available', fileId: 51 });
  assert.deepEqual(calls.filter((call) =>
    call.startsWith('plex/library/metadata/')), ['plex/library/metadata/500']);
  service.close();
});

test('unlisted private library cannot be scanned by the public observer', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService(config);
  assert.deepEqual(await service.tick({ libraryId: 103, kind: 'episode' }),
    { state: 'held', reason: 'library_not_allowed' });
  assert.deepEqual(await service.scanRecent({ libraryId: 103, kind: 'episode' }),
    { state: 'held', reason: 'library_not_allowed' });
  assert.deepEqual(calls, []);
  service.close();
});

test('opt-in exact GUID probe can find a direct import before the paced index reaches it', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService({ ...config, guidProbe: true });
  const result = await service.observeTarget({ anidbId: 42,
    episodeId: 1001, kind: 'series' });
  assert.deepEqual(result, { state: 'available', fileId: 51 });
  assert.equal(calls.includes('plex/library/sections/102/all'), true);
  service.close();
});

test('a newly proven GUID card is saved for durable first-import file proof', async () => {
  const { config, calls } = await fixture();
  const service = createPlexAvailabilityService({ ...config, guidProbe: true });
  const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
  try {
    const result = await service.observeTarget(target, undefined,
      { includeProof: true });
    assert.equal(result.state, 'available');
    assert.equal(result.proof.fileId, 51);
    assert.equal(result.cardRevision.observedMs, 100);
    const index = openPlexCardIndex(config.dbPath);
    try {
      assert.deepEqual(index.getCardRevision({ libraryId: 102,
        ratingKey: 500 }), result.cardRevision);
    } finally { index.close(); }
    assert.equal(calls.filter((call) => call ===
      'plex/library/metadata/500').length, 2);
  } finally { service.close(); }
});

test('a GUID card remapped between proof and index reads cannot save old availability', async () => {
  const { config } = await fixture();
  const originalFetch = config.fetchImpl;
  let cardReads = 0;
  config.fetchImpl = async (url, init) => {
    if (url.pathname === '/library/metadata/500' && ++cardReads === 2) {
      return Response.json({ MediaContainer: { size: 1, Metadata: [{
        ratingKey: '500', type: 'episode', librarySectionID: 102,
        guid: 'tv.plex.agents.custom.shoko://episode/e555',
        grandparentGuid: 'tv.plex.agents.custom.shoko://show/999',
        Media: [{ Part: [{ id: 900, size: 5,
          file: '/source-pure/Anime/one.mkv' }] }],
      }] } });
    }
    return originalFetch(url, init);
  };
  const service = createPlexAvailabilityService({ ...config, guidProbe: true });
  try {
    const result = await service.observeTarget({ anidbId: 42,
      episodeId: 1001, kind: 'series' }, undefined, { includeProof: true });
    assert.equal(result.state, 'unknown');
    assert.equal(result.cardRevision, undefined);
    const index = openPlexCardIndex(config.dbPath);
    try { assert.equal(index.getCardRevision({ libraryId: 102,
      ratingKey: 500 }), null); }
    finally { index.close(); }
    assert.equal(cardReads, 2);
  } finally { service.close(); }
});

test('public observer accepts a physically matched Shoko User link only for availability', async () => {
  const { config } = await fixture({ userRelease: true });
  const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
  assert.equal((await readShokoEpisodeFiles({ baseUrl: config.shokoBaseUrl,
    apiKey: config.shokoApiKey, ...target,
    fetchImpl: config.fetchImpl })).state, 'unavailable');
  const service = createPlexAvailabilityService({ ...config, guidProbe: true });
  assert.deepEqual(await service.observeTarget(target),
    { state: 'available', fileId: 51 });
  service.close();
});

test('public observer shows a flagged existing AniDB release only after exact Plex proof', async () => {
  const { config } = await fixture({ flaggedRelease: true });
  const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
  assert.deepEqual(await readShokoEpisodeFiles({ baseUrl: config.shokoBaseUrl,
    apiKey: config.shokoApiKey, ...target, fetchImpl: config.fetchImpl }),
  { state: 'unavailable' });
  const service = createPlexAvailabilityService(config);
  try {
    assert.equal((await service.observeTarget(target)).state, 'unknown');
    await service.tick({ libraryId: 102, kind: 'episode' });
    assert.deepEqual(await service.observeTarget(target),
      { state: 'available', fileId: 51 });
  } finally { service.close(); }
});

test('trusted Shoko observation avoids a second episode request during GUID discovery', async () => {
  const { config, calls } = await fixture();
  const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
  const shoko = await readShokoEpisodeFiles({ baseUrl: config.shokoBaseUrl,
    apiKey: config.shokoApiKey, ...target, fetchImpl: config.fetchImpl });
  const service = createPlexAvailabilityService({ ...config, guidProbe: true });
  assert.deepEqual(await service.observeTarget(target, shoko),
    { state: 'available', fileId: 51 });
  assert.equal(calls.filter((call) => call ===
    'shoko/api/v3/Episode/AniDB/1001/Episode').length, 1);
  service.close();
});

async function multipartServiceFixture(){const x=await fixture();const root=x.config.shokoMount.localRoot;await writeFile(path.join(root,'Anime','two.mkv'),'videos');const original=x.config.fetchImpl;const files=[0,1].map(i=>{const size=5+i,digest=(i?'B':'A').repeat(32);return{ID:51+i,Size:size,IsIgnored:false,Updated:'2026-11-23T00:00:00Z',Hashes:[{Type:'ED2K',Value:digest}],Locations:[{FileID:51+i,IsAccessible:true,AbsolutePath:'/pure/Anime/'+(i?'two':'one')+'.mkv'}],SeriesIDs:[{SeriesID:{ID:99,AniDB:42},EpisodeIDs:[{ID:555,AniDB:1001}]}],Release:{ID:'anidb://'+digest+'+'+size,ProviderName:'AniDB',ReleaseURI:'https://anidb.net/file/'+(800+i),FileSize:size,IsCorrupted:false,Hashes:[{Type:'ED2K',Value:digest}],CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:i*50,PercentageEnd:(i+1)*50}]}}});const card={ratingKey:'500',type:'episode',librarySectionID:102,guid:'tv.plex.agents.custom.shoko://episode/e555',grandparentGuid:'tv.plex.agents.custom.shoko://show/99',Media:[{id:700,Part:files.map((f,i)=>({id:900+i,size:f.Size,file:'/source-pure/Anime/'+(i?'two':'one')+'.mkv'}))}]};x.config.fetchImpl=async url=>{if(url.hostname==='shoko'){if(url.pathname==='/api/v3/Series/AniDB/Search')return Response.json({Total:1,List:[{ID:42,Title:'Example'}]});if(url.pathname==='/api/v3/Series/AniDB/42')return Response.json({ID:42,Title:'Example',Type:'TV',AirDate:'2020-01-01',EndDate:'2020-02-01',EpisodeCount:1,Restricted:false});if(url.pathname==='/api/v3/Series/AniDB/42/Episode')return Response.json({Total:1,List:[{ID:1001,AnimeID:42,EpisodeNumber:1,Type:'Episode',Title:'One',AirDate:'2020-01-01'}]});if(url.pathname==='/api/v3/Episode/AniDB/1001/Episode')return Response.json({IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:files});if(url.pathname==='/api/v3/File/51'||url.pathname==='/api/v3/File/52')return Response.json(files[Number(url.pathname.split('/').at(-1))-51]);}if(url.hostname==='plex'&&url.pathname==='/library/metadata/500')return Response.json({MediaContainer:{size:1,Metadata:[card]}});return original(url)};return{...x,root,files,card};}

test('partial file observations use bounded fresh episode reads and preserve every source snapshot', async () => {
  const { config, files } = await multipartServiceFixture();
  for (const file of files) file.SeriesIDs[0].EpisodeIDs[0].ID = 555;
  const original = config.fetchImpl;
  let episodeReads = 0;
  config.fetchImpl = async (url, init) => {
    if (url.hostname === 'shoko' && url.pathname === '/api/v3/Episode/AniDB/1001/Episode') episodeReads++;
    return original(url, init);
  };
  const inventory = openShokoInventoryLedger(config.dbPath), service = createPlexAvailabilityService(config);
  try {
    await service.tick({ libraryId: 102, kind: 'episode' });
    const candidates = [];
    for (const fileId of [51, 52]) {
      const candidate = await readShokoFileCandidate({ baseUrl: config.shokoBaseUrl, apiKey: config.shokoApiKey,
        fileId, fetchImpl: config.fetchImpl });
      assert.equal(candidate.state, 'candidate');
      candidates.push(candidate);
      inventory.recordFileObservation({ item: { fileId, updated: candidate.updated, state: 'linked', pairs: candidate.pairs,
        hint: { size: candidate.size, sourcePaths: candidate.sourcePaths } }, observedMs: 50 });
    }
    episodeReads = 0;
    const budget = { cardReads: 0, physicalProbes: 0 };
    const input = { target: { anidbId: 42, episodeId: 1001, kind: 'series' }, budget,
      readSourceRevision: fileId => inventory.getFile(fileId) };
    for (const candidate of candidates) {
      const result = await service.observeFileCandidate({ ...input, candidate });
      assert.equal(result.state, 'available', JSON.stringify(result));
      assert.equal(result.multipart, true);
      assert.deepEqual(result.sourceRevisions.map(source => source.fileId), [51, 52]);
    }
    const prior = { ...budget };
    assert.equal((await service.observeFileCandidate({ ...input, candidate: candidates[0] })).reason, 'read_budget_exhausted');
    assert.equal(episodeReads, 2, 'one shared batch cannot make unbounded sibling discovery reads');
    assert.deepEqual(budget, prior, 'exhaustion does not issue another card read or physical probe');
    const exhaustedSources={cardReads:0,physicalProbes:0,sourceReads:8};
    const limited=await service.observeFileCandidate({...input,budget:exhaustedSources,candidate:candidates[0]});
    assert.equal(limited.reason,'read_budget_exhausted');
    assert.equal(exhaustedSources.sourceReads,8,'canonical file metadata reads obey their separate cap');
  } finally { service.close(); inventory.close(); }
});

test('native Plex availability retains the composite marker while withholding private witnesses',async()=>{const{config}=await multipartServiceFixture();const service=createPlexAvailabilityService(config);try{await service.tick({libraryId:102,kind:'episode'});assert.deepEqual(await service.observeTarget({anidbId:42,episodeId:1001,kind:'series'}),{state:'available',fileId:51,multipart:true});}finally{service.close()}});

for(const guidProbe of [false,true])test('authenticated composite read reaches actual user-service worker and durable catalogue coverage (GUID '+guidProbe+')',async()=>{const{createUserService}=await import('./helpers/scoped-user-service.mjs');const{openAccountLedger}=await import('../src/auth/account-ledger.mjs');const{openDirectAvailabilityQueue}=await import('../src/availability/direct-availability-queue.mjs');const{randomBytes}=await import('node:crypto');const x=await multipartServiceFixture(),dbPath=x.config.dbPath,accounts=openAccountLedger(dbPath);await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});accounts.close();let clock=500;const service=await createUserService({dbPath,shokoBaseUrl:x.config.shokoBaseUrl,shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:'http://localhost:3000',secureCookies:false,shokoInventoryHints:true,fileBackfill:true,fileProofLifetimeMs:1800000,now:()=>clock,plex:{guidProbe,plexBaseUrl:x.config.plexBaseUrl,plexToken:'synthetic',publicSections:x.config.publicSections,shokoMount:x.config.shokoMount,plexMounts:[x.config.plexMount]},fetchImpl:x.config.fetchImpl});try{const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'Owner',password:'long-owner-passphrase'}});assert.equal(login.statusCode,200,login.body);const cookie=login.headers['set-cookie'].split(';')[0],headers={cookie};await service.app.inject({url:'/api/catalogue/search?q=Example',headers});assert.equal((await service.refreshShokoFile(51)).state,'recorded_file');assert.equal((await service.refreshShokoFile(52)).state,'recorded_file');clock=600;await service.tickPublicPlexPage({libraryId:102,kind:'episode'});const staleIndex=openPlexCardIndex(dbPath);staleIndex.recordCard({libraryId:102,ratingKey:500,kind:'episode',observedMs:600,parts:[{libraryId:102,partId:900,size:5,plexPath:'/source-pure/Anime/one.mkv',itemGuid:'tv.plex.agents.custom.shoko://episode/e666',showGuid:'tv.plex.agents.custom.shoko://show/99'}]});staleIndex.close();const q=openDirectAvailabilityQueue(dbPath);try{const claim=q.claimNext({nowMs:600});assert.equal(claim.state,'claimed',JSON.stringify(service.getDirectAvailabilityStatus({anidbId:42,episodeId:1001})));q.recordResult({claim,state:'available',proof:{fileId:51,libraryId:102,ratingKey:500,partId:900},checkedMs:600});for(let i=0;i<150;i++)q.enqueue({anidbId:10000+i,episodeId:20000+i,observedMs:599,priority:'event'});}finally{q.close()}const response=await service.app.inject({url:'/api/catalogue/42/episodes/1001/availability?kind=series',headers});assert.equal(response.statusCode,200,response.body);assert.deepEqual(response.json(),{state:'available'});clock=700;let turn=await service.tickDirectAvailability();if(turn.state==='held'&&turn.reason==='card_changed'){clock=710;turn=await service.tickDirectAvailability();}assert.equal(turn.state,'checked',JSON.stringify(turn));assert.equal(turn.result,'available');const detail=await service.app.inject({url:'/api/catalogue/42',headers});assert.equal(detail.json().regularSeason.verified,1,detail.body);const library=await service.app.inject({url:'/api/library',headers});assert.equal(library.json().items.find(i=>i.anidbId===42)?.verifiedEpisodeCount,1,library.body);const db=new DatabaseSync(dbPath,{readOnly:true});try{const proof=db.prepare('SELECT components_json FROM file_availability_proofs WHERE anidb_id=42 AND episode_id=1001').get();assert.deepEqual(JSON.parse(proof.components_json).map(p=>p.fileId),[51,52]);}finally{db.close()}x.files[1].SeriesIDs=[];x.files[1].Updated='2026-11-23T01:00:00Z';await rm(path.join(x.root,'Anime','two.mkv'));clock=800;await service.refreshShokoFile(52);assert.equal(service.getDirectAvailabilityStatus({anidbId:42,episodeId:1001}).state,'unknown');const withdrawn=await service.app.inject({url:'/api/catalogue/42',headers});assert.equal(withdrawn.json().regularSeason.verified,0,withdrawn.body);}finally{await service.close()}});


for (const mode of ['complete','stale','midread','same_timestamp']) {
  test('multipart metadata remains truthful across user-service restart: '+mode, async () => {
    const {createUserService}=await import('./helpers/scoped-user-service.mjs');
    const {openAccountLedger}=await import('../src/auth/account-ledger.mjs');
    const {randomBytes}=await import('node:crypto');
    const x=await multipartServiceFixture();
    const old=structuredClone(x.files), current=structuredClone(x.files[1]);
    if(mode!=='complete')current.Release.CrossReferences[0].PercentageStart=60;
    if(mode!=='same_timestamp'&&mode!=='complete')current.Updated='2026-11-23T01:00:00Z';
    let clock=500, backfill=false, advanced=mode!=='midread';
    const original=x.config.fetchImpl;
    x.config.fetchImpl=async(url,init)=>{
      if(url.hostname==='shoko'&&url.pathname==='/api/v3/File/52')return Response.json(advanced?current:old[1]);
      if(url.hostname==='shoko'&&url.pathname==='/api/v3/Episode/AniDB/1001/Episode'){
        if(backfill&&mode==='midread'&&!advanced){
          advanced=true;
          const inventory=openShokoInventoryLedger(x.config.dbPath);
          try {inventory.recordFileObservation({item:{fileId:52,updated:current.Updated,state:'linked',
            pairs:[{anidbId:42,episodeId:1001}],hint:{size:6,sourcePaths:['/pure/Anime/two.mkv']}},observedMs:clock});}
          finally{inventory.close();}
        }
        return Response.json({IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:old});
      }
      return original(url,init);
    };
    const accounts=openAccountLedger(x.config.dbPath);
    await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});accounts.close();
    const sessionKey=randomBytes(32);
    const make=()=>createUserService({dbPath:x.config.dbPath,shokoBaseUrl:x.config.shokoBaseUrl,
      shokoApiKey:'synthetic',sessionKey,publicOrigin:'http://localhost:3000',secureCookies:false,
      shokoInventoryHints:true,fileBackfill:true,fileProofLifetimeMs:1800000,now:()=>clock,
      plex:{guidProbe:false,plexBaseUrl:x.config.plexBaseUrl,plexToken:'synthetic',
        publicSections:x.config.publicSections,shokoMount:x.config.shokoMount,plexMounts:[x.config.plexMount]},
      fetchImpl:x.config.fetchImpl});
    let service=await make();
    try{
      const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'Owner',password:'long-owner-passphrase'}});
      assert.equal(login.statusCode,200,login.body);
      const headers={cookie:login.headers['set-cookie'].split(';')[0]};
      await service.app.inject({url:'/api/catalogue/search?q=Example',headers});
      await service.refreshShokoFile(51);await service.refreshShokoFile(52);
      clock=600;await service.tickPublicPlexPage({libraryId:102,kind:'episode'});
      backfill=true;for(let i=0;i<2;i++){clock+=10;await service.tickFileBackfill();}
      backfill=false;await service.close();clock+=10;service=await make();
      await service.app.inject({url:'/api/catalogue/search?q=Example',headers});
      const api=await service.app.inject({url:'/api/catalogue/42/episodes/1001/availability?kind=series',headers});
      const detail=await service.app.inject({url:'/api/catalogue/42',headers});
      const library=await service.app.inject({url:'/api/library',headers});
      assert.equal(api.statusCode,200,api.body);
      assert.equal(api.json().state,mode==='complete'?'available':'unknown',api.body);
      assert.equal(detail.json().regularSeason.verified,mode==='complete'?1:0,detail.body);
      assert.equal(library.json().items.find(i=>i.anidbId===42)?.verifiedEpisodeCount??0,mode==='complete'?1:0,library.body);
    }finally{await service.close();}
  });
}


test('delayed positive GUID response cannot resurrect a newer card removal',async()=>{
  const x=await fixture();let clock=100,reads=0,release,started;
  const gate=new Promise(r=>release=r),start=new Promise(r=>started=r),original=x.config.fetchImpl;
  x.config.now=()=>clock;
  x.config.fetchImpl=async(url,init)=>{const response=await original(url,init);
    if(url.pathname==='/library/metadata/500'&&++reads===2){started();await gate;}return response;};
  const service=createPlexAvailabilityService({...x.config,guidProbe:true});
  const index=openPlexCardIndex(x.config.dbPath);
  try{
    await service.tick({libraryId:102,kind:'episode'});reads=0;
    const pending=service.observeTarget({anidbId:42,episodeId:1001,kind:'series'},undefined,{includeProof:true});
    await start;clock=200;index.forgetCard({libraryId:102,ratingKey:500,observedMs:clock});
    clock=300;release();const result=await pending;
    assert.equal(result.state,'unknown',JSON.stringify(result));
    assert.equal(index.getCardRevision({libraryId:102,ratingKey:500}),null);
  }finally{release?.();index.close();service.close();}
});


for(const mode of ['empty_files','not_imported','empty_plex','transient'])test('whole-title check progresses beyond '+mode,async()=>{
  const {openTitleCheckLedger}=await import('../src/availability/title-check-ledger.mjs');
  const {createTitleCheckWorker}=await import('../src/availability/title-check-worker.mjs');
  const x=await fixture(),original=x.config.fetchImpl;let clock=100;
  x.config.now=()=>clock;
  x.config.fetchImpl=async(url,init)=>{
    if(url.hostname==='shoko'&&url.pathname==='/api/v3/Episode/AniDB/1000')return Response.json({ID:1000,AnimeID:42});
    if(url.hostname==='shoko'&&url.pathname==='/api/v3/Episode/AniDB/1000/Episode'){
      if(mode==='not_imported')return new Response(null,{status:404});
      if(mode==='transient')return new Response(null,{status:503});
      if(mode==='empty_plex')return Response.json({IDs:{ID:554,ParentSeries:99,AniDB:1000},Files:[{ID:50,Size:7,IsIgnored:false,Hashes:[{Type:'ED2K',Value:digest}],Release:{ID:'anidb://'+digest+'+7',ProviderName:'AniDB',ReleaseURI:'https://anidb.net/file/799',FileSize:7,IsCorrupted:false,Hashes:[{Type:'ED2K',Value:digest}],CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1000,PercentageStart:0,PercentageEnd:100}]},Locations:[{FileID:50,IsAccessible:true,AbsolutePath:'/pure/Anime/missing.mkv'}]}]});
      return Response.json({IDs:{ID:554,ParentSeries:99,AniDB:1000},Files:[]});
    }return original(url,init);
  };
  const service=createPlexAvailabilityService(x.config),ledger=openTitleCheckLedger(x.config.dbPath,{requireProof:true});
  const worker=createTitleCheckWorker({ledger,now:()=>clock,loadDetail:async()=>({state:'details',anidbId:42,page:1,kind:'series',total:2,nextPage:null,episodes:[{id:1000},{id:1001}]}),observeTarget:t=>service.observeTarget(t,undefined,{includeProof:true})});
  try{
    await service.tick({libraryId:102,kind:'episode'});ledger.start({anidbId:42,nowMs:clock});
    await worker.runOnce();const first=await worker.runOnce(),second=await worker.runOnce();
    assert.equal(second.episodeId,1001,JSON.stringify({first,second}));assert.equal(second.result,'available');
    assert.equal(ledger.getTargetStatus({anidbId:42,episodeId:1000,nowMs:clock}).state,'unknown');
    const progress=ledger.getProgress({anidbId:42,nowMs:clock});
    assert.equal(progress.checkedCount,mode==='transient'?1:2);
    assert.equal(progress.state,mode==='transient'?'checking':'done');
  }finally{ledger.close();service.close();}
});

test('scope lease expiring mid-read preserves prior title proof and retries',async()=>{
  const {openTitleCheckLedger}=await import('../src/availability/title-check-ledger.mjs');
  const {createTitleCheckWorker}=await import('../src/availability/title-check-worker.mjs');
  const x=await fixture();let clock=100,expire=false;const original=x.config.fetchImpl;
  x.config.now=()=>clock;x.config.enforceScope=true;
  x.config.fetchImpl=async(url,init)=>{
    if(url.pathname==='/identity')return Response.json({MediaContainer:{machineIdentifier:'same-server'}});
    const response=await original(url,init);
    if(expire&&url.pathname==='/library/metadata/500'){clock+=300001;expire=false;}return response;
  };
  const service=createPlexAvailabilityService(x.config),ledger=openTitleCheckLedger(x.config.dbPath,{requireProof:true});
  const worker=createTitleCheckWorker({ledger,now:()=>clock,loadDetail:async()=>({state:'details',anidbId:42,page:1,kind:'series',total:1,nextPage:null,episodes:[{id:1001}]}),observeTarget:t=>service.observeTarget(t,undefined,{includeProof:true})});
  try{
    await service.tick({libraryId:102,kind:'episode'});ledger.start({anidbId:42,nowMs:clock});
    await worker.runOnce();assert.equal((await worker.runOnce()).result,'available');
    clock+=10;ledger.start({anidbId:42,nowMs:clock});await worker.runOnce();expire=true;
    assert.equal((await worker.runOnce()).state,'deferred');
    assert.equal(ledger.getProgress({anidbId:42,nowMs:clock}).checkedCount,0);
    assert.equal(ledger.getTargetStatus({anidbId:42,episodeId:1001,nowMs:clock}).state,'available');
    clock+=300001;assert.equal((await worker.runOnce()).result,'available');
    assert.equal(ledger.getProgress({anidbId:42,nowMs:clock}).state,'done');
  }finally{ledger.close();service.close();}
});

test('background file reconciliation finds a replacement by exact GUID outside recent pages after restart',async()=>{
 const {config}=await fixture();
 const candidate={state:'candidate',fileId:51,size:5,anidbFileId:null,releaseEvidence:'shoko_user_link',
   pairs:[{anidbId:42,episodeId:1001}],identities:[{anidbId:42,episodeId:1001,
     shokoSeriesId:99,shokoEpisodeId:555,tmdbMovieIds:[]}],sourcePaths:['/pure/Anime/one.mkv']};
 const target={anidbId:42,episodeId:1001,kind:'series'};
 const roster=Array.from({length:15066},(_,i)=>i===13075?500:20000+i);
 let lookups=0,ready=false;
 const old=openPlexCardIndex(config.dbPath);
 old.recordCard({libraryId:102,ratingKey:499,kind:'episode',observedMs:50,parts:[{
    libraryId:102,partId:899,size:5,plexPath:'/source-pure/Anime/old.mkv',
    itemGuid:'tv.plex.agents.custom.shoko://episode/e554',showGuid:'tv.plex.agents.custom.shoko://show/99'}]});
 old.close();
 const fetchImpl=async (url,options)=>{
   if(url.pathname.endsWith('/all')){
     if(url.searchParams.has('guid')){
       lookups++;
       assert.equal(url.searchParams.get('guid'),'tv.plex.agents.custom.shoko://episode/e555');
       if(!ready)return new Response(null,{status:503});
     }else{
       const offset=Number(options.headers['X-Plex-Container-Start']);
       roster.unshift(50000+roster.length);
       return Response.json({MediaContainer:{librarySectionID:102,offset,totalSize:roster.length,size:5,
         Metadata:roster.slice(offset,offset+5).map(key=>({ratingKey:String(key),type:'episode',librarySectionID:102}))}});
     }
   }
   return config.fetchImpl(url);
 };
 const open=()=>createPlexAvailabilityService({...config,guidProbe:true,fetchImpl});
 let service=open();
 try{
   await service.tick({libraryId:102,kind:'episode'});
   for (const offset of [0,5,10]) await service.scanRecent({libraryId:102,kind:'episode',offset});
   assert.ok(roster.indexOf(500)>13075);
   const budget={cardReads:0,physicalProbes:0};
   for(let i=0;i<2;i++)assert.notEqual((await service.observeFileCandidate({candidate,target,budget})).state,'available');
   assert.equal(lookups,1);
   service.close();ready=true;service=open();
   const next={cardReads:0,physicalProbes:0};
   const result=await service.observeFileCandidate({candidate,target,budget:next});
   assert.equal(result.state,'available',JSON.stringify(result));
   assert.equal(result.proof.ratingKey,500);
   assert.equal(result.proof.partId,900);
   assert.ok(next.cardReads<=10&&next.physicalProbes<=64);
   assert.equal((await service.observeFileCandidate({candidate,target,budget:next})).state,'available');
   assert.equal(lookups,2);
 }finally{service.close();}
});

import { openFileBackfillCursor } from '../src/availability/file-backfill-cursor.mjs';
import { createFileBackfillWorker } from '../src/availability/file-backfill-worker.mjs';

const pendingCandidate = fileId => ({
  state:'candidate', fileId, size:fileId===51?5:7, updated:'2026-11-02T00:00:00Z',
  anidbFileId:null, releaseEvidence:'shoko_user_link',
  pairs:[{anidbId:42, episodeId:950+fileId}],
  identities:[{anidbId:42, episodeId:950+fileId, shokoSeriesId:99,
    shokoEpisodeId:504+fileId, tmdbMovieIds:[]}],
  sourcePaths:[fileId===51?'/pure/Anime/one.mkv':'/pure/Anime/pending.mkv'],
});

test('unresolved earlier candidates cannot monopolize targeted Plex reads across restart and variable turns', async () => {
  for (const batch of [10, 2, 1, 5]) {
    const {config} = await fixture();
    await writeFile(path.join(config.shokoMount.localRoot, 'Anime', 'pending.mkv'), 'pending');
    let time = 100000000;
    const probes = [], saved = [];
    const fetchImpl = async url => {
      const guid = url.searchParams.get('guid');
      if (guid) {
        probes.push(guid);
        if (!guid.endsWith('/e555')) return Response.json({MediaContainer:{
          librarySectionID:102, offset:0, totalSize:0, size:0, Metadata:[]}});
      }
      return config.fetchImpl(url);
    };
    const open = () => {
      const cursor = openFileBackfillCursor(config.dbPath);
      const service = createPlexAvailabilityService({...config,guidProbe:true,fetchImpl,now:()=>time});
      const worker = createFileBackfillWorker({cursor, maxFilesPerTick:batch, now:()=>time,
        inventory:{
          getFile:id=>({state:'linked',pairs:pendingCandidate(id).pairs,observedMs:100000000,
            updated:pendingCandidate(id).updated}),
          listFileHintIds:({afterFileId})=>[Math.max(100,afterFileId)+1],
        },
        resolveKind:async()=>'series', readCandidate:async({fileId})=>pendingCandidate(fileId),
        proofs:{observeGuarded:({proof})=>{saved.push(proof.fileId);return {state:'recorded'};}},
        observeCandidate:input=>service.observeFileCandidate(input)});
      return {cursor, worker, close:()=>{service.close();cursor.close();}};
    };
    let instance = open();
    try {
      for (const fileId of [49,50,51]) instance.cursor.prioritizeFile({fileId,observedMs:time});
      for (let turn=0;turn<96 && !saved.length;turn++) {
        const before = probes.length;
        const result = await instance.worker.runOnce();
        assert.ok(probes.length-before<=1);
        assert.ok(result.load?.cardReads<=10 && result.load.physicalProbes<=64);
        if (turn===0 && batch>1) {
          assert.equal(result.state,'partial');
          assert.equal(result.checkedPairs,1,'a deferred GUID is not a checked pair');
        }
        if (turn===0 || turn===47) { instance.close(); instance=open(); }
        time += batch===5 ? 15000+turn*23 : 60000;
      }
      assert.deepEqual(saved,[51], 'batch '+batch);
    } finally { instance.close(); }
  }
});

test('targeted discovery can replace a differently sized retained rating key without an inventory sweep', async () => {
  const {config} = await fixture();
  const old = openPlexCardIndex(config.dbPath);
  old.recordCard({libraryId:102,ratingKey:500,kind:'episode',observedMs:50,
    parts:[{libraryId:102,partId:899,size:6,plexPath:'/source-pure/Anime/old.mkv',
      itemGuid:'tv.plex.agents.custom.shoko://episode/e555',showGuid:'tv.plex.agents.custom.shoko://show/99'}]});
  old.close();
  const service=createPlexAvailabilityService({...config,guidProbe:true});
  try {
    const candidate=pendingCandidate(51);
    const budget={cardReads:0,physicalProbes:0};
    const result=await service.observeFileCandidate({candidate,target:{...candidate.pairs[0],kind:'series'},budget});
    assert.equal(result.state,'available');
    assert.equal(result.proof.partId,900);
    assert.equal(budget.guidLookups,1);
  } finally {service.close();}
});

test('retained GUID keys respect newer revisions and inconclusive responses', async () => {
  for (const scenario of ['revision','outage','incomplete']) {
    const {config} = await fixture();
    const index = openPlexCardIndex(config.dbPath);
    const input={libraryId:102,ratingKey:500};
    const record=(size,observedMs)=>index.recordCard({...input,kind:'episode',observedMs,
      parts:[{libraryId:102,partId:899,size,plexPath:'/source-pure/Anime/old.mkv',
        itemGuid:'tv.plex.agents.custom.shoko://episode/e555',
        showGuid:'tv.plex.agents.custom.shoko://show/99'}]});
    record(6,50);
    const service=createPlexAvailabilityService({...config,guidProbe:true,
      fetchImpl:async url=>{
        if (url.pathname === '/library/metadata/500') {
          if(scenario==='revision')record(8,101);
          if(scenario==='outage')return new Response(null,{status:503});
          if(scenario==='incomplete')return Response.json({MediaContainer:{size:1,Metadata:[]}});
        }
        return config.fetchImpl(url);
      }});
    try {
      const candidate=pendingCandidate(51);
      const result=await service.observeFileCandidate({candidate,target:{...candidate.pairs[0],kind:'series'},
        budget:{cardReads:0,physicalProbes:0}});
      assert.equal(result.state,'unknown');
      assert.equal(index.getCardRevision(input).observedMs,scenario==='revision'?101:50);
      if(scenario!=='revision')assert.equal(result.reason,'observer_incomplete');
    } finally {service.close();index.close();}
  }
});
