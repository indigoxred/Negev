import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
import {pollAiringWatches} from '../src/requests/airing-watch-poll.mjs';

const watch={requestId:12,requesterId:42,anidbId:101};
const valid={state:'details',anidbId:101,title:'private',kind:'series',page:1,episodes:[
  {id:1,number:1,type:'Episode',title:'private',airDate:'2026-01-01'}],
  complete:true,nextPage:null,total:1,airDate:'2026-01-01',episodeCount:2,restricted:false};
const setup={today:'2026-01-02',intervalMs:0,ledger:{
  listActiveAirings:()=>[watch],advanceAiring:()=>({state:'advanced',watchClosed:false})}};
const cases=[
 ['first_busy',()=>({state:'busy'})],
 ['later_busy',({page})=>page===1?{...valid,total:2,complete:false,nextPage:2}:{state:'busy'}],
 ['detail_pending',()=>({state:'detail_pending',anidbId:101})],
 ['unavailable',()=>{throw Error('private')}],
 ['invalid_detail_evidence',()=>({...valid,total:2})],
 ['restricted_or_unverified',()=>({...valid,restricted:null})],
 ['catalogue_regression',()=>valid],
];
test('retain only the latest routine watch hold after reopening without affecting its next turn',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'negev-poll-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const path=join(dir,'state.sqlite');
 for(const [reason,loadPage] of cases){
  const cache=openCandidateCheckCache(path);
  const ledger={...setup.ledger,advanceAiring:()=>({state:'held',reason:'catalogue_regression'})};
  const input={...setup,ledger,loadPage};
  try{
   const result=await pollAiringWatches({...input,recordDecision:cache.recordDecision});
   assert.deepEqual(result,await pollAiringWatches(input));
   assert.equal(!!result.allReadsDenied,reason==='first_busy');
  }finally{cache.close()}
  const db=new DatabaseSync(path,{readOnly:true});
  try{
   assert.deepEqual(db.prepare("SELECT request_id,candidate_key,outcome,details_json FROM acquisition_candidate_decisions WHERE stage='watch'").all()
     .map(Object.values),[[12,null,reason,'[]']]);
  }finally{db.close()}
 }
});

test('successful polls and RSS use no routine failure receipt, recording failures cannot change denial',async()=>{
 const events=[];
 const recordDecision=e=>events.push(e);
 await pollAiringWatches({...setup,loadPage:()=>valid,recordDecision});
 await pollAiringWatches({...setup,requestId:12,loadPage:()=>({state:'busy'}),recordDecision});
 assert.deepEqual(events,[]);
 const loadPage=()=>({state:'busy'});
 const actual=await pollAiringWatches({...setup,loadPage,recordDecision:()=>{throw Error('private')}});
 assert.deepEqual(actual,await pollAiringWatches({...setup,loadPage}));
});


test('a shared denial stays attributable when a different watch succeeds',async()=>{
 const events=[],reads=[];
 const ledger={...setup.ledger,listActiveAirings:()=>[watch,{...watch,requestId:13},{...watch,requestId:14,anidbId:102}]};
 const result=await pollAiringWatches({...setup,ledger,recordDecision:e=>events.push(e),
   loadPage:async({anidbId})=>{
     reads.push(anidbId);
     return anidbId===101?{state:'busy'}:{...valid,anidbId};
   }});
 assert.deepEqual(reads,[101,102]);
 assert.deepEqual(events.map(r=>[r.requestId,r.outcome]),[[12,'first_busy'],[13,'first_busy']]);
 assert.equal(result.allReadsDenied,undefined);
 assert.equal(result.results[2].state,'advanced');
});
