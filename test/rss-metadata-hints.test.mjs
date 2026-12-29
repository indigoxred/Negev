import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openReleaseFeedLedger} from '../src/acquisition/release-feed-ledger.mjs';
import {createReleaseWake,observedReleaseEpisodes} from '../src/acquisition/release-wake.mjs';
import {pollAiringWatches} from '../src/requests/airing-watch-poll.mjs';
import {openHydrationLedger} from '../src/catalogue/hydration-ledger.mjs';
import {createCatalogueHydrator} from '../src/catalogue/catalogue-hydrator.mjs';

test('split-season aliases use the full same-ID name set without matching an older season',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'negev-feed-split-'));
 const db=path.join(root,'test.sqlite'),ledger=openRequestLedger(db),queue=openAcquisitionRequestQueue(db);
 const title='Northern Forest (2027)',stem='Kita no Mori',names=[stem+' Dai 4 Ki (2027)',stem+' S4 Part 2',stem+' 4th Season Part 2',title];
 const {requestId}=ledger.submit({requesterId:1,requestKey:'split-feed',nowMs:1,
    intent:{state:'ready',title,anidbId:42,kind:'series',monitorFuture:true,episodeIds:[1001]}});
 const wakes=[];
 let feed=openReleaseFeedLedger(db,{aliasesForId:id=>id===42?names:[],onWake:id=>wakes.push(id)});
 t.after(async()=>{feed.close();queue.close();ledger.close();await rm(root,{recursive:true,force:true})});
 feed.accept({indexerId:5,items:[],nowMs:10000});
 const check=(label,yes)=>{
   const item={guid:'feed-'+label,title:'[Team] '+label+' [1080p]',publishedMs:10500,indexerId:5};
   feed.accept({indexerId:5,items:[item],nowMs:11000});
   feed.accept({indexerId:5,items:[item],nowMs:12000});
   assert.deepEqual(wakes.splice(0),yes?[requestId]:[],label);
 };
 for(const label of ['Northern Forest S01 | Kita no Mori Season 1','Northern Forest Season 2 Part 1 (S02)',
   'Kita no Mori S2 [BD] | Northern Forest | Season 2','Northern Forest S03E01',
   'Northern Forest S04P01E01','Northern Forest 4th Season Part 1 - 01',
   'Kita no Mori Gaiden [BD] | Northern Forest: A Different Story',
   'Northern Forest S04 P01 - 01','Northern Forest S04Part01E01','Northern Forest S04P02E01 | Northern Forest S4P1E01',
   'Northern Forest S00E01','Kita no Mori S04P02E01 OVA','Kita no Mori S04P02E01 [S03]',
   'Northern Forest 4th Season Part 2 - 02 [S04P02E03]','Northern Forest [S4P2E03v2] 4th Season Part 2 - 02',
   'Northern Forest [SP01] S04P02E02','Northern Forest S04P02E01 [S04P02E03]','Northern Forest [S4Part2E03] S04P02E01',
   'Unrelated Series S4P2E01','Kita no Mori S04P02E01 [Movie]'])check(label,false);
 feed.close();
 feed=openReleaseFeedLedger(db,{aliasesForId:()=>[...names].reverse(),onWake:id=>wakes.push(id)});
 for(const label of ['Northern Forest S04E02','Northern Forest - 01','Northern Forest: 02','Kita no Mori S04P02E01',
   'Kita no Mori 4th Season Part 2 - 02','Kita no Mori S4 Part 2 - 01','Kita no Mori Season 4 Part 2 - 01'])check(label,true);
 feed.close();
 feed=openReleaseFeedLedger(db,{aliasesForId:()=>['Northern Forest S3 Part 2','Northern Forest S4 Part 2'],onWake:id=>wakes.push(id)});
 check('Northern Forest S03E03',true);
 check('Northern Forest S04E03',true);
 assert.deepEqual(ledger.getRequest(requestId).episodeIds,[1001]);
});

test('one split-season coordinate is a metadata hint only',()=>{
 for(const suffix of ['S04P02E02','S4 Part 2 - 02','Season 4 Part 2 - 02','S04Part2E02v2','4th Season Part 2 - 02'])
  assert.deepEqual(observedReleaseEpisodes(['Example '+suffix]),[2],suffix);
 for(const suffix of ['4th Season Part 2 - 02 [S04P02E03]','[S4P2E03v2] 4th Season Part 2 - 02','[SP01] S04P02E02','S04P02E02 [S04P02E03]','[S04P02E03] S04P02E02','S04P02E02-E03','S04P02E02 + 03','S04P02E02 [E03]','S04P02E02 S04P02E03','S04P02E00','S04P02E02 [Batch]'])
  assert.deepEqual(observedReleaseEpisodes(['Example '+suffix]),[],suffix);
});

for(const [show,labels] of [['Nana',['E02','Ep.02','Episode 02','02','— 02']],['86',['Ep02','- 02']],['Example Anime',['Part 2 - 02','Season 2 - 02v2','S02 - 02','- 02 [2026-01-02]','S02E02','S04P02E02','S4 Part 2 - 02','4th Season Part 2 - 02','2nd Season - 02','- 02 [E8FE09EB].mkv','- 02 [MultiSub][E3A3F0F3]','- 02 + 03']]])for(const label of labels){
 test('feed to catalogue ownership '+show+' '+label,async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-wake-'));
  const db=path.join(root,'test.sqlite'),ledger=openRequestLedger(db);
  const pending=openAcquisitionRequestQueue(db),claims=openHydrationLedger(db);
  let reads=0,refreshes=0,hydrations=0,work;
  const now=()=>Date.parse('2026-02-20T10:00:00Z');
  const loadDetail=async()=>({state:'details',page:1,nextPage:null,anidbId:42,title:show,kind:'series',airDate:'2026-01-01',endDate:null,
   episodeCount:12,restricted:false,complete:true,total:1+refreshes,episodes:[{id:1001,number:1,type:'Episode',title:'Regular',airDate:'2026-01-01'},
    ...(refreshes?[{id:1002,number:2,type:'Episode',title:'Regular',airDate:'2026-02-01'}]:[])]});
  const hydrator=createCatalogueHydrator({now,ledger:claims,isKnownTitle:async()=>true,loadDetail,
    requestHydration:async()=>{refreshes++;return {state:'queued'}}});
  const wake=createReleaseWake({wakeRequest:()=>{},pause:async()=>{},
   pollWatch:(requestId,{releaseTitles})=>pollAiringWatches({ledger,requestId,today:'2026-02-20',intervalMs:0,nowMs:now(),
     expectedEpisodeNumbers:observedReleaseEpisodes(releaseTitles),hydrateMetadata:args=>{hydrations++;return hydrator.load(args)},
     loadDetail:args=>{reads++;return loadDetail(args)}})});
  const feed=openReleaseFeedLedger(db,{onWake:(id,notice)=>{work=wake(id,notice)}});
  t.after(async()=>{await wake.close();feed.close();claims.close();pending.close();ledger.close();await rm(root,{recursive:true,force:true})});
  const {requestId}=ledger.submit({requesterId:1,requestKey:'feed-test',nowMs:1,intent:{state:'ready',title:show,anidbId:42,kind:'series',monitorFuture:true,episodeIds:[1001]}});
  feed.accept({indexerId:5,items:[],nowMs:now()-1000});
  const item={guid:'https://example.org/2',title:'[Team] '+show+' '+label+' [1080p]',publishedMs:now()-500,indexerId:5};
  const accepted=feed.accept({indexerId:5,items:[item],nowMs:now()});
  assert.equal(accepted.wokenRequests,1,JSON.stringify(accepted));
  await work;
  const pair=label.includes('+');
  assert.deepEqual([reads,hydrations,refreshes],pair?[1,0,0]:[2,2,1]);
  assert.deepEqual(ledger.getRequest(requestId).episodeIds,pair?[1001]:[1001,1002]);
  assert.equal(feed.accept({indexerId:5,items:[item],nowMs:now()+1}).wokenRequests,0);
 });
}
test('no coordinate from mixed episodes, seasons, batches or standalone dates',()=>{
 for(const label of ['- 02 + 03','- 02 & 03','- 02-03','- 02,03','- 02 ~ 03','Season 1 S02E02','S02E02-E03','- 02 [Batch]','- 2026-01-02','- 02 [E03]','- 02 [E03v2]']){
  assert.deepEqual(observedReleaseEpisodes(['Example '+label]),[],label);
 }
});


test('only full checksum tags are neutral metadata',()=>{
 assert.deepEqual(observedReleaseEpisodes(['[SubsPlease] Meitantei Precure! - 46 (1080p) [E8FE09EB].mkv','[Erai-raws] Hotaru no Yomeiri - 11 [720p CR WEB-DL AVC AAC][MultiSub][E3A3F0F3]']),[46,11]);
});

for(const moment of ['retry delay','metadata read','wrong owner']){
 test('pausing during '+moment+' preserves existing requests across reopen',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'negev-paused-'));
  const db=path.join(dir,'state.sqlite');
  let ledger=openRequestLedger(db);
  t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true})});
  const {requestId}=ledger.submit({requesterId:7,requestKey:'pause-check',nowMs:1,
    intent:{state:'ready',title:'Example Anime',anidbId:42,kind:'series',monitorFuture:true,episodeIds:[1001]}});
  const control={requestId,requesterId:7,revision:0,action:'pause',today:'2026-02-20'};
  let reads=0,calls=0,delays=0,wakes=0;
  const wake=createReleaseWake({wakeRequest:()=>wakes++,pause:async()=>{
   if(delays++===0 && moment!=='metadata read')assert.equal(ledger.setMonitoring({...control,requesterId:moment==='wrong owner'?8:7}).state,moment==='wrong owner'?'held':'paused');
  },pollWatch:id=>pollAiringWatches({ledger,requestId:id,today:control.today,expectedEpisodeNumbers:[2],intervalMs:0,
    loadDetail:async()=>{
      if(++reads===1&&moment==='metadata read')assert.equal(ledger.setMonitoring(control).state,'paused');
      return {state:'details',anidbId:42,kind:'series',complete:true,total:1,restricted:false,episodes:[{id:1001,number:1,type:'Episode'}]};
    },hydrateMetadata:async()=>calls++})});
  await wake(requestId,{releaseTitles:['Example Anime - 02']});await wake.close();
  ledger.close();ledger=openRequestLedger(db);
  const wrong=moment==='wrong owner';
  assert.deepEqual(ledger.getRequest(requestId).episodeIds,[1001]);
  assert.equal(ledger.listActiveAirings({requestId}).length,Number(wrong));
  assert.equal(ledger.listActiveAirings().length,Number(wrong));
  assert.deepEqual([reads,calls],wrong?[3,3]:[1,moment==='metadata read'?0:1]);
  assert.equal(wakes,wrong?4:moment==='metadata read'?1:2);
  if(!wrong){
    assert.equal(ledger.setMonitoring({...control,revision:1,action:'resume'}).state,'watching');
    assert.equal(ledger.listActiveAirings({requestId}).length,1);
    assert.equal(ledger.monitoring(requestId).cutoff,control.today);
    assert.equal(ledger.setMonitoring({...control,revision:2,action:'catch-up'}).state,'watching');
    assert.equal(ledger.monitoring(requestId).cutoff,null);
  }
 });
}

test('short numeric title before a single episode does not authorize ranges',()=>{
 assert.deepEqual(observedReleaseEpisodes(['[Team] 86 - 03 [1080p]']),[3]);
 assert.deepEqual(observedReleaseEpisodes(['[Team] 86 - 03 + 04 [1080p]']),[]);
});

test('no partial episodes, extra coordinates or clip titles from RSS',()=>{
 for(const label of ['03.5','03 (2×04)','03 (2nd Season)','03 (2nd Cour)','03 - Preview','03 NCOP'])
   assert.deepEqual(observedReleaseEpisodes(['[Team] Example Anime - '+label+' [1080p]']),[],label);
 for(const label of ['03.mkv','03v2.mkv','03 [1920x1080]','03 - Room 204'])
   assert.deepEqual(observedReleaseEpisodes(['[Team] Nana - '+label]),[3],label);
});
