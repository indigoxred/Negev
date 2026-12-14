import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibraryEpisodeIndex, createLibraryEpisodeIndexRefresh } from '../src/catalogue/library-episode-index.mjs';
import { cachedRegularCoverage } from '../src/web/card-coverage.mjs';
import { catalogueAvailability } from '../src/web/public/card-availability.mjs';
import { createAniMapRawDetailReader } from '../src/catalogue/animap-raw-detail.mjs';

const regular = (id, number, title = '') => ({ id, number, title, type: 'Episode', airDate: '2025-01-01' });
const record = { kind: 'series', episodes: [regular(101, 1), regular(103, 2),
  { id: 102, number: 1, type: 'Special', airDate: '2025-06-07' }] };

test('a legacy roster keeps positive proof without implying the declared count was satisfied', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-index-legacy-'));
  const dbPath = join(root, 'library.sqlite');
  const index = openLibraryEpisodeIndex(dbPath, { now: () => 1000 });
  t.after(async () => { index.close(); await rm(root, { force: true, recursive: true }); });
  const old = new DatabaseSync(dbPath);
  try {
    old.prepare('INSERT INTO library_episode_indexes VALUES (?,?,?)').run(21, 1000, JSON.stringify({
      kind: 'series', totalEntries: 1, regularEpisodes: [regular(101, 1)], regularIds: [101], specialEpisodes: [],
    }));
  } finally { old.close(); }
  const card = () => catalogueAvailability({ state: 'in_library', regularCoverage:
    cachedRegularCoverage({ index: index.get(21), verifiedIds: new Set([101]), asOf: '2026-12-05' }) });
  assert.equal(card().text, '1 episode verified in Plex');
  assert.equal(index.put(21, { kind: 'series', episodeCount: 2, episodes: [regular(101, 1)] }), true);
  assert.match(card().text, /Episode list incomplete/);
});

test('background catalogue indexing persists coverage for untouched library titles across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = join(root, 'library.sqlite');
  let today = 1_000_000, reads = [];
  let index = openLibraryEpisodeIndex(db, { now: () => today });
  const refresh = createLibraryEpisodeIndexRefresh({ index,
    list: ({ afterAnidbId }) => afterAnidbId === 0
      ? { items: [{ anidbId: 21 }, { anidbId: 22 }], nextAfterAnidbId: null }
      : { items: [], nextAfterAnidbId: null },
    read: async anidbId => {
      reads.push(anidbId);
      if (anidbId === 21 && reads.length === 1) return null;
      return record;
    } });
  try {
    assert.equal(await refresh(), 2);
    assert.equal(index.get(21), null);
    assert.equal(index.get(22).regularEpisodes.length, 2);
    assert.equal(await refresh(), 1);
    assert.deepEqual(reads, [21, 22, 21]);
    index.close();
    index = openLibraryEpisodeIndex(db, { now: () => today });
    const proof = new Set([101, 103]);
    const saved = cachedRegularCoverage({ index: index.get(21), verifiedIds: proof, asOf: '2026-12-05' });
    assert.equal(saved.verified, 2);
    assert.equal(saved.specialTotal, 1);
    assert.equal(saved.specialVerified, 0);
    today += 8 * 24 * 60 * 60_000;
    assert.equal(index.get(21), null);
  } finally { index.close(); }
});

test('movie card coverage treats split editions as alternatives to a complete movie', () => {
  const film = [regular(1, 1, 'Complete Movie'), regular(2, 2, 'Part 1 of 2'),
    regular(3, 3, 'Part 2 of 2')];
  const asCard = (ids, episodes = film) => catalogueAvailability({ state: 'in_library', verifiedEpisodeCount: ids.length,
    regularCoverage: cachedRegularCoverage({ index: { kind: 'movie',
      regularIds: episodes.map(ep => ep.id), regularEpisodes: episodes }, verifiedIds: new Set(ids), asOf: '2026-12-05' }) });
  assert.equal(asCard([1]).text, 'Film available');
  assert.equal(asCard([2, 3]).text, 'Film available');
  assert.equal(asCard([2]).text, '1 film entry available');
  assert.equal(asCard([2], [film[1]]).text, '1 film entry available');
});

test('a rejected Library roster is retried on the paced deadline across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-index-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'library.sqlite');
  let now = 500_000;
  let index = openLibraryEpisodeIndex(dbPath, { now: () => now });
  const makeRefresh = () => createLibraryEpisodeIndexRefresh({ index,
    list: () => ({ items: [{ anidbId: 42 }], nextAfterAnidbId: null }),
    read: async () => ({ kind: 'series', episodes: [regular(101, 1), regular(101, 2)] }),
  });
  try {
    assert.equal(await makeRefresh()(), 1);
    assert.equal(index.get(42), null);
    index.close();
    index = openLibraryEpisodeIndex(dbPath, { now: () => now });
    assert.equal(await makeRefresh()(), 0);
    now += 300_000;
    assert.equal(await makeRefresh()(), 1);
  } finally { index.close(); }
});

test('recent legacy rosters get a bounded refresh share ahead of the ordinary cursor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-legacy-refresh-'));
  const dbPath = join(root, 'library.sqlite');
  const index = openLibraryEpisodeIndex(dbPath, { now: () => 1000 });
  t.after(async () => { index.close(); await rm(root, { recursive: true, force: true }); });
  const old = new DatabaseSync(dbPath);
  try {
    for (const id of [4, 6]) old.prepare('INSERT INTO library_episode_indexes VALUES (?,?,?)').run(id, 1000,
      JSON.stringify({ kind: 'series', totalEntries: 2, regularEpisodes: [regular(101, 1), regular(103, 2)],
        regularIds: [101, 103], specialEpisodes: [] }));
  } finally { old.close(); }
  const reads = [];
  const refresh = createLibraryEpisodeIndexRefresh({ index, limit: 2,
    list: ({ afterAnidbId }) => ({ items: [1, 2, 3, 4, 5, 6].filter(id => id > afterAnidbId)
      .map(anidbId => ({ anidbId })), nextAfterAnidbId: null }),
    read: async id => { reads.push(id); return { ...record, episodeCount: 2 }; },
  });
  assert.equal(await refresh(), 2);
  assert.deepEqual(reads, [4, 1]);
  assert.equal(await refresh(), 2);
  assert.deepEqual(reads, [4, 1, 6, 2]);
  const availability = catalogueAvailability({ state: 'in_library', regularCoverage:
    cachedRegularCoverage({ index: index.get(4), verifiedIds: new Set([101, 103]), asOf: '2026-12-05' }) });
  assert.equal(availability.text, '2/2 episodes available');
});

test('reusing an independently complete detail restores the Library denominator across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-complete-detail-'));
  const dbPath = join(root, 'library.sqlite');
  let index = openLibraryEpisodeIndex(dbPath, { now: () => 1000 });
  t.after(async () => { index.close(); await rm(root, { recursive: true, force: true }); });
  const old = new DatabaseSync(dbPath);
  try {
    old.prepare('INSERT INTO library_episode_indexes VALUES (?,?,?)').run(42, 1000, JSON.stringify({
      kind: 'series', totalEntries: 1, regularEpisodes: [regular(101, 1)], regularIds: [101], specialEpisodes: [],
    }));
  } finally { old.close(); }
  const detail = { ...record, anidbId: 42, state: 'details', episodeCount: 2,
    total: 3, page: 1, nextPage: null, complete: true };
  assert.equal(index.reuseCompleteDetail?.({ ...detail, episodeCount: null }) ?? false, false);
  assert.equal(index.reuseCompleteDetail?.({ ...detail, nextPage: 2 }) ?? false, false);
  assert.equal(index.get(42).legacyRoster, true);
  assert.equal(index.reuseCompleteDetail?.(detail) ?? false, true);
  index.close();
  index = openLibraryEpisodeIndex(dbPath, { now: () => 1001 });
  const availability = catalogueAvailability({ state: 'in_library', regularCoverage:
    cachedRegularCoverage({ index: index.get(42), verifiedIds: new Set([101]), asOf: '2026-12-05' }) });
  assert.equal(availability.text, 'Partial · 1/2 episodes');
});

test('a delayed smaller archive cannot supersede a complete current roster across restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'negev-library-archive-conflict-'));
  const dbPath=join(root,'library.sqlite');
  let clock=1000,index=openLibraryEpisodeIndex(dbPath,{now:()=>clock});
  t.after(async()=>{index.close();await rm(root,{recursive:true,force:true});});
  const short={kind:'series',episodeCount:1,episodes:[regular(101,1)]};
  const detail={...record,anidbId:42,state:'details',episodeCount:2,total:3,
    page:1,nextPage:null,complete:true,releaseDateSource:'shoko'};
  assert.equal(index.put(43,detail),true,'store a pre-upgrade two-episode archive without an authority marker');
  assert.equal(index.put(43,short),false,'a smaller snapshot cannot remove a recorded episode before current confirmation');
  assert.deepEqual(index.get(43).regularIds,[101,103]);
  assert.equal(index.put(42,short),true);
  clock+=24*60*60_000;
  let unblock,started;
  const waiting=new Promise(resolve=>{unblock=resolve;});
  const reading=new Promise(resolve=>{started=resolve;});
  const refresh=createLibraryEpisodeIndexRefresh({index,
    list:()=>({items:[{anidbId:42}],nextAfterAnidbId:null}),
    read:async()=>{started();await waiting;return short;}});
  const run=refresh();
  await reading;
  const recorded=index.reuseCompleteDetail(detail);
  clock++;
  unblock();
  await run;
  assert.equal(recorded,true,'current exact catalogue roster supersedes the archived subset');
  index.close();
  index=openLibraryEpisodeIndex(dbPath,{now:()=>clock});
  assert.deepEqual(index.get(42).regularIds,[101,103]);
  const coverage=cachedRegularCoverage({index:index.get(42),verifiedIds:new Set([101]),asOf:'2026-12-10'});
  assert.equal(catalogueAvailability({state:'in_library',regularCoverage:coverage}).text,'Partial · 1/2 episodes');
  assert.equal(index.reuseCompleteDetail({...detail,episodeCount:1,total:1,episodes:short.episodes}),true,
    'a subsequent complete current read can confirm a real catalogue revision');
  assert.deepEqual(index.get(42).regularIds,[101]);
});

for (const failure of ['invalid roster', 'invalid JSON', 'oversize body', 'body error']) {
  test(`Library refresh handles an AniMap 200 with ${failure} across restart`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'negev-library-invalid-archive-'));
    const dbPath = join(root, 'library.sqlite');
    let clock = 500_000;
    let reads = 0;
    let index = openLibraryEpisodeIndex(dbPath, { now: () => clock });
    t.after(async () => { index.close(); await rm(root, { recursive: true, force: true }); });
    const newWorker = () => {
      const reader = createAniMapRawDetailReader({ now: () => clock, fetchImpl: async () => {
        reads++;
        if (failure === 'invalid roster') return Response.json({ anime: { '@id': '99' } });
        if (failure === 'invalid JSON') return new Response('{');
        if (failure === 'oversize body') return new Response('too large', { headers: { 'content-length': '4000001' } });
        return new Response(new ReadableStream({ start: controller => controller.error(new TypeError('socket closed')) }));
      } });
      return createLibraryEpisodeIndexRefresh({ index,
        list: () => ({ items: [{ anidbId: 42 }], nextAfterAnidbId: null }),
        read: id => reader.readRecord(id, { reportRejected: true }),
      });
    };
    assert.equal(await newWorker()(), 1);
    index.close();
    index = openLibraryEpisodeIndex(dbPath, { now: () => clock });
    clock += 60_000;
    assert.equal(await newWorker()(), failure === 'body error' ? 1 : 0);
    assert.equal(reads, failure === 'body error' ? 2 : 1);
    assert.equal(index.get(42), null);
    clock += 240_000;
    assert.equal(await newWorker()(), 1);
  });
}

test('episode names for outstanding requests survive a roster restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'negev-request-labels-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const dbPath=join(dir,'library.sqlite');
  const index=openLibraryEpisodeIndex(dbPath);
  try { assert.ok(index.put(77,{kind:'series',episodeCount:1,episodes:[regular(333,1,'Homecoming')]},100)); }
  finally { index.close(); }
  const cold=openLibraryEpisodeIndex(dbPath,{now:()=>101});
  try {assert.equal(cold.get(77).regularEpisodes[0].title,'Homecoming');}
  finally {cold.close();}
});
