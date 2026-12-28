import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture,release,NOW } from './helpers/season-workflow.mjs';
import { pollAiringWatches } from '../src/requests/airing-watch-poll.mjs';

for(const scenario of ['catch_up','caught_up','pre_premiere'])test(`reconstructed Airing ${scenario} preserves one watch and sends each aired episode once`,async t=>{
 const catchUp=scenario==='catch_up',premiere=scenario==='pre_premiere';
 const initial=premiere?0:catchUp?4:2;
 const acquired=catchUp?[3,4,5,6]:premiere?[1,2]:[3,4];
 const f=await fixture(t,{episodes:initial,wholeShow:true,completed:false,registered:true,
   airDate:premiere?'2027-01-01':'2026-01-01',owned:premiere?[]:[1,2],specials:catchUp?[1]:[],
   items:acquired.map(number=>release('episode-'+number,'[G] Example - '+String(number).padStart(2,'0')+' BD 1080p',[number]))});
 const requestId=f.requestId;
 assert.ok(Number.isSafeInteger(requestId));
 assert.equal(f.requests.getRequest(requestId).monitorFuture,true);
 assert.deepEqual(f.requests.getRequest(requestId).episodeIds,catchUp?[1003,1004]:[]);
 const acquire=async number=>{
   const out=await f.run();assert.equal(out.state,'stopped_observed',JSON.stringify({out,previews:f.previews}));
   assert.deepEqual(f.acquisitions.getAttempt(out.attemptId).episodeIds,[1000+number]);
   f.reopen();assert.equal((await f.runStart(out.attemptId)).state,'start_unknown');
   f.available.add(1000+number);
   await f.runStart(out.attemptId);
 };
 if(catchUp){await acquire(3);await acquire(4);}else{await f.run();assert.deepEqual(f.added,[]);assert.deepEqual(f.started,[]);}
 const later=catchUp?[5,6]:premiere?[1,2]:[3,4];
 for(const [turn,number] of later.entries()){
   f.reopen();
   const pollMs=(premiere?Date.UTC(2027,0,2):NOW+86400000)+turn*8*86400000;
   const today=new Date(pollMs).toISOString().slice(0,10);f.setClock(pollMs);
   f.detail.episodes.push({id:1000+number,number,type:'Episode',title:'New regular '+number,airDate:today});
   // Keep a known future regular entry and a Special outside the target set.
   f.detail.episodes=f.detail.episodes.filter(episode=>episode.id!==1099);
   f.detail.episodes.push({id:1099,number:initial+later.length+1,type:'Episode',title:'Unaired',airDate:'2099-01-01'});
   f.detail.total=f.detail.episodes.length;f.detail.complete=true;
   const result=await pollAiringWatches({ledger:f.requests,loadDetail:async()=>f.detail,today,nowMs:pollMs,intervalMs:0});
   assert.equal(result.results[0].state,'advanced',JSON.stringify(result));
   assert.equal(f.requests.getRequest(requestId).episodeIds.includes(1099),false);
   assert.equal(f.requests.getRequest(requestId).episodeIds.includes(2001),false);
   await acquire(number);
 }
 assert.deepEqual(f.added,acquired.map(number=>'episode-'+number));
 assert.deepEqual(f.started,f.added);
 assert.equal(f.requests.countRequests(),1);
 assert.equal(f.requests.getRequest(requestId).monitorFuture,true);
 assert.deepEqual(f.requests.getRequest(requestId).episodeIds,
   [...new Set([...Array.from({length:initial},(_,i)=>i+1),...later])].sort((a,b)=>a-b).map(number=>1000+number),
   'polling preserves the full aired watch roster, including already-owned episodes without acquiring them');
 f.reopen();await f.run();assert.equal(f.added.length,acquired.length);assert.equal(f.started.length,acquired.length);
});

import {openReleaseFeedLedger} from '../src/acquisition/release-feed-ledger.mjs';
import {observedReleaseEpisodes} from '../src/acquisition/release-wake.mjs';
test('short weekly title wake through native Start, restart and availability',async t=>{
 const title='Nana',item={...release('weekly','[Team] Nana - 03 [1080p]',[3]),names:['[Team] Nana - 03 [1080p].mkv']};
 const f=await fixture(t,{title,episodes:2,wholeShow:true,native:true,completed:false,registered:true,owned:[1,2],items:[item]});
 const id=f.requestId,when=NOW+86400000,today=new Date(when).toISOString().slice(0,10);
 await f.run();f.reopen();f.setClock(when);
 const {openAcquisitionRequestQueue}=await import('../src/acquisition/acquisition-request-queue.mjs');
 openAcquisitionRequestQueue(f.dbPath).close();
 const events=[];
 let feed=openReleaseFeedLedger(f.dbPath);
 feed.accept({indexerId:3,items:[],nowMs:NOW});feed.close();
 feed=openReleaseFeedLedger(f.dbPath,{onWake:(requestId,notice)=>events.push([requestId,observedReleaseEpisodes(notice.releaseTitles)])});
 try{feed.accept({indexerId:3,items:[{...item,publishedMs:when-1}],nowMs:when})}finally{feed.close()}
 assert.deepEqual(events,[[id,[3]]]);
 assert.equal(f.requests.getRequest(id).episodeIds.includes(1003),false);
 f.detail.episodes.push({id:1003,number:3,type:'Episode',title:'Third',airDate:today});
 f.detail.total=f.detail.episodes.length;f.detail.complete=true;
 await pollAiringWatches({ledger:f.requests,loadDetail:async()=>f.detail,today,nowMs:when,intervalMs:0});
 const result=await f.run();
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));
 assert.deepEqual(f.acquisitions.getAttempt(result.attemptId).episodeIds,[1003]);
 f.reopen();assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
 f.finishDownload();await f.runCompletion(result.attemptId);
 f.available.add(1003);f.reopen();assert.equal((await f.run()).reason,'request_fully_available');
 assert.deepEqual(f.started,['weekly']);assert.deepEqual(f.added,f.started);
});
