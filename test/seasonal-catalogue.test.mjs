import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeasonalCatalogue } from '../src/catalogue/seasonal-catalogue.mjs';
import { openSeasonalSnapshot } from '../src/catalogue/seasonal-snapshot.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const row = (title, ...anidbIds) => ({
  title, type: 'TV', status: 'RELEASING',
  animeSeason: { season: 'FALL', year: 2026 },
  sources: anidbIds.map((id) => `https://anidb.net/anime/${id}`),
});
const reply = (body) => new Response(JSON.stringify(body), { status: 200,
  headers: { 'content-type': 'application/json' } });

test('catalogue years and per-card season survive archive and narrow pages beyond current year+2',async()=>{
 const entries=[{...row('Future',1),status:'UPCOMING',animeSeason:{year:2029,season:'WINTER'}},
  {...row('Older',2),status:'FINISHED',animeSeason:{year:1980,season:'SPRING'}}];
 const reader=createSeasonalCatalogue({fetchImpl:async url=>url.endsWith('/api/v1/map')?reply({lastUpdate:'2026-11-05',data:entries})
  :reply({anidb_id:Number(url.split('/').at(-1)),title:'Verified',type:'TV Series',restricted:false})});
 for(const query of [{year:0,season:'ALL'},{year:2029,season:'WINTER'}]){
  const page=await reader.read(query);assert.deepEqual(page.availableYears,[2029,1980]);
  assert.equal(page.items[0].year,2029);assert.equal(page.items[0].season,'WINTER');assert.equal(page.items[0].releaseStatus,'UPCOMING');
 }
});

test('cold page detail budget stops serial timeout groups without exposing unchecked titles',async()=>{
 let calls=0,active=0,peak=0;
 const reader=createSeasonalCatalogue({detailTimeoutMs:40,detailBudgetMs:50,fetchImpl:async(url,{signal})=>{
  if(url.endsWith('/api/v1/map'))return reply({lastUpdate:'2026-11-05',data:Array.from({length:36},(_,i)=>row('Title '+i,i+1))});
  calls++;active++;peak=Math.max(peak,active);
  try{await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}
  finally{active--;}
 }});
 const keepAlive=setInterval(()=>{},1000);
 try{const result=await reader.read({year:0,season:'ALL',limit:18});
  assert.equal(result.state,'partial');assert.deepEqual(result.items,[]);assert.equal(result.nextAfter,18);
  assert.ok(calls<=8,'one page budget stops repeated per-group timeout waits');assert.equal(peak,4);
 }finally{clearInterval(keepAlive);}
});
test('an uncooperative cold detail cannot hold the page or seed a late verified cache entry',async()=>{
 let finish;const wait=new Promise(resolve=>finish=resolve);let calls=0;
 const reader=createSeasonalCatalogue({detailTimeoutMs:40,detailBudgetMs:20,fetchImpl:async url=>{
  if(url.endsWith('/api/v1/map'))return reply({lastUpdate:'2026-11-05',data:[row('Title',1)]});
  calls++;await wait;return reply({anidb_id:1,title:'Late title',type:'TV Series',restricted:false});
 }});
 let settled=false;const reading=reader.read({year:0,season:'ALL',limit:18}).then(value=>{settled=true;return value;});
 try{
  await new Promise(resolve=>setTimeout(resolve,100));assert.equal(settled,true,'page deadline is independent of provider cooperation');
  assert.deepEqual((await reading).items,[]);finish();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reader.hasVerifiedTitle(1), false);
  const healthy=await reader.read({year:0,season:'ALL',limit:18});assert.equal(calls,2,'late timed-out metadata cannot seed verified cache');assert.equal(healthy.items[0].title,'Late title');
  assert.equal(reader.hasVerifiedTitle(1), true);
 }finally{finish();await reading;}
});
test('a page deadline retains already-validated cached facts beside a stalled title',async()=>{
 let finish;const wait=new Promise(resolve=>finish=resolve);
 const reader=createSeasonalCatalogue({detailBudgetMs:20,fetchImpl:async url=>{
  if(url.endsWith('/api/v1/map'))return reply({lastUpdate:'2026-11-05',data:[row('A',1),row('B',2)]});
  const id=Number(url.split('/').at(-1));if(id===1)await wait;
  return reply({anidb_id:id,title:'Verified '+id,type:'TV Series',restricted:false});
 }});
 await reader.read({year:0,season:'ALL',eligibleIds:new Set([2])});
 const keepAlive=setInterval(()=>{},1000);
 try{const result=await reader.read({year:0,season:'ALL'});assert.equal(result.state,'partial');assert.deepEqual(result.items.map(x=>x.anidbId),[2]);}
 finally{finish();clearInterval(keepAlive);}
});
test('a body completing after the page deadline cannot seed verified metadata',async()=>{
 let body,calls=0;const record={anidb_id:1,title:'Late body',type:'TV Series',restricted:false};
 const reader=createSeasonalCatalogue({detailBudgetMs:20,fetchImpl:async url=>{
  if(url.endsWith('/api/v1/map'))return reply({lastUpdate:'2026-11-05',data:[row('Title',1)]});
  calls++;return calls>1?reply(record):new Response(new ReadableStream({start(controller){body=controller;}}));
 }});
 const keepAlive=setInterval(()=>{},1000);
 try{const partial=await reader.read({year:0,season:'ALL'});assert.deepEqual(partial.items,[]);
  body.enqueue(new TextEncoder().encode(JSON.stringify(record)));body.close();await new Promise(resolve=>setImmediate(resolve));
  const fresh=await reader.read({year:0,season:'ALL'});assert.equal(calls,2);assert.equal(fresh.items[0].title,'Late body');
 }finally{clearInterval(keepAlive);}
});

for(const transition of ['rank-refresh','fallback-ready','ready-fallback'])test('catalogue continuation rejects changed ordering: '+transition,async()=>{
 let changed=false;
 const reader=createSeasonalCatalogue({now:()=>1000,rankings:{read:async()=>{
  if(transition==='fallback-ready'&&!changed||transition==='ready-fallback'&&changed)return{state:'unavailable'};
  const ids=changed||transition==='ready-fallback'?[3,2,1]:[1,2,3];
  const rows=ids.map((malId,i)=>({malId,rank:i+1,score:9-i,members:100-i}));return{state:'ready',checkedMs:1000,score:rows,popular:rows};}},
  fetchImpl:async url=>url.endsWith('/api/v1/map')?reply({lastUpdate:'2026-11-05',data:[1,2,3].map(id=>({...row('Title '+id,id),sources:['https://anidb.net/anime/'+id,'https://myanimelist.net/anime/'+id]}))})
   :reply({anidb_id:Number(url.split('/').at(-1)),title:'Verified',type:'TV Series',restricted:false})});
 const input={year:0,season:'ALL',sort:'score_desc',limit:2};const first=await reader.read(input);
 assert.match(first.catalogueRevision,/^[0-9a-f]{64}$/);
 const stable=await reader.read({...input,after:first.nextAfter,revision:first.catalogueRevision});
 assert.equal(stable.items.length,1);assert.equal(stable.catalogueRevision,first.catalogueRevision);
 assert.equal(new Set([...first.items,...stable.items].map(x=>x.anidbId)).size,3);
 changed=true;
 assert.deepEqual(await reader.read({...input,after:first.nextAfter,revision:first.catalogueRevision}),{state:'changed'},'never append a different order at an old offset');
 const fresh=await reader.read(input);assert.notEqual(fresh.catalogueRevision,first.catalogueRevision);
});

test('season pages keep exact unique AniDB IDs and label adult titles', async () => {
  const calls = [];
  const map = { lastUpdate: '2026-11-05', data: [
    row('Gamma', 3), row('Alpha', 1), row('Beta', 2),
    row('Uncertain join', 4, 5), row('Other year', 6),
  ] };
  map.data[4].animeSeason.year = 2025;
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) => {
    calls.push(url);
    if (url.endsWith('/api/v1/map')) return reply(map);
    const id = Number(url.split('/').at(-1));
    return reply({ anidb_id: id, title: `AniDB ${id}`,
      type: 'TV Series', restricted: id === 2 });
  }, now: () => 1000 });
  const first = await reader.read({ year: 2026, season: 'FALL', limit: 2 });
  assert.deepEqual(first, { state: 'ready', year: 2026, season: 'FALL',
    sourceDate: '2026-11-05', availableTags: [], availableYears:[2026,2025],total: 3, catalogueRevision:first.catalogueRevision,
    items: [{ anidbId: 1, title: 'AniDB 1',
      type: 'TV Series', releaseStatus: 'RELEASING', adult: false,
      chineseProduction: false,year:2026,season:'FALL' },
    { anidbId: 2, title: 'AniDB 2', type: 'TV Series',
      releaseStatus: 'RELEASING', adult: true,
      chineseProduction: false,year:2026,season:'FALL' }], nextAfter: 2 });
  const second = await reader.read({ year: 2026, season: 'FALL',
    after: first.nextAfter, limit: 2 });
  assert.deepEqual(second.items.map((item) => item.anidbId), [3]);
  assert.equal(second.total, 3);
  assert.equal(second.nextAfter, null);
  assert.equal(calls.filter((url) => url.endsWith('/api/v1/map')).length, 1);
  assert.equal(calls.some((url) => url.endsWith('/4') || url.endsWith('/5')), false);
  const archive = await reader.read({ year: 0, season: 'ALL', limit: 4 });
  assert.deepEqual(archive.items.map((item) => item.anidbId), [1, 2, 3, 6]);
  assert.equal(archive.nextAfter, null);
});

test('season cards retain the English title already returned by AniMap detail', async () => {
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-15', data: [row('Sousou no Frieren', 17)] })
      : reply({ anidb_id: 17, title: 'Sousou no Frieren',
        title_english: "Frieren: Beyond Journey's End", type: 'TV Series',
        restricted: false }), now: () => 1_000 });
  const page = await reader.read({ year: 2026, season: 'FALL' });
  assert.equal(page.items[0].englishTitle, "Frieren: Beyond Journey's End");
});

test('seasonal catalogue identifies Chinese production from the exact AniMap tag', async () => {
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-15', data: [
        { ...row('Donghua', 16201), tags: ['Chinese Production', 'Action'] },
        { ...row('Anime', 17), tags: ['Japanese production'] },
      ] })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: `Title ${url.split('/').at(-1)}`, type: 'TV Series',
        restricted: false }), now: () => 1_000 });
  const page = await reader.read({ year: 2026, season: 'FALL' });
  assert.equal(page.items.find((item) => item.anidbId === 16201)
    .chineseProduction, true);
  assert.equal(page.items.find((item) => item.anidbId === 17)
    .chineseProduction, false);
  assert.equal(reader.isChineseProduction(16201), true);
  assert.equal(reader.isChineseProduction(17), false);
  assert.equal(reader.isChineseProduction(99999), false);
});

test('Airing eligibility filters ongoing titles before pagination', async () => {
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: [
        { ...row('First', 1), status: 'ONGOING' },
        { ...row('Second', 2), status: 'ONGOING' },
        { ...row('Third', 3), status: 'ONGOING' },
      ] })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: `Title ${url.split('/').at(-1)}`, type: 'TV Series', restricted: false }),
    now: () => 1_000 });
  const page = await reader.read({ year: 2026, season: 'FALL',
    status: 'ongoing', eligibleIds: new Set([2, 3]), limit: 1 });
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((item) => item.anidbId), [2]);
  assert.equal(page.nextAfter, 1);
  const next = await reader.read({ year: 2026, season: 'FALL',
    status: 'ongoing', eligibleIds: new Set([2, 3]), limit: 1, after: 1 });
  assert.deepEqual(next.items.map((item) => item.anidbId), [3]);
  assert.equal(next.nextAfter, null);
  const byProof = await reader.read({ year: 2026, season: 'FALL',
    status: 'ongoing', eligibleTitle: (id) => id === 3, limit: 1 });
  assert.equal(byProof.total, 1);
  assert.deepEqual(byProof.items.map((item) => item.anidbId), [3]);
});

test('unknown restriction never displays a seasonal card and visibly marks partial data', async () => {
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: [row('Unknown', 7)] })
      : new Response('', { status: 503 }), now: () => 1000 });
  const result = await reader.read({ year: 2026, season: 'FALL' });
  assert.equal(result.state, 'partial');
  assert.deepEqual(result.items, []);
});

test('season type and tag filters apply before pagination using exact AniDB map entries', async () => {
  const entries = [
    { ...row('Action show', 1), status: 'ONGOING', tags: ['Action', 'Adventure'] },
    { ...row('Drama film', 2), type: 'MOVIE', tags: ['Drama'] },
    { ...row('Action film', 3), type: 'MOVIE', tags: ['Action'] },
    { ...row('Comedy OVA', 4), type: 'OVA', tags: ['Comedy'] },
  ];
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified title', type: 'Anime', restricted: false }),
  now: () => 1000 });
  const films = await reader.read({ year: 2026, season: 'FALL',
    kind: 'movies', limit: 1 });
  assert.deepEqual(films.items.map((item) => item.anidbId), [3]);
  assert.equal(films.nextAfter, 1);
  const second = await reader.read({ year: 2026, season: 'FALL',
    kind: 'movies', after: films.nextAfter, limit: 1 });
  assert.deepEqual(second.items.map((item) => item.anidbId), [2]);
  assert.equal(second.nextAfter, null);
  const actionShows = await reader.read({ year: 2026, season: 'FALL',
    kind: 'series', tag: 'action' });
  assert.deepEqual(actionShows.items.map((item) => item.anidbId), [1]);
  assert.equal(actionShows.nextAfter, null);
  assert.deepEqual(actionShows.availableTags,
    ['action', 'adventure', 'comedy', 'drama']);
  const both = await reader.read({ year: 2026, season: 'FALL',
    tag: 'action,adventure' });
  assert.deepEqual(both.items.map((item) => item.anidbId), [1]);
  const ongoing = await reader.read({ year: 2026, season: 'FALL',
    status: 'ongoing' });
  assert.deepEqual(ongoing.items.map((item) => item.anidbId), [1]);
  assert.deepEqual(ongoing.availableTags, ['action', 'adventure']);
  await assert.rejects(reader.read({ year: 2026, season: 'FALL',
    kind: 'unsafe' }), TypeError);
  await assert.rejects(reader.read({ year: 2026, season: 'FALL',
    tag: '\nunsafe' }), TypeError);
});

test('ongoing titles span seasons and sort before pagination', async () => {
  const older = { ...row('Zeta', 1), status: 'ONGOING',
    animeSeason: { season: 'SPRING', year: 2024 } };
  const newer = { ...row('Alpha', 2), status: 'ONGOING' };
  const finished = { ...row('Finished', 3), status: 'FINISHED' };
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: [older, newer, finished] })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: url.endsWith('/1') ? 'Zeta' : 'Alpha',
        type: 'TV Series', restricted: false }), now: () => 1000 });
  const newest = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'newest', limit: 1 });
  assert.deepEqual(newest.items.map((item) => item.anidbId), [2]);
  const next = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'newest', after: newest.nextAfter, limit: 1 });
  assert.deepEqual(next.items.map((item) => item.anidbId), [1]);
  const oldest = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'oldest' });
  assert.deepEqual(oldest.items.map((item) => item.anidbId), [1, 2]);
  const title = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'title_desc' });
  assert.deepEqual(title.items.map((item) => item.anidbId), [1, 2]);
  await assert.rejects(reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'popularity' }), TypeError);
});

test('airing order puts scheduled episodes first across catalogue pages', async () => {
  const entries = [
    { ...row('Old scheduled', 1), status: 'ONGOING',
      animeSeason: { season: 'SPRING', year: 2024 } },
    { ...row('New unscheduled', 2), status: 'ONGOING' },
    { ...row('Soon scheduled', 3), status: 'ONGOING' },
  ];
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: `Title ${url.split('/').at(-1)}`, type: 'TV Series',
        restricted: false }),
  readSchedule: async () => ({ state: 'ready', items: [
    { anidbId: 1, scheduledDate: '2026-11-12' },
    { anidbId: 3, scheduledDate: '2026-11-10' },
  ] }), now: () => Date.parse('2026-11-09T00:00:00Z') });
  const first = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'next_episode', limit: 1 });
  assert.deepEqual(first.items.map((item) => item.anidbId), [3]);
  assert.equal(first.orderState, 'schedule');
  const second = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'next_episode', after: first.nextAfter, limit: 2 });
  assert.deepEqual(second.items.map((item) => item.anidbId), [1, 2]);
  assert.equal(second.nextAfter, null);
});

test('airing order visibly falls back to newest when schedule is unavailable', async () => {
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: [
        { ...row('Older', 1), status: 'ONGOING',
          animeSeason: { season: 'SPRING', year: 2024 } },
        { ...row('Newer', 2), status: 'ONGOING' },
      ] })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
  readSchedule: async () => ({ state: 'unavailable' }),
  now: () => Date.parse('2026-11-09T00:00:00Z') });
  const page = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'next_episode' });
  assert.equal(page.orderState, 'fallback');
  assert.deepEqual(page.items.map((item) => item.anidbId), [2, 1]);
});

test('a slow schedule cannot hold an otherwise ready Airing catalogue page', async () => {
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: [
        { ...row('Ready', 1), status: 'ONGOING' },
      ] })
      : reply({ anidb_id: 1, title: 'Ready', type: 'TV Series',
        restricted: false }),
  readSchedule: () => new Promise(() => {}), scheduleWaitMs: 20,
  now: () => Date.parse('2026-11-09T00:00:00Z') });
  const start = performance.now();
  const page = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'next_episode' });
  assert.ok(performance.now() - start < 500);
  assert.equal(page.orderState, 'fallback');
  assert.deepEqual(page.items.map((item) => item.anidbId), [1]);
});

test('a cold catalogue page bounds detail fanout and finishes despite slow cards', async () => {
  const entries = Array.from({ length: 12 }, (_, index) =>
    row(`Title ${index + 1}`, index + 1));
  let active = 0;
  let peak = 0;
  const reader = createSeasonalCatalogue({ fetchImpl: async (url, options) => {
    if (url.endsWith('/api/v1/map')) {
      return reply({ lastUpdate: '2026-11-05', data: entries });
    }
    active++;
    peak = Math.max(peak, active);
    try {
      if (url.endsWith('/1')) return reply({ anidb_id: 1,
        title: 'Ready', type: 'TV Series', restricted: false });
      return await new Promise((_, reject) => options.signal.addEventListener(
        'abort', () => reject(options.signal.reason), { once: true }));
    } finally { active--; }
  }, detailTimeoutMs: 30, now: () => 1000 });
  const start = performance.now();
  const page = await reader.read({ year: 2026, season: 'FALL' });
  assert.ok(performance.now() - start < 300);
  assert.ok(peak <= 4);
  assert.equal(page.state, 'partial');
  assert.deepEqual(page.items.map((item) => item.anidbId), [1]);
});

test('Airing sorts the full eligible set by mapped MAL score or members', async () => {
  const entries = [1, 2, 3].map((id) => ({
    ...row(`Title ${id}`, id), status: 'ONGOING',
    sources: [`https://anidb.net/anime/${id}`,
      `https://myanimelist.net/anime/${id + 10}`],
  }));
  const observations = new Map([
    [1, { state: 'rated', score: 7.1, votes: 100, members: 9000, checkedMs: 1000 }],
    [2, { state: 'rated', score: 8.2, votes: 200, members: 4000, checkedMs: 1000 }],
    [3, { state: 'unrated', score: null, votes: 0, members: 1000, checkedMs: 1000 }],
  ]);
  const primed = [];
  const scoreCache = { prime(pairs) { primed.push(pairs); return {
    ready: true, checked: pairs.length, total: pairs.length }; },
  get(id) { return observations.get(id) ?? null; } };
  const reader = createSeasonalCatalogue({ scoreCache,
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const byScore = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'score_desc' });
  assert.equal(byScore.orderState, 'score');
  assert.deepEqual(byScore.items.map((item) => item.anidbId), [2, 1, 3]);
  assert.deepEqual(primed[0], [
    { anidbId: 1, malId: 11 }, { anidbId: 2, malId: 12 },
    { anidbId: 3, malId: 13 }]);
  const byPopularity = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'popular_desc' });
  assert.equal(byPopularity.orderState, 'popularity');
  assert.deepEqual(byPopularity.items.map((item) => item.anidbId), [1, 2, 3]);
  assert.deepEqual(byScore.items[0].rating, { score: 8.2,
    votes: 200, members: 4000, checkedMs: 1000 });
  assert.deepEqual(byPopularity.items[2].rating, { score: null,
    votes: 0, members: 1000, checkedMs: 1000 });
});

test('Airing keeps its fast fallback while scores warm in the background', async () => {
  const entries = [1, 2].map((id) => ({ ...row(`Title ${id}`, id),
    status: 'ONGOING', sources: [`https://anidb.net/anime/${id}`,
      `https://myanimelist.net/anime/${id + 10}`] }));
  const reader = createSeasonalCatalogue({
    scoreCache: { prime: () => ({ ready: false, checked: 0, total: 2 }),
      get: () => null },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const result = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'score_desc' });
  assert.equal(result.orderState, 'score_loading');
  assert.deepEqual(result.items.map((item) => item.anidbId), [1, 2]);
});

test('Browse primes only the visible page and exposes its mapped rating', async () => {
  const entries = Array.from({ length: 25 }, (_, index) => ({
    ...row(`Title ${index + 1}`, index + 1),
    sources: [`https://anidb.net/anime/${index + 1}`,
      `https://myanimelist.net/anime/${index + 101}`],
  }));
  const primed = [];
  const reader = createSeasonalCatalogue({
    scoreCache: { prime(pairs) { primed.push(pairs); return {
      ready: true, checked: pairs.length, total: pairs.length }; },
    get(id) { return id === 1 ? { state: 'rated', score: 8.4,
      votes: 200, members: 500, checkedMs: 1000 } : null; } },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const page = await reader.read({ year: 0, season: 'ALL', limit: 12 });
  assert.equal(primed.length, 1);
  assert.equal(primed[0].length, 12);
  assert.deepEqual(page.items[0].rating, { score: 8.4, votes: 200,
    members: 500, checkedMs: 1000 });
});

test('Browse ranks known mapped scores before pagination without fetching the whole archive', async () => {
  const entries = [1, 2, 3].map((id) => ({ ...row(`Title ${id}`, id),
    sources: [`https://anidb.net/anime/${id}`,
      `https://myanimelist.net/anime/${id + 10}`] }));
  const primed = [];
  const scores = new Map([
    [1, { state: 'rated', score: 7.1, votes: 100, members: 9000, checkedMs: 1000 }],
    [3, { state: 'rated', score: 8.2, votes: 200, members: 4000, checkedMs: 1000 }],
  ]);
  const reader = createSeasonalCatalogue({
    scoreCache: { prime(pairs) { primed.push(pairs); return {
      ready: false, checked: 0, total: pairs.length }; },
    get(id) { return scores.get(id) ?? null; } },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const page = await reader.read({ year: 0, season: 'ALL', limit: 2,
    sort: 'score_desc' });
  assert.equal(page.orderState, 'score_partial');
  assert.deepEqual(page.items.map((item) => item.anidbId), [3, 1]);
  assert.equal(primed[0].length, 2);
});

test('AniList top order puts Frieren ahead of unrelated cached MAL scores', async () => {
  const entries = [
    { ...row('Random recent title', 1), sources: [
      'https://anidb.net/anime/1', 'https://myanimelist.net/anime/100'] },
    { ...row('Sousou no Frieren', 2), sources: [
      'https://anidb.net/anime/2', 'https://myanimelist.net/anime/52991'] },
    { ...row('Fullmetal Alchemist Brotherhood', 3), sources: [
      'https://anidb.net/anime/3', 'https://myanimelist.net/anime/5114'] },
  ];
  const reader = createSeasonalCatalogue({
    scoreCache: { prime() { throw new Error('partial MAL cache was used'); },
      get() { throw new Error('partial MAL cache was used'); } },
    rankings: { async read(scope) {
      assert.equal(scope, 'all');
      return { state: 'ready', checkedMs: 1000,
        score: [{ malId: 52991, rank: 1, score: 9, members: 499125 },
          { malId: 5114, rank: 6, score: 9, members: 744418 }],
        popular: [{ malId: 5114, rank: 1, score: 9, members: 744418 },
          { malId: 52991, rank: 2, score: 9, members: 499125 }] };
    } },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const score = await reader.read({ year: 0, season: 'ALL',
    sort: 'score_desc', limit: 3 });
  assert.equal(score.orderState, 'anilist_score');
  assert.deepEqual(score.items.map((item) => item.anidbId), [2, 3, 1]);
  assert.deepEqual(score.items[0].rating, { source: 'anilist', score: 9,
    votes: null, members: 499125, checkedMs: 1000 });
  const popular = await reader.read({ year: 0, season: 'ALL',
    sort: 'popular_desc', limit: 3 });
  assert.deepEqual(popular.items.map((item) => item.anidbId), [3, 2, 1]);
});

test('AniList ranking leaves the existing newest-page MAL card rating intact', async () => {
  const entry = { ...row('Example', 1), sources: [
    'https://anidb.net/anime/1', 'https://myanimelist.net/anime/100'] };
  const reader = createSeasonalCatalogue({
    rankings: { async read() { throw new Error('newest must not read ranking'); } },
    scoreCache: { prime() { return { ready: true }; },
      get() { return { state: 'rated', score: 8.2, votes: 100,
        members: 500, checkedMs: 1000 }; } },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: [entry] })
      : reply({ anidb_id: 1, title: 'Example', type: 'TV Series',
        restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const page = await reader.read({ year: 0, season: 'ALL' });
  assert.deepEqual(page.items[0].rating, { score: 8.2, votes: 100,
    members: 500, checkedMs: 1000 });
});

test('Airing uses AniList card scores even when sorted by episode date', async () => {
  const entries = [1, 2].map((id) => ({ ...row(`Ongoing ${id}`, id),
    status: 'ONGOING', sources: [`https://anidb.net/anime/${id}`,
      `https://myanimelist.net/anime/${id + 100}`] }));
  const reader = createSeasonalCatalogue({
    rankings: { async read(scope) {
      assert.equal(scope, 'ongoing');
      return { state: 'ready', checkedMs: 1000,
        score: [{ malId: 101, rank: 1, score: 8.8, members: 5000 }],
        popular: [{ malId: 101, rank: 2, score: 8.8, members: 5000 }] };
    } },
    scoreCache: { prime() { throw new Error('MAL cache must not warm for Airing'); },
      get() { throw new Error('MAL score must not appear on Airing'); } },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-15', data: entries })
      : reply({ anidb_id: Number(url.split('/').at(-1)),
        title: 'Verified', type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-15T00:00:00Z') });
  const page = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'newest' });
  assert.deepEqual(page.items[0].rating, { source: 'anilist', score: 8.8,
    votes: null, members: 5000, checkedMs: 1000 });
  assert.equal(page.items[1].rating, undefined);
});

test('missing mapped ratings do not pretend to rank ongoing titles', async () => {
  const entries = [{ ...row('Unmapped', 1), status: 'ONGOING' }];
  const reader = createSeasonalCatalogue({
    scoreCache: { prime: () => ({ ready: true, checked: 0, total: 0 }),
      get: () => null },
    fetchImpl: async (url) => url.endsWith('/api/v1/map')
      ? reply({ lastUpdate: '2026-11-05', data: entries })
      : reply({ anidb_id: 1, title: 'Unmapped',
        type: 'TV Series', restricted: false }),
    now: () => Date.parse('2026-11-09T00:00:00Z') });
  const page = await reader.read({ year: 0, season: 'ALL',
    status: 'ongoing', sort: 'score_desc' });
  assert.equal(page.orderState, 'score_unavailable');
  assert.equal(page.items[0].rating, undefined);
});

test('provider outage uses a visibly stale cached map and cold failure is unavailable', async () => {
  let time = 1000;
  let fail = false;
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/v1/map')) {
      if (fail) return new Response('', { status: 503 });
      return reply({ lastUpdate: '2026-11-05', data: [row('One', 1)] });
    }
    return reply({ anidb_id: 1, title: 'One', type: 'TV Series',
      restricted: false });
  };
  const reader = createSeasonalCatalogue({ fetchImpl, now: () => time,
    cacheMs: 1000, staleMs: 10000 });
  assert.equal((await reader.read({ year: 2026, season: 'FALL' })).state, 'ready');
  fail = true;
  time = 3000;
  assert.equal((await reader.read({ year: 2026, season: 'FALL' })).state, 'stale');
  const cold = createSeasonalCatalogue({ fetchImpl, now: () => time });
  assert.deepEqual(await cold.read({ year: 2026, season: 'FALL' }),
    { state: 'unavailable' });
});

test('a restart serves a recent saved catalogue during a provider outage', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'negev-seasonal-'));
  const dbPath = join(directory, 'catalogue.sqlite');
  let failed = false;
  try {
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/v1/map')) {
        return failed ? new Response('', { status: 503 }) :
          reply({ lastUpdate: '2026-11-05', data: [row('One', 1)] });
      }
      return reply({ anidb_id: 1, title: 'One', type: 'TV Series',
        restricted: false });
    };
    const firstStore = openSeasonalSnapshot(dbPath);
    const first = createSeasonalCatalogue({ fetchImpl, now: () => 1000,
      snapshotStore: firstStore });
    assert.equal((await first.read({ year: 2026, season: 'FALL' })).state,
      'ready');
    firstStore.close();
    failed = true;
    const secondStore = openSeasonalSnapshot(dbPath);
    const second = createSeasonalCatalogue({ fetchImpl, now: () => 3000,
      cacheMs: 1000, staleMs: 10_000, snapshotStore: secondStore });
    const page = await second.read({ year: 2026, season: 'FALL' });
    assert.equal(page.state, 'stale');
    assert.equal(page.items[0].title, 'One');
    secondStore.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a transient snapshot write failure is retried without refetching the map', async () => {
  let time = 1_000;
  let fetches = 0;
  let saves = 0;
  const snapshotStore = {
    load: () => null,
    save: () => {
      saves++;
      if (saves === 1) throw new Error('database is locked');
    },
  };
  const reader = createSeasonalCatalogue({ snapshotStore,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/map')) {
        fetches++;
        return reply({ lastUpdate: '2026-11-05', data: [row('One', 1)] });
      }
      return reply({ anidb_id: 1, title: 'One', type: 'TV Series',
        restricted: false });
    }, now: () => time });
  assert.equal((await reader.read({ year: 2026, season: 'FALL' })).state,
    'ready');
  assert.equal(saves, 1);
  time += 60_000;
  assert.equal((await reader.read({ year: 2026, season: 'FALL' })).state,
    'ready');
  assert.equal(saves, 2);
  assert.equal(fetches, 1);
});

test('streamed map handles split Unicode and nested JSON without buffering the full map', async () => {
  const body = new TextEncoder().encode(JSON.stringify({ lastUpdate: '2026-11-05',
    data: [{ ...row('猫 { \\" show', 9), tags: [{ name: '猫' }] }] }));
  const stream = new ReadableStream({ start(controller) {
    for (let offset = 0; offset < body.length; offset += 7) {
      controller.enqueue(body.subarray(offset, offset + 7));
    }
    controller.close();
  } });
  const reader = createSeasonalCatalogue({ fetchImpl: async (url) =>
    url.endsWith('/api/v1/map')
      ? new Response(stream, { status: 200 })
      : reply({ anidb_id: 9, title: '猫 { show', type: 'OVA', restricted: true }),
  now: () => 1000 });
  const page = await reader.read({ year: 2026, season: 'FALL' });
  assert.equal(page.state, 'ready');
  assert.deepEqual(page.items, [{ anidbId: 9, title: '猫 { show',
    type: 'OVA', releaseStatus: 'RELEASING', adult: true,
    chineseProduction: false,year:2026,season:'FALL' }]);
});

test('invalid map ending and oversized decoded response never become an empty season', async () => {
  for (const response of [new Response('{"lastUpdate":"2026-11-05","data":[{}],}',
    { status: 200 }), new Response('{}', { status: 200,
    headers: { 'content-length': '60000001' } })]) {
    const reader = createSeasonalCatalogue({ fetchImpl: async () => response,
      now: () => 1000 });
    assert.deepEqual(await reader.read({ year: 2026, season: 'FALL' }),
      { state: 'unavailable' });
  }
});

test('released catalogue excludes announcements and unknown status before pagination without changing Airing',async()=>{
 const statuses=['UPCOMING','FINISHED','ONGOING','RELEASING','UNKNOWN'];
 const reader=createSeasonalCatalogue({fetchImpl:async url=>url.endsWith('/api/v1/map')?reply({lastUpdate:'2026-11-30',data:statuses.map((status,i)=>({...row('Title '+i,i+1),status}))}):reply({anidb_id:Number(url.split('/').at(-1)),title:'Verified',type:'TV Series',restricted:false})});
 const released=await reader.read({year:0,season:'ALL',status:'released'});assert.deepEqual(released.items.map(x=>x.anidbId),[2,3,4]);assert.equal(released.total,3);
 const airing=await reader.read({year:0,season:'ALL',status:'ongoing'});assert.deepEqual(airing.items.map(x=>x.anidbId),[3]);
 const all=await reader.read({year:0,season:'ALL'});assert.equal(all.total,5);
});
