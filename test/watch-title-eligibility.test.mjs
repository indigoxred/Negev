import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { pollAiringWatches } from '../src/requests/airing-watch-poll.mjs';

for (const restricted of [true,false]) test(`watch ownership reflects current title permission (restricted=${restricted})`,async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-watch-title-'));
  const ledger=openRequestLedger(path.join(root,'requests.sqlite'));
  const db=new DatabaseSync(path.join(root,'requests.sqlite'));
  t.after(async()=>{db.close();ledger.close();await rm(root,{recursive:true,force:true});});
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY,disabled INTEGER NOT NULL,adult_allowed INTEGER NOT NULL);INSERT INTO users VALUES(7,0,1),(8,0,1)');
  const intent={state:'ready',anidbId:42,kind:'series',episodeIds:[1001],monitorFuture:true};
  const saved=ledger.submit({requesterId:7,requestKey:'original',intent,nowMs:1000});
  db.exec('UPDATE users SET adult_allowed=0 WHERE id=7');
  const detail={state:'details',anidbId:42,title:'Example',kind:'series',restricted,
    complete:true,total:2,page:1,nextPage:null,airDate:'2026-11-01',endDate:null,episodeCount:12,
    episodes:[{id:1001,number:1,type:'Episode',title:'First',airDate:'2026-11-01'},
      {id:1002,number:2,type:'Episode',title:'Second',airDate:'2026-11-08'}]};
  const poll=()=>pollAiringWatches({ledger,loadDetail:async()=>detail,today:'2026-11-29',nowMs:2000,intervalMs:0,
    adultAllowed:({requesterId})=>db.prepare('SELECT adult_allowed FROM users WHERE id=?').get(requesterId)?.adult_allowed===1});
  const result=await poll();
  assert.equal(result.results[0].reason??result.results[0].state,restricted?'adult_access_disabled':'advanced');
  assert.deepEqual(ledger.getRequest(saved.requestId).episodeIds,restricted?[1001]:[1001,1002]);
  assert.equal(ledger.findOtherPausedWatch({requesterId:8,anidbId:42,restricted}),restricted,
    'enabled is insufficient when this title is no longer permitted');
  assert.equal(ledger.submit({requesterId:8,requestKey:'transaction-check',
    intent:{...intent,restricted},nowMs:2000}).reason,
    restricted?'watch_paused_elsewhere':'already_monitored_elsewhere',
    'the same ownership decision is enforced under the submission transaction');
  const submit=createHeldRequestSubmitter({ledger,confirmKnownTitle:async()=>true,loadDetail:async()=>detail,
    authorizeRequester:()=>({active:true,adultAllowed:true}),now:()=>2000,today:()=> '2026-11-29'});
  assert.equal((await submit({requesterId:8,anidbId:42,scope:'installment',requestKey:'member'})).reason,
    restricted?'watch_paused_elsewhere':'already_monitored_elsewhere');
  assert.equal(ledger.countRequests(),1,'do not transfer or duplicate the original watch');
  db.exec('UPDATE users SET adult_allowed=1 WHERE id=7');
  assert.equal(ledger.findOtherPausedWatch({requesterId:8,anidbId:42,restricted}),false);
  assert.equal((await submit({requesterId:8,anidbId:42,scope:'installment',requestKey:'retry'})).reason,'already_monitored_elsewhere');
  await poll();
  assert.deepEqual(ledger.getRequest(saved.requestId).episodeIds,[1001,1002]);
  assert.equal(ledger.countRequests(),1);
});
