import test from 'node:test';
import assert from 'node:assert/strict';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

for(const mode of ['sole','reverse','aligned','outage','restored','submit outage','other season','different file','missing proof','lost proof','start empty','start outage','start conflict','dub','signs','untrusted','unrequested'])
test('airing watch with a single from another requested coordinate: '+mode,async t=>{
  const source=mode==='reverse'?3:2, target=5-source;
  const name='Example - 0'+target+'.mkv';
  const item={...release('cross','[Studio] Example S01E0'+target+' 1080p WEB', [target],60),names:[name]};
  if(mode==='other season')item.title=item.title.replace('S01','S02');
  if(mode==='untrusted')item.title=item.title.replace('Example','Different');
  if(mode==='different file')item.names=['Example - 01.mkv'];
  if(mode==='dub')item.title+=' [English Dub Only]';
  if(mode==='signs')item.title+=' [Subs - English (Signs Only), Spanish]';
  const aligned=release('aligned','[Studio] Example S01E02 1080p WEB',[2],20);
  let proofs=0,reopened=false,at=NOW;
  const times=[];
  const f=await fixture(t,{native:true,episodes:3,owned:[1],
    requested:mode==='unrequested'?[1,source]:[1,2,3],
    items:mode==='aligned'?[item,aligned]:[item],
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds:[3],includeProxyUrl:true,
      apiKey:'synthetic',baseUrl:'http://prowlarr:9696/',fetchImpl:async url=>{
        const params=new URL(url).searchParams;
        assert.equal(params.get('limit'),'25');
        return Response.json(params.get('query')==='Example 0'+source?rows:[]);
      }}),
    prediction:file=>{
      if(file===name){
        proofs++;
        times.push(at-NOW);
        if(mode==='outage' || mode==='restored' && at-NOW<180000 ||
            mode==='submit outage' && proofs>=2)return {status:503};
        if(reopened && mode==='start empty')return {status:204};
        if(reopened && mode==='start outage')return {status:503};
        if(reopened && mode==='start conflict')return {status:200,release:{ProviderName:'Offline Importer',
          OriginalFilename:file,ID:'offline://42-1002',IsCorrupted:false,
          CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1002,PercentageStart:0,PercentageEnd:100}]}};
        if(mode==='missing proof'||mode==='lost proof'&&proofs>1)return {status:204};
      }
      return true;
    }});
  f.detail.format='TV Series';
  for(let turn=0;turn<9 && !f.added.length;turn++){
    if(turn)f.reopen();
    f.setClock(at);
    const q=openAcquisitionRequestQueue(f.dbPath);
    try{
      if(turn && ['restored','outage','submit outage'].includes(mode))
        assert.equal(q.getResult(f.requestId).nextDueMs,at);
      await createAcquisitionPageWorker({queue:q,limit:1,now:()=>at,processRequest:x=>f.run(x)}).runOnce();
      const next=q.getResult(f.requestId)?.nextDueMs;
      if(!next || next-at>=3600000)break;
      assert.ok(next>=at);
      at=next;
    }finally{q.close();}
  }
  if(mode==='lost proof')assert.equal(proofs,2);
  if(mode==='outage')assert.deepEqual(times,[0,60000,180000]);
  if(mode==='submit outage')assert.deepEqual(times,[0,0,60000,180000]);
  if(mode==='restored')assert.deepEqual(times,[0,60000,180000,180000]);
  if(!mode.startsWith('start ') && !['sole','reverse','aligned','restored'].includes(mode))return assert.deepEqual(f.added,[]);
  const winner=mode==='aligned'?'aligned':'cross';
  assert.deepEqual(f.added,[winner]);
  f.reopen();
  assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),[[1000+(mode==='aligned'?source:target)]]);
  reopened=true;
  await f.runStart(1);
  if(mode.startsWith('start ')){
    assert.equal(proofs,3);
    return assert.deepEqual(f.started,[]);
  }
  assert.deepEqual(f.started,[winner]);
});
