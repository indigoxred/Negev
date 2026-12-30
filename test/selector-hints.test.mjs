import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseCoverageHint } from '../src/web/public/release-choice-fields.mjs';
import { hasTargetEpisodeHint,compareReleases,pageComparator,advertisedSeasonRange } from '../src/acquisition/release-preference.mjs';
import { searchReleaseCandidates } from '../src/acquisition/prowlarr-search.mjs';
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';

const candidate=(label,seeders=10)=>({title:'Library '+label+' [1080p]',seeders,size:10,indexerId:7,protocol:'torrent',guid:label});
for (const tag of ['Episode 03','EP03','Ep. 03v2','E03','S02E03','S02 - E03','- 03']) {
  test('target before truncation for '+tag,async()=>{
    const item=candidate(tag);
    const result=await searchReleaseCandidates({baseUrl:'http://example.invalid/',apiKey:'fixture',indexerIds:[7],
      query:'Library S02E03',targetEpisodeNumber:3,targetSeason:2,limit:3,
      fetchImpl:async()=>Response.json([candidate('S01E03',70),candidate('S03E03',60),candidate('S04E03',50),item])});
    assert.equal(result.items[0].guid,tag);
    assert.equal(hasTargetEpisodeHint(item,3,2),true);
    assert.equal(releaseCoverageHint(item.title).episodeNumber,3);
  });
}
test('ranges stay packs, ambiguous, special and contrary coordinates get no single-episode boost',()=>{
  for(const sep of ['~','–','-']){
    const {title}=candidate('S01E01 '+sep+' S01E12');
    assert.equal(advertisedSeasonRange(title,12),true);
    assert.equal(releaseCoverageHint(title).kind,'advertised_pack');
    assert.equal(hasTargetEpisodeHint({title},1,1),false);
  }
  for(const label of ['Episode 01 ~ Episode 12','EP01-EP12','S01E01-E12','01 ~ 12'])assert.equal(releaseCoverageHint(candidate(label).title).kind,'advertised_pack');
  assert.equal(releaseCoverageHint(candidate('- 2025').title).kind,'unknown');
  for(const tag of ['Season 1 Episode 03','1st Season - 03','First Season E03','S01E03','S00E03','S02E03 E04','S02E03 [S01E03]','S02E03 OVA','Special - 03','Movie - 03','S02 E00','Volume 03','- 2025','03','1080p']){
    assert.equal(hasTargetEpisodeHint(candidate(tag),3,2),false,tag);
  }
});
test('known catalogue season is passed through discovery to the first cut',async()=>{
  const calls=[];
  const d=createRequestCandidateDiscovery({readRequest:()=>({id:1,requesterId:3,anidbId:7,kind:'series',monitorFuture:true,status:'held',episodeIds:[701]}),
    loadDetail:async()=>({state:'details',title:'Library Season 2',format:'TV Series',anidbId:7,kind:'series',total:1,page:1,restricted:false,complete:true,nextPage:null,
      episodes:[{id:701,number:3,type:'Episode',title:'Third'}]}),pause:async()=>{},
    searchReleases:async input=>{
      calls.push(input);
      return searchReleaseCandidates({...input,baseUrl:'http://example.invalid/',apiKey:'fixture',indexerIds:[7],
        fetchImpl:async()=>Response.json([...Array.from({length:60},(_,i)=>candidate('S01E03 v'+i,100)),candidate('S02E03')])});
    }});
  for(let candidateRound=0;candidateRound<4;candidateRound++){
    const r=await d({requestId:1,searchTargetEpisodeId:701,searchTargetEpisodeIds:[701],candidateRound});
    assert.deepEqual(r.items.filter(i=>i.targetedEpisode).map(i=>i.guid),['S02E03']);
  }
  assert.ok(calls.some(input=>input.targetSeason===2));
});
test('absent and false hints tie only on the hint, for any input order',()=>{
 const rows=[12,20,30].map((n,i)=>({...candidate('Episode 03',n),...(i===1?{}:{targetedEpisode:false})}));
 const cmp=pageComparator(false);
 for(const a of rows)for(const b of rows)for(const c of rows){
   assert.equal(Math.sign(cmp(a,b)),Math.sign(b.seeders-a.seeders));
   assert.equal(Math.sign(compareReleases(a,b)),Math.sign(cmp(a,b)));
   assert.equal(cmp(a,b)+cmp(b,a),0);
   if(cmp(a,b)<=0&&cmp(b,c)<=0)assert.ok(cmp(a,c)<=0);
   if(new Set([a,b,c]).size===3)assert.deepEqual([a,b,c].sort(cmp).map(x=>x.seeders),[30,20,12]);
 }
 const sized=[{...rows[0],size:2},{...rows[0],targetedEpisode:undefined,size:1}];
 assert.ok(pageComparator(true)(...sized)>0);
});

test('conflicting explicit season labels do not advertise a manual or targeted single',()=>{
  for(const tag of ['S01E04 [S02E04]','S02E04 (S01E04)','Season 1 S02E04','Second Season S01E04']){
    const item=candidate(tag);
    assert.equal(hasTargetEpisodeHint(item,4,1),false);
    assert.equal(hasTargetEpisodeHint(item,4,2),false);
    assert.equal(releaseCoverageHint(item.title).kind,'unknown',tag);
  }
  assert.equal(releaseCoverageHint(candidate('Season 2 S02E04').title).episodeNumber,4);
});

for(const marker of ['Season One','01x04','1×04','S01P01','S01C02','S01EP04','S01Episode04','S01P01E04']) {
  test('contradictory wrapped installment is not a manual single or targeted hint: '+marker,()=>{
    for(const text of ['S02E04 ['+marker+']','('+marker+') S02E04']){
      const item=candidate(text);
      assert.equal(hasTargetEpisodeHint(item,4,2),false);
      assert.equal(releaseCoverageHint(item.title).kind,'unknown');
    }
  });
}
test('matching and technical markers leave a numbered episode unchanged',()=>{
  for(const marker of ['Season Two','02x04','S02P01','1920x1080','10bit','SPSubs','Season One Studios']){
    const item=candidate('S02E04 ['+marker+']');
    assert.equal(hasTargetEpisodeHint(item,4,2),true,marker);
    assert.equal(releaseCoverageHint(item.title).kind,'single_episode');
  }
});
