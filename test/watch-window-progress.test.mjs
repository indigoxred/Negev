import test from 'node:test';
import {createPipelineScheduler} from '../src/acquisition/acquisition-pipeline-scheduler.mjs';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

for(const mode of ['eligible','reopen','negative','busy','withdrawn','partial','stale'])
test('watch advances only through fresh saved evidence: '+mode,async t=>{
  const indexerIds=[3,4,5],queries=new Map();
  const items=Array.from({length:201},(_,i)=>{
    const group='[Studio'+(101+i)+'] Example ';
    const last=i===200;
    return {...release('rec'+i,group+'S01E03 WEB 1080p',[3],last?12:80-Math.floor(i/20)),
      names:[group+(last && ['eligible','reopen'].includes(mode)?'- 03':'- 02')+'.mkv'],
      indexerId:indexerIds[i%3],fileSize:215000000};
  });
  let at=NOW,turn=0,continuing=false;
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],items,indexerIds,
    aliases:['Example','Sample Show','Test Series'],
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl:'http://prowlarr:9696/',fetchImpl:async url=>{
        const params=new URL(url).searchParams,term=params.get('query');
        assert.equal(params.get('limit'),'25');
        if(!queries.has(term))queries.set(term,queries.size);
        const page=queries.get(term);
        if(continuing && mode==='partial' && page===2)return new Response(null,{status:503});
        const result=rows.slice(75*page,75*(page+1));
        if(continuing && mode==='withdrawn' && page===2)result.splice(10);
        return Response.json(result.map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})));
      }})});
  f.detail.format='TV Series';
  const delays=[],negatives=[];
  for(;turn<230;turn++){
    if(turn && (mode==='reopen' || mode==='negative' || mode==='partial' || mode==='withdrawn'))f.reopen();
    f.setClock(at);
    const queue=openAcquisitionRequestQueue(f.dbPath);
    try {
      const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:async args=>{
        continuing=!!args.candidateWindow;
        if(mode==='busy')args.idleWindow=()=>false;
        if(mode==='stale' && args.candidateWindow)args.candidateWindow[0]='f'.repeat(64);
        return f.run(args);
      }});
      const page=await worker.runOnce();
      if(!page.results?.length)continue;
      const result=queue.getResult(f.requestId);
      if(result.reason==='candidate_window_exhausted')delays.push(result.nextDueMs-at);
      if(result.reason==='release_search_incomplete'){
        assert.ok(result.nextDueMs-at>=60000);
        break;
      }
      if(result.state==='stopped_observed')break;
      if(result.nextDueMs-at>=3600000){
        negatives.push([at-NOW,result.nextDueMs-NOW]);
        if(negatives.length>=2 || mode!=='negative')break;
      }
      if(delays.length>=2 && !['negative','eligible','reopen'].includes(mode))break;
      if(result.nextDueMs>at)at=result.nextDueMs;
    } finally {queue.close()}
  }

  if(mode==='eligible'||mode==='reopen'){
    assert.deepEqual(delays,[60000,15000,15000,15000]);
    assert.deepEqual(f.added,['rec200']);
    f.reopen();await f.runStart(1);assert.deepEqual(f.started,['rec200']);
  }else if(mode==='negative'){
    assert.equal(negatives.length,2);
    assert.ok(negatives[0][1]>=3840000);
    assert.ok(negatives[1][1]-negatives[0][1]>=3840000);
  }else{
    assert.ok(delays.length>0 && delays.every(v=>v===60000));
    assert.deepEqual(f.added,[]);
  }
});

for(const mode of ['ordinary','accelerated','arrival','failure'])
test('saved watch and scheduled Starts: '+mode,async()=>{
  let at=0,first=true;
  const timers=[],calls=[],pending=[],started=[],completions=[];
  const later=(go,delay)=>{
    const item={at:at+delay,go};
    timers.push(item);
    return item;
  };
  const scheduler=createPipelineScheduler({requestSlots:2,now:()=>at,setTimer:later,clearTimer:x=>x.cancel=true,
    pipeline:{
      initialize:async()=>({state:'reconciled'}),close:async()=>{},
      tickRequests:async options=>{
        const id=first?1:options?.priorityRequestId;
        if(!id || pending.includes(id) || started.some(([n])=>n===id))return {state:'pass_complete',results:[]};
        first=false;
        pending.push(id);
        return {state:'page',results:[{state:'stopped_observed',requestId:id,attemptId:id,nextDueMs:at+60000,
          ...(id===1 && mode!=='ordinary'?{windowUntilMs:at+90000}:{})}]};
      },
      tickCompletions:async()=>{completions.push(at)},
      tickStarts:async()=>{
        calls.push(at);
        if(mode==='failure' && calls.length===1)throw Error('unavailable');
        if(pending.length)started.push([pending.shift(),at]);
      }
    }});
  await scheduler.start();
  if(mode==='arrival'){
    later(()=>scheduler.wakeRequest(2),45001);
    later(()=>pending.push(3),95000);
  }
  for(let i=0;i<100;i++){
    timers.sort((a,b)=>a.at-b.at);
    const event=timers.shift();
    if(!event || event.at>600000)break;
    if(event.cancel)continue;
    at=event.at;
    await event.go();
    await new Promise(resolve=>setImmediate(resolve));
  }
  await scheduler.stop();
  if(mode==='arrival'){
    assert.deepEqual(started.map(([id])=>id),[1,2,3]);
    assert.ok(started.every(([,ms],i)=>ms<=[76001,122001,167001][i]));
  }
  else if(mode==='failure')assert.ok(started[0][1]>=calls[0]+300000);
  else assert.deepEqual(started,[[1,mode==='ordinary'?75000:46000]]);
  if(mode!=='arrival'){
    assert.equal(completions.length,13);
    assert.equal(calls.length,mode==='failure'?7:13);
  }
});
