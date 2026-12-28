import {createReleaseFeedScheduler} from '../src/acquisition/release-feed-scheduler.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openReleaseFeedLedger } from '../src/acquisition/release-feed-ledger.mjs';

test('seeds existing feed, wakes only a matching waiting request, and survives restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-rss-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY,title TEXT,anidb_id INTEGER,
      status TEXT,cancelled_ms INTEGER,monitor_future INTEGER,watch_closed INTEGER);
      CREATE TABLE request_targets (request_id INTEGER);
      CREATE TABLE acquisition_request_suspensions (request_id INTEGER);
      CREATE TABLE acquisition_request_checks (request_id INTEGER PRIMARY KEY,
        state TEXT,reason TEXT,next_due_ms INTEGER);`);
    db.exec(`INSERT INTO requests VALUES
      (1,'Example Anime',100,'held',NULL,1,0),
      (2,'Other Anime',101,'held',NULL,1,0),
      (3,'Example Anime',100,'held',NULL,1,1);
      INSERT INTO request_targets VALUES (1),(2),(3);
      INSERT INTO acquisition_request_checks VALUES
      (1,'held','no_release_candidates',9000000),
      (2,'held','no_release_candidates',9000000),
      (3,'held','no_release_candidates',9000000);`);
    db.close();
    async function poll(nowMs, scope='provider-A'){
      const ledger=openReleaseFeedLedger(dbPath,{providerScope:scope}),calls=[],timers=[];
      const scheduler=createReleaseFeedScheduler({feedLedger:ledger,indexerIds:[5,6],now:()=>nowMs,
        readFeed:async id=>{calls.push(id);return {state:'unavailable',retryAfterMs:id===5?7200000:0}},
        setTimer:fn=>timers.push(fn),clearTimer:()=>{}});
      try{scheduler.start();await timers.shift()();return calls}
      finally{scheduler.stop();ledger.close()}
    }
    assert.deepEqual(await poll(60000),[5,6]);
    assert.deepEqual(await poll(2000),[6]);
    assert.deepEqual(await poll(121000),[6]);
    assert.deepEqual(await poll(121000,'provider-B'),[5,6]);
    assert.deepEqual(await poll(7260000),[5,6]);
    const first = openReleaseFeedLedger(dbPath);
    const old = { guid: 'https://nyaa.si/view/1', title: 'Example Anime 01',
      indexerId: 5, publishedMs: 1_000 };
    assert.deepEqual(first.accept({ indexerId: 5, items: [old], nowMs: 10_000 }),
      { state: 'seeded', newItems: 0, wokenRequests: 0 });
    first.close();
    const wakes=[];
    const second = openReleaseFeedLedger(dbPath,{onWake:id=>wakes.push(id)});
    const fresh = { ...old, guid: 'https://nyaa.si/view/2', publishedMs: 11_000 };
    assert.deepEqual(second.accept({ indexerId: 5, items: [old, fresh], nowMs: 12_000 }),
      { state: 'processed', newItems: 1, wokenRequests: 1 });
    assert.deepEqual(second.accept({ indexerId: 5, items: [fresh], nowMs: 13_000 }),
      { state: 'processed', newItems: 0, wokenRequests: 0 });
    assert.deepEqual(wakes,[1]);
    second.close();
    const verify = new DatabaseSync(dbPath);
    const trace=verify.prepare('SELECT * FROM rss_release_wakes').all();
    assert.equal(trace.length,1);assert.equal(trace[0].title,fresh.title);assert.equal(trace[0].observed_ms,12000);
    assert.equal(verify.prepare('SELECT next_due_ms FROM acquisition_request_checks WHERE request_id=1').get().next_due_ms, 12_000);
    assert.equal(verify.prepare('SELECT next_due_ms FROM acquisition_request_checks WHERE request_id=2').get().next_due_ms, 9_000_000);
    assert.equal(verify.prepare('SELECT next_due_ms FROM acquisition_request_checks WHERE request_id=3').get().next_due_ms, 9_000_000);
    assert.equal(verify.prepare("SELECT sql FROM sqlite_master WHERE name='rss_seen'").get().sql.includes('guid TEXT'), false);
    verify.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a feed hit wakes a future watch with no targets and tightens its temporary metadata cadence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-rss-upcoming-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let feed;
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY,title TEXT,anidb_id INTEGER,
      status TEXT,cancelled_ms INTEGER,monitor_future INTEGER,watch_closed INTEGER);
      CREATE TABLE request_targets (request_id INTEGER);
      CREATE TABLE acquisition_request_suspensions (request_id INTEGER);
      CREATE TABLE acquisition_request_checks (request_id INTEGER PRIMARY KEY,
        state TEXT,reason TEXT,next_due_ms INTEGER);
      INSERT INTO requests VALUES (1,'Example Anime',100,'held',NULL,1,0);`);
    db.close();
    feed = openReleaseFeedLedger(dbPath);
    assert.equal(feed.getPollIntervalMs({ nowMs: 1_000 }), 3_600_000);
    feed.accept({ indexerId: 5, items: [], nowMs: 1_000 });
    const result = feed.accept({ indexerId: 5, items: [{
      guid: 'new-release', title: 'Example Anime 01', indexerId: 5,
      publishedMs: 2_000 }], nowMs: 2_000 });
    assert.equal(result.wokenRequests, 1);
    const verify = new DatabaseSync(dbPath);
    assert.equal(verify.prepare('SELECT next_metadata_ms FROM rss_watch_timing WHERE request_id=1').get().next_metadata_ms, 2_000);
    verify.close();
  } finally { feed?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a same-ID trusted alias can wake an active request', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-rss-alias-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let feed;
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY,title TEXT,anidb_id INTEGER,
      status TEXT,cancelled_ms INTEGER,monitor_future INTEGER,watch_closed INTEGER);
      CREATE TABLE acquisition_request_suspensions (request_id INTEGER);
      CREATE TABLE acquisition_request_checks (request_id INTEGER PRIMARY KEY,
        state TEXT,reason TEXT,next_due_ms INTEGER);
      INSERT INTO requests VALUES (1,'Japanese Catalogue Title',100,'held',NULL,1,0);
      INSERT INTO acquisition_request_checks VALUES
        (1,'held','no_release_candidates',9000000);`);
    db.close();
    feed = openReleaseFeedLedger(dbPath, { aliasesForId: (id) =>
      id === 100 ? ['Trusted English Name'] : [] });
    feed.accept({ indexerId: 5, items: [], nowMs: 1000 });
    const result = feed.accept({ indexerId: 5, items: [{ guid: 'alias-1',
      title: 'Trusted English Name - 01', indexerId: 5,
      publishedMs: 2000 }], nowMs: 2000 });
    assert.equal(result.wokenRequests, 1);
  } finally { feed?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a new feed release reaches matching watch 501 without reviving closed or suspended watches', async () => {
 const dir=await mkdtemp(path.join(tmpdir(),'negev-rss-pages-'));const dbPath=path.join(dir,'db.sqlite');let feed;
 try {
  const db=new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE requests(id INTEGER PRIMARY KEY,title TEXT,anidb_id INTEGER,status TEXT,cancelled_ms INTEGER,monitor_future INTEGER,watch_closed INTEGER);
   CREATE TABLE acquisition_request_suspensions(request_id INTEGER);
   CREATE TABLE acquisition_request_checks(request_id INTEGER PRIMARY KEY,state TEXT,reason TEXT,next_due_ms INTEGER);`);
  const insert=db.prepare("INSERT INTO requests VALUES (?, ?, ?, 'held',NULL,1,0)");
  for(let i=1;i<=502;i++)insert.run(i,i===501?'Target Anime':'Other Anime',i);
  db.prepare('INSERT INTO acquisition_request_suspensions VALUES (?)').run(502);
  db.close();const wakes=[];
  feed=openReleaseFeedLedger(dbPath,{onWake:id=>wakes.push(id)});
  feed.accept({indexerId:5,items:[],nowMs:1000});
  feed.accept({indexerId:5,items:[{indexerId:5,guid:'later',title:'Target Anime 01',publishedMs:2000}],nowMs:2000});
  feed.close();feed=openReleaseFeedLedger(dbPath,{onWake:id=>wakes.push(id)});
  feed.drainPendingWatches();
  assert.deepEqual(wakes,[501]);
 }finally{feed?.close();await rm(dir,{recursive:true,force:true});}
});

import {openRequestLedger} from '../src/requests/request-ledger.mjs';
test('only the undelivered closed finale wakes, and a queued descriptor survives restart once',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-rss-')),file=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(file);
 let feed,db;
 try {
   db=new DatabaseSync(file);
   db.exec("CREATE TABLE acquisition_request_suspensions(request_id INTEGER); CREATE TABLE acquisition_request_checks(request_id INTEGER PRIMARY KEY,state TEXT,reason TEXT,next_due_ms INTEGER,scan_targets_json TEXT)");
   for(let id=1;id<=4;id++){
    const saved=requests.submit({requesterId:id,requestKey:'req'+id,nowMs:1,
     intent:{state:'ready',kind:'series',anidbId:100+id,title:'Example Anime',monitorFuture:true,episodeIds:[101]}});
    assert.equal(saved.requestId,id);
    db.prepare("INSERT INTO acquisition_request_checks VALUES (?,'held',?,900000,'[[102,101]]')").run(id,id===2?'request_fully_available':'no_safe_release');
   }
   db.exec("UPDATE requests SET watch_closed=1,title='Example Anime';UPDATE requests SET cancelled_ms=8 WHERE id=3; INSERT OR REPLACE INTO request_monitoring VALUES(4,1,1,NULL)");
   db.close();
   feed=openReleaseFeedLedger(file);
   feed.accept({indexerId:5,items:[],nowMs:10000});
   const item={indexerId:5,title:'Example Anime 01',guid:'one',publishedMs:10500,size:128,seeders:10,proxyDescriptor:{version:1,link:'test'}};
   assert.equal(feed.accept({indexerId:5,items:[item],nowMs:11000}).wokenRequests,1);
   feed.close();feed=openReleaseFeedLedger(file);
   assert.equal(feed.accept({indexerId:5,items:[item],nowMs:12000}).wokenRequests,0);
   assert.deepEqual(requests.takeFeedCandidates(1,12500,()=>false),[]);
   assert.equal(requests.takeFeedCandidates(1,13000)[0].proxyDescriptor.link,'test');
   for(let id=1;id<=4;id++)assert.deepEqual(requests.takeFeedCandidates(id,13001),[]);
 }finally{if(db?.isOpen)db.close();feed?.close();requests.close();await rm(dir,{recursive:true,force:true});}
});
