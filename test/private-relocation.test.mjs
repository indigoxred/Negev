import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {encode} from './helpers/stopped-pack.mjs';
import {pieceVerifier} from '../src/acquisition/private-relocation.mjs';

test('original torrent pieces cover every byte across arbitrary hash read boundaries',()=>{
 const data=Buffer.from('abcdefghijk');
 const digests=[0,4,8].map(i=>createHash('sha1').update(data.subarray(i,i+4)).digest());
 const info={name:'film.mkv',length:data.length,'piece length':4,pieces:Buffer.concat(digests)};
 const hash=createHash('sha1').update(encode(info)).digest('hex');
 const open=(h=hash)=>pieceVerifier(encode({info}),h,{name:'film.mkv',size:data.length});
 const v=open();
 v.accept(data.subarray(0,1));v.accept(data.subarray(1,10));v.accept(data.subarray(10));
 assert.equal(v.complete(),3);
 assert.throws(()=>open('b'.repeat(40)));
 assert.throws(()=>open().accept(Buffer.from('abcdXfghijk')));
 const short=open();short.accept(data.subarray(0,8));assert.throws(()=>short.complete());
});

import path from 'node:path';
import {mkdir,realpath,writeFile,rename,utimes} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {stoppedPack} from './helpers/stopped-pack.mjs';
import {openPureMoveLedger} from '../src/acquisition/pure-move-ledger.mjs';
import {preparePureMove} from '../src/acquisition/pure-move-handoff.mjs';
import {publishPureMove} from '../src/acquisition/publish-pure-move.mjs';
import {openHandoffPublishQueue} from '../src/acquisition/handoff-publish-queue.mjs';
import {beginRelocation} from '../src/acquisition/private-relocation.mjs';

for(const mode of ['success','wrong bytes','wrong target','race','active','present','competing approval']){
 test('claimed private relocation with '+mode,async t=>{
  const x=await stoppedPack(t,{count:1,selected:[1],priorityFailure:'none',exactSingle:true});
  assert.equal((await x.submit()).state,'stopped_observed');
  assert.equal((await x.start()).state,'start_unknown');
  Object.assign(x.torrent,{state:mode==='active'?'uploading':'stoppedUP',progress:1});
  const db=new DatabaseSync(x.dbPath);
  let ledger=openPureMoveLedger(x.dbPath);
  const queue=openHandoffPublishQueue(x.dbPath,{pureMode:true});
  try{
  db.exec(`CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,session_version INTEGER,adult_allowed INTEGER,disabled INTEGER);
    INSERT INTO users VALUES(1,1,1,0)`);
  const root=await realpath(x.root),stagingRoot=path.join(root,'.staging',x.hash),
    holdingRoot=path.join(root,'Holding'),importRoot=path.join(root,'Import');
  for(const dir of [stagingRoot,holdingRoot,importRoot])await mkdir(dir,{recursive:true});
  const [file]=x.selectedFiles,attemptId=x.attemptId,nowMs=x.state.clock+100;
  const original=path.join(stagingRoot,file.name);
  await writeFile(original,Buffer.alloc(file.size));await utimes(original,1700000000,1700000000);
  const result=await preparePureMove({attemptId,torrentHash:x.hash,stagingRoot,holdingRoot,importRoot,
    files:[file],recordIntent:input=>ledger.recordIntent({...input,nowMs})});
  assert.equal(result.state,'prepared');ledger.markPrepared({attemptId,nowMs});
  const before=ledger.getIntent(attemptId);
  const moved=path.join(before.manifest.holdingPath,file.name);
  await rename(moved,path.join(root,'prior'));
  await writeFile(moved,Buffer.alloc(file.size,mode==='wrong bytes'?1:0));await utimes(moved,1700000000,1700000000);
  const claim=queue.claimNext({nowMs});
  assert.equal(claim.state,'claimed');
  queue.recordResult({...claim,state:'held',reason:'manifest_changed',checkedMs:nowMs});
  if(mode==='success'){
    assert.equal(ledger.scheduleLegacyRelocations(nowMs+1),1);
    ledger.close();ledger=openPureMoveLedger(x.dbPath);
    assert.equal(ledger.scheduleLegacyRelocations(nowMs+2),0);
  }else assert.equal(queue.retryReview({attemptId,actorId:1,nowMs:nowMs+1}).state,'retry_scheduled');
  assert.equal(queue.claimNext({nowMs:nowMs+2}).state,'claimed');
  assert.ok(ledger.relocationSnapshot(attemptId));
  ledger.prepareRelocation=async manifest=>{
    const probe=await beginRelocation({manifest,ledger,providers:{qbBaseUrl:'http://test.invalid/',qbitStagingRoot:x.saveRoot,
      sessionGate:{get:async()=>({state:'authenticated',sessionId:'fakeSID'})}},fetchImpl:x.fetchImpl});
    probe.confirm=async()=>{
      if(mode==='race')db.exec('UPDATE pure_move_publish_checks SET version=version+1');
      if(mode==='competing approval')db.exec("INSERT INTO private_recovery_approvals VALUES(1,1,1,1,NULL,1001)");
      await probe.stopped();
      return mode!=='present';
    };
    return probe;
  };
  if(mode==='success'){
    const candidate=ledger.prepareRelocation;
    for(const turn of [0,1]){
      ledger.prepareRelocation=async manifest=>{
        const probe=await candidate(manifest);
        probe.precheck=async()=> 'replacement_scope_check_pending';
        return probe;
      };
      const checkedMs=nowMs+3+turn*60001;
      const pending=await publishPureMove({ledger,attemptId,holdingRoot,importRoot,nowMs:checkedMs,
        verifyMainIdentity:true,readPacer:{afterBytes(){throw Error('unexpected hash')}},readExtraIdentity:()=>assert.fail('unexpected lookup')});
      assert.equal(pending.detailReason,'replacement_scope_check_pending');
      assert.equal(queue.recordResult({...pending,attemptId,version:2+turn,checkedMs}).state,'recorded');
      assert.equal(queue.claimNext({nowMs:checkedMs+59999}).state,'idle');
      assert.equal(queue.claimNext({nowMs:checkedMs+60000}).state,'claimed');
      assert.ok(ledger.relocationSnapshot(attemptId));
    }
    ledger.prepareRelocation=candidate;
  }
  const outcome=await publishPureMove({ledger,attemptId,holdingRoot,importRoot,nowMs:nowMs+3,
    verifyMainIdentity:true,readExtraIdentity:()=>({state:'accepted',isCorrupted:false,
      coverage:[{episodeId:mode==='wrong target'?555:1001,start:0,end:100}]})});
  ledger.close();ledger=openPureMoveLedger(x.dbPath);
  const journal=db.prepare('SELECT * FROM pure_move_reconciliations').all();
  if(mode!=='success'){
    assert.equal(outcome.state,'held');assert.equal(journal.length,0);
    assert.deepEqual(ledger.getIntent(attemptId),before);return;
  }
  assert.equal(outcome.state,'published_observed',JSON.stringify(outcome));
  assert.equal(journal.length,1);
  assert.equal(journal[0].original_digest,before.manifestDigest);
  assert.deepEqual(JSON.parse(journal[0].original_json),before.manifest);
  assert.equal(journal[0].current_digest,ledger.getIntent(attemptId).manifestDigest);
  assert.equal(journal[0].verified_pieces,1);
  assert.equal((await publishPureMove({ledger,attemptId,holdingRoot,importRoot,nowMs:nowMs+5})).state,'published_observed');
  }finally{queue.close();ledger.close();db.close()}
 });
}
