import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCatalogueHydrator } from '../src/catalogue/catalogue-hydrator.mjs';
import { openHydrationLedger } from '../src/catalogue/hydration-ledger.mjs';

const nowMs = 1_000_000_000;
const detail = { state: 'details', anidbId: 1234, title: 'Example', kind: 'series',
  page: 1, complete: true, nextPage: null, total: 1,
  episodes: [{ id: 1001, number: 1, type: 'Episode', title: 'First' }] };

async function withLedger(run) {
  const base = path.resolve(tmpdir());
  const dir = await mkdtemp(path.join(base, 'negev-hydrator-'));
  const ledger = openHydrationLedger(path.join(dir, 'ledger.sqlite'));
  try { await run(ledger); }
  finally {
    ledger.close();
    assert.equal(path.dirname(path.resolve(dir)), base);
    await rm(dir, { recursive: true, force: true });
  }
}

test('one title gets one refresh and a later exact detail closes the claim', async () => withLedger(async (ledger) => {
  let currentDetail = { state: 'detail_pending', anidbId: 1234 };
  let posts = 0;
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => true,
    loadDetail: async () => currentDetail,
    ledger, requestHydration: async () => { posts++; return { state: 'queued' }; },
    now: () => nowMs,
  });
  const first = await hydrator.load({ anidbId: 1234 });
  assert.equal(first.state, 'pending');
  assert.equal(first.reason, 'refresh_queued');
  assert.equal(posts, 1);
  assert.deepEqual(await hydrator.load({ anidbId: 1234 }),
    { state: 'pending', reason: 'active_refresh' });
  assert.equal(posts, 1);
  currentDetail = detail;
  const loaded = await hydrator.load({ anidbId: 1234 });
  assert.equal(loaded.state, 'detail_ready');
  assert.equal(loaded.requestable, false);
  assert.equal(ledger.getClaim(first.claimId).status, 'completed');
}));

test('an exact missing first-time episode refreshes even when series detail exists', async () => withLedger(async (ledger) => {
  let posts = 0;
  let clock = nowMs;
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => true,
    loadDetail: async () => detail,
    ledger, requestHydration: async () => { posts++; return { state: 'queued' }; },
    now: () => clock,
  });
  const first = await hydrator.load({ anidbId: 1234,
    missingEpisodeId: 1002 });
  assert.equal(first.reason, 'refresh_queued');
  assert.equal(posts, 1);
  assert.equal((await hydrator.load({ anidbId: 1234,
    missingEpisodeId: 1002 })).reason, 'active_refresh');
  assert.equal(posts, 1);
  clock += 61_000;
  assert.equal((await hydrator.load({ anidbId: 1234 })).state,
    'detail_ready');
  assert.equal(ledger.getClaim(first.claimId).status, 'completed');
}));

test('an exact newly hydrated episode finishes its claim without another POST',
  async () => withLedger(async (ledger) => {
    let current = detail;
    let posts = 0;
    const hydrator = createCatalogueHydrator({
      isKnownTitle: async () => true, loadDetail: async () => current,
      ledger, requestHydration: async () => { posts++; return { state: 'queued' }; },
      now: () => nowMs,
    });
    const first = await hydrator.load({ anidbId: 1234,
      missingEpisodeId: 1002 });
    current = { ...detail, total: 2, episodes: [...detail.episodes,
      { id: 1002, number: 2, type: 'Episode', title: 'Second' }] };
    const second = await hydrator.load({ anidbId: 1234,
      missingEpisodeId: 1002 });
    assert.equal(second.state, 'detail_ready');
    assert.equal(ledger.getClaim(first.claimId).status, 'completed');
    assert.equal(posts, 1);
  }));

test('unknown title, Shoko outage and partial detail never submit refreshes', async () => withLedger(async (ledger) => {
  let known = false;
  let currentDetail = { state: 'detail_pending', anidbId: 1234 };
  let posts = 0;
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => known,
    loadDetail: async () => currentDetail,
    ledger, requestHydration: async () => { posts++; return { state: 'queued' }; },
    now: () => nowMs,
  });
  assert.deepEqual(await hydrator.load({ anidbId: 1234 }),
    { state: 'held', reason: 'unknown_title' });
  known = true;
  currentDetail = { state: 'unavailable' };
  assert.deepEqual(await hydrator.load({ anidbId: 1234 }),
    { state: 'held', reason: 'detail_unavailable' });
  currentDetail = { ...detail, complete: false, total: 2, nextPage: 2 };
  assert.deepEqual(await hydrator.load({ anidbId: 1234 }),
    { state: 'held', reason: 'invalid_detail_evidence' });
  assert.equal(posts, 0);
}));

test('wrong detail identity and failed POST remain held', async () => withLedger(async (ledger) => {
  let currentDetail = { state: 'detail_pending', anidbId: 1234 };
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => true,
    loadDetail: async () => currentDetail,
    ledger, requestHydration: async () => ({ state: 'unavailable' }),
    now: () => nowMs,
  });
  const first = await hydrator.load({ anidbId: 1234 });
  assert.equal(first.state, 'held');
  assert.equal(first.reason, 'refresh_unavailable');
  currentDetail = { ...detail, anidbId: 9999 };
  assert.deepEqual(await hydrator.load({ anidbId: 1234 }),
    { state: 'held', reason: 'invalid_detail_evidence' });
  assert.equal(ledger.getClaim(first.claimId).status, 'reserved');
}));

test('a later two-page title completes its existing claim without another refresh', async () => withLedger(async (ledger) => {
  let ready = false;
  let posts = 0;
  const pages = [
    { ...detail, total: 2, complete: false, nextPage: 2 },
    { ...detail, page: 2, total: 2, complete: false, episodes: [
      { id: 1002, number: 2, type: 'Episode', title: 'Second' }] },
  ];
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => true,
    loadDetail: async ({ page }) => ready ? pages[page - 1] : { state: 'detail_pending', anidbId: 1234 },
    ledger, requestHydration: async () => { posts++; return { state: 'queued' }; },
    now: () => nowMs,
  });
  const claim = await hydrator.load({ anidbId: 1234 });
  ready = true;
  const result = await hydrator.load({ anidbId: 1234 });
  assert.equal(result.state, 'detail_ready');
  assert.deepEqual(result.detail.episodes.map((episode) => episode.id), [1001, 1002]);
  assert.equal(ledger.getClaim(claim.claimId).status, 'completed');
  assert.equal(posts, 1);
}));

test('a ready earlier title releases the global refresh slot when a different title is loaded', async () => withLedger(async (ledger) => {
  let clock = nowMs;
  let firstReady = false;
  const posts = [];
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => true,
    loadDetail: async ({ anidbId }) => anidbId === 1234 && firstReady
      ? detail : { state: 'detail_pending', anidbId },
    ledger,
    requestHydration: async ({ anidbId }) => {
      posts.push(anidbId);
      return { state: 'queued' };
    },
    now: () => clock,
  });
  const first = await hydrator.load({ anidbId: 1234 });
  assert.equal(first.reason, 'refresh_queued');
  firstReady = true;
  clock += 61_000;
  const second = await hydrator.load({ anidbId: 5678 });
  assert.equal(second.reason, 'refresh_queued');
  assert.deepEqual(posts, [1234, 5678]);
  assert.equal(ledger.getClaim(first.claimId).status, 'completed');
}));

test('a pending earlier title still blocks a different refresh', async () => withLedger(async (ledger) => {
  let clock = nowMs;
  const posts = [];
  const hydrator = createCatalogueHydrator({
    isKnownTitle: async () => true,
    loadDetail: async ({ anidbId }) => ({ state: 'detail_pending', anidbId }),
    ledger,
    requestHydration: async ({ anidbId }) => {
      posts.push(anidbId);
      return { state: 'queued' };
    },
    now: () => clock,
  });
  const first = await hydrator.load({ anidbId: 1234 });
  clock += 61_000;
  assert.deepEqual(await hydrator.load({ anidbId: 5678 }),
    { state: 'pending', reason: 'active_refresh' });
  assert.deepEqual(posts, [1234]);
  assert.equal(ledger.getClaim(first.claimId).status, 'reserved');
}));


test('RSS can request missing episode-number metadata without inventing an AniDB ID',async()=>withLedger(async ledger=>{
 let posts=0;const hydrator=createCatalogueHydrator({isKnownTitle:async()=>true,loadDetail:async()=>detail,ledger,requestHydration:async()=>{posts++;return{state:'queued'}},now:()=>nowMs});
 assert.equal((await hydrator.load({anidbId:1234,missingEpisodeNumber:2})).reason,'refresh_queued');assert.equal(posts,1);
 assert.equal((await hydrator.load({anidbId:1234,missingEpisodeNumber:2})).reason,'active_refresh');assert.equal(posts,1);
}));

test('known valid zero-episode series can request hydration without becoming requestable', async () => withLedger(async ledger => {
  let posts=0;
  const hydrator=createCatalogueHydrator({isKnownTitle:async()=>true,
    loadDetail:async()=>({...detail,total:0,episodes:[]}),ledger,
    requestHydration:async()=>{posts++;return {state:'queued'}},now:()=>nowMs});
  const result=await hydrator.load({anidbId:1234,missingEpisodeNumber:1});
  assert.equal(result.reason,'refresh_queued');assert.equal(posts,1);
  assert.notEqual(result.requestable,true);
}));
for(const boundary of ['known','detail','complete-detail','previous-claim'])test('hydration authorization is current at every ledger write: '+boundary,async()=>withLedger(async ledger=>{
 let authorized=true,reservations=0,finishes=0,posts=0;
 if(boundary==='previous-claim')ledger.reserve({anidbId:4321,titleKnown:true,detailState:'detail_pending',nowMs:nowMs-1000});
 const guarded={...ledger,reserve(input){reservations++;return ledger.reserve(input);},finishFromDetail(...args){finishes++;return ledger.finishFromDetail(...args);},finishLatestFromDetail(...args){finishes++;return ledger.finishLatestFromDetail(...args);}};
 const hydrator=createCatalogueHydrator({isKnownTitle:async()=>{if(boundary==='known')authorized=false;return true;},loadDetail:async({anidbId})=>{if(anidbId===4321){authorized=false;return{...detail,anidbId:4321};}if(boundary==='detail'||boundary==='complete-detail')authorized=false;return boundary==='complete-detail'?detail:{state:'detail_pending',anidbId};},ledger:guarded,requestHydration:async()=>{posts++;return{state:'queued'};},now:()=>nowMs});
 const result=await hydrator.load({anidbId:1234,authorizeCommit:()=>authorized?null:{state:'held',reason:'account_access_changed'}});
 assert.equal(result.reason,'account_access_changed');assert.equal(reservations,0);assert.equal(finishes,0);assert.equal(posts,0);
}));

test('pending metadata wakes the exact title after the requested episode appears without a second refresh',()=>withLedger(async ledger=>{
 let clock=nowMs,posts=0,reads=0,current=detail;
 const signals=[];
 const hydrator=createCatalogueHydrator({ledger,now:()=>clock,isKnownTitle:async()=>true,
   loadDetail:async()=>{reads++;return current},onReady:id=>signals.push(id),
   requestHydration:async()=>{posts++;return {state:'queued'}}});
 const claim=await hydrator.load({anidbId:1234,missingEpisodeId:1002});
 assert.equal(claim.reason,'refresh_queued');
 clock+=5000;assert.equal(await hydrator.inspectActive(),false);
 current={...detail,total:2,episodes:[...detail.episodes,{id:1002,number:2,type:'Episode',title:'Second'}]};
 clock+=1000;assert.equal(await hydrator.inspectActive(),false);
 clock+=30000;assert.equal(await hydrator.inspectActive(),true);
 assert.deepEqual(signals,[1234]);assert.equal(posts,1);assert.equal(reads,3);
 assert.equal(ledger.getClaim(claim.claimId).status,'completed');
}));
