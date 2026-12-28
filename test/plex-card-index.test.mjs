import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openPlexCardIndex } from '../src/availability/plex-card-index.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { openDirectAvailabilityQueue } from
  '../src/availability/direct-availability-queue.mjs';
import { createPlexCardPageWorker, indexPlexCardPage, retryOnePlexCard } from
  '../src/availability/plex-card-page-worker.mjs';

const cleanup = [];
afterEach(async () => Promise.all(cleanup.splice(0).map((dir) => rm(dir,
  { recursive: true, force: true }))));
async function index() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-plex-index-'));
  cleanup.push(dir);
  return { path: path.join(dir, 'negev.sqlite'), ledger: openPlexCardIndex(
    path.join(dir, 'negev.sqlite')) };
}
const card = (ratingKey = 500, size = 5) => ({ libraryId: 102,
  ratingKey, kind: 'episode', parts: [{ partId: ratingKey + 100,
    libraryId: 102, plexPath: `/source-pure/${ratingKey}.mkv`, size }] });

test('revalidated storage moves during a delayed season refresh do not withdraw sibling proofs',async()=>{
  const {path:dbPath,ledger}=await index();
  let cards=ledger;
  const q=openDirectAvailabilityQueue(dbPath);
  const files=openFileProofLedger(dbPath,{positiveLifetimeMs:3600000,now:()=>5000});
  const target=n=>({anidbId:42,episodeId:1000+n});
  const item=(n,extra={})=>{
    const row=card(500+n);
    Object.assign(row.parts[0],{candidateKey:'1:'+n+':5',singleMediaId:700+n,parentShowKey:499,
      itemGuid:'tv.plex.agents.custom.shoko://episode/e'+n,
      showGuid:'tv.plex.agents.custom.shoko://show/42',externalGuids:[]},extra);
    return row;
  };
  const publish=n=>{
    const row=item(n);
    cards.recordCard({...row,observedMs:10});
    const proof={fileId:2000+n,libraryId:102,ratingKey:500+n,partId:600+n};
    q.enqueue({...target(n),observedMs:100+n});
    q.recordResult({claim:q.claimNext({nowMs:100+n}),state:'available',checkedMs:100+n,proof});
    files.observe({...target(n),proof,checkedMs:100+n});
  };
  const exact=n=>({expectedRevision:cards.getCardRevision(item(n)),exactVersion:cards.getWitnessVersion()});
  const available=n=>q.getStatus({...target(n),nowMs:3000}).state==='available';
  const count=()=>files.listCurrentTitles().items[0]?.verifiedEpisodeCount??0;
  try{
    for(let n=1;n<=12;n++)if(n!==6)publish(n);
    assert.equal(count(),11);
    const delayed=exact(1);
    for(let n=12;n>=1;n--)if(n!==6){
      const storageKey='1:'+(500+n)+':5';
      cards.recordCard({...item(n,{candidateKey:storageKey}),...exact(n),observedMs:500,
        revalidated:{...target(n),fileId:2000+n,libraryId:102,ratingKey:500+n,partId:600+n,storageKey}});
    }
    assert.equal(count(),11);
    assert.equal(available(6),false);
    assert.equal(cards.recordCard({...item(1,{inaccessible:true}),...delayed,observedMs:501}).state,'stale_card');
    publish(6);
    cards.close();cards=openPlexCardIndex(dbPath);
    cards.recordCard({...item(2,{candidateKey:'1:502:5'}),observedMs:600});
    cards.recordCard({...item(3,{candidateKey:null}),...exact(3),observedMs:650});
    assert.equal(count(),12);
    for(let n=1;n<=12;n++)assert.equal(available(n),true);
    const mutations=[{candidateKey:'2:91:5'},{inaccessible:true},{itemGuid:'local://77'},
      {showGuid:'tv.plex.agents.custom.shoko://show/90'},{parentShowKey:78},{singleMediaId:84},
      {externalGuids:['tv.plex.agents.custom.shoko://episode/e99']},{physicalSizeMismatch:true,candidateKey:null}];
    for(const [i,change] of mutations.entries()){
      cards.recordCard({...item(i+1,{candidateKey:i===5?'1:6:5':'1:'+(501+i)+':5',...change}),...exact(i+1),observedMs:700});
      assert.equal(available(i+1),false,JSON.stringify(change));
      assert.equal(count(),11-i);
    }
    cards.forgetCard({...item(9),observedMs:800});
    assert.equal(count(),3);
    assert.equal(available(9),false);
    assert.equal(available(10),true);
  }finally{files.close();q.close();cards.close()}
});

test('a durable physical identity selects one of many same-size Parts', async () => {
  const { path: dbPath, ledger } = await index();
  for (let ratingKey = 500; ratingKey < 512; ratingKey++) {
    const item = card(ratingKey);
    item.parts[0].candidateKey = `1:${ratingKey}:5`;
    ledger.recordCard({ ...item, observedMs: 10 });
  }
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }), { state: 'held', reason: 'candidate_budget_exceeded' });
  ledger.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.deepEqual(reopened.lookupCardsByCandidateKey({ keys: ['1:505:5'],
    libraryIds: [102], kind: 'episode' }),
  { state: 'candidates', cards: [{ libraryId: 102, ratingKey: 505 }] });
  assert.deepEqual(reopened.lookupCardsByCandidateKey({ keys: ['1:505:5'],
    libraryIds: [103], kind: 'episode' }),
  { state: 'candidates', cards: [] });
  reopened.close();
});

test('an exact card revision changes when its public Part changes', async () => {
  const { ledger } = await index();
  try {
    assert.equal(ledger.getCardRevision({ libraryId: 102,
      ratingKey: 500 }), null);
    ledger.recordCard({ ...card(), observedMs: 100 });
    const first = ledger.getCardRevision({ libraryId: 102,
      ratingKey: 500 });
    assert.equal(first.observedMs, 100);
    assert.equal(typeof first.identitySignature, 'string');
    ledger.recordCard({ ...card(500, 6), observedMs: 200 });
    const second = ledger.getCardRevision({ libraryId: 102,
      ratingKey: 500 });
    assert.equal(second.observedMs, 200);
    assert.notEqual(second.identitySignature, first.identitySignature);
  } finally { ledger.close(); }
});

test('refresh and removal retire the old physical identity candidate', async () => {
  const { ledger } = await index();
  const first = card(); first.parts[0].candidateKey = '1:10:5';
  ledger.recordCard({ ...first, observedMs: 10 });
  const replacement = card(); replacement.parts[0].candidateKey = '1:11:5';
  ledger.recordCard({ ...replacement, observedMs: 11 });
  const lookup = (key) => ledger.lookupCardsByCandidateKey({ keys: [key],
    libraryIds: [102], kind: 'episode' }).cards;
  assert.deepEqual(lookup('1:10:5'), []);
  assert.equal(lookup('1:11:5').length, 1);
  ledger.forgetCard({ libraryId: 102, ratingKey: 500, observedMs: 12 });
  assert.deepEqual(lookup('1:11:5'), []);
  ledger.close();
});

test('malformed physical identity candidates cannot enter or query the index', async () => {
  const { ledger } = await index();
  for (const key of ['1:2:6', '01:2:5', '1:0:5', '1:2:5\n', 'x:2:5']) {
    const item = card(); item.parts[0].candidateKey = key;
    assert.throws(() => ledger.recordCard({ ...item, observedMs: 10 }), TypeError);
    if (key !== '1:2:6') {
      assert.throws(() => ledger.lookupCardsByCandidateKey({ keys: [key],
        libraryIds: [102], kind: 'episode' }), TypeError);
    }
  }
  ledger.close();
});

test('legacy size-only index migrates without inventing physical identity', async () => {
  const { path: dbPath, ledger } = await index();
  ledger.close();
  const db = new DatabaseSync(dbPath);
  db.exec('DROP TABLE plex_part_candidates');
  db.exec(`CREATE TABLE plex_part_candidates (
    library_id INTEGER NOT NULL, rating_key INTEGER NOT NULL,
    part_id INTEGER NOT NULL CHECK(part_id>0),
    file_size INTEGER NOT NULL CHECK(file_size>0),
    plex_path TEXT NOT NULL,
    PRIMARY KEY(library_id,rating_key,part_id),
    FOREIGN KEY(library_id,rating_key)
      REFERENCES plex_card_observations(library_id,rating_key)) STRICT`);
  db.prepare(`INSERT INTO plex_card_observations
    (library_id,rating_key,kind,observed_ms) VALUES (102,500,'episode',10)`).run();
  db.prepare(`INSERT INTO plex_part_candidates
    (library_id,rating_key,part_id,file_size,plex_path)
    VALUES (102,500,600,5,'/source-pure/500.mkv')`).run();
  db.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.deepEqual(reopened.lookupCardsByCandidateKey({ keys: ['1:10:5'],
    libraryIds: [102], kind: 'episode' }).cards, []);
  const item = card(501); item.parts[0].candidateKey = '1:11:5';
  reopened.recordCard({ ...item, observedMs: 11 });
  assert.equal(reopened.lookupCardsByCandidateKey({ keys: ['1:11:5'],
    libraryIds: [102], kind: 'episode' }).cards.length, 1);
  reopened.close();
});

test('records scoped positive Parts and looks up only matching public card sizes', async () => {
  const { path: dbPath, ledger } = await index();
  assert.deepEqual(ledger.recordCard({ ...card(), observedMs: 10 }),
    { state: 'recorded_card' });
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102], kind: 'episode' }),
    { state: 'candidates', cards: [{ libraryId: 102, ratingKey: 500 }] });
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [103], kind: 'episode' }),
    { state: 'candidates', cards: [] });
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102], kind: 'movie' }),
    { state: 'candidates', cards: [] });
  ledger.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.equal(reopened.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 1);
  reopened.close();
});

test('a newer card refresh replaces old Parts; an older page cannot revert it', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(), observedMs: 10 });
  ledger.recordCard({ ...card(500, 8), observedMs: 20 });
  assert.deepEqual(ledger.recordCard({ ...card(), observedMs: 15 }),
    { state: 'stale_card' });
  assert.equal(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 0);
  assert.equal(ledger.lookupCards({ sizes: [8], libraryIds: [102],
    kind: 'episode' }).cards.length, 1);
  ledger.close();
});

test('a confirmed missing card retires its indexed Parts without erasing a newer observation', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(), observedMs: 10 });
  assert.deepEqual(ledger.forgetCard({ libraryId: 102, ratingKey: 500,
    observedMs: 9 }), { state: 'stale_card' });
  assert.equal(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 1);
  const result = await indexPlexCardPage({ libraryId: 102, kind: 'episode',
    offset: 0, now: () => 11, index: ledger,
    readPage: async () => ({ state: 'page', libraryId: 102, kind: 'episode',
      offset: 0, totalSize: 1, keys: [500], complete: false }),
    readCard: async () => ({ state: 'not_found' }) });
  assert.equal(result.state, 'page_indexed');
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }), { state: 'candidates', cards: [] });
  ledger.close();
});

test('a missing-card observation survives restart and rejects a delayed older card page', async () => {
  const { path: dbPath, ledger } = await index();
  ledger.recordCard({ ...card(), observedMs: 10 });
  assert.deepEqual(ledger.forgetCard({ libraryId: 102, ratingKey: 500,
    observedMs: 20 }), { state: 'card_forgotten' });
  ledger.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.deepEqual(reopened.recordCard({ ...card(), observedMs: 15 }),
    { state: 'stale_card' });
  assert.deepEqual(reopened.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }), { state: 'candidates', cards: [] });
  assert.deepEqual(reopened.recordCard({ ...card(), observedMs: 21 }),
    { state: 'recorded_card' });
  reopened.close();
});

test('an unseen missing card also rejects an older in-flight read', async () => {
  const { ledger } = await index();
  assert.deepEqual(ledger.forgetCard({ libraryId: 102, ratingKey: 500,
    observedMs: 20 }), { state: 'card_absent' });
  assert.deepEqual(ledger.recordCard({ ...card(), observedMs: 19 }),
    { state: 'stale_card' });
  ledger.close();
});

test('a confirmed missing retry also retires its old Part candidate', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(), observedMs: 10 });
  ledger.deferCard({ libraryId: 102, ratingKey: 500,
    kind: 'episode', nowMs: 10 });
  const result = await retryOnePlexCard({ libraryId: 102, kind: 'episode',
    index: ledger, now: () => 60_010,
    readCard: async () => ({ state: 'not_found' }) });
  assert.deepEqual(result, { state: 'retry_missing', ratingKey: 500 });
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }), { state: 'candidates', cards: [] });
  assert.equal(ledger.nextRetry({ libraryId: 102,
    kind: 'episode', nowMs: 100_000 }), null);
  ledger.close();
});

test('an exact card with no Media retires its old Part candidate', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(), observedMs: 10 });
  const result = await indexPlexCardPage({ libraryId: 102, kind: 'episode',
    offset: 0, now: () => 11, index: ledger,
    readPage: async () => ({ state: 'page', libraryId: 102, kind: 'episode',
      offset: 0, totalSize: 1, keys: [500], complete: false }),
    readCard: async () => ({ state: 'no_parts' }) });
  assert.equal(result.state, 'page_indexed');
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }), { state: 'candidates', cards: [] });
  ledger.close();
});

test('too many same-size candidates hold rather than dropping one arbitrarily', async () => {
  const { ledger } = await index();
  for (let key = 1; key <= 11; key++) {
    ledger.recordCard({ ...card(key), observedMs: key });
  }
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }), { state: 'held', reason: 'candidate_budget_exceeded' });
  ledger.close();
});

test('invalid section identity, paths and parts cannot enter the index', async () => {
  const { ledger } = await index();
  for (const input of [
    { ...card(), parts: [{ ...card().parts[0], libraryId: 103 }] },
    { ...card(), parts: [{ ...card().parts[0], plexPath: '/source-pure/../bad' }] },
    { ...card(), parts: [{ ...card().parts[0], size: 0 }] },
    { ...card(), parts: [] },
  ]) assert.throws(() => ledger.recordCard({ ...input, observedMs: 10 }), TypeError);
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102], kind: 'episode' }),
    { state: 'candidates', cards: [] });
  ledger.close();
});

test('page cursor is durable and rejects a stale concurrent advance', async () => {
  const { path: dbPath, ledger } = await index();
  assert.equal(ledger.getCursor({ libraryId: 102, kind: 'episode' }), 0);
  assert.deepEqual(ledger.advanceCursor({ libraryId: 102, kind: 'episode',
    expectedOffset: 0, nextOffset: 5 }),
  { state: 'cursor_advanced', offset: 5 });
  assert.deepEqual(ledger.advanceCursor({ libraryId: 102, kind: 'episode',
    expectedOffset: 0, nextOffset: 10 }),
  { state: 'held', reason: 'stale_cursor' });
  ledger.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.equal(reopened.getCursor({ libraryId: 102, kind: 'episode' }), 5);
  assert.equal(reopened.getCursor({ libraryId: 102, kind: 'movie' }), 0);
  reopened.close();
});

test('two identical complete key sweeps retire a card omitted from Plex', async () => {
  const { path: dbPath, ledger } = await index();
  ledger.recordCard({ ...card(500), observedMs: 1 });
  ledger.recordCard({ ...card(501), observedMs: 1 });
  let keys = [500, 501];
  let clock = 10;
  const worker = createPlexCardPageWorker({ libraryId: 102,
    kind: 'episode', pageSize: 2, index: ledger,
    now: () => clock++,
    readPage: async ({ offset }) => ({ state: 'page', libraryId: 102,
      kind: 'episode', offset, totalSize: keys.length, keys, complete: false }),
    readCard: async ({ ratingKey }) => ({ state: 'ok', complete: true,
      parts: card(ratingKey).parts }),
  });
  await worker.tick();
  keys = [500];
  await worker.tick();
  assert.equal(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 2);
  await worker.tick();
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards, [{ libraryId: 102, ratingKey: 500 }]);
  ledger.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.equal(reopened.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 1);
  reopened.close();
});

test('confirmed Plex sweep omission invalidates only its proven Available badge', async () => {
  const { path: dbPath, ledger } = await index();
  const queue = openDirectAvailabilityQueue(dbPath);
  try {
    for (const [episodeId, ratingKey] of [[1001, 500], [1002, 501]]) {
      ledger.recordCard({ ...card(ratingKey), observedMs: 1 });
      queue.enqueue({ anidbId: 42, episodeId, observedMs: episodeId });
      const claim = queue.claimNext({ nowMs: episodeId });
      queue.recordResult({ claim, state: 'available', checkedMs: episodeId,
        proof: { fileId: episodeId, libraryId: 102, ratingKey,
          partId: ratingKey + 100 } });
    }
    let clock = 2000;
    const worker = createPlexCardPageWorker({ libraryId: 102,
      kind: 'episode', index: ledger, now: () => clock++,
      readPage: async ({ offset }) => ({ state: 'page', libraryId: 102,
        kind: 'episode', offset, totalSize: 1, keys: [501] }),
      readCard: async () => ({ state: 'ok', complete: true,
        parts: card(501).parts }),
    });
    await worker.tick();
    assert.equal(queue.getStatus({ anidbId: 42, episodeId: 1001,
      nowMs: 2000 }).state, 'available');
    await worker.tick();
    assert.deepEqual(queue.getStatus({ anidbId: 42, episodeId: 1001,
      nowMs: 2001 }), { state: 'unknown' });
    assert.equal(queue.getStatus({ anidbId: 42, episodeId: 1002,
      nowMs: 2001 }).state, 'available');
  } finally { queue.close(); ledger.close(); }
});

test('a same-size physical replacement invalidates an old card proof', async () => {
  const { path: dbPath, ledger } = await index();
  const queue = openDirectAvailabilityQueue(dbPath);
  try {
    const original = card(500);
    original.parts[0].candidateKey = '1:10:5';
    ledger.recordCard({ ...original, observedMs: 1 });
    queue.enqueue({ anidbId: 42, episodeId: 1001, observedMs: 10 });
    const claim = queue.claimNext({ nowMs: 10 });
    queue.recordResult({ claim, state: 'available', checkedMs: 11,
      proof: { fileId: 1001, libraryId: 102, ratingKey: 500,
        partId: 600 } });
    const replacement = card(500);
    replacement.parts[0].candidateKey = '1:11:5';
    ledger.recordCard({ ...replacement, observedMs: 12 });
    assert.deepEqual(queue.getStatus({ anidbId: 42, episodeId: 1001,
      nowMs: 12 }), { state: 'unknown' });
  } finally { queue.close(); ledger.close(); }
});

test('two complete zero-item sweeps retire the final indexed card', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(500), observedMs: 1 });
  let clock = 10;
  const worker = createPlexCardPageWorker({ libraryId: 102,
    kind: 'episode', index: ledger, now: () => clock++,
    readPage: async ({ offset }) => ({ state: 'page', libraryId: 102,
      kind: 'episode', offset, totalSize: 0, keys: [], complete: false }),
    readCard: async () => { throw Error('empty section has no cards'); },
  });
  assert.equal((await worker.tick()).state, 'page_indexed');
  assert.equal(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 1);
  assert.equal((await worker.tick()).state, 'page_indexed');
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards, []);
  ledger.close();
});

test('truncated or inconsistent key sweep cannot retire an older card', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(500), observedMs: 1 });
  ledger.recordCard({ ...card(501), observedMs: 1 });
  let clock = 10;
  const worker = createPlexCardPageWorker({ libraryId: 102,
    kind: 'episode', pageSize: 2, index: ledger, now: () => clock++,
    readPage: async ({ offset }) => ({ state: 'page', libraryId: 102,
      kind: 'episode', offset, totalSize: 2, keys: [500], complete: false }),
    readCard: async () => ({ state: 'ok', complete: true,
      parts: card(500).parts }),
  });
  await worker.tick();
  await worker.tick();
  assert.equal(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.length, 2);
  ledger.close();
});

test('card refreshed after a sweep begins survives a delayed withdrawal', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(500), observedMs: 1 });
  ledger.recordCard({ ...card(501), observedMs: 1 });
  let keys = [500];
  let clock = 10;
  const worker = createPlexCardPageWorker({ libraryId: 102,
    kind: 'episode', index: ledger, now: () => clock++,
    readPage: async ({ offset }) => ({ state: 'page', libraryId: 102,
      kind: 'episode', offset, totalSize: 1, keys, complete: false }),
    readCard: async () => ({ state: 'ok', complete: true,
      parts: card(500).parts }),
  });
  await worker.tick();
  await worker.tick();
  ledger.recordCard({ ...card(501), observedMs: 12 });
  await worker.tick();
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.map((row) => row.ratingKey), [500, 501]);
  ledger.close();
});

test('changed section total during a multi-page pass prevents withdrawal', async () => {
  const { ledger } = await index();
  for (const ratingKey of [500, 501, 502]) {
    ledger.recordCard({ ...card(ratingKey), observedMs: 1 });
  }
  let clock = 10;
  const worker = createPlexCardPageWorker({ libraryId: 102,
    kind: 'episode', pageSize: 2, index: ledger, now: () => clock++,
    readPage: async ({ offset }) => ({ state: 'page', libraryId: 102,
      kind: 'episode', offset, totalSize: offset === 0 ? 3 : 2,
      keys: offset === 0 ? [500, 501] : [], complete: false }),
    readCard: async ({ ratingKey }) => ({ state: 'ok', complete: true,
      parts: card(ratingKey).parts }),
  });
  await worker.tick();
  await worker.tick();
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.map((row) => row.ratingKey), [500, 501, 502]);
  ledger.close();
});

test('an old card omitted by shifting pages gets one direct retry without a complete sweep', async () => {
  const { ledger } = await index();
  ledger.recordCard({ ...card(500), observedMs: 1 });
  ledger.recordCard({ ...card(501), observedMs: 2 });
  const nowMs = 20 * 60 * 60_000;
  assert.deepEqual(ledger.scheduleOldestCardRecheck({ libraryId: 102,
    kind: 'episode', nowMs, maxAgeMs: 18 * 60 * 60_000 }),
  { state: 'recheck_queued', ratingKey: 500 });
  assert.deepEqual(ledger.scheduleOldestCardRecheck({ libraryId: 102,
    kind: 'episode', nowMs, maxAgeMs: 18 * 60 * 60_000 }),
  { state: 'retry_already_due' });
  assert.equal((await retryOnePlexCard({ libraryId: 102, kind: 'episode', index: ledger,
    now: () => nowMs, readCard: async () => ({ state: 'not_found' }) })).state,
  'retry_missing');
  assert.deepEqual(ledger.lookupCards({ sizes: [5], libraryIds: [102],
    kind: 'episode' }).cards.map((row) => row.ratingKey), [501]);
  assert.deepEqual(ledger.scheduleOldestCardRecheck({ libraryId: 102,
    kind: 'episode', nowMs: nowMs + 1, maxAgeMs: 18 * 60 * 60_000 }),
  { state: 'recheck_queued', ratingKey: 501 });
  assert.equal((await retryOnePlexCard({ libraryId: 102, kind: 'episode', index: ledger,
    now: () => nowMs + 1, readCard: async () => ({ state: 'ok', complete: true,
      parts: card(501).parts }) })).state, 'retry_indexed');
  assert.deepEqual(ledger.scheduleOldestCardRecheck({ libraryId: 102,
    kind: 'episode', nowMs: nowMs + 2, maxAgeMs: 18 * 60 * 60_000 }),
  { state: 'no_stale_card' });
  ledger.close();
});

test('failed card reads retain one bounded durable retry until a successful card', async () => {
  const { path: dbPath, ledger } = await index();
  assert.deepEqual(ledger.deferCard({ libraryId: 102, ratingKey: 500,
    kind: 'episode', nowMs: 10 }), { state: 'retry_deferred' });
  assert.equal(ledger.nextRetry({ libraryId: 102, kind: 'episode', nowMs: 60_009 }), null);
  ledger.close();
  const reopened = openPlexCardIndex(dbPath);
  assert.deepEqual(reopened.nextRetry({ libraryId: 102, kind: 'episode', nowMs: 60_010 }),
    { ratingKey: 500 });
  reopened.recordCard({ ...card(), observedMs: 60_011 });
  assert.equal(reopened.nextRetry({ libraryId: 102, kind: 'episode', nowMs: 99_999 }), null);
  reopened.close();
});

test('a remapped physical key nominates the old card for exact retry only',async()=>{
 const {ledger,path:dbPath}=await index();
 const insert=(key,id,time)=>{
   const row=card(key);
   row.parts[0].candidateKey='1:'+id+':5';
   ledger.recordCard({...row,observedMs:time});
 };
 insert(500,1,10);insert(501,2,11);insert(502,3,12);
 insert(503,1,20);insert(504,2,21);
 ledger.close();
 const saved=openPlexCardIndex(dbPath);
 try{
   const args={libraryId:102,kind:'episode',index:saved,now:()=>40};
   assert.deepEqual(saved.nextRetry({...args,nowMs:39}),{ratingKey:500});
   assert.equal(saved.lookupCards({sizes:[5],libraryIds:[102],kind:'episode'}).cards.length,5);
   const result=await retryOnePlexCard({...args,readCard:async()=>({state:'not_found'})});
   assert.deepEqual(result,{state:'retry_missing',ratingKey:500});
   assert.deepEqual(saved.nextRetry({...args,nowMs:42}),{ratingKey:501});
   assert.equal(saved.lookupCards({sizes:[5],libraryIds:[102],kind:'episode'}).cards.length,4);
 }finally{saved.close();}
});
