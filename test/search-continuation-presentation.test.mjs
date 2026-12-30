import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'search-display-'));
  const path=join(dir,'test.sqlite');
  const requests=openRequestLedger(path);
  let ledger=openAcquisitionLedger(path);
  const db=new DatabaseSync(path);
  let progress; t.after(async()=>{progress?.close();db.close();ledger.close();requests.close();await rm(dir,{recursive:true,force:true});});
  const episodeIds=[1001,1002],hash='1'.repeat(40);
  const {requestId}=requests.submit({requesterId:1,requestKey:'example-intent',nowMs:100,
    intent:{state:'ready',anidbId:51,title:'Example',kind:'series',episodeIds:[1001,1002,1003],monitorFuture:false}});
  const candidate={indexerId:7,guid:'fiction',title:'Example [Batch]'};
  const {attemptId}=ledger.reserve({requestId,candidate,episodeIds,nowMs:110});
  ledger.bindPreparedTorrent({attemptId,candidate,hash,nowMs:111});
  const delivery={hash,savePath:'/Shoko',downloadPath:''};
  const plannedFiles=episodeIds.map((id,i)=>({name:'S01E0'+(i+1)+'.mkv',size:10000100+i,episodeIds:[id]}));
  ledger.recordFilePlan({attemptId,hash,plannedFiles:[...plannedFiles].reverse(),nowMs:111});
  ledger.beginDispatch({attemptId,delivery,nowMs:112});
  ledger.recordTorrent({attemptId,hash,nowMs:113});
  ledger.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:114});
  return {path,db,requestId,closeWithFixture:p=>{progress=p;},
    finish(){assert.equal(ledger.recordNativeCompletion(attemptId,delivery,150).state,'download_complete');},
    reopen(){ledger.close();ledger=openAcquisitionLedger(path);}};
}

import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {requestPresentation} from '../src/web/public/request-progress-text.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {readRequests} from '../src/web/reconciliation-evidence.mjs';
import {classifyMedia} from '../src/web/media-reconciliation.mjs';

for(const [reason,nextCandidateOffset] of [
 ['candidate_window_exhausted',0],['season_pack_search_pending',3],
 ['season_pack_scan_complete',0],['season_pack_uncertain_complete',0],
 ['no_safe_release',3],['no_safe_release',0],['no_release_candidates',0],
 ['release_search_incomplete',0],['release_search_unavailable',0],
 ['release_preflight_unavailable',0]]) {
 test('episode evidence while '+reason+' offset '+nextCandidateOffset, async t=>{
 const f=await fixture(t);let q=openAcquisitionRequestQueue(f.path);
 const c=q.claimNext({nowMs:130});
 const r=q.recordResult({requestId:f.requestId,pass:c.pass,state:'held',reason,nextCandidateOffset,checkedMs:141,...(nextCandidateOffset?{nextCandidateFingerprint:'1'.repeat(64)}:{}),
 ...(reason==='candidate_window_exhausted'?{remainingWindow:['1'.repeat(64),'2'.repeat(64)]}:{})});
 assert.equal(r.state,'recorded');q.close();f.finish();f.reopen();
 q=openAcquisitionRequestQueue(f.path);
 const row=q.getResult(f.requestId);q.close();
 if(reason==='candidate_window_exhausted')assert.equal(row.nextDueMs-row.checkedMs,60000);
 const p=openRequestProgress(f.path,{native:true,now:()=>160});f.closeWithFixture(p);
 const ids=[1001,1002,1003];const states=p.episodeStates(ids.map(episodeId=>({requestId:f.requestId,episodeId})));
 const e=ids.map(id=>states.get(id)?.state);
 const v=readRequests(f.db,true).requests;
 const a=ids.map(id=>classifyMedia({anidbId:51,episode:{id,type:'Episode',airDate:'2023-01-01'},request:v.get('51:'+id)?.[0],asOf:'2026-12-30'}));
 const cur=p.read(f.requestId,{availableEpisodeIds:[1001,1002]});
 const stage=requestPresentation({...cur,publicAvailability:'verified_recently',publicVerifiedTargets:2},'series');
 assert.deepEqual(e.slice(0,2),['identifying','identifying']);assert.deepEqual(a.slice(0,2),['registration','registration']);
 const done=['no_safe_release','no_release_candidates'].includes(reason)&&!nextCandidateOffset;
 const interrupted=reason.startsWith('release_');
 assert.equal(e[2],done?'waiting_release':interrupted?'saved':'searching');
 assert.equal(a[2],done?'search':interrupted?'gap':'checking');
 if(interrupted)assert.equal(cur.searchStage,reason==='release_preflight_unavailable'?'retry':'interrupted');
 if(!done&&!interrupted)assert.ok([stage.stage,stage.note].includes('Searching releases'));
 });
}

import { continuingSearchSql } from '../src/requests/request-check-scope.mjs';
test('old schemas and malformed or absent next pages do not advertise a search',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE acquisition_request_checks(request_id INTEGER,state TEXT,reason TEXT);"+
    "INSERT INTO acquisition_request_checks VALUES (1,'held','no_safe_release')");
  const active=()=>db.prepare('SELECT '+continuingSearchSql(db,'c')+' AS active FROM acquisition_request_checks c').get().active;
  assert.equal(active(),0);
  db.exec("UPDATE acquisition_request_checks SET reason='candidate_window_exhausted'");
  assert.equal(active(),0);
  db.exec('CREATE TABLE acquisition_candidate_windows(request_id INTEGER PRIMARY KEY,remaining TEXT)');
  for(const value of ['bad','[]','[1]','[1,2]','{}']){
    db.prepare('INSERT OR REPLACE INTO acquisition_candidate_windows VALUES (1,?)').run(value);
    assert.equal(active(),0,value);
  }
});
