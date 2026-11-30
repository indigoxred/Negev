import assert from 'node:assert/strict';import test from 'node:test';
import {planTorrentTargets} from '../src/acquisition/plan-torrent-targets.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
const episodes=Array.from({length:6},(_,i)=>({id:1001+i,number:i+1,type:'Episode'}));
const files=[{name:'Example - 01-02.mkv',size:20,episodeIds:[1001,1002]},...episodes.slice(2).map((e,i)=>({name:'Example - 0'+(i+3)+'.mkv',size:10,episodeIds:[e.id]}))];
const detail={state:'details',complete:true,total:6,anidbId:42,title:'Example',kind:'series',restricted:false,episodes};
for(const straddle of [false,true])test('planner excludes a whole combined video only when none of it is wanted: '+straddle,()=>{
  const ids=episodes.slice(straddle?1:2).map(e=>e.id);
  const result=planTorrentTargets({request:{id:1,status:'held',anidbId:42,kind:'series',episodeIds:ids},detail,prepared:{state:'prepared_stopped',files},releaseTitle:'Example Season 1',trustedTitle:'Example'});
  assert.equal(result.state,straddle?'held':'planned_targets',JSON.stringify(result));
  if(!straddle){assert.deepEqual(result.episodeIds,[1003,1004,1005,1006]);assert.deepEqual(result.excludedVideoNames,[files[0].name]);}
});
for(const mode of ['both-public','active-and-public','wanted-straddle','all-missing'])test('processor partitions once over the complete exclusion set: '+mode,async()=>{
  let adds=0;const available=mode==='both-public'?[1001,1002]:mode==='active-and-public'||mode==='wanted-straddle'?[1002]:[];
  const processor=createAcquisitionRequestProcessor({readRequest:()=>({id:1,status:'held',anidbId:42,kind:'series',episodeIds:episodes.map(e=>e.id)}),
    readPublicCoverage:async()=>({verifiedTargets:available.length,targetCount:6,availableEpisodeIds:available}),
    inspectCandidateTargets:async()=>mode==='active-and-public'?{state:'partially_active',activeEpisodeIds:[1001]}:{state:'eligible'},
    discoverCandidates:async()=>({state:'candidates',requestId:1,anidbId:42,items:[{indexerId:7,guid:'pack',title:'Example Season 1',size:60,evidence:'unverified'}]}),
    previewCandidate:async()=>({state:'preflight',requestId:1,anidbId:42,torrentHash:'a'.repeat(40),episodeIds:episodes.map(e=>e.id),files}),loadDetail:async()=>detail,
    submitCandidate:async input=>{adds++;assert.deepEqual(input.episodeIds,mode==='all-missing'?episodes.map(e=>e.id):[1003,1004,1005,1006]);return{state:'stopped_observed',attemptId:1};}});
  await processor({requestId:1});assert.equal(adds,mode==='wanted-straddle'?0:1);
});
