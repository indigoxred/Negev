import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openReleaseFeedLedger} from '../src/acquisition/release-feed-ledger.mjs';
import {createAcquisitionPageWorker,openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {proxyDescriptor} from '../src/acquisition/durable-release-candidate.mjs';

async function replay(t,{count=1,format='Web',valid=false,ordinary=false,wrongIndex=false}={}){
  const title='Example Season 2',caption='[Team] Example S02E01 1080p';
  const queries=[];
  const entries=Array.from({length:count},(_,i)=>({
    ...release('hit'+i,caption,[1],10+i),fileSize:11000+i,
    names:[valid&&i===0?'Example S02E01.mkv':'Example S02E02.mkv']
  }));
  const fallback={...release('ordinary',caption,[1]),names:['Example S02E01 [1080p].mkv']};
  const f=await fixture(t,{title,aliases:['Example'],feed:true,native:true,items:[...entries,fallback],
    visibleCandidate:item=>ordinary&&item.guid==='ordinary',observeSearch:x=>queries.push(x.query)});
  f.detail.format=format;
  const id=f.requestId;
  f.requests.updateReleasePreference(id,0,{group:'Team',strict:true,audio:'japanese',resolution:1080,
    knownEpisodeIds:[1001],createdMs:NOW-50000},NOW-50000);
  const queue=openAcquisitionRequestQueue(f.dbPath);
  f.cleanup(()=>queue.close());
  queue.recordResult({...queue.claimNext({nowMs:NOW-47000}),state:'held',reason:'no_safe_release',checkedMs:NOW-42000});
  const feed=openReleaseFeedLedger(f.dbPath,{aliasesForId:()=>['Example']});
  const items=f.records.slice(0,count).map(row=>{
    const proxy=proxyDescriptor(row.downloadUrl,3);
    if(wrongIndex)proxy.pathname='/4/download';
    return {indexerId:3,title:row.title,guid:row.guid,seeders:row.seeders,size:row.size,
      publishedMs:NOW-2000,proxyDescriptor:proxy};
  });
  feed.accept({indexerId:3,items:[],nowMs:NOW-41000});
  feed.accept({indexerId:3,items,nowMs:NOW-500});
  for(let i=0;i<count;i++)feed.accept({indexerId:3,items:[],nowMs:NOW-400+i});
  feed.close();
  let clock=NOW;
  const worker=createAcquisitionPageWorker({queue,processRequest:x=>f.run(x),limit:1,now:()=>clock});
  async function turn(at){
    f.reopen();
    f.setClock(clock=at);
    const before=f.inspected.length;
    const result=await worker.runOnce();
    if(!result.results?.length)await worker.runOnce();
    assert.ok(f.inspected.length-before<=5);
    return queue.getResult(id);
  }
  return {f,id,turn,queries};
}

for(const format of ['Web','TV Series']){
  for(const count of [6,8])test('strict feed keeps the unseen member '+count+' '+format,async t=>{
    const {f,turn,queries}=await replay(t,{count,valid:true,format});
    const first=await turn(NOW);
    assert.equal(f.inspected.length,5);
    assert.deepEqual(f.added,[]);
    await turn(Math.max(first.nextDueMs,NOW+3000));
    assert.equal(new Set(f.inspected).size,count);
    assert.equal(f.inspected.length,count);
    assert.deepEqual(queries,[]);
    assert.deepEqual(f.added,['hit0']);
    f.reopen();
    await f.runStart(1);
    assert.equal(f.started.length,1);
  });
  for(const mode of ['ordinary','empty','wrong index'])test('one ordinary continuation after spent feed '+format+' '+mode,async t=>{
    const {f,turn,queries}=await replay(t,{format,ordinary:mode!=='empty',wrongIndex:mode==='wrong index'});
    const first=await turn(NOW);
    assert.equal(first.nextDueMs,NOW+60000);
    assert.deepEqual(queries,[]);
    await turn(NOW+59999);
    assert.deepEqual(queries,[]);
    const next=await turn(NOW+60000);
    assert.ok(queries.length);
    assert.equal(f.inspected.filter(key=>key.startsWith('rss:')).length,1);
    if(mode==='empty'){
      assert.deepEqual(f.added,[]);
      assert.equal(next.nextDueMs,NOW+60000+3600000);
    }else{
      assert.deepEqual(f.added,['ordinary']);
      f.reopen();
      await f.runStart(1);
      assert.equal(f.started.length,1);
    }
  });
}

test('a deferred feed claim is time limited and single use across readers',async t=>{
  const {f,id}=await replay(t);
  let one,two;
  f.requests.takeFeedCandidates(id,NOW,(_,claim)=>{one=claim;return 'defer'});
  f.requests.takeFeedCandidates(id,NOW,(_,claim)=>{two=claim;return 'defer'});
  assert.equal(one(NOW-501),false);
  assert.equal(one(NOW-1),false);
  assert.equal(one(NOW+3600000),false);
  assert.equal(two(NOW+3600000-500),true);
  assert.equal(one(NOW+3600000-500),false);
  assert.deepEqual(f.requests.takeFeedCandidates(id,NOW),[]);
});
