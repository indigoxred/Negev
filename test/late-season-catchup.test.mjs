import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';

for (const [groups, size] of [[4,20],[15,18]]) {
  const total=groups*size;
  test('late watch rotates through '+total+' hits within the existing query and selection limits',async()=>{
    const episodes=Array.from({length:11},(_,i)=>({
      id:1001+i,number:i+1,type:'Episode',title:'Episode '+(i+1)
    }));
    const request={id:12,requesterId:1,anidbId:1234,kind:'series',
      episodeIds:episodes.map(e=>e.id),monitorFuture:true,status:'held'};
    const detail={state:'details',anidbId:1234,page:1,total:11,format:'TV Series',
      title:'Example Series (2026)',kind:'series',restricted:false,
      releaseState:'airing',complete:true,nextPage:null,episodes};
    const missing=[1001,1002,1003,1008,1009,1010],hits=new Set();
    for(let pass=0;pass<Math.ceil(total/50);pass++){
      let search,queries=0;
      const discover=createRequestCandidateDiscovery({
        readRequest:()=>request,loadDetail:async()=>detail,
        releaseQueries:()=>['Example Series','Alternative Series'],pause:async()=>{},
        recordDecision:x=>{if(x.stage==='search')search=x.details;},
        searchReleases:async()=>{
          const bucket=queries++%groups;
          return {state:'candidates',items:Array.from({length:size},(_,i)=>({
            indexerId:7,guid:String(bucket*size+i),
            title:'Example Series S03E'+(i===size-1?'01':'11')+' [1080p]',
            seeders:3,evidence:'unverified'
          }))};
        }
      });
      const result=await discover({requestId:12,candidateRound:pass,
        searchTargetEpisodeId:missing[pass%6],searchTargetEpisodeIds:missing});
      for(const item of result.items)hits.add(item.guid);
      assert.equal(search[2],total);
      assert.ok(result.items.length<=50);
      assert.equal(search[0],16);
      assert.equal(search[5],pass);
      assert.deepEqual(search.slice(6,8),[1001,1]);
    }
    assert.equal(hits.size,total);
  });
}
