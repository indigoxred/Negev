import assert from 'node:assert/strict';
import test from 'node:test';
import {readShokoEpisodeFiles} from '../src/availability/shoko-episode-files.mjs';
import {readShokoFileCandidate} from '../src/availability/shoko-file-candidate.mjs';
const digest='A'.repeat(32);
function file(range){return {ID:51,Updated:'2026-11-01T00:00:00Z',Size:123,IsIgnored:false,Hashes:[{Type:'ED2K',Value:digest}],SeriesIDs:[{SeriesID:{ID:99,AniDB:42},EpisodeIDs:[{ID:555,AniDB:1001,TMDB:{Movie:[]}}]}],Release:{ID:`anidb://${digest}+123`,ProviderName:'AniDB',ReleaseURI:'https://anidb.net/file/800',FileSize:123,IsCorrupted:false,Hashes:[{Type:'ED2K',Value:digest}],CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:range[0],PercentageEnd:range[1]}]},Locations:[{FileID:51,IsAccessible:true,AbsolutePath:'/pure/01.mkv'}]};}
async function both(f){const common={baseUrl:'http://shoko:8111',apiKey:'synthetic'};return Promise.all([readShokoEpisodeFiles({...common,anidbId:42,episodeId:1001,purpose:'availability',fetchImpl:async u=>Response.json(u.pathname.includes('/Episode/')?{IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:[f]}:f)}),readShokoFileCandidate({...common,fileId:51,fetchImpl:async()=>Response.json(f)})]);}
for(const [name,range]of [['null',[null,null]],['full',[0,100]],['partial',[20,80]],['empty',[0,0]]])test(`availability adapters agree on ${name} after exact identity validation`,async()=>{
 const [episode,candidate]=await both(file(range));
 if(name==='empty'){assert.equal(episode.state,'unavailable');assert.equal(candidate.state,'unavailable');return;}
 assert.equal(episode.state,'ok');assert.equal(candidate.state,'candidate');
 assert.deepEqual(candidate.coverage??[{episodeId:1001,start:0,end:100}],episode.files[0].coverage);
});
test('raw invalid identities cannot hide in empty ranges',async()=>{
 for(const extra of [{AnidbAnimeID:99,AnidbEpisodeID:1002},{AnidbAnimeID:42,AnidbEpisodeID:1001}]){
 const f=file([0,100]);f.Release.CrossReferences.push({...extra,PercentageStart:0,PercentageEnd:0});
 const [episode,candidate]=await both(f);assert.equal(episode.state,'unavailable');assert.equal(candidate.state,'unavailable');
 }
});
test('same-file local ranges recover serialized empty links identically in both adapters',async()=>{
 const f=file([0,0]);f.SeriesIDs[0].EpisodeIDs[0].Source='AniDB';
 f.SeriesIDs[0].EpisodeIDs[0].Percentage={Start:10,End:90};
 const [episode,candidate]=await both(f);
 assert.equal(episode.state,'ok');assert.equal(candidate.state,'candidate');
 assert.deepEqual(candidate.coverage,episode.files[0].coverage);
 assert.deepEqual(candidate.coverage,[{episodeId:1001,start:10,end:90}]);
});
test('User null ranges use full coverage consistently without claiming registration',async()=>{
 const f=file([null,null]);f.Release={ID:null,ProviderName:'User',IsCorrupted:false,CrossReferences:f.Release.CrossReferences};
 const [episode,candidate]=await both(f);assert.equal(episode.state,'ok');assert.equal(candidate.state,'candidate');
 assert.equal(candidate.releaseEvidence,'shoko_user_link');
 assert.deepEqual(episode.files[0].coverage,[{episodeId:1001,start:0,end:100}]);
});

test('an exact AniDB+User override is a playback association only',async()=>{
 const f=file([0,100]);
 f.Release.ProviderName='AniDB+User';
 f.Release.Hashes.push({...f.Release.Hashes[0]});
 const [episode,candidate]=await both(f);
 assert.equal(episode.state,'ok');
 assert.equal(candidate.releaseEvidence,'shoko_user_link');
 assert.equal(candidate.anidbFileId,null);
 for(const change of [{ID:null},{FileSize:122},{IsCorrupted:true},{Hashes:[]},
    {Hashes:[...f.Release.Hashes,{Type:'ED2K',Value:'B'.repeat(32)}]},
    {CrossReferences:[{...f.Release.CrossReferences[0],PercentageEnd:50}]}]){
   const results=await both({...f,Release:{...f.Release,...change}});
   assert.deepEqual(results.map(r=>r.state),['unavailable','unavailable']);
 }
 const strict=await readShokoEpisodeFiles({baseUrl:'http://shoko',apiKey:'synthetic',anidbId:42,
   episodeId:1001,purpose:'first_time',fetchImpl:async()=>Response.json({
     IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:[f]})});
 assert.notEqual(strict.state,'ok');
});

test('installed episode shape omits local IDs, exact reads check correction and serialized partial ranges',async()=>{
  for (const corrected of [false,true]) {
    const full=file(corrected?[0,100]:[0,0]);
    if(corrected) full.Release.ProviderName='AniDB+User';
    const end=corrected?100:33;
    Object.assign(full.SeriesIDs[0].EpisodeIDs[0],{ED2K:digest, FileSize:123,
      Source:full.Release.ProviderName, Percentage:{Start:0,End:end,Size:end,Group:1}});
    const episode={IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:[{...full,SeriesIDs:undefined}]};
    const read=async exact=>{
      const calls=[];
      const result=await readShokoEpisodeFiles({baseUrl:'http://shoko',apiKey:'synthetic',anidbId:42,
        episodeId:1001,purpose:'availability',fetchImpl:async url=>{
          calls.push(url.pathname);
          if(url.pathname.includes('/Episode/'))return Response.json(episode);
          return exact ? Response.json(exact) : new Response(null,{status:503});
        }});
      assert.deepEqual(calls,['/api/v3/Episode/AniDB/1001/Episode','/api/v3/File/51']);
      return result;
    };
    assert.deepEqual((await read(full)).files[0].coverage,[{episodeId:1001,start:0,end}]);
    assert.equal((await read(null)).state,'unavailable');
    for(const change of [
      f=>f.SeriesIDs[0].EpisodeIDs[0].ID++,
      f=>f.SeriesIDs[0].EpisodeIDs[0].Percentage.Size++,
      f=>f.SeriesIDs[0].EpisodeIDs[0].FileSize++,
      f=>f.Hashes[0].Value='B'.repeat(32),
      f=>f.Locations[0].AbsolutePath+='.different',
      f=>f.Updated='2026-11-01T01:00:00Z',
    ]){
      const changed=structuredClone(full);
      change(changed);
      assert.equal((await read(changed)).state,'unavailable',String(change));
    }
  }
});

test('a reviewed raw-registration exclusion cannot suppress contradictory live evidence', async()=>{
  const f=file([0,100]);
  const observe=async value=>readShokoEpisodeFiles({baseUrl:'http://shoko',apiKey:'synthetic',
    purpose:'first_time',anidbId:42,episodeId:1001,
    reviewedExclusions:[{file:51,size:123,path:'/pure/01.mkv'}],
    fetchImpl:async url=>Response.json(url.pathname.endsWith('/Episode')
      ? {IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:[value]} : {ID:1001,AnimeID:42})});
  assert.equal((await observe(f)).state,'empty_episode');
  for (const change of [
    x=>x.SeriesIDs[0].EpisodeIDs[0].ID++,
    x=>x.Release.FileSize++,
    x=>x.Release.CrossReferences[0].PercentageEnd=50,
    x=>x.Hashes[0].Value='B'.repeat(32),
  ]) {
    const changed=structuredClone(f);
    change(changed);
    assert.equal((await observe(changed)).state,'unavailable', String(change));
  }
});
