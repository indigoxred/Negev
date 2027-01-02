import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';

for(const count of [849,850,851,900,901,1000,1199,'withdrawn','reordered','shuffled','supply','stale','changed','shortened'])
test('bounded watch refill across a '+count+' pool',async()=>{
  const size=typeof count==='number'?count:1000;
  const indexerIds=size>900?[3,4,5,6]:[3,4,5];
  const episodes=[1,2,3].map(number=>({id:1000+number,number,type:'Episode',title:'Story '+number,airDate:'2026-01-01'}));
  const now=Date.parse('2026-02-01');
  const terms=new Map(),width=indexerIds.length*25;
  const rows=Array.from({length:size},(_,i)=>{
    const indexerId=indexerIds[i%indexerIds.length],guid='offer'+i;
    return {guid,indexerId,title:'[Studio'+(101+i)+'] Example S01E0'+(i<width*4?2:3)+' WEB 1080p',
      protocol:'torrent',size:215000000+i,seeders:80-Math.floor(i/20),
      downloadUrl:'http://prowlarr:9696/'+indexerId+'/download?apikey=synthetic&link='+guid+'&file=release'};
  });
  const open=()=>createRequestCandidateDiscovery({
    now:()=>now,pause:async()=>{},releaseQueries:async()=>['Example','Alternate Series','Alternate Example','Demo Example'],
    readRequest:id=>({id,requesterId:1,anidbId:42,kind:'series',episodeIds:[1001,1002,1003],monitorFuture:true,title:'Example',status:'held'}),
    loadDetail:async()=>({state:'details',anidbId:42,kind:'series',restricted:false,title:'Example',format:'TV Series',
      page:1,total:3,complete:true,nextPage:null,episodes,airDate:'2026-01-01',endDate:null,episodeCount:12}),
    searchReleases:input=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl:'http://prowlarr:9696/',fetchImpl:async url=>{
        const params=new URL(url).searchParams,term=params.get('query');
        assert.equal(params.get('limit'),'25');
        if(!terms.has(term))terms.set(term,terms.size);
        const start=terms.get(term)*width;
        return Response.json(rows.slice(start,start+width));
      }})
  });
  let candidateWindow=null;
  const seen=new Set();
  for(let i=0;i<Math.ceil(size/50);i++){
    // Leave the saved identities intact for a later-tail change, or
    // challenge a saved identity before any extension is possible.
    if(i===1){
      if(count==='withdrawn')rows.splice(300,1);
      if(count==='reordered')[rows[300],rows[304]]=[rows[304],rows[300]];
      if(count==='shuffled')[candidateWindow[40],candidateWindow[41]]=[candidateWindow[41],candidateWindow[40]];
      if(count==='supply')rows[453].seeders-=1;
      if(count==='stale')candidateWindow[40]='0'.repeat(64);
      if(count==='shortened')rows.length=850;
    }
    if(i===2 && count==='changed')rows[999].title+=' changed';
    const found=await open()({requestId:9,searchTargetEpisodeId:1002,searchTargetEpisodeIds:[1002,1003],
      coveredEpisodeIds:[1001],candidateWindow});
    assert.equal(found.state,'candidates');
    assert.ok(found.items.length<=50);
    for(const row of found.items){
      assert.ok(!seen.has(row.guid));
      seen.add(row.guid);
    }
    candidateWindow=found.remainingWindow;
    if(!candidateWindow)break;
    assert.ok(candidateWindow.length<=801);
  }
  assert.equal(terms.size,12);
  if(count==='shortened')assert.ok([...seen].every(guid=>Number(guid.slice(5))<850));
  const expected={withdrawn:849,reordered:1000,shuffled:1000,stale:849,changed:899,shortened:825};
  assert.equal(seen.size,expected[count]??size);
  assert.ok(!candidateWindow);
});
