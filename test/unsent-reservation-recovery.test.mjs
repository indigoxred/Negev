import assert from 'node:assert/strict';import test from 'node:test';import {DatabaseSync} from 'node:sqlite';
import {stoppedPack} from './helpers/stopped-pack.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {openAcquisitionPipeline} from '../src/acquisition/acquisition-pipeline.mjs';
import {openHandoffLedger} from './helpers/historical-handoff-ledger.mjs';
import {openPureMoveLedger} from './helpers/historical-pure-move-ledger.mjs';
for(const mode of ['reserved-watch','reserved-manual','dispatch_unknown'])test('restart recovery admits only provably unsent work: '+mode,async t=>{
  let fixtureCleanup;const x=await stoppedPack({after:fn=>fixtureCleanup=fn},{priorityFailure:'none',reserve:false}),handoffs=openHandoffLedger(x.dbPath),moves=openPureMoveLedger(x.dbPath);
  const db=new DatabaseSync(x.dbPath);let pipeline,queue=openAcquisitionRequestQueue(x.dbPath);
  t.after(async()=>{await pipeline?.close();queue?.close();db.close();moves.close();handoffs.close();await fixtureCleanup();});
  if(mode==='reserved-watch')db.prepare('UPDATE requests SET monitor_future=1 WHERE id=?').run(x.requestId);
  if(mode==='reserved-manual'){
    const control=x.requests.getReleaseControl(x.requestId,x.state.clock);
    assert.equal(x.requests.updateReleaseControl(x.requestId,control.revision,{mode:'manual',phase:'chosen',selection:{candidate:x.candidate,preview:{state:'preflight',requestId:x.requestId,anidbId:42,torrentHash:x.hash,episodeIds:x.ids,files:x.files.map((f,i)=>({name:f.name,size:f.size,episodeIds:[x.ids[i]]}))}}},x.state.clock).state,'updated');
  }
  const reservation=x.ledger.reserve({requestId:x.requestId,candidate:x.candidate,episodeIds:x.selectedFiles.flatMap(f=>f.episodeIds),preparedHash:x.hash,plannedFiles:x.selectedFiles,availableEpisodeIds:[1001],nowMs:x.state.clock});
  assert.equal(reservation.state,'reserved',JSON.stringify(reservation));x.useAttempt(reservation.attemptId);
  x.ledger.bindPreparedTorrent({attemptId:x.attemptId,candidate:x.candidate,hash:x.hash,nowMs:x.state.clock});
  x.ledger.recordFilePlan({attemptId:x.attemptId,hash:x.hash,plannedFiles:x.selectedFiles,nowMs:x.state.clock});
  queue.claimNext({nowMs:x.state.clock});queue.close();queue=null;
  if(mode==='dispatch_unknown')x.ledger.beginDispatch({attemptId:x.attemptId,nowMs:x.state.clock});
  x.reopen();let calls=0;const scopes=[];
  const make=()=>openAcquisitionPipeline({dbPath:x.dbPath,acquisitions:x.ledger,qbBaseUrl:'http://qbit.invalid/',
    sessionGate:{get:async()=>({state:'authenticated',sessionId:'syntheticSID'}),invalidate:()=>{}},now:()=>x.state.clock,
    processRequest:async()=>{calls++;scopes.push(x.requests.getRequest(x.requestId).episodeIds);
      return x.state.added?{state:'held',reason:'no_safe_release'}:x.submit();},
    processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{}});
  pipeline=make();await pipeline.initialize();
  for(let i=0;i<4;i++){x.state.clock+=300000;await pipeline.tickRequests();}
  if(mode==='dispatch_unknown'){
    assert.equal(calls,0);assert.equal(x.state.adds,0);
    assert.equal(db.prepare('SELECT next_due_ms FROM acquisition_request_checks').get().next_due_ms,null);
  }else{
    assert.ok(calls>0,'the reserved request is no longer stranded');
    assert.equal(x.state.adds,1);assert.equal(x.ledger.getAttempt(x.attemptId).torrentHash,x.hash);
    assert.deepEqual(x.ledger.getFilePlan(x.attemptId),x.selectedFiles);
    if(mode==='reserved-watch'){
      const before=calls;
      const result=x.requests.advanceAiring({requestId:x.requestId,detail:{state:'details',complete:true,total:3,anidbId:42,title:'Example',kind:'series',restricted:false,episodes:[1,2,3].map(n=>({id:1000+n,number:n,type:'Episode',airDate:'2026-11-0'+n}))},releaseState:'airing',today:'2026-11-30'});
      assert.deepEqual(result.addedEpisodeIds,[1003]);
      await pipeline.close();pipeline=make();await pipeline.initialize();x.state.clock+=300000;
      for(let i=0;i<3;i++){await pipeline.tickRequests();x.state.clock+=300000;}
      assert.ok(calls>before);assert.ok(scopes.some(ids=>ids.includes(1003)));assert.equal(x.state.adds,1);
    }
  }
});
