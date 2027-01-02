import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

for(const [total,mode,tail=0] of [...['batch','range','two','contrary','single','strict','preferred','wrong-season',
  'wrong-member','no-dialogue','withdrawn','gone','empty'].map(mode=>[26,mode]),
  ...[25,26,75,175,176].map(count=>[500,'tail',count]),
  ...[201,375,376,500].flatMap(n=>['batch','range','episode'].map(mode=>[n,mode])),
  ...['named','ordinal','strict-single','soft-single','single','strict','preferred','wrong-season','wrong-member','no-dialogue','withdrawn','gone','empty','two'].map(mode=>[201,mode])])
test('airing series overflow pack: '+total+' '+mode+(tail?' '+tail:''),async t=>{
  const ids=Array.from({length:Math.ceil(total/25)},(_,i)=>i+3),two=mode==='two',prior=two?1:2;
  const items=Array.from({length:total-1},(_,i)=>({
    ...release('row'+i,'[Team] Example S01E0'+(mode==='contrary'||i>=total-1-tail?3:prior)+' WEB 1080p',[prior],50),
    indexerId:ids[i%ids.length],fileSize:210000000+i
  }));
  const scalar=['episode','strict-single','soft-single'].includes(mode);
  const label=mode==='named'?'Season One - 01-03':mode==='ordinal'?'First Season S01 Complete Batch':scalar?'S01E03':mode==='range'?'01-03':mode==='wrong-season'?'S02 Complete Batch':'S01 Complete Batch';
  const pack=release('pack','[Team] Example '+label+' WEB 1080p',scalar?[3]:mode==='empty'?[1,2]:[1,2,3]);
  if(mode==='wrong-member')pack.names[2]='Example S02E03.mkv';
  if(mode==='no-dialogue')pack.names[2]='Example - 03 [English Subs - No Dialogue].mkv';
  items.push({...pack,indexerId:ids[(total-1)%ids.length],fileSize:630000000});
  let at=NOW,continued=false;
  const f=await fixture(t,{native:true,feed:true,episodes:3,requested:mode==='single'?[3]:[1,2,3],
    owned:two?[1]:[1,2],items,indexerIds:ids,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds:ids,includeProxyUrl:true,
      baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',fetchImpl:async url=>{
        const params=new URL(url).searchParams;
        assert.equal(params.get('limit'),'25');
        if(params.get('query')!=='Example')return Response.json([]);
        if(continued&&mode==='withdrawn')rows=rows.slice(0,-1);
        if(continued&&mode==='gone')rows.at(-1).seeders=0;
        return Response.json(rows.map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})));
      }})});
  f.detail.format='TV Series';
  if(['strict','preferred','strict-single','soft-single'].includes(mode))assert.equal(f.requests.updateReleasePreference(f.requestId,0,
    {group:'Team',...(mode.startsWith('strict')?{strict:true}:{}),resolution:1080,
      audio:'japanese',knownEpisodeIds:[1001,1002],createdMs:at},at).state,'updated');
  let settled=false;
  for(let turn=0;turn<(tail?120:15)&&!f.added.length;turn++){
    f.reopen();
    const queue=openAcquisitionRequestQueue(f.dbPath);
    try{
      const before=f.inspected.length;
      f.setClock(at);
      await createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)}).runOnce();
      assert.ok(f.inspected.length-before<=5);
      const result=queue.getResult(f.requestId);
      if(result?.reason==='candidate_window_exhausted' && result.nextDueMs>at){
        if(!tail)assert.equal(continued,false);
        continued=true;
      }
      if(result?.nextDueMs>at+60000){
        assert.equal(queue.getCandidateWindow(f.requestId),null);
        settled=true;
        break;
      }
      at=Math.max(at+15000,result?.nextDueMs??0);
    }finally{queue.close();}
  }
  if(tail){
    assert.equal(f.inspected.length,tail+1);
    assert.equal(new Set(f.inspected).size,tail+1);
  }
  if(!tail && !scalar && !['batch','range','two','contrary','named','ordinal'].includes(mode)){
    assert.deepEqual(f.added,[]);
    assert.ok(settled);
    assert.equal(continued,['withdrawn','gone','no-dialogue','empty','wrong-member'].includes(mode));
    return;
  }
  assert.ok(continued);
  assert.deepEqual(f.added,['pack']);
  assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),two?[[1002],[1003]]:[[1003]]);
  f.reopen();
  await f.runStart(1);
  await f.runStart(1);
  assert.deepEqual(f.started,['pack']);
  assert.deepEqual(f.startPriorities[0].map(x=>x.priority>0),scalar?[true]:[false,two,true]);
});
