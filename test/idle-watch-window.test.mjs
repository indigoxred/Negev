import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

for(const mode of ['idle','busy','withdrawn','partial','dense','negative','stale','opposed'])
test('focused TV continuation with '+mode+' replies',async t=>{
  const indexerIds=[3,4,5],queries=new Map();
  const items=Array.from({length:450},(_,i)=>{
    const group='[Studio'+(101+i)+'] Example ';
    const last=i===449, match=last || mode==='dense';
    return {...release('rec'+i,group+(match?'S01E03':'S01E02')+' WEB 1080p',[3],last?12:80-Math.floor(i/20)),
      names:[group+(last && mode==='opposed'?'S02E03':last && mode!=='negative'?'- 03':'- 02')+'.mkv'],
      indexerId:indexerIds[i%3],fileSize:215000000};
  });
  let at=NOW,turn=0;
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],items,indexerIds,
    aliases:['Example','Sample Show','Test Series'],
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl:'http://prowlarr:9696/',fetchImpl:async url=>{
        const params=new URL(url).searchParams,term=params.get('query');
        assert.equal(params.get('limit'),'25');
        if(!queries.has(term))queries.set(term,queries.size);
        const page=queries.get(term);
        if(turn && mode==='partial' && page===2)return new Response(null,{status:503});
        const result=rows.slice(75*page,75*(page+1));
        if(turn && mode==='withdrawn' && page===5)result.pop();
        return Response.json(result.map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})));
      }})});
  f.detail.format='TV Series';
  const checks=[],negativeTimes=[];
  for(;turn<(mode==='negative'?11:3);turn++){
    if(turn)f.reopen();
    f.setClock(at);
    const queue=openAcquisitionRequestQueue(f.dbPath);
    try {
      const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:async args=>{
        if(mode==='busy' && args.candidateWindow){
          const peer=f.requests.submit({requesterId:1,requestKey:'ordinary-peer',nowMs:at,
            intent:{state:'ready',anidbId:90,title:'Other',kind:'series',episodeIds:[2001],monitorFuture:false}});
          assert.ok(Number.isSafeInteger(peer.requestId));
        }
        if(mode==='stale' && turn)args.candidateWindow[0]='f'.repeat(64);
        const result=await f.run(args);
        checks.push([result.reason??result.state,result.skippedWindows??0]);
        return result;
      }});
      const before=f.inspected.length;
      await worker.runOnce();
      assert.ok(f.inspected.length-before<=5);
      const result=queue.getResult(f.requestId);
      if(mode==='negative' && f.inspected.length>before){
        assert.equal(result.nextDueMs-at,3600000+5*60000);
        negativeTimes.push(at-NOW);
      }
      if(result?.nextDueMs>at)at=result.nextDueMs;

    } finally {queue.close();}
  }
  assert.equal(queries.size,6);
  if(mode==='negative'){
    assert.deepEqual(negativeTimes,[60000,4020000,7980000]);
    assert.deepEqual(f.inspected,['rec449','rec449','rec449']);
  } else if(mode==='opposed'){
    assert.deepEqual(f.inspected,['rec449']);
    assert.deepEqual(checks.at(-1),['no_safe_release',5]);
  } else if(mode!=='idle'){
    assert.equal(checks.length,2);
    assert.deepEqual(checks.at(-1),[mode==='partial'?'release_search_incomplete':
      mode==='dense'?'no_safe_release':'candidate_window_exhausted',0]);
    assert.equal(f.inspected.length,mode==='dense'?10:0);
  }
  if(mode==='idle'){
    assert.deepEqual(f.added,['rec449']);
    assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),[[1003]]);
    f.reopen();
    await f.runStart(1);
    assert.deepEqual(f.started,['rec449']);
  } else assert.deepEqual(f.added,[]);
});
