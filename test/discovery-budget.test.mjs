import test from 'node:test';
import assert from 'node:assert/strict';
import {paceListingSearch,measurePredictions} from '../src/acquisition/discovery-budget.mjs';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {createPipelineScheduler} from '../src/acquisition/acquisition-pipeline-scheduler.mjs';

test('parallel titles share a serial listing budget with bounded backlog even on outage',async()=>{
 let ms=0;const calls=[];
 const read=paceListingSearch(async id=>{calls.push(ms);ms+=3400;if(id===1)throw Error('down');return id},()=>ms,async delay=>{ms+=delay});
 const settled=await Promise.allSettled([1,2,3,4,5].map(read));
 assert.deepEqual(calls,[0,4400,8800,13200]);
 assert.equal(settled[0].status,'rejected');assert.equal(settled[4].value.reason,'provider_unavailable');
});

test('count prediction HTTP independently of discovery, extensions, cache and request boundaries',async()=>{
 let clock=0;const pass=new Map(),fetch=()=>{clock+=5};
 const measure=measurePredictions(pass,()=>clock);
 const predict=async http=>{http({pathname:'/api/v3/ReleaseInfo/Provider'});http({pathname:'/Preview/By-Release'});return {status:204}};
 await measure.run('test',predict,fetch);measure.extensions(fetch)();
 assert.deepEqual(measure.counts,[1,1,1,0,10,1,0]);
 const other=measurePredictions(pass,()=>clock);
 await other.run('test',predict,fetch);assert.equal(other.counts[3],1);
 const clean=measurePredictions(new Map(),()=>clock);
 await clean.run('test',predict,fetch);assert.equal(clean.counts[3],0);
 await clean.run('other',async()=>({status:0}),fetch);assert.equal(clean.counts[6],1);
});

test('sweep retains ranked releases despite query eviction but cannot outlive scope or absolute expiry',async()=>{
 let ms=Date.UTC(2026,10,1),reads=0;
 const ids=[1001,1002];
 const discover=createRequestCandidateDiscovery({now:()=>ms,pause:async()=>{},
  readRequest:id=>({id,anidbId:id,kind:'series',status:'held',episodeIds:ids}),
  loadDetail:async({anidbId})=>({state:'details',restricted:false,page:1,complete:true,anidbId,total:2,nextPage:null,title:'Example Title '+anidbId,kind:'series',
    airDate:'2020-01-01',endDate:'2020-02-01',format:'TV Series',
    episodes:ids.map((id,i)=>({id,number:i+1,type:'Episode',title:'Episode '+(i+1)}))}),
  searchReleases:async()=>{reads++;return {state:'candidates',items:[{title:'Example Title 101 [1080p] Complete',indexerId:1,guid:'release',seeders:5,evidence:'unverified'}]}}});
 const run=(requestId,sweepTargets=ids)=>discover({requestId,sweepTargets,searchTargetEpisodeId:1001});
 const first=await run(101);assert.ok(first.items.length);
 for(let i=102;i<=118;i++)await run(i);
 const before=reads;
 ms+=360000;
 const second=await run(101);
 assert.equal(second.refreshFinalist,true);assert.deepEqual(second.items,first.items);assert.equal(reads,before);
 assert.equal((await run(101,[1001])).refreshFinalist,undefined);assert.ok(reads>before);
 ms+=1300000;assert.equal((await run(101,[1001])).refreshFinalist,undefined);
 discover.invalidateTitle(101);assert.equal((await run(101,[1001])).refreshFinalist,undefined);
});

test('79 airing hits retain episode seven and exhaust all hits without extra searches',async()=>{
const episodes=Array.from({length:9},(_,i)=>({id:101+i,title:'Episode '+(i+1),number:i+1,type:'Episode',airDate:'2026-01-01'}));
const titles=episodes.flatMap(({number:n})=>Array.from({length:n>=8?8:9},(_,i)=>({guid:String(n*100+i),indexerId:1,evidence:'unverified',seeders:n===8?50:n===1?40:10,title:'[Team'+i+'] Example - 0'+n+' [1080p]'})));
const buckets=[titles.slice(0,24),titles.slice(24,48),titles.slice(48,71),titles.slice(71)];
let calls=0;
const base={readRequest:()=>({id:37,anidbId:1234,status:'held',monitorFuture:true,watchClosed:false,kind:'series',episodeIds:episodes.map(e=>e.id)}),pause:async()=>{},releaseQueries:async()=>['Example English'],now:()=>Date.UTC(2026,10,1),
loadDetail:async()=>({state:'details',title:'Example',anidbId:1234,kind:'series',format:'TV Series',restricted:false,page:1,total:9,episodes,complete:true,nextPage:null,airDate:'2026-01-01',endDate:'2027-01-01'}),
searchReleases:async()=>({state:'candidates',items:buckets[calls++%4]})};
const discover=createRequestCandidateDiscovery(base);

const seen=new Set();
for(let candidateRound=0;candidateRound<2;candidateRound++){
 const x=await discover({requestId:37,searchTargetEpisodeId:108,searchTargetEpisodeIds:episodes.slice(0,8).map(e=>e.id),candidateRound});
 if(!candidateRound)for(let n=1;n<=8;n++)assert.ok(x.items.some(item=>item.title.includes(' - 0'+n+' ')));
 assert.ok(x.items.length<=50);
 for(const item of x.items)seen.add(item.guid);
}
assert.equal(seen.size,79);assert.equal(calls,16);
});
async function simulate(make,slots,warm=false){
 const data=[[33322,2,4],[91895,6,22],[105814,4,12],[123154,15,64],[123160,14,52],[203606,2,4],[227182,4,12],[244517,2,4],[297103,16,70],[297120,12,54],[362621,16,72],[362630,15,69],[382125,12,44],[401445,15,61],[409657,9,37],[445802,15,68],[475304,9,39]];
 let ms=0,next=0,timer,listing=0,evaluation=0,queries=0,repeats=0;
 const jobs=[],due=new Map(),turns=new Map(),waits=[],retry=[],cache=new Map();
 const list=()=>[...due].map(([requestId,nextDueMs])=>({requestId,nextDueMs})).sort((a,b)=>a.nextDueMs-b.nextDueMs);
 const pipeline={initialize:async()=>({state:'reconciled'}),close:async()=>{},listMetadataRetries:list,
 tickCompletions:async()=>({state:'idle'}),tickStarts:async()=>({state:'idle'}),
 tickRequests:({priorityRequestId:id}={})=>{
   id??=list().find(t=>t.nextDueMs<=ms)?.requestId;
   if(!id)return {state:'idle'};
   const [arrival,n,span]=data[id-380];
   const turn=turns.get(id)??0,pack=[381,383,384,388,390].includes(id);
   if(!turn)waits.push(ms-arrival);
   else if(!pack)retry.push(ms-due.get(id));
   due.delete(id);turns.set(id,turn+1);
   const reused=turn && cache.get(id)>ms;
   const cost=reused||(!turn&&warm)?0:span+4;
   if(cost){queries+=n;if(turn)repeats+=n}
   const finishSearch=cost?Math.max(listing,ms)+cost*1000:ms;
   if(cost)listing=finishSearch;
   if(!reused)cache.set(id,ms+(slots===2?1200000:300000));
   evaluation=Math.max(evaluation,finishSearch)+8000;
   return new Promise(resolve=>{jobs.push({at:evaluation,run(){
     const item={requestId:id};
     if(pack && turn<4)item.nextDueMs=item.continuationDueMs=ms;
     if(!turn&&[386,387,389].includes(id))item.nextDueMs=ms+60000;
     if(item.nextDueMs)due.set(id,item.nextDueMs);
     resolve({state:'page',results:[item]});
   }})});
 }};
 const scheduler=make({pipeline,requestSlots:slots,now:()=>ms,setTimer:(fn,delay)=>timer={fn,at:ms+delay},clearTimer:()=>{timer=null}});
 await scheduler.start();
 for(let i=0;i<4000 && (next<17||jobs.length||due.size||waits.length<17);i++){
   ms=Math.min(data[next]?.[0]??Infinity,timer?.at??Infinity,jobs[0]?.at??Infinity);
   if(ms===data[next]?.[0])scheduler.wakeRequest(380+next++);
   else if(ms===jobs[0]?.at)jobs.shift().run();
   else await timer.fn();
   await new Promise(resolve=>setImmediate(resolve));
 }
 await scheduler.stop();
 return {slots,warm,first:waits.length,tail:Math.max(...waits),overdue:Math.max(...retry),total:ms,queries,repeats};
}
test('paced cold and warm title bursts improve both tails over the serial baseline',async()=>{
 for(const warm of [true,false]){
  const result=await simulate(createPipelineScheduler,2,warm);
  assert.equal(result.first,17);
  assert.ok(result.tail<(warm?44735:667591),JSON.stringify(result));
  assert.ok(result.overdue<(warm?124000:794000));
  assert.ok(result.total<(warm?567895:2244895));
  assert.equal(result.repeats,0);
 }
});
