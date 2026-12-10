import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';

const cohorts = [
  { episodeId:188748, shokoEpisodeId:24612, files:[14400,14396,14387,14390],
    registered:[2965514,2965515,2979358,2979359], bounds:[0,25,50,75,100], offset:0 },
  { episodeId:188747, shokoEpisodeId:24611, files:[14388,14395,14406],
    registered:[2995158,2995159,2995160], bounds:[0,33,67,100], offset:4 },
];

function fixture({ episodeId,shokoEpisodeId,files,registered,bounds,offset }) {
  const showGuid='tv.plex.agents.custom.shoko://show/805';
  const target={anidbId:13033,episodeId,kind:'series'};
  const shoko={state:'ok',complete:true,shokoSeriesId:805,shokoEpisodeId,
    files:files.map((fileId,i)=>({fileId,anidbFileId:registered[i],anidbId:13033,
      episodeIds:[episodeId],coverage:[{episodeId,start:bounds[i],end:bounds[i+1]}],
      size:fileId*100,sourcePaths:['/shoko/'+fileId]}))};
  const guids=[24620,24621,24618,24619,24622,24623,24624];
  const parts=files.map((fileId,i)=>({libraryId:102,ratingKey:474332+offset+i,partId:471241+offset+i,
    cardType:'episode',itemGuid:'tv.plex.agents.custom.shoko://episode/e'+guids[offset+i],
    showGuid,parentShowKey:474330,singleMediaId:65000+offset+i,size:fileId*100,plexPath:'/plex/'+fileId}));
  const mounts={shokoMount:{appRoot:'/shoko',localRoot:resolve('shoko')},
    plexMount:{appRoot:'/plex',localRoot:resolve('plex')}};
  const observe=(cards=parts)=>observeKnownCardAvailability({target,shoko,publicLibraryIds:[102,103],...mounts,
    plex:{state:'ok',complete:true,parts:cards},proveImpl:async ({shokoPath,plexPath})=>{
      const name=shokoPath.split(/[\\/]/).at(-1);
      return name===plexPath.split(/[\\/]/).at(-1)
        ?{state:'same_file',storageKey:'1:'+name+':'+Number(name)*100}:{reason:'different_file'};
    }});
  return {target,shoko,parts,observe};
}

for(const cohort of cohorts) test('Owarimonogatari registered split episode '+cohort.episodeId,async()=>{
  const f=fixture(cohort);
  const result=await f.observe([...f.parts].reverse());
  assert.equal(result.state,'available');
  assert.equal(result.proof.splitEpisode,true);
  assert.deepEqual(result.proof.parts.map(part=>part.fileId),cohort.files);
  assert.deepEqual(result.proof.parts.map(part=>part.ratingKey),f.parts.map(part=>part.ratingKey));
});

for(const variant of ['gap','overlap','missing','duplicate card','competing file','wrong show','different parent card','foreign library','inaccessible','unregistered','wrong episode']){
  test('split proof rejects '+variant,async()=>{
    const {shoko,parts,observe}=fixture(cohorts[0]);
    if(variant==='gap')shoko.files[1].coverage[0].start++;
    if(variant==='overlap')shoko.files[1].coverage[0].start--;
    if(variant==='missing')parts.splice(1,1);
    if(variant==='duplicate card')parts.push({...parts[1],ratingKey:123,partId:124,singleMediaId:125,
      itemGuid:'tv.plex.agents.custom.shoko://episode/e198'});
    if(variant==='competing file')shoko.files.push({...shoko.files[1],fileId:123,anidbFileId:124});
    if(variant==='wrong show')parts[1].showGuid='tv.plex.agents.custom.shoko://show/806';
    if(variant==='different parent card')parts[1].parentShowKey++;
    if(variant==='foreign library')parts[1].libraryId=103;
    if(variant==='inaccessible')parts[1].inaccessible=true;
    if(variant==='unregistered')shoko.files[1].anidbFileId=null;
    if(variant==='wrong episode')shoko.files[1].episodeIds=[188747];
    assert.notEqual((await observe()).state,'available');
  });
}

test('registered split film uses the same exact anime show proof as a split episode',async()=>{
  const f=fixture(cohorts[0]);
  f.target.kind='movie';
  const result=await f.observe();
  assert.equal(result.state,'available');
  assert.equal(result.proof.splitEpisode,true);
});

test('registered split episode accepts pN segments of its exact Shoko episode',async()=>{
  const f=fixture(cohorts[0]);
  for(const [i,part] of f.parts.entries())part.itemGuid='tv.plex.agents.custom.shoko://episode/e24612p'+(i+1);
  assert.equal((await f.observe()).state,'available');
  f.parts[1].itemGuid='tv.plex.agents.custom.shoko://episode/e24611p2';
  assert.notEqual((await f.observe()).state,'available');
});

for(const inaccessible of [0,1]){
  test('a complete registered range cannot bypass unreadable sequential Media part '+inaccessible,async()=>{
    const f=fixture(cohorts[0]);
    const file=f.shoko.files[inaccessible===0?1:0];
    f.shoko.files=[{...file,coverage:[{episodeId:f.target.episodeId,start:0,end:100}]}];
    f.parts.length=2;
    for(const [partIndex,part] of f.parts.entries()){
      delete part.singleMediaId;
      Object.assign(part,{ratingKey:474332,mediaId:450,partIndex,partCount:2,inaccessible:partIndex===inaccessible});
    }
    assert.notEqual((await f.observe()).state,'available');
    const completeAlternate={...f.parts[inaccessible===0?1:0],partId:991,mediaId:451,partIndex:undefined,partCount:undefined,inaccessible:false};
    assert.equal((await f.observe([...f.parts,completeAlternate])).state,'available');
  });
}
