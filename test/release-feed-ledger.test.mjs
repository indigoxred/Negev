import {observedReleaseEpisodes} from '../src/acquisition/release-wake.mjs';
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
  for(let i=1;i<=502;i++)insert.run(i,i===501?'Pluto':'Other Anime',i);
  db.prepare('INSERT INTO acquisition_request_suspensions VALUES (?)').run(502);
  db.close();const wakes=[];
  feed=openReleaseFeedLedger(dbPath,{onWake:id=>wakes.push(id)});
  feed.accept({indexerId:5,items:[],nowMs:1000});
  feed.accept({indexerId:5,items:[{indexerId:5,guid:'later',title:'[Team] Pluto - 01 [1080p]',publishedMs:2000}],nowMs:2000});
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

test('short subscribed shows only wake on the complete leading name or a trusted alias',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-short-')),file=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(file);
 let feed;
 try{
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE acquisition_request_suspensions(request_id INTEGER); CREATE TABLE acquisition_request_checks(request_id INTEGER PRIMARY KEY,state TEXT,reason TEXT,next_due_ms INTEGER,scan_targets_json TEXT)");
  const titles=['Nana','Pluto','86','らんま','Another Name','Nanana','K-On!','Another','Monster','Initial D','Northern Skies Season 2','Mika Season 2','91 Season 2'];
  for(const [i,title] of titles.entries()){
    const {requestId}=requests.submit({requesterId:1,requestKey:'short'+i,nowMs:1,
      intent:{state:'ready',kind:'series',anidbId:100+i,title,monitorFuture:true,episodeIds:[1001+i]}});
    requests.updateReleasePreference(requestId,0,{group:'Team',strict:true,audio:'japanese',resolution:1080,knownEpisodeIds:[1001+i],createdMs:2},2);
    db.prepare("INSERT INTO acquisition_request_checks VALUES (?,'held','no_safe_release',900000,NULL)").run(requestId);
  }
  db.close();
  feed=openReleaseFeedLedger(file);feed.accept({indexerId:5,items:[],nowMs:10000});feed.close();
  const ids=[];
  feed=openReleaseFeedLedger(file,{aliasesForId:id=>id===104?['星空']:id===110?['Northern Skies']:id===111?['Mika']:id===112?['91']:[],onWake:id=>ids.push(id)});
  let seq=0;
  function check(label,expected,team='Team',quality=1080){
    const item={indexerId:5,guid:'short'+(++seq),title:'['+team+'] '+label+' ['+quality+'p]',publishedMs:10500};
    feed.accept({indexerId:5,items:[item],nowMs:11000+seq});
    feed.accept({indexerId:5,items:[item],nowMs:11000+seq});
    assert.deepEqual(ids.splice(0),expected,label);
  }
  for(const name of ['Another World','This Another Story','Monster Hunter','Monster NCOP','Monster OVA','Initial D Fourth Stage']) check(name+' - 03',[]);
  for(const [stem,id] of [['Northern Skies',11],['Mika',12],['91',13]]){
    for(const suffix of ['[S03P2]','[Movie]','[S03P2E04]','[BD_Movie]','[S03Part2]','[Season3Part2]','[S03Cour2]','[S03EP04]','[MOVIE01]','[Film]','[Movie v2]','[Movie.1080p]']){
      const label=stem+' S02E03 '+suffix;
      check(label,[]);
      assert.deepEqual(observedReleaseEpisodes(['[Team] '+label+' [1080p]']),[]);
    }
    for(const wrong of ['S01E03','S00E03','1x03','0x03','(S01) - 03','[S01] - 03','S01.E03','S01E03v2'])check(stem+' '+wrong,[]);
    for(const good of ['S02E03 (A Movie Night)','S02E03','S02E03v2','2x03','2×03','(S02) - 03','[S02] - 03','S02.E03','- 03']){
      check(stem+' '+good,[id]);
      assert.deepEqual(observedReleaseEpisodes(['[Team] '+stem+' '+good+' [1080p]']),[3],good);
    }
  }
  check('Northern Skies S01E03',[]);check('Northern Skies 1st Season - 03',[]);
  check('Northern Skies S02E03',[11]);check('Northern Skies - 03',[11]);check('Monster S02E03',[9]);
  check('Monster - 03 [OVA]',[]);check('Monster - 03 NCOP',[]);
  check('Monster (Translated Name) - 03',[9]);check('Translated Name S01E03 (Monster, Multi-Subs)',[9]);
  check('Another - 03',[8]);check('Monster - 03',[9]);check('Initial D - 03',[10]);
  for(const name of ['Nana World','Other Nana','Nana Part 2','Nana S02','Nana 2nd Cour','Nana II','Nana 2','1986','Other - 86','Other (1986)','らんまん'])check(name+' - 03',[]);
  for(const name of ['03.5','1080 WEB-DL','- 03 (2×04)','- 03 (2nd Season)','- 03 (2nd Cour)','- 03 - Preview'])check('Nana '+name,[]);
  for(const suffix of ['NCOP','S02E07','- E04','OVA','+ 04','PV01','[E04]'])check('Nana - 03 '+suffix,[]);
  for(const tag of ['Nana_S02E05','BD_OVA02','1080p_NCOP01','BD_2x04','SP01'])check('Nana - 03 ['+tag+']',[]);
  check('Nana.S01E03.1080p',[1]);check('Nana-S01E03',[1]);
  check('Nana - 03',[],'Wrong');check('Pluto - 03',[],'Team',720);
  for(const [i,name] of ['Nana','Pluto','86','らんま','星空','Nanana','K-ON!'].entries())check(name+' - 03',[i+1]);
 }finally{feed?.close();requests.close();await rm(dir,{recursive:true,force:true})}
});
