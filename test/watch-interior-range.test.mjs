import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

for(const [size,mode] of [[25,'range'],[26,'range'],[200,'range'],[501,'range'],[1200,'range'],
  [501,'first'],[1200,'first'],[1200,'endpoint'],[501,'codec'],[1200,'ordinal'],[501,'single'],[1200,'batch'],[26,'opposing'],[501,'opposing'],[1200,'withdrawn'],[501,'signs']])
test('series-only result for an interior gap at '+size+' with '+mode,async t=>{
  const indexerIds=[3,4,5],single=mode==='single';
  const target=['first','endpoint','codec','ordinal'].includes(mode)?1:2;
  const covered=mode==='endpoint'?3:target===1?2:1;
  const winner='rec'+(size-1);
  const items=Array.from({length:size},(_,i)=>{
    const last=i===size-1,group='[Studio'+(101+i)+'] Example ';
    const numbers=last?(single?[target]:[1,2,3]):[covered];
    const other=mode==='codec'?'S01E02 [DDP5.1]':mode==='ordinal'?'Season 1 - 02':'S01E0'+covered;
    const title=last?(single?'S01E02':mode==='batch'?'S01 Complete Batch':'01-03'):other;
    const suffix=mode==='signs'?' [English Subtitles - Signs Only]':' [Multi-Subs]';
    return {...release('rec'+i,group+title+' [1080p WEB]'+suffix,numbers,last?12:30),
      names:numbers.map(n=>group+(last && mode==='opposing'?'S02E':'- ')+'0'+n+'.mkv'),
      indexerId:indexerIds[i%3],fileSize:215000000};
  });
  let turn=0,at=NOW;
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:target===1?[2,3]:[1,3],items,indexerIds,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl:'http://prowlarr:9696/',fetchImpl:async url=>{
        const params=new URL(url).searchParams;
        assert.equal(params.get('limit'),'25');
        if(params.get('query')!=='Example')return Response.json([]);
        return Response.json(rows.filter(row=>!(mode==='withdrawn' && turn && row.guid===winner)).map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})));
      }})});
  f.detail.format='TV Series';
  for(;turn<12 && !f.added.length;turn++){
    if(turn)f.reopen();
    f.setClock(at);
    const q=openAcquisitionRequestQueue(f.dbPath);
    try{
      const before=f.inspected.length;
      await createAcquisitionPageWorker({queue:q,limit:1,now:()=>at,processRequest:x=>f.run(x)}).runOnce();
      assert.ok(f.inspected.length-before<=5);
      if(f.added.length)break;
      const next=q.getResult(f.requestId)?.nextDueMs;
      if(next-at>=3600000)break;
      if(next>at)at=next;
    }finally{q.close();}
  }
  assert.ok(at-NOW<120000);
  if(['opposing','withdrawn','signs'].includes(mode))return assert.deepEqual(f.added,[]);
  assert.deepEqual(f.added,[winner]);
  f.reopen();
  assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),[[1000+target]]);
  await f.runStart(1);
  assert.deepEqual(f.started,[winner]);
  assert.deepEqual(f.startPriorities[0].filter(x=>x.priority).map(x=>x.name),[items.at(-1).names[single?0:target-1]]);
});

for(const count of [300,301])
test('oversized series reply with '+count+' later leads keeps the fair prefix and never uses a partial sample',async()=>{
  const rows=Array.from({length:501},(_,i)=>({
    guid:'row'+i,indexerId:3,protocol:'torrent',seeders:10,size:215000000,
    title:'Example S01E0'+(i>=200 && i<200+count?2:1)+' 1080p WEB',
    downloadUrl:'http://prowlarr:9696/3/download?apikey=synthetic&link=row'+i+'&file=release'
  }));
  let reads=0,calls=0;
  const result=await searchReleaseCandidates({
    indexerIds:[3],baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',query:'Example',
    includeProxyUrl:true,includeRemaining:true,watchMatch:()=>false,
    mayMention:title=>title.includes('E02'),
    watchOverflow:item=>{
      if(Number(item.guid.slice(3))>=200)reads++;
      return item.guid==='row200';
    },
    fetchImpl:async url=>{
      calls++;
      assert.equal(new URL(url).searchParams.get('limit'),'25');
      return Response.json(rows);
    }
  });
  assert.equal(calls,1);
  assert.equal(reads,300);
  assert.deepEqual(result.items.map(x=>x.guid),rows.slice(0,25).map(x=>x.guid));
  assert.equal(result.remainingItems.length,175);
  assert.equal(result.remainingItems.some(x=>x.guid==='row200'),count===300);
  if(count>300){
    assert.equal(result.pendingWatchTail,undefined);
    assert.deepEqual(result.remainingItems.map(x=>x.guid),rows.slice(25,200).map(x=>x.guid));
  }
});
