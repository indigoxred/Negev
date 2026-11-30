import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openHandoffLedger} from '../src/acquisition/handoff-ledger.mjs';
import {openAcquisitionPipeline} from '../src/acquisition/acquisition-pipeline.mjs';
import {evaluateHandoffEvidence} from '../src/acquisition/handoff-evidence.mjs';
import {openPureMoveLedger} from '../src/acquisition/pure-move-ledger.mjs';
const sessionGate={get:async()=>({state:'authenticated',sessionId:'synthetic'}),invalidate:()=>({state:'invalidated'})};
async function setup(t,stage,pureMode=false){
  const root=await mkdtemp(path.join(tmpdir(),'negev-media-save-')),dbPath=path.join(root,'state.sqlite');
  const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath),handoffs=openHandoffLedger(dbPath),db=new DatabaseSync(dbPath);
  const moves=openPureMoveLedger(dbPath);
  const requestId=requests.submit({requesterId:1,requestKey:'save-recovery',nowMs:1,intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001,1002],monitorFuture:false}}).requestId;
  let clock=1000,calls=0;
  const add=(i)=>{
    const candidate={indexerId:7,guid:'release-'+i},hash=String(i).repeat(40),episodeIds=[1000+i];
    const attemptId=acquisitions.reserve({requestId,candidate,episodeIds,nowMs:10}).attemptId;
    acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:11});
    acquisitions.recordFilePlan({attemptId,hash,plannedFiles:[{name:i+'.mkv',size:10,episodeIds}],nowMs:12});
    acquisitions.beginDispatch({attemptId,nowMs:13});acquisitions.recordTorrent({attemptId,hash,nowMs:14});
    if(stage!=='start')acquisitions.beginStart({attemptId,hash,manifestDigest:'b'.repeat(64),nowMs:15});
    if(stage==='publish'&&pureMode){
      assert.equal(moves.recordIntent({attemptId,torrentHash:hash,stagingRoot:path.join(root,hash),
        holdingPath:path.join(root,'negev-'+attemptId+'-'+hash.slice(0,16)),
        files:[{name:i+'.mkv',size:10,episodeIds,dev:'1',ino:String(i),mtimeNs:'1'}],nowMs:16}).state,'recorded');
      assert.equal(moves.markPrepared({attemptId,nowMs:17}).state,'prepared');
    }else if(stage==='publish'){
      const manifest={anidbId:42,torrentHash:hash,files:[{name:i+'.mkv',size:10,ed2k:'A'.repeat(32),anidbFileId:50+i,episodeIds}],subtitles:[]};
      assert.equal(handoffs.recordPrepared({attemptId,prepared:{...manifest,state:'handoff_prepared',publishReady:false,holdingPath:path.join(root,'holding-'+i),evidenceDigest:evaluateHandoffEvidence(manifest).digest},nowMs:16}).state,'prepared');
    }return attemptId;
  };
  const id=add(1),process=async()=>{calls++;return{state:'held',reason:{start:'provider_unavailable',completion:'torrent_incomplete',publish:'identity_unavailable'}[stage]};};
  const pipeline=openAcquisitionPipeline({dbPath,acquisitions,qbBaseUrl:'http://qb/',sessionGate,pureMode,now:()=>clock,
    processRequest:async()=>({state:'held',reason:'no_safe_release'}),processStart:process,processCompletion:process,processPublish:process});
  t.after(async()=>{await pipeline.close();db.close();moves.close();handoffs.close();acquisitions.close();requests.close();await rm(root,{recursive:true,force:true});});
  await pipeline.initialize();
  const table=stage==='start'?'start_checks':stage==='completion'?(pureMode?'pure_move_completion_checks':'completion_checks'):(pureMode?'pure_move_publish_checks':'handoff_publish_checks');
  return{db,pipeline,table,id,add,calls:()=>calls,advance:()=>clock+=300000,
    tick:()=>pipeline[{start:'tickStarts',completion:'tickCompletions',publish:'tickPublish'}[stage]]()};
}
for(const pure of [false,true])for(const stage of ['start','completion','publish'])test('live result-save recovery '+stage+' pure='+pure,async t=>{
  const x=await setup(t,stage,pure);
  x.db.exec('CREATE TRIGGER fail_result BEFORE UPDATE ON '+x.table+" WHEN NEW.state IS NOT NULL BEGIN SELECT RAISE(ABORT,'controlled write failure'); END");
  assert.equal((await x.tick()).reason,'queue_unavailable');
  assert.equal(x.db.prepare('SELECT state FROM '+x.table+' WHERE attempt_id=?').get(x.id).state,null);
  for(let i=0;i<3;i++){x.advance();await x.tick();}
  assert.equal(x.calls(),1,'failed reconciliation never authorizes new work');
  x.db.exec('DROP TRIGGER fail_result');
  for(let i=0;i<5;i++){x.advance();await x.tick();}
  assert.notEqual(x.db.prepare('SELECT state FROM '+x.table+' WHERE attempt_id=?').get(x.id).state,null,'repairs without initialize or restart');
  assert.ok(x.calls()>1,'proven pre-intent/private work can resume through the original processor');
});

test('later pure completion save failure remains visible after an earlier successful result',async t=>{
  const x=await setup(t,'completion',true),second=x.add(2);
  x.db.exec('CREATE TRIGGER fail_result BEFORE UPDATE ON '+x.table+' WHEN NEW.attempt_id='+second+" AND NEW.state IS NOT NULL BEGIN SELECT RAISE(ABORT,'controlled later failure'); END");
  const result=await x.tick();
  assert.equal(result.reason,'queue_unavailable',JSON.stringify(result));assert.equal(result.processedCount,1);
  x.db.exec('DROP TRIGGER fail_result');for(let i=0;i<5;i++){x.advance();await x.tick();}
  assert.notEqual(x.db.prepare('SELECT state FROM '+x.table+' WHERE attempt_id=?').get(second).state,null);
});
