import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { openShokoRecentLedger } from '../src/availability/shoko-recent-ledger.mjs';
import { openTitleCheckLedger } from '../src/availability/title-check-ledger.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { openDirectAvailabilityQueue } from '../src/availability/direct-availability-queue.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createUserService, primeSavedScope } from './helpers/scoped-user-service.mjs';

const origin = 'http://localhost:3000';
const auth = (cookie, csrfToken) => ({ cookie, origin, 'x-negev-csrf': csrfToken });
const json = (value) => ({ status: 200, text: async () => JSON.stringify(value) });

test('opening an authorized Shoko-only detail renews dependent route access after registry expiry', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-observed-detail-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let time = Date.UTC(2026, 11, 5);
  const now = () => time;
  const accounts = openAccountLedger(dbPath, { now });
  const owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.setAdultAllowed({ adminUserId: owner.id, userId: owner.id, allowed: false });
  accounts.close();
  const service = await createUserService({ dbPath, anidbTitleDump: false, now,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic', sessionKey: randomBytes(32),
    publicOrigin: origin, secureCookies: false, today: () => '2026-12-05',
    fetchImpl: async input => {
      const url = new URL(input);
      const title = /\/Series\/AniDB\/(42|43)$/.exec(url.pathname);
      if (title) return Response.json({ ID: Number(title[1]), Title: 'Observed title', Type: 'TV',
        Restricted: title[1] === '43', AirDate: '2026-01-02', EndDate: '2026-12-04', EpisodeCount: 148 });
      const entries = /\/Series\/AniDB\/(42|43)\/Episode$/.exec(url.pathname);
      if (entries) {
        return Response.json({ Total: 148, List: url.searchParams.get('page') === '2'
          ? [{ ID: 422, AnimeID: Number(entries[1]), EpisodeNumber: 2, Type: 'Episode',
            Title: 'Date contradicts title end', AirDate: '2026-12-05' }]
          : [{ ID: 421, AnimeID: Number(entries[1]), EpisodeNumber: 1, Type: 'Episode',
            Title: 'First', AirDate: '2026-01-02' }] });
      }
      const display = /\/api\/anidb\/(42|43)$/.exec(url.pathname);
      if (display) return Response.json({ anidb_id: Number(display[1]), title: 'Observed title',
        restricted: display[1] === '43', type: 'TV Series', tags: [] });
      return new Response(null, { status: 404 });
    } });
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  const login = await service.app.inject({ method: 'POST', url: '/api/login', headers: { origin },
    payload: { username: 'Owner', password: 'long-owner-passphrase' } });
  assert.equal(login.statusCode, 200, login.body);
  const headers = { cookie: login.headers['set-cookie'].split(';')[0] };
  const get = path => service.app.inject({ url: `/api/catalogue/${path}`, headers });
  assert.equal((await get('42/display')).statusCode, 404);
  const detail = await get('42');
  assert.equal(detail.statusCode, 200, detail.body);
  assert.equal(detail.json().releaseState, 'completed');
  assert.deepEqual(detail.json().episodes.map(episode => [episode.id, episode.requestEligible]),
    [[421, true]]);
  assert.equal(detail.json().monitorFuture, null,
    'the first page alone does not establish whether the saved request will monitor future episodes');
  const conflicting = await get('42?page=2');
  assert.equal(conflicting.statusCode, 200, conflicting.body);
  assert.deepEqual(conflicting.json().episodes.map(episode => [episode.id, episode.requestEligible]),
    [[422, false]]);
  assert.equal((await get('42/display')).statusCode, 200);
  time += 16 * 60_000;
  assert.equal((await get('42/display')).statusCode, 404);
  assert.equal((await get('42?page=1')).statusCode, 200);
  assert.equal((await get('42/display')).statusCode, 200);
  assert.equal((await get('43')).statusCode, 403);
  assert.equal((await get('43/display')).statusCode, 404);
});

for (const anidbTitleDump of [false, true]) {
  test(`Discover titles can be requested when the AniDB dump is ${anidbTitleDump ? 'missing the title' : 'disabled'}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'negev-discover-title-'));
    const dbPath = path.join(dir, 'negev.sqlite');
    const now = () => Date.UTC(2026, 10, 29);
    let service;
    try {
      const accounts = openAccountLedger(dbPath, { now });
      let owner;
      try { owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' }); }
      finally { accounts.close(); }
      const exactReads = [];
      service = await createUserService({ dbPath, anidbTitleDump, now,
        shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic',
        sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
        today: () => '2026-11-29', fetchImpl: async input => {
          const route = new URL(input).pathname;
          if (route === '/api/anime-titles.dat.gz') {
            return new Response(gzipSync('99|1|x-jat|Other Catalogue Entry\n'));
          }
          if (route === '/api/v1/map') {
            return Response.json({ lastUpdate: '2026-11-29', data: [42, 43, 45].map(id => ({
              title: `Seasonal Fixture ${id}`, type: 'TV', status: 'FINISHED',
              animeSeason: { season: 'FALL', year: 2026 },
              sources: [`https://anidb.net/anime/${id}`],
            })) });
          }
          if (/^\/api\/anidb\/\d+$/.test(route)) {
            exactReads.push(route);
            const restricted = route.endsWith('/45');
            const id = restricted ? 45 : 42;
            return Response.json({ anidb_id: id, title: `Seasonal Fixture ${id}`,
              restricted, type: 'TV Series', tags: [], episodecount: 1,
              startdate: '2026-11-01', enddate: '2026-11-15' });
          }
          if (route === '/api/anidb/42/raw') {
            return Response.json({ anime: { '@id': '42', '@restricted': 'false',
              type: 'TV Series', startdate: '2026-11-01', enddate: '2026-11-15',
              episodecount: '1', titles: { title: { '@type': 'main',
                '#text': 'Seasonal Fixture 42' } }, episodes: { episode: {
                '@id': '1001', epno: { '@type': '1', '#text': '1' },
                title: { '#text': 'First' }, airdate: '2026-11-15',
              } } } });
          }
          return new Response(null, { status: 404 });
        } });
      const { app } = service;
      const login = await app.inject({ method: 'POST', url: '/api/login',
        headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
      assert.equal(login.statusCode, 200, login.body);
      const cookie = login.headers['set-cookie'].split(';')[0];
      const session = await app.inject({ url: '/api/session', headers: { cookie } });
      const request = id => app.inject({ method: 'POST', url: '/api/requests',
        headers: auth(cookie, session.json().csrfToken),
        payload: { anidbId: id, scope: 'installment', requestKey: `fixture-${id}` } });
      const browse = await app.inject({ url: '/api/seasons?year=2026&season=FALL',
        headers: { cookie } });
      assert.equal(browse.statusCode, 200, browse.body);
      assert.deepEqual(browse.json().items.map(item => item.anidbId), [42, 45]);
      const unknown = await request(44);
      assert.equal(unknown.json().reason, 'unknown_title', unknown.body);
      assert.ok(!exactReads.includes('/api/anidb/44'));
      const mismatch = await request(43);
      assert.equal(mismatch.json().reason, 'unknown_title', mismatch.body);
      const saved = await request(42);
      assert.equal(saved.statusCode, 202, saved.body);
      assert.ok(saved.json().requestId);
      const display = await app.inject({ url: '/api/catalogue/42/display', headers: { cookie } });
      assert.equal(display.statusCode, 200, display.body);
      assert.equal(display.json().title, 'Seasonal Fixture 42');
      const policy = openAccountLedger(dbPath, { now });
      try { policy.setAdultAllowed({ adminUserId: owner.id, userId: owner.id, allowed: false }); }
      finally { policy.close(); }
      const denied = await request(45);
      assert.equal(denied.statusCode, 403, denied.body);
      const protectedDisplay = await app.inject({ url: '/api/catalogue/45/display', headers: { cookie } });
      assert.equal(protectedDisplay.statusCode, 403, protectedDisplay.body);
    } finally {
      await service?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('an exact older request link resolves full display titles without rewriting historical titles',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'negev-full-request-'));const dbPath=path.join(dir,'negev.sqlite');
  const accounts=openAccountLedger(dbPath,{now:()=>1000});
  const owner=await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});accounts.close();
  const ledger=openRequestLedger(dbPath);
  const saved=ledger.submit({requesterId:owner.id,requestKey:'old',nowMs:1000,intent:{state:'ready',anidbId:19054,title:'WTTOR',kind:'series',episodeIds:[1],monitorFuture:false}});
  ledger.submit({requesterId:owner.id,requestKey:'new',nowMs:1001,intent:{state:'ready',anidbId:42,title:'New title',kind:'series',episodeIds:[2],monitorFuture:false}});ledger.close();
  const dump=gzipSync('# aid|type|language|title\n19054|1|x-jat|Tsuihousha Shokudou e Youkoso!\n19054|3|en|WTTOR\n19054|4|en|Welcome to the Outcast Restaurant!\n42|1|x-jat|New title\n42|4|en|New title\n');
  const service=await createUserService({dbPath,shokoBaseUrl:'http://shoko.internal:8111',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,anidbTitleDump:true,now:()=>1000,
    fetchImpl:async url=>String(url)==='https://anidb.net/api/anime-titles.dat.gz'?new Response(dump):json({})});
  try{
    const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'long-owner-passphrase'}});const cookie=login.headers['set-cookie'].split(';')[0];
    const evidence=new DatabaseSync(dbPath);
    evidence.prepare("INSERT INTO acquisition_attempts(id,request_id,anidb_id,indexer_id,candidate_digest,status,created_ms,updated_ms) VALUES(1,?,19054,1,'synthetic','reserved',1000,1000)").run(saved.requestId);
    evidence.prepare("INSERT INTO acquisition_rejections(attempt_id,torrent_hash,reason,rejected_ms) VALUES(1,?,'file_wrong_identity',1000)").run('a'.repeat(40));evidence.close();
    const cold=await service.app.inject({method:'GET',url:'/api/admin/review',headers:{cookie}});
    assert.equal(cold.statusCode,200,cold.body);
    assert.equal(cold.json().items[0].title,'Tsuihousha Shokudou e Youkoso!','review must load full titles even as the first catalogue read after startup');
    const r=await service.app.inject({method:'GET',url:`/api/requests?scope=all&requestId=${saved.requestId}`,headers:{cookie}});
    assert.equal(r.statusCode,200,r.body);assert.deepEqual(r.json().items.map(x=>x.id),[saved.requestId]);
    assert.equal(r.json().items[0].title,'Tsuihousha Shokudou e Youkoso!');assert.equal(r.json().items[0].englishTitle,'Welcome to the Outcast Restaurant!');
    const verify=openRequestLedger(dbPath);assert.equal(verify.getRequest(saved.requestId).title,'WTTOR');verify.close();
  }finally{await service.close();await rm(dir,{recursive:true,force:true});}
});

test('paced provisional recheck discovers a Shoko link with unchanged file timestamp', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-provisional-recheck-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const inventory = openShokoInventoryLedger(dbPath);
  inventory.recordFileObservation({ item: { fileId: 10,
    updated: '2026-11-08T00:00:00Z', state: 'provisional', pairs: [] },
  observedMs: 100 });
  inventory.close();
  let reads = 0;
  let service;
  try {
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false, now: () => 600_100,
      fetchImpl: async (url) => {
        assert.equal(url.pathname, '/api/v3/File/10');
        reads++;
        return json({ ID: 10, Updated: '2026-11-08T00:00:00Z',
          SeriesIDs: [{ SeriesID: { AniDB: 42 },
            EpisodeIDs: [{ AniDB: 1001 }] }] });
      } });
    assert.deepEqual(await service.tickShokoProvisional(),
      { state: 'recorded_file', fileId: 10 });
    assert.deepEqual(service.getObservedShokoFileIds({
      anidbId: 42, episodeId: 1001 }), [10]);
    assert.equal(reads, 1);
    assert.deepEqual(await service.tickShokoProvisional(), { state: 'idle' });
    assert.equal(reads, 1);
  } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a first title view counts a complete multi-page regular season from current proof', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-season-roster-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  primeSavedScope({dbPath,localRoot:dir});
  let clock = 1_000;
  let expireDuringPageRead = false;
  const accounts = openAccountLedger(dbPath, { now: () => clock });
  await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  accounts.close();
  const proofs = openFileProofLedger(dbPath, {
    positiveLifetimeMs: 30 * 60_000, now: () => clock });
  for (const episodeId of [...Array.from({ length: 99 }, (_, i) => i + 1), 101, 102]) proofs.observe({ anidbId: 144,
    episodeId, checkedMs: 999,
    proof: { fileId: episodeId + 10, libraryId: 102,
      ratingKey: episodeId + 20, partId: episodeId + 30 } });
  proofs.close();
  const pageReads = [];
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    fileProofLifetimeMs: 30 * 60_000, now: () => clock,
    today: () => '2026-11-13',
    plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
      publicSections: { episode: [102], movie: [] },
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
    fetchImpl: async (url) => {
      const endpoint = new URL(url);
      if (endpoint.pathname === '/api/v3/Series/AniDB/144') return Response.json({
        ID: 144, Title: 'Inuyasha', Type: 'TV', EpisodeCount: 101,
        Restricted: false });
      if (endpoint.pathname === '/api/v3/Series/AniDB/144/Episode') {
        const page = Number(endpoint.searchParams.get('page'));
        pageReads.push(page);
        if (page === 2 && expireDuringPageRead) clock = 30 * 60_000 + 1_000;
        return Response.json({ Total: 102, List: page === 1
          ? Array.from({ length: 100 }, (_, offset) => ({
            ID: offset + 1, AnimeID: 144, EpisodeNumber: offset + 1,
            Type: 'Episode', Title: `Episode ${offset + 1}`,
            AirDate: offset < 98 ? '2026-11-12' : '2026-11-14' }))
          : [{ ID: 101, AnimeID: 144, EpisodeNumber: 101,
            Type: 'Episode', Title: 'Episode 101', AirDate: '2026-11-15' },
          { ID: 102, AnimeID: 144, EpisodeNumber: 1,
            Type: 'Special', Title: 'Extra' }] });
      }
      return new Response(null, { status: 404 });
    } });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const response = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/144', headers: { cookie } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().regularSeason, { verified: 100, total: 101 });
    assert.deepEqual(response.json().regularEpisodeGaps, { all: [100], aired: [] });
    assert.deepEqual(response.json().regularSchedule,
      { aired: 98, upcoming: 3, undated: 0, verifiedAired: 98,
        total: 101, asOf: '2026-11-13',
        nextAirDate: '2026-11-14', nextEpisodeNumber: 99 });
    assert.deepEqual(pageReads, [1, 2]);
    expireDuringPageRead = true;
    const expired = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/144', headers: { cookie } });
    assert.equal(expired.statusCode, 200, expired.body);
    assert.equal(expired.json().regularSeason?.verified, 0,
      'a proof expiring during metadata reads must not stay Available');
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an unreleased title does not inspect public Plex availability', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-future-title-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  const paths = [];
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    now: () => 1_000, today: () => '2026-11-15',
    plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
      publicSections: { episode: [102], movie: [] },
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
    fetchImpl: async (url) => {
      const pathname = new URL(url).pathname;
      paths.push(pathname);
      if (pathname === '/api/v3/Series/AniDB/18626') return Response.json({
        ID: 18626, Title: 'Free Fire Daybreak', Type: 'TV',
        AirDate: '2027-01-01', EndDate: null, EpisodeCount: 0,
        Restricted: false });
      if (pathname === '/api/v3/Series/AniDB/18626/Episode') {
        return Response.json({ Total: 0, List: [] });
      }
      throw new Error(`Unexpected read: ${pathname}`);
    } });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const response = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/18626', headers: { cookie } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().releaseState, 'upcoming');
    assert.equal(response.json().monitorFuture, true);
    assert.equal(response.json().libraryPresence, undefined);
    assert.equal(response.json().regularSeason, undefined);
    assert.equal(paths.some((pathname) => pathname.startsWith('/library/')), false);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('weekly Airing applies saved tracking mode after the async schedule read', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-airing-schedule-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const clock = Date.parse('2026-11-09T12:00:00Z');
  const accounts = openAccountLedger(dbPath, { now: () => clock });
  const owner = await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  accounts.close();
  const week = { period: { week: '2026-W46', start_date: '2026-11-09',
    end_date: '2026-11-15' }, days: [
    { date: '2026-11-09', episodes: [50, 60].map((id) => ({
      anidb_id: id, anidb_episode_id: id * 10 + 1,
      anime_title: `Title ${id}`, episode_number: '1',
      episode_type: 'regular', adult_only: false })) },
    ...['10', '11', '12', '13', '14', '15'].map((day) => ({
      date: `2026-11-${day}`, episodes: [] }))] };
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    now: () => clock, fetchImpl: async (url) => {
      assert.equal(String(url), 'https://animap.id/api/anidb/schedule');
      return Response.json(week);
    } });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const read = async () => service.app.inject({ method: 'GET',
      url: '/api/airing', headers: { cookie } });
    const library = await read();
    assert.equal(library.statusCode, 200, library.body);
    assert.deepEqual(library.json().items, []);
    const ledger = openAccountLedger(dbPath, { now: () => clock });
    ledger.setAiringPreferences({ userId: owner.id, mode: 'custom',
      trackedAnidbIds: [50] });
    ledger.close();
    const custom = await read();
    assert.equal(custom.statusCode, 200, custom.body);
    assert.deepEqual(custom.json().items.map((item) => item.anidbId), [50]);
    assert.deepEqual(custom.json().items[0].libraryPresence,
      { state: 'unknown', verifiedEpisodeCount: 0 });
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a missing first-time Shoko episode queues one supported metadata refresh', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-first-metadata-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const importRoot = path.join(dir, 'Import');
  const handoffParent = path.join(dir, 'handoff');
  await mkdir(importRoot);
  await mkdir(handoffParent);
  const accounts = openAccountLedger(dbPath, { now: () => 1_000_000_000 });
  await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  accounts.close();
  const dump = gzipSync('# aid|type|language|title\n4158|1|x-jat|Pale Cocoon\n');
  let posts = 0;
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111/', shokoApiKey: 'synthetic',
    shokoImportRoot: importRoot, shokoImportFolderId: 1,
    acquisitionImportParent: handoffParent, acquisitionImportFolderId: 2,
    anidbTitleDump: true,
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    now: () => 1_000_000_000,
    plex: { plexBaseUrl: 'http://plex.internal:32400/',
      plexToken: 'synthetic', publicSections: { episode: [102], movie: [] },
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMount: { appRoot: '/source-pure', localRoot: dir } },
    fetchImpl: async (url, init) => {
      if (String(url) === 'https://anidb.net/api/anime-titles.dat.gz') {
        return new Response(dump, { status: 200 });
      }
      if (init.method === 'POST' && url.pathname ===
          '/api/v3/Series/AniDB/4158/Refresh') {
        posts++;
        return new Response('false', { status: 200 });
      }
      return new Response(null, { status: 404 });
    } });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    assert.equal(login.statusCode, 200);
    const cookie = login.headers['set-cookie'].split(';')[0];
    const search = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Pale', headers: { cookie } });
    assert.equal(search.statusCode, 200);
    assert.equal(search.json().items[0].anidbId, 4158);
    for (let retry = 0; retry < 2; retry++) {
      assert.deepEqual(await service.observeFirstTimeUncertain({
        anidbId: 4158, episodeIds: [1001], kind: 'series' }),
      { state: 'held', reason: 'shoko_metadata_missing', episodeId: 1001 });
    }
    assert.equal(posts, 1);
  } finally { await service.close(); await rm(dir, { recursive: true,
    force: true }); }
});

test('internal first-time observation rechecks targets without waiting for unrelated Import activity', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-first-time-service-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const importRoot = path.join(dir, 'Import');
  const automatedImportParent = path.join(dir, 'handoff', 'source');
  await mkdir(importRoot);
  await mkdir(automatedImportParent, { recursive: true });
  let clock = 100;
  let connectionState = 'connected';
  const reads = [];
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111/', shokoApiKey: 'synthetic',
    shokoImportRoot: importRoot, shokoImportFolderId: 1,
    acquisitionImportParent: automatedImportParent,
    acquisitionImportFolderId: 2,
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    readShokoConnectionState: () => ({ state: connectionState }),
    waitForImportQuiet: async (ms) => { clock += ms; },
    now: () => clock,
    plex: { plexBaseUrl: 'http://plex.internal:32400/',
      plexToken: 'synthetic', publicSections: { episode: [102], movie: [] },
      sourcePolicy: [{ libraryId: 102, type: 'show',
        agent: 'tv.plex.agents.custom.shoko', scanner: 'Plex TV Series',
        roots: ['/anime-native/Relay'] }],
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMount: { appRoot: '/source-pure', localRoot: dir } },
    prowlarr: { baseUrl: 'http://prowlarr.internal:9696/',
      apiKey: 'synthetic', indexerIds: [1] },
    fetchImpl: async (url, init) => {
      reads.push(url.pathname);
      assert.equal(init.method, 'GET');
      if (url.pathname === '/api/v3/Episode/AniDB/1001/Episode') {
        return new Response(null, { status: 404 });
      }
      if (url.pathname === '/api/v3/Episode/AniDB/1001') {
        return Response.json({ ID: 1001, AnimeID: 42 });
      }
      if (url.pathname === '/api/v3/Queue') {
        return Response.json({ WaitingCount: 0, BlockedCount: 0,
          ScheduledCount: 0, TotalCount: 0, CurrentlyExecuting: [], Pools: [] });
      }
      if (url.pathname === '/library/sections') {
        return Response.json({ MediaContainer: { size: 1, Directory: [{
          key: '102', type: 'show', agent: 'tv.plex.agents.custom.shoko',
          scanner: 'Plex TV Series',
          Location: [{ path: '/anime-native/Relay' }],
        }] } });
      }
      if (url.pathname === '/library/sections/102') {
        return Response.json({ MediaContainer: { librarySectionID: 102,
          Directory: [{ type: '4',
            key: '/library/sections/102/all?type=4' }] } });
      }
      if (url.pathname === '/library/sections/102/all') {
        return Response.json({ MediaContainer: { librarySectionID: 102,
          offset: 0, totalSize: 0, size: 0 } });
      }
      throw new Error(`Unexpected read: ${url.pathname}`);
    },
  });
  try {
    const snapshot = await service.observeFirstTimeUncertain({
      anidbId: 42, episodeIds: [1001], kind: 'series' });
    assert.equal(snapshot?.anidbId, 42, JSON.stringify({ snapshot, reads }));
    assert.equal(snapshot.shoko.state, 'unimported_targets');
    assert.equal(snapshot.plex.state, 'healthy_unconfirmed');
    assert.equal(snapshot.plex.complete, false);
    assert.equal(snapshot.plex.probeCoverage, 'health_only');
    assert.equal(snapshot.plex.sourceVerified, true);
    assert.equal(snapshot.importFence.state, 'target_rechecked');
    assert.equal(clock, 100);
    assert.equal(reads.filter((path) => path === '/api/v3/Queue').length, 0);
    assert.equal(reads.filter((path) => path === '/library/sections/102/all').length, 2);
    assert.equal(reads.some((path) => /torrent|download|prowlarr/i.test(path)), false);
    service.flagShokoReconciliation('feed_disconnected');
    connectionState = 'disconnected';
    const queueReads = reads.filter((path) => path === '/api/v3/Queue').length;
    const disconnected = await service.observeFirstTimeUncertain({
      anidbId: 42, episodeIds: [1001], kind: 'series' });
    assert.equal(disconnected?.importFence?.state, 'target_rechecked');
    assert.equal(reads.filter((path) => path === '/api/v3/Queue').length,
      queueReads);
    connectionState = 'connected';
    service.flagShokoReconciliation('feed_reconnected');
    const afterReconnect = await service.observeFirstTimeUncertain({
      anidbId: 42, episodeIds: [1001], kind: 'series' });
    assert.equal(afterReconnect?.importFence?.state, 'target_rechecked');
    const workerOptions = {
      qbBaseUrl: 'http://qb.internal:8080/',
      sessionGate: { get: async () => { throw Error('no login'); },
        invalidate: () => {} },
      stagingHostPath: importRoot,qbitStagingRoot:{importPath:'/Shoko'},
      verifyStagingRoot:async()=>({state:'verified_staging_root'}),
      inspectMounts: async () => { throw Error('no mount read'); },
      verifyShokoSource: async () => ({ state: 'verified_shoko_source' }),
      realpathImpl: async () => { throw Error('no path read'); },
      shokoProviderId: '11111111-2222-4333-8444-555555555555',
    };
    for(const stagingHostPath of [dir,path.join(importRoot,'child')]) assert.throws(()=>service.openAcquisitionWorkers({...workerOptions,stagingHostPath}),TypeError);
    const runtime = service.openAcquisitionWorkers(workerOptions);
    assert.equal((await runtime.start()).state, 'reconciled');
    assert.equal(runtime.getStatus().state, 'waiting');
    assert.equal(reads.filter((path) => /torrent|download|prowlarr/i.test(path)).length, 0);
    await service.close();
    assert.equal(runtime.getStatus().state, 'stopped');
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('account service exposes an empty, admin-only operational review', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-review-service-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-shoko-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    now: () => 1_000,
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const review = await service.app.inject({ method: 'GET',
      url: '/api/admin/review', headers: { cookie } });
    assert.equal(review.statusCode, 200, review.body);
    assert.deepEqual(review.json(), { state: 'review', items: [],
      nextAfterAttemptId: null });
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('opt-in AniDB dump search finds an unowned title and marks stale results', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-title-search-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let dumpAvailable = true;
  let shokoSearches = 0;
  let time = 1_000;
  const dump = gzipSync('# aid|type|language|title\n4158|1|x-jat|Pale Cocoon\n4158|4|en|The Pale Cocoon\n');
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-shoko-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    anidbTitleDump: true, now: () => time,
    fetchImpl: async (url) => {
      if (String(url) === 'https://anidb.net/api/anime-titles.dat.gz') {
        return new Response(dumpAvailable ? dump : null,
          { status: dumpAvailable ? 200 : 503 });
      }
      shokoSearches++;
      return json({ Total: 1, List: [{ ID: 1234, Title: 'Shoko Fallback' }] });
    },
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const broad = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Pale', headers: { cookie } });
    assert.equal(broad.statusCode, 200, broad.body);
    assert.equal(broad.json().items[0].anidbId, 4158);
    assert.equal(broad.json().items[0].englishTitle, 'The Pale Cocoon');
    assert.equal(broad.json().items[0].englishTitleChecked, true);
    assert.equal(broad.json().catalogueSource, 'anidb_dump');
    const english = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=The%20Pale%20Cocoon', headers: { cookie } });
    assert.equal(english.json().items[0].anidbId, 4158);
    assert.equal(shokoSearches, 0);
    dumpAvailable = false;
    time += 86_400_000;
    const stale = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Pale', headers: { cookie } });
    assert.equal(stale.json().items[0].anidbId, 4158);
    assert.equal(stale.json().catalogueSource, 'anidb_dump');
    assert.equal(stale.json().catalogueStale, true);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a first-load AniDB dump failure falls back to bounded Shoko search', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-title-fallback-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  const paths = [];
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-shoko-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    anidbTitleDump: true, now: () => 1_000,
    fetchImpl: async (url) => {
      paths.push(new URL(url).pathname);
      return String(url).startsWith('https://anidb.net/')
        ? new Response(null, { status: 503 })
        : json({ Total: 1, List: [{ ID: 1234, Title: 'Shoko Fallback' }] });
    },
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const search = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Fallback', headers: { cookie } });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json().items[0].anidbId, 1234);
    assert.equal(search.json().items[0].englishTitleChecked, false, 'a dump miss has not confirmed display-title absence');
    assert.equal(search.json().catalogueSource, 'shoko_cache');
    assert.deepEqual(paths, ['/api/anime-titles.dat.gz',
      '/api/v3/Series/AniDB/Search']);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a newly searched title can use exact public AniDB episodes before Shoko caches it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-fast-detail-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let shokoDetailReads = 0;
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-shoko-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    now: () => 1_000, today: () => '2026-11-08',
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes('/Series/AniDB/Search')) return json({ Total: 1,
        List: [{ ID: 19586, Title: '#Zombie Sagashitemasu' }] });
      if (target === 'https://animap.id/api/anidb/19586/raw') {
        return json({ anime: { '@id': '19586', '@restricted': 'false',
          type: 'TV Series', startdate: '2026-10-03', enddate: '2026-10-10',
          episodecount: '2', titles: { title: { '@type': 'main',
            '#text': '#Zombie Sagashitemasu' } }, episodes: { episode: [
            { '@id': '316607', epno: { '@type': '1', '#text': '1' },
              title: { '#text': 'First' }, airdate: '2026-10-03' },
            { '@id': '316608', epno: { '@type': '1', '#text': '2' },
              title: { '#text': 'Second' }, airdate: '2026-10-10' },
          ] } } });
      }
      shokoDetailReads++;
      return new Response(null, { status: 404 });
    },
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const session = await service.app.inject({ method: 'GET',
      url: '/api/session', headers: { cookie } });
    const csrf = session.json().csrfToken;
    const search = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Zombie', headers: { cookie } });
    assert.equal(search.statusCode, 200, search.body);
    const detail = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/19586', headers: { cookie } });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.deepEqual(detail.json().episodes.map((episode) => episode.id),
      [316607, 316608]);
    assert.equal(detail.json().monitorFuture, false);
    assert.equal(shokoDetailReads, 0, 'display stays on the fast archive path');
    const requested = await service.app.inject({ method: 'POST',
      url: '/api/requests', headers: auth(cookie, csrf),
      payload: { anidbId: 19586, scope: 'installment', requestKey: 'new-anime' } });
    assert.equal(requested.statusCode, 202, requested.body);
    const saved = await service.app.inject({ method: 'GET',
      url: `/api/requests/${requested.json().requestId}`, headers: { cookie } });
    assert.deepEqual(saved.json().episodeIds, [316607, 316608]);
    assert.equal(shokoDetailReads, 1, 'only an explicit Shoko miss permits the archive save');
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('catalogue search reports when its restart cache cannot be saved', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-title-cache-warning-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  const dump = gzipSync('# aid|type|language|title\n4158|1|x-jat|Pale Cocoon\n');
  const service = await createUserService({ dbPath,
    dataDir: path.join(dir, 'missing-cache-directory'),
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-shoko-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    anidbTitleDump: true, now: () => 1_000,
    fetchImpl: async () => new Response(dump) });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const search = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Pale', headers: { cookie } });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json().items[0].anidbId, 4158);
    assert.equal(search.json().catalogueCacheWriteFailed, true);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a slow AniDB title refresh does not occupy the Shoko metadata slot', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-title-load-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let finishDump;
  let dumpStarted;
  const started = new Promise((resolve) => { dumpStarted = resolve; });
  const pending = new Promise((resolve) => { finishDump = resolve; });
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-shoko-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    anidbTitleDump: true, now: () => 1_000,
    fetchImpl: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/anime-titles.dat.gz') {
        dumpStarted();
        return pending;
      }
      if (pathname === '/api/v3/Series/AniDB/1234') return json({
        ID: 1234, Title: 'Example Series', Type: 'TV', AirDate: '2026-01-01',
        EndDate: null, EpisodeCount: 1, Restricted: false,
      });
      if (pathname.endsWith('/Episode')) return json({ Total: 1,
        List: [{ ID: 1001, AnimeID: 1234, EpisodeNumber: 1,
          Type: 'Episode', Title: 'First', AirDate: '2026-01-01' }] });
      throw new Error('Unexpected provider request');
    },
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const search = service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Pale', headers: { cookie } });
    await started;
    const detail = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/1234', headers: { cookie } });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().state, 'details');
    finishDump(new Response(gzipSync('4158|1|x-jat|Pale Cocoon\n')));
    assert.equal((await search).statusCode, 200);
  } finally {
    finishDump?.(new Response(null, { status: 503 }));
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('signed-in user searches AniDB and saves an exact held request across restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-service-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  const owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  const methods = [];
  let showSecond = false;
  let showSpecial = false;
  let calendarDay = '2026-10-31';
  const videoName = 'Example Series - 01.mkv';
  const info = Buffer.from(`d6:lengthi1000e4:name${Buffer.byteLength(videoName)}:${videoName}12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae`);
  const torrent = Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]);
  const proxy = 'http://prowlarr.internal:9696/7/download?apikey=synthetic-prowlarr-key&link=abc123&file=Example';
  const movieName = 'Example Movie.mkv';
  const movieInfo = Buffer.from(`d6:lengthi1200e4:name${Buffer.byteLength(movieName)}:${movieName}12:piece lengthi16384e6:pieces20:bbbbbbbbbbbbbbbbbbbbe`);
  const movieTorrent = Buffer.concat([Buffer.from('d4:info'), movieInfo, Buffer.from('e')]);
  const movieProxy = 'http://prowlarr.internal:9696/7/download?apikey=synthetic-prowlarr-key&link=def456&file=Movie';
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    methods.push(`${init.method} ${parsed.pathname}`);
    if (parsed.pathname === '/api/v1/search') {
      assert.equal(init.headers['X-Api-Key'], 'synthetic-prowlarr-key');
      if (parsed.searchParams.get('query') === 'Example Movie') {
        return json([{ guid: 'synthetic-movie', indexerId: 7,
          title: 'Example Movie', size: 1200, protocol: 'torrent',
          seeders: 2, downloadUrl: movieProxy }]);
      }
      return json([{ guid: 'synthetic-release', indexerId: 7,
        title: 'Example Series 01', size: 1000, protocol: 'torrent',
        seeders: 3, downloadUrl: proxy }]);
    }
    if (parsed.pathname === '/7/download') {
      return new Response(parsed.searchParams.get('link') === 'def456'
        ? movieTorrent : torrent, { headers: {
        'content-type': 'application/x-bittorrent' } });
    }
    if (parsed.pathname === '/api/v3/Settings') {
      return json({ Import: { VideoExtensions: ['.mkv'] } });
    }
    if (parsed.pathname.endsWith('/Search')) {
      return parsed.searchParams.get('query') === 'Movie'
        ? json({ Total: 1, List: [{ ID: 2345, Title: 'Example Movie' }] })
        : json({ Total: 1, List: [{ ID: 1234, Title: 'Example Series' }] });
    }
    if (parsed.pathname.endsWith('/Relations')) return json([]);
    if (parsed.pathname.endsWith('/AniDB/2345/Episode')) {
      return json({ Total: 1, List: [{ ID: 2001, AnimeID: 2345,
        EpisodeNumber: 1, Type: 'Episode', Title: 'Movie', AirDate: '2026-01-01' }] });
    }
    if (parsed.pathname.endsWith('/Episode')) {
      return json({ Total: 1 + Number(showSecond) + Number(showSpecial),
        List: [{ ID: 1001, AnimeID: 1234,
          EpisodeNumber: 1, Type: 'Episode', Title: 'First', AirDate: '2026-10-01' },
        ...(showSecond ? [{ ID: 1002, AnimeID: 1234, EpisodeNumber: 2,
          Type: 'Episode', Title: 'Second', AirDate: '2026-11-01' }] : []),
        ...(showSpecial ? [{ ID: 1099, AnimeID: 1234, EpisodeNumber: 1,
          Type: 'Special', Title: 'Extra', AirDate: '2026-10-01' }] : [])] });
    }
    if (parsed.pathname.endsWith('/AniDB/1234')) {
      return json({ ID: 1234, Title: 'Example Series', Type: 'TV',
        AirDate: '2026-09-01', EndDate: null, EpisodeCount: 2, Restricted: false });
    }
    if (parsed.pathname.endsWith('/AniDB/2345')) {
      return json({ ID: 2345, Title: 'Example Movie', Type: 'Movie',
        AirDate: '2026-01-01', EndDate: null, EpisodeCount: 1, Restricted: false });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };
  const config = { dbPath, shokoBaseUrl: 'http://shoko.internal:8111',
    shokoApiKey: 'synthetic-shoko-key', sessionKey: randomBytes(32),
    prowlarr: { baseUrl: 'http://prowlarr.internal:9696',
      apiKey: 'synthetic-prowlarr-key', indexerIds: [7] },
    publicOrigin: origin, secureCookies: false, fetchImpl,
    now: () => 1_000, today: () => calendarDay };
  let service;
  try {
    service = await createUserService(config);
    const login = await service.app.inject({ method: 'POST', url: '/api/login', headers: { origin },
      payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = login.headers['set-cookie'].split(';')[0];
    const session = await service.app.inject({ method: 'GET', url: '/api/session',
      headers: { cookie } });
    const csrf = session.json().csrfToken;
    const unseen = await service.app.inject({ method: 'POST', url: '/api/requests',
      headers: auth(cookie, csrf),
      payload: { anidbId: 1234, scope: 'installment', requestKey: 'once' } });
    assert.equal(unseen.statusCode, 409);
    assert.deepEqual(methods, []);
    const search = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Example', headers: { cookie } });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json().items[0].anidbId, 1234);
    const airingDetail = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/1234', headers: { cookie } });
    assert.equal(airingDetail.statusCode, 200, airingDetail.body);
    assert.equal(airingDetail.json().monitorFuture, true);
    calendarDay = '2026-08-30';
    const unreleased = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/1234', headers: { cookie } });
    assert.equal(unreleased.json().releaseState, 'upcoming');
    assert.equal(unreleased.json().libraryPresence, undefined);
    calendarDay = '2026-10-31';
    const beforeHydration = methods.length;
    const disabledHydration = await service.app.inject({ method: 'POST',
      url: '/api/catalogue/1234/load-detail', headers: auth(cookie, csrf),
      payload: {} });
    assert.equal(disabledHydration.statusCode, 503);
    assert.equal(methods.length, beforeHydration);
    const unsaved = await service.app.inject({method:'POST',url:'/api/release-previews',
      headers:auth(cookie,csrf),payload:{anidbId:1234,scope:'installment',requestKey:'preview-only'}});
    assert.equal(unsaved.statusCode,200,unsaved.body);
    const previewPath='/api/release-previews/'+unsaved.json().previewId;
    const previewSearch=await service.app.inject({url:previewPath+'/releases?quality=all',headers:{cookie}});
    assert.equal(previewSearch.statusCode,200,previewSearch.body);
    assert.ok(previewSearch.json().items.length>0,previewSearch.body);
    const previewControl=await service.app.inject({url:previewPath+'/release-choice',headers:{cookie}});
    const previewInspection=await service.app.inject({method:'POST',url:previewPath+'/release-choice',headers:auth(cookie,csrf),
      payload:{action:'inspect',revision:previewControl.json().control.revision,token:previewSearch.json().items[0].token}});
    assert.equal(previewInspection.statusCode,200,previewInspection.body);
    assert.equal(previewInspection.json().state,'preflight');
    assert.equal(previewInspection.json().requestId,undefined,'unsaved inspection never masquerades as a real request');
    const emptyHistory=await service.app.inject({url:'/api/requests',headers:{cookie}});
    assert.equal(emptyHistory.json().items.length,0);
    const trackingProbe=new DatabaseSync(dbPath);
    trackingProbe.exec('CREATE TABLE tracking_write_probe(value INTEGER); CREATE TRIGGER tracking_insert_probe AFTER INSERT ON airing_preferences BEGIN INSERT INTO tracking_write_probe VALUES(1); END; CREATE TRIGGER tracking_update_probe AFTER UPDATE ON airing_preferences BEGIN INSERT INTO tracking_write_probe VALUES(1); END;');
    let created;
    try{
      created = await service.app.inject({ method: 'POST', url: '/api/requests',
      headers: auth(cookie, csrf),
      payload: { anidbId: 1234, scope: 'installment', requestKey: 'once' } });
    assert.equal(created.statusCode, 202, `${created.body} ${JSON.stringify(methods)}`);
      assert.equal(trackingProbe.prepare('SELECT count(*) AS n FROM tracking_write_probe').get().n,1,'one durable tracking write at the service commit boundary');
    }finally{trackingProbe.close();}
    const id = created.json().requestId;
    const read = await service.app.inject({ method: 'GET', url: `/api/requests/${id}`,
      headers: { cookie } });
    assert.deepEqual(read.json().episodeIds, [1001]);
    assert.equal(read.json().requesterId, owner.id);
    assert.equal(read.json().monitorFuture, true);
    const history = await service.app.inject({ method: 'GET',
      url: '/api/requests', headers: { cookie } });
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().items[0].requesterName, owner.username);
    const allHistory = await service.app.inject({ method: 'GET',
      url: '/api/requests?scope=all', headers: { cookie } });
    assert.equal(allHistory.statusCode, 200, allHistory.body);
    assert.equal(allHistory.json().items[0].requesterName, owner.username);
    assert.deepEqual(history.json().items[0].progress, { state: 'saved',
      targetCount: 1, privateVerifiedTargets: 0, activeAttempts: 0,
      reviewRequired: false, publicAvailability: 'unverified' });
    const candidates = await service.discoverCandidates({ requestId: id });
    assert.equal(candidates.state, 'candidates');
    assert.equal(candidates.items[0].evidence, 'unverified');
    assert.equal(methods.some((method) => method === 'GET /api/v1/search'), true);
    const inspected = await service.previewCandidate({ requestId: id,
      candidate: { guid: 'synthetic-release', indexerId: 7,
        title: 'Example Series 01', size: 1000 } });
    assert.equal(inspected.state, 'preflight');
    assert.equal(inspected.registeredInAniDb, false);
    assert.equal(inspected.downloadStarted, false);
    assert.deepEqual(inspected.episodeIds, [1001]);
    assert.equal(methods.filter((method) => method === 'GET /7/download').length, 2, 'preview and saved request inspect independently');
    showSecond = true;
    calendarDay = '2026-11-01';
    const airing = await service.pollAiringNextPage();
    assert.equal(airing.state, 'page');
    assert.equal(airing.afterId, 0);
    assert.equal(airing.results.length, 1);
    const afterAir = await service.app.inject({ method: 'GET',
      url: `/api/requests/${id}`, headers: { cookie } });
    assert.deepEqual(afterAir.json().episodeIds, [1001, 1002]);
    showSpecial = true;
    const special = await service.app.inject({ method: 'POST', url: '/api/requests',
      headers: auth(cookie, csrf), payload: { anidbId: 1234,
        scope: 'episodes', episodeIds: [1099], requestKey: 'special-once' } });
    assert.equal(special.statusCode, 202, special.body);
    const specialRead = await service.app.inject({ method: 'GET',
      url: `/api/requests/${special.json().requestId}`, headers: { cookie } });
    assert.deepEqual(specialRead.json().episodeIds, [1099]);
    assert.equal(specialRead.json().monitorFuture, false);
    const movieSearch = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Movie', headers: { cookie } });
    assert.equal(movieSearch.statusCode, 200, movieSearch.body);
    const movie = await service.app.inject({ method: 'POST', url: '/api/requests',
      headers: auth(cookie, csrf),
      payload: { anidbId: 2345, scope: 'installment', requestKey: 'movie-once' } });
    assert.equal(movie.statusCode, 202, movie.body);
    const movieRead = await service.app.inject({ method: 'GET',
      url: `/api/requests/${movie.json().requestId}`, headers: { cookie } });
    assert.equal(movieRead.json().kind, 'movie');
    assert.equal(movieRead.json().monitorFuture, false);
    assert.deepEqual(movieRead.json().episodeIds, [2001]);
    const movieCandidates = await service.discoverCandidates({
      requestId: movie.json().requestId });
    assert.equal(movieCandidates.state, 'candidates');
    assert.equal(movieCandidates.items[0].guid, 'synthetic-movie');
    const movieInspected = await service.previewCandidate({
      requestId: movie.json().requestId, candidate: {
        guid: 'synthetic-movie', indexerId: 7,
        title: 'Example Movie', size: 1200 } });
    assert.equal(movieInspected.state, 'preflight');
    assert.deepEqual(movieInspected.episodeIds, [2001]);
    assert.deepEqual(movieInspected.files[0].episodeIds, [2001]);
    assert.equal(movieInspected.downloadStarted, false);
    assert.equal(methods.every((method) => method.startsWith('GET ')), true);
    calendarDay = '2026-09-30';
    const future = await service.app.inject({ method: 'POST', url: '/api/requests',
      headers: auth(cookie, csrf), payload: { anidbId: 1234,
        scope: 'installment', requestKey: 'future-only' } });
    assert.equal(future.statusCode, 202, future.body);
    assert.equal(future.json().requestId, id);
    assert.equal(future.json().reason, 'already_monitored');
    assert.equal(future.json().created, false);
    const futureRead = await service.app.inject({ method: 'GET',
      url: `/api/requests/${future.json().requestId}`, headers: { cookie } });
    assert.deepEqual(futureRead.json().episodeIds, [1001, 1002]);
    assert.equal(futureRead.json().monitorFuture, true);
    const futureHistory = await service.app.inject({ method: 'GET',
      url: '/api/requests', headers: { cookie } });
    assert.deepEqual(futureHistory.json().items[0].progress, { state: 'saved',
      targetCount: 1, privateVerifiedTargets: 0, activeAttempts: 0,
      reviewRequired: false, publicAvailability: 'unverified' });
    await service.close();
    service = await createUserService({ ...config, fetchImpl: async () => {
      throw new Error('Catalogue must not be read on identical retry');
    } });
    const relogin = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const secondCookie = relogin.headers['set-cookie'].split(';')[0];
    const secondSession = await service.app.inject({ method: 'GET', url: '/api/session',
      headers: { cookie: secondCookie } });
    const retry = await service.app.inject({ method: 'POST', url: '/api/requests',
      headers: auth(secondCookie, secondSession.json().csrfToken),
      payload: { anidbId: 1234, scope: 'installment', requestKey: 'once' } });
    assert.equal(retry.statusCode, 202, retry.body);
    assert.equal(retry.json().requestId, id);
    assert.equal(retry.json().created, false);
  } finally {
    await service?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent catalogue reads do not pile up on Shoko', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-load-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  let calls = 0;
  let service;
  try {
    service = await createUserService({ dbPath, shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false,
      fetchImpl: async () => {
        calls++;
        started();
        return new Promise((resolve) => { release = resolve; });
      } });
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const first = service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Example', headers: { cookie } });
    await entered;
    const busy = await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Another', headers: { cookie } });
    assert.equal(busy.statusCode, 503);
    assert.equal(calls, 1);
    assert.deepEqual(await service.tickShokoInventory(),
      { state: 'held', reason: 'file_page_unavailable' });
    assert.equal(calls, 1);
    release(json({ Total: 0, List: [] }));
    assert.equal((await first).statusCode, 200);
  } finally {
    await service?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('account service records one Shoko direct-import page without dispatching acquisition', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-inventory-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let service;
  let calls = 0;
  try {
    service = await createUserService({ dbPath, shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false, fetchImpl: async (url, init) => {
        calls++;
        assert.equal(init.method, 'GET');
        if (url.pathname === '/api/v3/File/10') return json({ ID: 10,
          Updated: '2026-10-31T00:00:00Z', SeriesIDs: [{ SeriesID: { AniDB: 42 },
            EpisodeIDs: [{ AniDB: 1001 }] }] });
        assert.equal(url.pathname, '/api/v3/File');
        return json({ Total: 1, List: [{ ID: 10, Updated: '2026-10-31T00:00:00Z',
          SeriesIDs: [{ SeriesID: { AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }] }] });
      } });
    assert.deepEqual(await service.tickShokoRecentScan(),
      { state: 'held', reason: 'recent_observer_disabled' });
    assert.equal(calls, 0);
    assert.equal((await service.tickShokoInventory()).state, 'recorded');
    assert.deepEqual(service.getObservedShokoFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
    assert.equal(calls, 1);
    assert.deepEqual(await service.refreshShokoFile(10),
      { state: 'recorded_file', fileId: 10 });
    assert.equal(calls, 2);
    assert.deepEqual(await service.refreshShokoFile(0),
      { state: 'held', reason: 'invalid_file_id' });
    assert.equal(calls, 2);
    assert.deepEqual(service.acceptShokoEvent('file:hashed', [{ FileID: 10 }]),
      { state: 'queued', fileId: 10 });
    service.flagShokoReconciliation('feed_started');
    await service.close();
    assert.equal(calls, 3);
    assert.equal(service.getShokoEventState().reconciliationNeeded, true);
    service = await createUserService({ dbPath, shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false,
      fetchImpl: async () => { throw new Error('No scan on startup'); } });
    assert.deepEqual(service.getObservedShokoFileIds({ anidbId: 42, episodeId: 1001 }), [10]);
    assert.equal(calls, 3);
  } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a busy account metadata slot keeps a new direct-import target due', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-direct-busy-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let unblock;
  let entered;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  let service;
  try {
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
      sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
      now: () => 100,
      plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
        publicSections: { episode: [102], movie: [] },
        shokoMount: { appRoot: '/pure', localRoot: dir },
        plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
      fetchImpl: async (url) => {
        if (url.pathname === '/api/v3/File') return json({ Total: 1,
          List: [{ ID: 10, Updated: '2026-10-31T00:00:00Z',
            SeriesIDs: [{ SeriesID: { AniDB: 42 },
              EpisodeIDs: [{ AniDB: 1001 }] }] }] });
        if (url.hostname === 'plex.internal') {
          entered();
          await blocked;
          return new Response(null, { status: 503 });
        }
        throw new Error(`Unexpected metadata read: ${url.pathname}`);
      },
    });
    assert.equal((await service.tickShokoInventory()).state, 'recorded');
    const plexRead = service.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
    await started;
    assert.deepEqual(await service.tickDirectAvailability(),
      { state: 'held', reason: 'metadata_busy' });
    unblock();
    await plexRead;
    assert.deepEqual(service.getDirectAvailabilityStatus({ anidbId: 42,
      episodeId: 1001 }), { state: 'unknown' });
    const retry = await service.tickDirectAvailability();
    assert.equal(retry.state, 'checked');
    assert.deepEqual(retry.target, { anidbId: 42, episodeId: 1001 });
  } finally {
    unblock();
    await service?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a busy detail lookup keeps a file-fallback target due', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-file-fallback-busy-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let unblock;
  let entered;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  let service;
  try {
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
      sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
      now: () => 100,
      plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
        publicSections: { episode: [102], movie: [] },
        shokoMount: { appRoot: '/pure', localRoot: dir },
        plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
      fetchImpl: async (url) => {
        if (url.hostname === 'plex.internal') {
          entered();
          await blocked;
          return new Response(null, { status: 503 });
        }
        throw new Error(`Unexpected metadata read: ${url.pathname}`);
      },
    });
    const queue = openDirectAvailabilityQueue(dbPath);
    try { queue.enqueue({ anidbId: 42, episodeId: 1001, observedMs: 100 }); }
    finally { queue.close(); }
    const plexRead = service.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
    await started;
    assert.deepEqual(await service.tickFileAvailability(),
      { state: 'held', reason: 'metadata_busy' });
    unblock();
    await plexRead;
    const retry = await service.tickFileAvailability();
    assert.equal(retry.state, 'checked');
    assert.deepEqual(retry.target, { anidbId: 42, episodeId: 1001 });
  } finally {
    unblock();
    await service?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('opt-in inventory hints stay private in the durable Shoko ledger', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-hint-inventory-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let service;
  try {
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false,
      shokoInventoryHints: true, fetchImpl: async (url) => {
        assert.equal(url.pathname, '/api/v3/File');
        assert.deepEqual(url.searchParams.getAll('include'),
          ['XRefs,AbsolutePaths,ImportLimbo']);
        return json({ Total: 1, List: [{ ID: 10, Size: 5,
          Updated: '2026-10-31T00:00:00Z',
          Locations: [{ FileID: 10, IsAccessible: true,
            AbsolutePath: '/pure/Anime/episode.mkv' }],
          SeriesIDs: [{ SeriesID: { AniDB: 42 },
            EpisodeIDs: [{ AniDB: 1001 }] }] }] });
      } });
    assert.equal((await service.tickShokoInventory()).state, 'recorded');
    const ledger = openShokoInventoryLedger(dbPath);
    try {
      assert.deepEqual(ledger.getFileHint(10), {
        updated: '2026-10-31T00:00:00Z', size: 5,
        sourcePaths: ['/pure/Anime/episode.mkv'], observedMs: ledger.getFile(10).observedMs });
    } finally { ledger.close(); }
  } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('opt-in recent import resumes a saved cursor and waits for Shoko recognition', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-recent-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const baseline = { fileId: 10, importedNs:
    String(BigInt(Date.parse('2026-10-31T00:00:10Z')) * 1_000_000n) };
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  const recent = openShokoRecentLedger(dbPath);
  recent.bootstrap(baseline);
  recent.close();
  let service;
  let linked = false;
  let nowMs = 100;
  const reads = [];
  try {
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false, shokoRecent: true,
      readShokoConnectionState: () => ({ state: 'connected' }),
      now: () => nowMs,
      fetchImpl: async (url, init) => {
        reads.push(url.pathname);
        assert.equal(init.method, 'GET');
        if (url.pathname === '/api/v3/File') {
          assert.ok(['-ImportedAt,-FileID', '-FileID'].includes(
            url.searchParams.get('sortOrder')));
          if (url.searchParams.get('sortOrder') === '-FileID') {
            return json({ Total: 1, List: [{ ID: 11, Imported: null }] });
          }
          return json({ Total: 2, List: [
            { ID: 11, Imported: '2026-10-31T00:00:11Z' },
            { ID: 10, Imported: '2026-10-31T00:00:10Z' },
          ] });
        }
        assert.equal(url.pathname, '/api/v3/File/11');
        return json({ ID: 11, Updated: linked
          ? '2026-10-31T00:01:00Z' : '2026-10-31T00:00:11Z',
        SeriesIDs: linked ? [{ SeriesID: { AniDB: 42 },
          EpisodeIDs: [{ AniDB: 1001 }] }] : [] });
      } });
    assert.deepEqual(reads, []);
    assert.deepEqual(await service.tickShokoRecentScan(),
      { state: 'caught_up', added: 1 });
    assert.deepEqual(await service.tickShokoRecentDrain(),
      { state: 'retry_scheduled', fileId: 11 });
    assert.deepEqual(service.getObservedShokoFileIds({ anidbId: 42,
      episodeId: 1001 }), []);
    const pendingPath = { ManagedFolderID: 1, RelativePath: 'new/11.mkv' };
    service.acceptShokoEvent('file:detected', [pendingPath]);
    assert.equal(service.getImportFeedState().state, 'unverified');
    service.acceptShokoEvent('file:hashed', [{ ...pendingPath, FileID: 11 }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(service.getShokoArrivalState(),
      { state: 'busy', pendingPaths: 1 });
    nowMs = 300_100;
    linked = true;
    assert.deepEqual(await service.tickShokoRecentDrain(),
      { state: 'acknowledged', fileId: 11 });
    assert.deepEqual(service.getShokoArrivalState(),
      { state: 'unverified', pendingPaths: 0 });
    assert.deepEqual(service.getObservedShokoFileIds({ anidbId: 42,
      episodeId: 1001 }), [11]);
    assert.equal(service.getShokoEventState().reconciliationNeeded, true);
    assert.deepEqual(await service.tickShokoRecentScan(),
      { state: 'caught_up', added: 0 });
    assert.equal(service.getShokoEventState().reconciliationNeeded, false);
    assert.equal(service.getImportFeedState().state, 'connected');
    service.flagShokoReconciliation('feed_disconnected');
    assert.deepEqual(await service.tickShokoRecentScan(),
      { state: 'caught_up', added: 0 });
    assert.equal(service.getShokoEventState().reconciliationNeeded, true);
    assert.equal(service.getShokoEventState().fullReconciliationNeeded, true);
    assert.equal(service.getImportFeedState().state, 'unverified');
    assert.equal(reads.filter((path) => path === '/api/v3/File').length, 12);
    assert.equal(reads.filter((path) => path === '/api/v3/File/11').length, 3);
  } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('recent import without an operator baseline cannot read Shoko or advance', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-recent-empty-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let service;
  let reads = 0;
  try {
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111',
      shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false, shokoRecent: true,
      fetchImpl: async () => { reads++; throw new Error('unexpected Shoko read'); } });
    assert.deepEqual(await service.tickShokoRecentScan(),
      { state: 'held', reason: 'recent_baseline_required' });
    assert.equal(reads, 0);
  } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a feed gap clears only after two connected, generation-stable full inventories', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-feed-catchup-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let connected = false;
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    readShokoConnectionState: () => ({ state: connected ? 'connected' : 'disconnected' }),
    fetchImpl: async (url, init) => {
      assert.equal(url.pathname, '/api/v3/File');
      assert.equal(init.method, 'GET');
      return json({ Total: 0, List: [] });
    } });
  try {
    service.flagShokoReconciliation('feed_disconnected');
    await service.tickShokoInventory();
    await service.tickShokoInventory();
    assert.equal(service.getShokoEventState().fullReconciliationNeeded, true);
    connected = true;
    await service.tickShokoInventory();
    assert.equal(service.getShokoEventState().fullReconciliationNeeded, true);
    service.flagShokoReconciliation('feed_reconnected');
    await service.tickShokoInventory();
    assert.equal(service.getShokoEventState().fullReconciliationNeeded, true);
    await service.tickShokoInventory();
    assert.equal(service.getShokoEventState().fullReconciliationNeeded, false);
    assert.equal(service.getImportFeedState().state, 'connected');
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('service shutdown drains an in-flight inventory page before closing SQLite', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-inventory-drain-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const service = await createUserService({ dbPath, shokoBaseUrl: 'http://shoko.internal:8111',
    shokoApiKey: 'synthetic-key', sessionKey: randomBytes(32),
    publicOrigin: origin, secureCookies: false, fetchImpl: async () => {
      entered();
      return new Promise((resolve) => { release = resolve; });
    } });
  try {
    const tick = service.tickShokoInventory();
    await started;
    let closed = false;
    const closing = service.close().then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closed, false);
    release(json({ Total: 0, List: [] }));
    assert.equal((await tick).state, 'recorded');
    await closing;
    assert.equal(closed, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('optional public Plex observer stays inert until an explicit account-service tick', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-plex-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
  accounts.close();
  let calls = 0;
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
      publicSections: { episode: [102], movie: [] },
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
    fetchImpl: async () => { calls++; return new Response(null, { status: 503 }); } });
  try {
    assert.equal(calls, 0);
    assert.deepEqual(await service.tickPublicPlexPage({ libraryId: 103, kind: 'episode' }),
      { state: 'held', reason: 'library_not_allowed' });
    assert.equal(calls, 0);
    assert.deepEqual(await service.tickPublicPlexPage({ libraryId: 102, kind: 'episode' }),
      { state: 'held', reason: 'key_page_unavailable' });
    assert.equal(calls, 1);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('opt-in title check survives the HTTP action and defers incomplete provider evidence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-user-title-check-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  accounts.close();
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    titleCheck: true, now: () => 1_000,
    plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
      publicSections: { episode: [102], movie: [] },
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
    fetchImpl: async (url) => {
      if (url.pathname === '/api/v3/Series/AniDB/Search') {
        return json({ Total: 1, List: [{ ID: 42, Title: 'Example' }] });
      }
      if (url.pathname === '/api/v3/Series/AniDB/42') {
        return json({ ID: 42, Title: 'Example', Type: 'Movie' });
      }
      if (url.pathname === '/api/v3/Series/AniDB/42/Episode') {
        return json({ Total: 1, List: [{ ID: 1001, AnimeID: 42,
          EpisodeNumber: 1, Type: 'Episode', Title: 'One' }] });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const session = await service.app.inject({ method: 'GET',
      url: '/api/session', headers: { cookie } });
    assert.equal(session.json().capabilities.titleChecks, true);
    assert.equal((await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Example', headers: { cookie } })).statusCode, 200);
    const url = '/api/catalogue/42/title-check';
    const started = await service.app.inject({ method: 'POST', url,
      headers: auth(cookie, session.json().csrfToken), payload: {} });
    assert.equal(started.statusCode, 202, started.body);
    assert.deepEqual(await service.tickTitleCheck(),
      { state: 'page_loaded', anidbId: 42, page: 1 });
    assert.deepEqual(await service.tickTitleCheck(),
      { state: 'deferred', reason: 'observer_unavailable' });
    assert.deepEqual((await service.app.inject({ method: 'GET', url,
      headers: { cookie } })).json(),
    { state: 'checking', generation: 1, totalCount: 1,
      checkedCount: 0, recentAvailableCount: 0,
      lastVerifiedAvailableCount: 0,runAvailableCount:0,reusedCount:0 });
    assert.equal((await service.tickTitleCheck()).state, 'idle', 'HTTP-started check honours the retry delay');
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('request history reflects recent title-check proof and loses it on expiry', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-title-progress-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  primeSavedScope({dbPath,localRoot:dir});
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  const owner = await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  accounts.close();
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: owner.id, requestKey: 'film', nowMs: 900,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      monitorFuture: false, episodeIds: [1001] } });
  requests.close();
  const titles = openTitleCheckLedger(dbPath);
  titles.start({ anidbId: 42, nowMs: 901 });
  const page = titles.claimNext({ nowMs: 902 });
  titles.recordPage({ claim: page, detail: { state: 'details',
    anidbId: 42, kind: 'movie', page: 1, total: 1,
    nextPage: null, episodes: [{ id: 1001 }] }, checkedMs: 903 });
  const target = titles.claimNext({ nowMs: 904 });
  titles.recordTarget({ claim: target, status: 'available', checkedMs: 905,proof:{fileId:10,libraryId:102,ratingKey:20,partId:30} });
  titles.close();
  let clock = 1_000;
  const service = await createUserService({ dbPath,
    shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    titleCheck: true, fileProofLifetimeMs: 30 * 60_000, now: () => clock,
    plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
      publicSections: { episode: [102], movie: [] },
      shokoMount: { appRoot: '/pure', localRoot: dir },
      plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
    fetchImpl: async (url) => {
      const endpoint = new URL(url);
      if (endpoint.pathname === '/api/v1/map') {
        return Response.json({ lastUpdate: '2026-11-05', data: [{ title: 'Example',
          status: 'ONGOING', animeSeason: { year: 2026, season: 'FALL' },
          sources: ['https://anidb.net/anime/42'] }] });
      }
      if (endpoint.pathname === '/api/anidb/42') {
        return Response.json({ anidb_id: 42, title: 'Example',
          title_english: 'English Example', type: 'TV Series',
          restricted: false, tags: [] });
      }
      if (endpoint.pathname === '/api/anidb/schedule') {
        // The service clock in this expiry test starts one second into 1970.
        return Response.json({ period: { week: '1970-W01',
          start_date: '1969-12-29', end_date: '1970-01-04' },
        days: Array.from({length:7}, (_,i) => ({
          date: new Date((i-3)*86400000).toISOString().slice(0,10), episodes: i === 3 ? [{
            anidb_id: 42, anidb_episode_id: 1001,
            anime_title: 'Example', episode_number: '1',
            episode_type: 'regular', adult_only: false }] : [] })) });
      }
      if (endpoint.pathname === '/api/v3/Series/AniDB/Search') {
        return json({ Total: 1, List: [{ ID: 42, Title: 'Example' }] });
      }
      throw Error('request history and search presence must not scan Plex');
    },
  });
  try {
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const read = async () => (await service.app.inject({ method: 'GET',
      url: '/api/requests', headers: { cookie } })).json().items[0].progress;
    const requestWithTitle = (await service.app.inject({ method: 'GET',
      url: '/api/requests', headers: { cookie } })).json().items[0];
    assert.equal(requestWithTitle.englishTitle, null, 'cold optional enrichment does not delay durable status');
    await new Promise(resolve => setImmediate(resolve));
    const warmRequest = (await service.app.inject({ method: 'GET',
      url: '/api/requests', headers: { cookie } })).json().items[0];
    assert.equal(warmRequest.englishTitle, 'English Example');
    const search = async () => (await service.app.inject({ method: 'GET',
      url: '/api/catalogue/search?q=Example', headers: { cookie } })).json().items[0];
    assert.equal((await search()).englishTitle, 'English Example');
    assert.equal((await search()).englishTitleChecked, true, 'cached display metadata carries its checked provenance');
    const display = async () => (await service.app.inject({ method: 'GET',
      url: '/api/catalogue/42/display', headers: { cookie } })).json();
    const season = async () => (await service.app.inject({ method: 'GET',
      url: '/api/seasons?year=2026&season=FALL', headers: { cookie } })).json().items[0];
    const airingSeason = async () => (await service.app.inject({ method: 'GET',
      url: '/api/seasons?year=2026&season=FALL&status=ongoing',
      headers: { cookie } })).json().items;
    const airingWeek = async () => (await service.app.inject({ method: 'GET',
      url: '/api/airing', headers: { cookie } })).json().items;
    assert.equal((await read()).publicVerifiedTargets, 1);
    assert.deepEqual((await search()).libraryPresence,
      { state: 'in_library', verifiedEpisodeCount: 1 });
    assert.deepEqual((await search()).verifiedLibraryPresence,
      { state: 'unknown', verifiedEpisodeCount: 0 },
      'temporary title proof does not make a verified Library search match');
    const classified = await display();
    assert.equal(classified.chineseProduction, false);
    assert.deepEqual(classified.libraryPresence,
      { state: 'in_library', verifiedEpisodeCount: 1 });
    assert.deepEqual(classified.verifiedLibraryPresence,
      { state: 'unknown', verifiedEpisodeCount: 0 });
    assert.deepEqual((await season()).libraryPresence,
      { state: 'in_library', verifiedEpisodeCount: 1 });
    assert.equal((await season()).englishTitle, 'English Example');
    assert.deepEqual(await airingSeason(), [],
      'a title check alone must not place a show in the library-only Airing view');
    assert.deepEqual(await airingWeek(), [],
      'a title check alone must not place a scheduled show in Airing');
    const exact = openFileProofLedger(dbPath, {
      positiveLifetimeMs: 30 * 60_000, now: () => clock });
    try {
      exact.observe({ anidbId: 42, episodeId: 1001,
        proof: { fileId: 10, libraryId: 102, ratingKey: 20, partId: 30 },
        checkedMs: 998 });
    } finally { exact.close(); }
    assert.deepEqual((await search()).verifiedLibraryPresence,
      { state: 'in_library', verifiedEpisodeCount: 1 });
    assert.deepEqual((await display()).verifiedLibraryPresence,
      { state: 'in_library', verifiedEpisodeCount: 1 });
    assert.deepEqual((await airingSeason()).map((item) => item.libraryPresence),
      [{ state: 'in_library', verifiedEpisodeCount: 1 }]);
    assert.deepEqual((await airingWeek()).map((item) => item.libraryPresence),
      [{ state: 'in_library', verifiedEpisodeCount: 1 }]);
    clock = 30 * 60_000 + 1_000;
    assert.equal((await read()).publicAvailability, 'unverified');
    assert.deepEqual((await search()).libraryPresence,
      { state: 'unknown', verifiedEpisodeCount: 0 });
    assert.deepEqual((await season()).libraryPresence,
      { state: 'unknown', verifiedEpisodeCount: 0 });
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

test('opt-in file proof contributes to request progress and expires without Plex reads', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-file-progress-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  primeSavedScope({dbPath,localRoot:dir});
  const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
  const owner = await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  accounts.close();
  const requests = openRequestLedger(dbPath);
  requests.submit({ requesterId: owner.id, requestKey: 'film', nowMs: 900,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      monitorFuture: false, episodeIds: [1001] } });
  requests.close();
  let clock = 1_000;
  let service;
  try {
    const prior = openFileProofLedger(dbPath, {
      positiveLifetimeMs: 30 * 60_000, now: () => clock });
    try {
      prior.observe({ anidbId: 42, episodeId: 1001,
        proof: { fileId: 10, libraryId: 102, ratingKey: 20, partId: 30 },
        checkedMs: 998 });
    } finally { prior.close(); }
    service = await createUserService({ dbPath,
      shokoBaseUrl: 'http://shoko.internal:8111', shokoApiKey: 'synthetic-key',
      sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
      shokoInventoryHints: true, fileBackfill: true,
      fileProofLifetimeMs: 30 * 60_000, now: () => clock,
      plex: { plexBaseUrl: 'http://plex.internal:32400', plexToken: 'synthetic',
        publicSections: { episode: [102], movie: [] },
        shokoMount: { appRoot: '/pure', localRoot: dir },
        plexMounts: [{ appRoot: '/source-pure', localRoot: dir }] },
      fetchImpl: async () => { throw Error('progress must not scan providers'); },
    });
    const login = await service.app.inject({ method: 'POST', url: '/api/login',
      headers: { origin }, payload: { username: 'Owner',
        password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const read = async () => (await service.app.inject({ method: 'GET',
      url: '/api/requests', headers: { cookie } })).json().items[0].progress;
    assert.equal((await read()).publicAvailability, 'verified_recently');
    const proof = openFileProofLedger(dbPath, {
      positiveLifetimeMs: 30 * 60_000, now: () => clock });
    try {
      assert.deepEqual(proof.observe({ anidbId: 42, episodeId: 1001,
        proof: { fileId: 10, libraryId: 102, ratingKey: 20, partId: 30 },
        checkedMs: 999 }), { state: 'recorded' });
    } finally { proof.close(); }
    assert.equal((await read()).publicVerifiedTargets, 1);
    const missingOldFile = await service.tickFileBackfill();
    assert.equal(missingOldFile.state, 'idle');
    assert.equal((await service.tickFileBackfill()).state, 'idle');
    clock = 30 * 60_000 + 1_000;
    assert.equal((await read()).publicAvailability, 'unverified');
  } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('requests expose saved airing preferences independently of a consumed choice',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-preference-projection-')),dbPath=path.join(dir,'state.sqlite');let service;
 try{
  const accounts=openAccountLedger(dbPath,{now:()=>1000});const owner=await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});accounts.close();
  const requests=openRequestLedger(dbPath);const saved=requests.submit({requesterId:owner.id,requestKey:'airing',nowMs:1000,intent:{state:'ready',anidbId:42,title:'Example',kind:'series',episodeIds:[1001],monitorFuture:true}});
  requests.updateReleaseControl(saved.requestId,requests.getReleaseControl(saved.requestId).revision,{mode:'auto',phase:'consumed',preference:{group:'SubsPlease',audio:'dual',knownEpisodeIds:[1001],createdMs:1000}},1000);requests.close();
  service=await createUserService({dbPath,shokoBaseUrl:'http://shoko.internal:8111',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,now:()=>1000,fetchImpl:async()=>json({})});
  const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'long-owner-passphrase'}});const cookie=login.headers['set-cookie'].split(';')[0];
  const r=await service.app.inject({url:'/api/requests',headers:{cookie}});assert.equal(r.statusCode,200,r.body);
  assert.equal(r.json().items[0].releaseSelection,null);
  assert.deepEqual(r.json().items[0].releasePreference,{group:'SubsPlease',audio:'dual'});
 }finally{await service?.close();await rm(dir,{recursive:true,force:true});}
});

test('history fallback uses validated Shoko page one without optional season roster reads',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-history-roster-')),dbPath=path.join(dir,'db.sqlite');let service,pending,timer;const entered=Promise.withResolvers(),release=Promise.withResolvers(),pages=[];
 try{
  primeSavedScope({dbPath,localRoot:dir});const accounts=openAccountLedger(dbPath,{now:()=>1000});
  const owner=await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});accounts.setAdultAllowed({adminUserId:owner.id,userId:owner.id,allowed:false});accounts.close();
  const requests=openRequestLedger(dbPath);requests.submit({requesterId:owner.id,requestKey:'history-roster',nowMs:1000,intent:{state:'ready',anidbId:144,title:'Saved roster title',kind:'series',monitorFuture:false,episodeIds:[1]}});requests.close();
  const proofs=openFileProofLedger(dbPath,{positiveLifetimeMs:30*60000,now:()=>1000});proofs.observe({anidbId:144,episodeId:1,checkedMs:999,proof:{fileId:11,libraryId:102,ratingKey:21,partId:31}});proofs.close();
  service=await createUserService({dbPath,shokoBaseUrl:'http://shoko.internal:8111',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,fileProofLifetimeMs:30*60000,now:()=>1000,today:()=> '2026-11-13',
   plex:{plexBaseUrl:'http://plex.internal:32400',plexToken:'synthetic',publicSections:{episode:[102],movie:[]},shokoMount:{appRoot:'/pure',localRoot:dir},plexMounts:[{appRoot:'/source-pure',localRoot:dir}]},
   fetchImpl:async value=>{const url=new URL(value);
    if(url.pathname==='/api/v3/Series/AniDB/144')return Response.json({ID:144,Title:'Inuyasha',Type:'TV',EpisodeCount:101,Restricted:false});
    if(url.pathname==='/api/v3/Series/AniDB/144/Episode'){const page=Number(url.searchParams.get('page'));pages.push(page);if(page>1){entered.resolve();await release.promise;}
     return Response.json({Total:101,List:page===1?Array.from({length:100},(_,i)=>({ID:i+1,AnimeID:144,EpisodeNumber:i+1,Type:'Episode',Title:'Episode '+(i+1),AirDate:'2026-11-01'})):[{ID:101,AnimeID:144,EpisodeNumber:101,Type:'Episode',Title:'Last',AirDate:'2026-11-01'}]});}
    return new Response(null,{status:404});}
  });
  const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'long-owner-passphrase'}});assert.equal(login.statusCode,200,login.body);const cookie=login.headers['set-cookie'].split(';')[0];
  pending=service.app.inject({url:'/api/requests?view=history',headers:{cookie}}).then(response=>response);
  const result=await Promise.race([pending.then(response=>({response})),entered.promise.then(()=>({extraPage:true})),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('History classification did not finish')),5000)})]);
  assert.equal(result.extraPage,undefined,'page-one classification must not wait for page two');assert.equal(result.response.statusCode,200,result.response.body);
  assert.equal(result.response.json().items[0].title,'Saved roster title');assert.deepEqual(pages,[1]);
 }finally{clearTimeout(timer);release.resolve();if(pending)await pending;await service?.close();await rm(dir,{recursive:true,force:true});}
});

for (const mode of ['accepted','provider failed','stopping','event failed','delete','reimport','active deletion']) {
  test('serialized file events keep their turn behind metadata: '+mode,async () => {
    const dir=await mkdtemp(path.join(tmpdir(),'negev-event-turn-'));
    const dbPath=path.join(dir,'negev.sqlite');
    const gate=Promise.withResolvers(), entered=Promise.withResolvers();
    let service,active=0;
    const calls=[];
    try {
      service=await createUserService({dbPath, shokoBaseUrl:'http://shoko.internal:8111',
        shokoApiKey:'synthetic-key',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,
        fetchImpl:async url=>{
          const id=Number(url.pathname.split('/').at(-1));
          calls.push(id);
          assert.equal(++active,1);
          try {
            if(id===11){
              entered.resolve();
              await gate.promise;
              if(mode==='provider failed')throw Error('unavailable');
            }
            if(id===20 && mode==='event failed')return new Response(null,{status:503});
            return json({ID:id,Updated:'2026-10-31T00:00:00Z',
              SeriesIDs:[{SeriesID:{AniDB:42},EpisodeIDs:[{AniDB:1000+id}]}]});
          } finally {active--;}
        }});
      const deletingActive=mode==='active deletion';
      const occupied=deletingActive?service.acceptShokoEvent('file:relocated',[{FileID:11}]):service.refreshShokoFile(11);
      await entered.promise;
      const expected=Array.from({length:12},(_,i)=>20+i);
      for(const FileID of expected) service.acceptShokoEvent('file:relocated',[{FileID}]);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(calls,[11]);
      if(deletingActive)service.acceptShokoEvent('file:deleted',[{FileID:11}]);
      const deleted=mode==='delete'||mode==='reimport';
      if(deleted){
        for(const FileID of [20,21])service.acceptShokoEvent('file:deleted',[{FileID}]);
        if(mode==='reimport')service.acceptShokoEvent('file:relocated',[{FileID:21}]);
      }
      const close=mode==='stopping'?service.close():null;
      gate.resolve();
      await occupied;
      if(close){await close;assert.deepEqual(calls,[11]);return;}
      for(let i=0;i<50 && service.getShokoEventState().inFlight;i++)await new Promise(resolve=>setImmediate(resolve));
      if(deletingActive)assert.deepEqual(service.getObservedShokoFileIds({anidbId:42,episodeId:1011}),[]);
      const removed=deleted?(mode==='delete'?[20,21]:[20]):[];
      assert.deepEqual(calls,[11,...expected.filter(id=>!deleted||id>21),...(mode==='reimport'?[21]:[])]);
      for(const id of expected)assert.deepEqual(service.getObservedShokoFileIds({anidbId:42,episodeId:1000+id}),
        removed.includes(id)||mode==='event failed'&&id===20?[]:[id]);
      assert.equal(service.getShokoEventState().fullReconciliationNeeded,deletingActive||deleted||mode==='event failed');
    }finally{gate.resolve();await service?.close();await rm(dir,{recursive:true,force:true});}
  });
}
