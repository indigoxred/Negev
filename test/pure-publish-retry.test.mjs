import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { openHandoffPublishQueue } from '../src/acquisition/handoff-publish-queue.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';

test('a moving pure file retries a reversible move after its staging permission is corrected', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-pure-moving-retry-'));
  const dbPath = path.join(root, 'state.sqlite');
  const hash = 'b'.repeat(40);
  const connections = [];
  let queue;
  try {
    const requests = openRequestLedger(dbPath); connections.push(requests);
    const request = requests.submit({ requesterId: 1, requestKey: 'moving-retry',
      nowMs: 100, intent: { state: 'ready', anidbId: 42, kind: 'movie',
        monitorFuture: false, episodeIds: [1001] } });
    const acquisitions = openAcquisitionLedger(dbPath); connections.push(acquisitions);
    const candidate = { indexerId: 7, guid: 'moving-retry' };
    const attemptId = acquisitions.reserve({ requestId: request.requestId,
      candidate, episodeIds: [1001], nowMs: 200 }).attemptId;
    acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
    acquisitions.beginDispatch({ attemptId, nowMs: 202 });
    acquisitions.recordTorrent({ attemptId, hash, nowMs: 203 });
    acquisitions.beginStart({ attemptId, hash,
      manifestDigest: 'c'.repeat(64), nowMs: 204 });
    const moves = openPureMoveLedger(dbPath); connections.push(moves);
    assert.equal(moves.recordIntent({ attemptId, torrentHash: hash,
      stagingRoot: path.join(root, 'staging', hash),
      holdingPath: path.join(root, 'holding', `negev-${attemptId}-${hash.slice(0, 16)}`),
      files: [{ name: 'Movie.mkv', size: 3, episodeIds: [1001],
        dev: '1', ino: '2', mtimeNs: '3' }], nowMs: 205 }).state, 'recorded');
    queue = openHandoffPublishQueue(dbPath, { pureMode: true });
    const first = queue.claimNext({ nowMs: 1_000 });
    assert.equal(first.attemptId, attemptId);
    const cutover = openAcquisitionRequestQueue(dbPath);
    try {
      assert.deepEqual(cutover.suspendForCutover({ requestId: request.requestId,
        reason: 'cutover_review', nowMs: 1_000 }), { state: 'held', reason: 'request_inflight' });
    } finally { cutover.close(); }
    assert.equal(queue.recordResult({ attemptId, version: first.version,
      state: 'held', reason: 'move_outcome_unknown', checkedMs: 1_001 }).state,
    'recorded');
    assert.equal(queue.getResult(attemptId).nextDueMs, 61_001);
    const cutoverAfter = openAcquisitionRequestQueue(dbPath);
    try {
      assert.deepEqual(cutoverAfter.suspendForCutover({ requestId: request.requestId,
        reason: 'cutover_review', nowMs: 1_002 }), { state: 'suspended' });
      cutoverAfter.resumeSuspended({ requestId: request.requestId });
    } finally { cutoverAfter.close(); }
    queue.close();
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE pure_move_publish_checks SET next_due_ms=NULL WHERE attempt_id=?')
      .run(attemptId);
    db.close();
    queue = openHandoffPublishQueue(dbPath, { pureMode: true });
    assert.equal(queue.getResult(attemptId).nextDueMs, 61_001,
      'a saved old hold is migrated to the same bounded retry');
    assert.equal(queue.claimNext({ nowMs: 61_000 }).state, 'idle');
    assert.equal(queue.claimNext({ nowMs: 61_001 }).attemptId, attemptId);
  } finally {
    queue?.close();
    for (const connection of connections.reverse()) connection.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an uncertain consumed pure move retries Shoko briefly, then advances the queue', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-pure-retry-'));
  const dbPath = path.join(root, 'state.sqlite');
  const hash = 'a'.repeat(40);
  const connections = [];
  try {
    const requests = openRequestLedger(dbPath); connections.push(requests);
    const request = requests.submit({ requesterId: 1, requestKey: 'pure-retry',
      nowMs: 100, intent: { state: 'ready', anidbId: 42, kind: 'movie',
        monitorFuture: false, episodeIds: [1001] } });
    const acquisitions = openAcquisitionLedger(dbPath); connections.push(acquisitions);
    const candidate = { indexerId: 7, guid: 'pure-retry' };
    const attemptId = acquisitions.reserve({ requestId: request.requestId,
      candidate, episodeIds: [1001], nowMs: 200 }).attemptId;
    acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
    acquisitions.beginDispatch({ attemptId, nowMs: 202 });
    acquisitions.recordTorrent({ attemptId, hash, nowMs: 203 });
    acquisitions.beginStart({ attemptId, hash,
      manifestDigest: 'c'.repeat(64), nowMs: 204 });
    const moves = openPureMoveLedger(dbPath); connections.push(moves);
    assert.equal(moves.recordIntent({ attemptId, torrentHash: hash,
      stagingRoot: path.join(root, 'staging', hash),
      holdingPath: path.join(root, 'holding', `negev-${attemptId}-${hash.slice(0, 16)}`),
      files: [{ name: 'Movie.mkv', size: 3, episodeIds: [1001],
        dev: '1', ino: '2', mtimeNs: '3' }], nowMs: 205 }).state, 'recorded');
    moves.markPrepared({ attemptId, nowMs: 206 });
    moves.beginPublish({ attemptId, nowMs: 207 });
    const queue = openHandoffPublishQueue(dbPath, { pureMode: true });
    connections.push(queue);
    const first = queue.claimNext({ nowMs: 1_000 });
    assert.equal(first.attemptId, attemptId);
    assert.equal(queue.recordResult({ attemptId, version: first.version,
      state: 'held', reason: 'publish_outcome_unknown', checkedMs: 1_001 }).state,
    'recorded');
    assert.equal(queue.getResult(attemptId).nextDueMs, 301_001);
    assert.equal(queue.claimNext({ nowMs: 301_000 }).state, 'idle');
    const second = queue.claimNext({ nowMs: 301_001 });
    assert.equal(second.attemptId, attemptId);
    const files = [{ name: 'Movie.mkv', fileId: 77, releaseEvidence: 'registered' }];
    assert.equal(moves.recordContentPresent({ attemptId, files,
      nowMs: 301_002 }).state, 'content_present');
    assert.equal(queue.recordResult({ attemptId, version: second.version,
      state: 'held', reason: 'content_present_unattributed',
      checkedMs: 301_003 }).state, 'recorded');
    assert.equal(queue.claimNext({ nowMs: 1_000_000 }).state, 'idle');
    assert.equal(moves.getIntent(attemptId).status, 'publish_unknown');
    assert.deepEqual(moves.getContentObservation(attemptId).files, files);
  } finally {
    for (const connection of connections.reverse()) connection.close();
    await rm(root, { recursive: true, force: true });
  }
});

import { makeBytePacer } from '../src/identity/read-pacer.mjs';
import {openAcquisitionPipeline} from '../src/acquisition/acquisition-pipeline.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {requestPresentation} from '../src/web/public/request-progress-text.mjs';

for (const [hold, local] of [[null, true], ['file_wrong_identity', true], ['handoff_mount_unavailable', false],
  ['attempt_unavailable', false], ['extra_identity_unavailable', false], ['publish_outcome_unknown', false]])
test(`paced publication lends the lane conditionally (${hold ?? 'healthy'}) and resumes after restart`, async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-publish-turn-'));
  const dbPath=path.join(root,'state.sqlite');
  const requests=openRequestLedger(dbPath), acquisitions=openAcquisitionLedger(dbPath);
  const moves=openPureMoveLedger(dbPath);
  let pipeline,progress,clock=1000,bytes=0;
  const events=[];
  const pacer = makeBytePacer({bytesPerSecond: 16 * 1024 ** 2, maxIdleCreditMs: 0,
    now: () => clock, wait: async delay => { clock += delay; }});
  const sizes=[46746485559,1001790038,500000000,700000000,900000000];
  try{
    for(const [i,size] of sizes.entries()){
      const ids=Array.from({length:i?1:13},(_,k)=>1000+20*i+k);
      const {requestId}=requests.submit({requesterId:1,requestKey:'lane-'+i,nowMs:100,
        intent:{state:'ready',anidbId:42+i,kind:'series',monitorFuture:false,episodeIds:ids}});
      const candidate={indexerId:7,guid:'lane-'+i},hash=String(i+1).repeat(40);
      const {attemptId}=acquisitions.reserve({requestId,candidate,episodeIds:ids,nowMs:200});
      acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201});
      acquisitions.beginDispatch({attemptId,nowMs:202});
      acquisitions.recordTorrent({attemptId,hash,nowMs:203});
      acquisitions.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:204});
      const files=ids.map((id,k)=>({name:id+'.mkv',size:Math.floor(size/ids.length)+(k<size%ids.length?1:0),
        episodeIds:[id],dev:'1',ino:String(id),mtimeNs:'3'}));
      assert.equal(moves.recordIntent({attemptId,torrentHash:hash,stagingRoot:path.join(root,'staging',hash),
        holdingPath:path.join(root,'holding','negev-'+attemptId+'-'+hash.slice(0,16)),files,nowMs:205}).state,'recorded');
      moves.markPrepared({attemptId,nowMs:206});
    }
    const stub=()=>{throw Error('unexpected provider')};
    const open=()=>openAcquisitionPipeline({dbPath,acquisitions,pureMode:true,now:()=>clock,
      qbBaseUrl:'http://qb',sessionGate:{get:stub,invalidate:stub},processCompletion:stub,
      processStart:stub,processRequest:stub,processPublish:async({attemptId,betweenFiles})=>{
        events.push([attemptId,clock]);
        if(attemptId===1){
          assert.equal(progress.read(1).publicationStage,'verifying');
          assert.equal(progress.read(2).publicationStage,'queued');
        }
        for(const [i,file] of moves.getIntent(attemptId).manifest.files.entries()){
          if(i)await betweenFiles();
          bytes+=file.size;await pacer.afterBytes(file.size);
        }
        clock=Math.ceil(clock);
        if(attemptId===2 && hold){clock+=10000;return {state:'held',reason:hold};}
        moves.beginPublish({attemptId,nowMs:clock});
        return moves.markPublished({attemptId,nowMs:clock});
      }});
    pipeline=open();await pipeline.initialize();
    progress=openRequestProgress(dbPath,{pureMode:true,now:()=>clock});
    assert.equal(requestPresentation(progress.read(2),'series').stage,'Queued for verification');
    await pipeline.tickPublish();
    assert.deepEqual(events.map(x=>x[0]),local ? [1,2,3,4] : [1,2]);
    if (local) assert.equal(events[2][1]-1000, hold ? 498376 : 488376);
    assert.ok(events[1][1]-1000<215000);
    await pipeline.close();pipeline=open();await pipeline.initialize();
    if (!local) return;
    await pipeline.tickPublish();
    assert.deepEqual(events.map(x=>x[0]),[1,2,3,4,5]);
    assert.equal(bytes,sizes.reduce((a,b)=>a+b));
  }finally{
    progress?.close();await pipeline?.close();moves.close();acquisitions.close();requests.close();
    await rm(root,{recursive:true,force:true});
  }
});
