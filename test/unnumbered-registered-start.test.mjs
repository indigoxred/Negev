import test from 'node:test';
import assert from 'node:assert/strict';
import {createAniDbCorrespondence} from '../src/identity/anidb-correspondence.mjs';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';

for (const change of ['same','corrupt','different','missing','outage','digest','quota','Web','OVA','Movie','missingFormat','special']) {
  test('first Start rechecks the only registration of an unnumbered member: '+change,async t=>{
    const item=release('one','Example S01E02 [1080p]',[2],10);
    const size=200000000;
    item.names=['Example [AABBCCDD].mkv'];
    item.fileSize=size;
    let starting=false,reads=0,verifications=0;
    const reader=createAniDbCorrespondence({now:()=>NOW,fetchImpl:async url=>{
      reads++;
      if(starting && change==='outage')return new Response(null,{status:503});
      if(starting && change==='missing')return Response.json([]);
      return Response.json([{anidb_id:42,anidb_episode_id:starting && change==='different'?1001:1002,
        anidb_file_id:300,ed2k:(starting && change==='digest'?'D':'A').repeat(32),
        size:Number(url.searchParams.get('size')),crc32:'AABBCCDD'}]);
    }});
    const readRegisteredIdentity=input=>reader.readRegisteredIdentity({...input,verify:async()=>{
      verifications++;
      return {state:'accepted',fileId:300,isCorrupted:starting && change==='corrupt',coverage:[{start:0,end:100}]};
    }});
    const f=await fixture(t,{completed:true,episodes:3,requested:[1,2,3],owned:[1],
      items:[item],prediction:false,readRegisteredIdentity});
    f.detail.format='TV Series';
    f.detail.episodeCount=3;
    const submitted=await f.run({candidateRound:0});
    assert.deepEqual(f.added,['one'],JSON.stringify(submitted));
    assert.equal(reads,1);
    f.reopen();
    if(change==='quota'){
      for(let n=1;n<60;n++)await readRegisteredIdentity({anidbId:42,
        file:{name:item.names[0],size:size+n,episodeIds:[1002]}});
    }
    const drift=['Web','OVA','Movie','missingFormat','special'].includes(change);
    if(drift){
      if(change==='special')f.detail.episodes[0].type='Special';
      else f.detail.format=change==='missingFormat'?undefined:change;
    }
    starting=true;
    await f.runStart(submitted.attemptId);
    assert.deepEqual(f.started,change==='same'?['one']:[]);
    assert.equal(reads,change==='quota'?60:drift?1:2);
    if(change==='same'||change==='corrupt')assert.equal(verifications,2);
  });
}
