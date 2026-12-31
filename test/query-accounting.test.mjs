import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
import {paceListingSearch} from '../src/acquisition/discovery-budget.mjs';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';

const detail={state:'details',anidbId:1234,page:1,total:1,title:'Example Series',kind:'series',restricted:false,
  complete:true,nextPage:null,episodes:[{id:1001,number:1,type:'Episode',title:'First'}]};
for(const [mode,kind] of [['http',1],['timeout',2],['throw',3],['transport',5],['cooldown',1],['busy',4]]){
 test('retain upstream and joined query outcomes separately after reopen: '+mode,async t=>{
  const dir=await mkdtemp(join(tmpdir(),'negev-query-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');
  const ledger=openCandidateCheckCache(path);
  const calls=[];
  const now=()=>1000,pause=async()=>{};
  const gate=Promise.withResolvers();
  const paced=paceListingSearch(async input=>{
    if(input.occupy){await gate.promise;return {state:'candidates',items:[]}}
    calls.push(input.query);
    if(mode==='throw')throw Error('private');
    if(mode==='cooldown')return {state:'unavailable',status:429,retryAfterMs:3600000};
    if(mode==='timeout')return {state:'unavailable',timeout:true};
    if(mode==='transport')return {state:'unavailable',transportFailure:true};
    return {state:'unavailable',status:503};
  },now,pause);
  const pending=mode==='busy'?Array.from({length:4},()=>paced({occupy:true})):[];
  const discover=createRequestCandidateDiscovery({
    readRequest:id=>({id,requesterId:id,anidbId:1234,kind:'series',episodeIds:[1001],status:'held'}),
    loadDetail:async()=>detail,pause,now,recordDecision:ledger.recordDecision,
    searchReleases:input=>paced({...input,indexerIds:[1]})
  });
  try{
    const results=await Promise.all([12,13].map(requestId=>discover({requestId,searchTargetEpisodeId:1001})));
    for(const row of results){
      assert.equal(row.reason,'release_search_unavailable');
      if(mode==='cooldown')assert.equal(row.retryAtMs,3601000);
    }
  }finally{gate.resolve();await Promise.all(pending);ledger.close()}
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const rows=db.prepare("SELECT request_id,details_json FROM acquisition_candidate_decisions WHERE stage='query' AND outcome='provider_unavailable'").all();
    assert.equal(rows.length,4);
    assert.equal(new Set(rows.map(r=>r.request_id)).size,2);
    const values=rows.map(r=>JSON.parse(r.details_json));
    assert.ok(values.every(d=>d.every(Number.isSafeInteger)&&d.length<=6&&d[2]===0));
    assert.ok(values.every(d=>d[4]===kind || mode==='cooldown'&&d[4]===4));
    assert.equal(values.filter(d=>d[4]!==4&&!d[5]).length,calls.length);
    assert.equal(values.filter(d=>d[5]===1).length,mode==='cooldown'?1:2);
  }finally{db.close()}
 });
}

