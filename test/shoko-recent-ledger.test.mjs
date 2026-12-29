import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openShokoRecentLedger } from '../src/availability/shoko-recent-ledger.mjs';

const cursor = (fileId) => ({ fileId,
  importedNs: String(1_800_000_000_000_000_000n + BigInt(fileId)) });

async function withLedger(run, options) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-recent-ledger-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  let ledger;
  try {
    ledger = openShokoRecentLedger(dbPath, options);
    await run({ ledger, dbPath, reopen() {
      ledger.close();
      ledger = openShokoRecentLedger(dbPath, options);
      return ledger;
    } });
  } finally { ledger?.close(); await rm(dir, { recursive: true, force: true }); }
}

test('exact baseline is one-time and a batch survives restart with IDs oldest first', async () => {
  await withLedger(({ ledger, reopen }) => {
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [11],
      newest: cursor(11) }), { state: 'held', reason: 'recent_baseline_required' });
    assert.deepEqual(ledger.bootstrap(cursor(10)), { state: 'baseline_saved' });
    assert.deepEqual(ledger.bootstrap(cursor(9)), { state: 'held',
      reason: 'recent_baseline_exists' });
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [11, 12],
      newest: cursor(12) }), { state: 'recorded', added: 2 });
    ledger = reopen();
    assert.deepEqual(ledger.getCursor(), cursor(12));
    assert.deepEqual(ledger.nextDue(100), { fileId: 11 });
    assert.deepEqual(ledger.recordResult({ fileId: 11, success: true,
      nowMs: 100 }), { state: 'acknowledged' });
    assert.deepEqual(ledger.nextDue(100), { fileId: 12 });
  });
});

test('empty baseline persists and journals the first file before advancing', async () => {
  await withLedger(({ ledger, reopen }) => {
    const empty = { fileId: 1, importedNs: '0' };
    assert.deepEqual(ledger.bootstrap(empty), { state: 'baseline_saved' });
    ledger = reopen();
    assert.deepEqual(ledger.getCursor(), empty);
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [1],
      newest: cursor(1) }), { state: 'recorded', added: 1 });
    assert.deepEqual(ledger.getCursor(), cursor(1));
    assert.deepEqual(ledger.nextDue(0), { fileId: 1 });
  });
});

test('a failed file waits while a later file proceeds, then retries', async () => {
  await withLedger(({ ledger }) => {
    ledger.bootstrap(cursor(10));
    ledger.recordBatch({ state: 'complete', fileIds: [11, 12],
      newest: cursor(12) });
    assert.deepEqual(ledger.recordResult({ fileId: 11, success: false,
      nowMs: 100 }), { state: 'retry_scheduled' });
    assert.deepEqual(ledger.nextDue(100), { fileId: 12 });
    ledger.recordResult({ fileId: 12, success: true, nowMs: 100 });
    assert.deepEqual(ledger.nextDue(300_099), null);
    assert.deepEqual(ledger.nextDue(300_100), { fileId: 11 });
  });
});

test('queue capacity failure and database write failure preserve the old watermark', async () => {
  await withLedger(({ ledger }) => {
    ledger.bootstrap(cursor(10));
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [11, 12],
      newest: cursor(12) }), { state: 'held', reason: 'recent_backlog_full' });
    assert.deepEqual(ledger.getCursor(), cursor(10));
    assert.equal(ledger.nextDue(0), null);
  }, { maxPending: 1 });
  await withLedger(({ ledger, dbPath }) => {
    ledger.bootstrap(cursor(10));
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER abort_recent BEFORE INSERT ON shoko_recent_pending
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    db.close();
    assert.throws(() => ledger.recordBatch({ state: 'complete',
      fileIds: [11], newest: cursor(11) }));
    assert.deepEqual(ledger.getCursor(), cursor(10));
    assert.equal(ledger.nextDue(0), null);
  });
});

test('overlapping event and catch-up IDs deduplicate before advancing', async () => {
  await withLedger(({ ledger }) => {
    ledger.bootstrap(cursor(10));
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [11],
      newest: cursor(11) }), { state: 'recorded', added: 1 });
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [11, 12],
      newest: cursor(12) }), { state: 'recorded', added: 1 });
    assert.deepEqual(ledger.nextDue(0), { fileId: 11 });
    ledger.recordResult({ fileId: 11, success: true, nowMs: 0 });
    assert.deepEqual(ledger.nextDue(0), { fileId: 12 });
  });
});

test('a batch cannot advance past a newest file ID it failed to journal', async () => {
  await withLedger(({ ledger }) => {
    ledger.bootstrap(cursor(10));
    assert.deepEqual(ledger.recordBatch({ state: 'complete', fileIds: [11],
      newest: cursor(12) }), { state: 'held', reason: 'invalid_recent_batch' });
    assert.deepEqual(ledger.getCursor(), cursor(10));
    assert.equal(ledger.nextDue(0), null);
  });
});

test('file-ID catch-up journals null-Imported files independently of import-time cursor', async () => {
  await withLedger(({ ledger, reopen }) => {
    ledger.bootstrap(cursor(20063));
    assert.equal(ledger.getFileIdCursor(), null);
    assert.deepEqual(ledger.recordFileIdBatch({ state: 'complete',
      fileIds: [20076, 20087], newestId: 20087 }),
    { state: 'recorded', added: 2 });
    ledger = reopen();
    assert.equal(ledger.getFileIdCursor(), 20087);
    assert.deepEqual(ledger.getCursor(), cursor(20063));
    assert.deepEqual(ledger.nextDue(0), { fileId: 20076 });
    ledger.recordResult({ fileId: 20076, success: true, nowMs: 0 });
    assert.deepEqual(ledger.nextDue(0), { fileId: 20087 });
    assert.deepEqual(ledger.recordFileIdBatch({ state: 'complete',
      fileIds: [20088], newestId: 20088 }),
    { state: 'recorded', added: 1 });
  });
});

test('file-ID cursor does not advance if pending queue is full', async () => {
  await withLedger(({ ledger }) => {
    assert.deepEqual(ledger.recordFileIdBatch({ state: 'complete',
      fileIds: [20076, 20087], newestId: 20087 }),
    { state: 'held', reason: 'recent_backlog_full' });
    assert.equal(ledger.getFileIdCursor(), null);
    assert.equal(ledger.nextDue(0), null);
  }, { maxPending: 1 });
});

test('file-ID cursor can advance past already inventoried IDs while journaling missing IDs', async () => {
  await withLedger(async ({ ledger }) => {
    const result = ledger.recordFileIdBatch({ state: 'complete',
      fileIds: [11, 12], pendingFileIds: [11], newestId: 12 });
    assert.deepEqual(result, { state: 'recorded', added: 1 });
    assert.equal(ledger.getFileIdCursor(), 12);
    assert.deepEqual(ledger.nextDue(0), { fileId: 11 });
  });
});

test('new import timestamps promote provisional retries after restart in stable order',async()=>{
  await withLedger(async ({ledger,reopen})=>{
    ledger.bootstrap(cursor(1));
    ledger.recordFileIdBatch({state:'complete',sinceId:null,newestId:12,fileIds:Array.from({length:11},(_,i)=>i+2)});
    for(let i=2;i<=12;i++)ledger.recordResult({fileId:i,success:false,nowMs:i*10});
    ledger=reopen();
    const {createShokoRecentWorker}=await import('../src/availability/shoko-recent-worker.mjs');
    let calls=0;
    const reads=[];
    const worker=createShokoRecentWorker({ledger,now:()=>500,
      readPage:async()=>{calls++;return {state:'page',page:1,total:12,items:Array.from({length:12},(_,i)=>cursor(12-i))}},
      refreshFile:async fileId=>{reads.push(fileId);return {state:'recorded_file',recognition:fileId===2?'provisional':'linked',fileId}}});
    assert.equal((await worker.scan()).state,'caught_up');
    for(let n=0;n<11;n++)await worker.drainOne();
    assert.deepEqual(reads,Array.from({length:11},(_,i)=>i+2));
    assert.equal((await worker.scan()).state,'caught_up');
    assert.equal(calls,4);
    assert.equal((await worker.drainOne()).state,'idle');
    assert.deepEqual(reopen().nextDue(300500),{fileId:2});
  });
});

test('new import survives earlier success, retry or retirement and does not change unrelated backoff',async()=>{
  for(const result of ['success','failure','retired'])await withLedger(({ledger,reopen})=>{
    ledger.bootstrap(cursor(1));
    ledger.recordBatch({state:'complete',fileIds:[2,3],newest:cursor(3)});
    const earlier=ledger.nextDue(1,true);
    ledger.recordResult({fileId:3,success:false,nowMs:2});
    const newer={...cursor(4),fileId:2};
    ledger.recordBatch({state:'complete',fileIds:[2],newest:newer});
    ledger=reopen();
    const old=result==='retired'?ledger.retirePending({...earlier,reason:'removed',nowMs:3}):
      ledger.recordResult({...earlier,success:result==='success',nowMs:3});
    assert.equal(old.state,'held');
    assert.equal(ledger.nextDue(3).fileId,2);
    ledger.recordResult({fileId:2,success:true,nowMs:4});
    assert.equal(ledger.nextDue(5),null);
    assert.equal(ledger.nextDue(300002).fileId,3);
  });
});

test('interrupted slices promote only newer imports, never repeated timestamps or stale IDs',async()=>{
  await withLedger(async ({ledger,reopen})=>{
    const {createShokoRecentWorker}=await import('../src/availability/shoko-recent-worker.mjs');
    const since=cursor(1);
    ledger.bootstrap(since);
    ledger.recordFileIdBatch({state:'complete',sinceId:null,newestId:4,fileIds:[2,3,4]});
    for(const fileId of [2,3,4])ledger.recordResult({fileId,success:false,nowMs:100});
    const items=[4,3,2,1].map(cursor);
    const scan=()=>createShokoRecentWorker({ledger,now:()=>200,pageSize:2,maxPages:1,
      readPage:async({page})=>({state:'page',page,total:items.length,items:items.slice(2*page-2,2*page)}),
      refreshFile:async()=>{throw Error('unexpected refresh')}}).scan();
    await scan();
    assert.deepEqual(ledger.getCursor(),since);
    for(const fileId of [3,4]){
      assert.equal(ledger.nextDue(200).fileId,fileId);
      ledger.recordResult({fileId,success:false,nowMs:200});
    }
    ledger.clearContinuation('timestamp');
    ledger=reopen();
    await scan();
    assert.equal(ledger.nextDue(201),null);
    ledger=reopen();
    await scan();
    assert.equal(ledger.nextDue(201).fileId,2);
    assert.deepEqual(ledger.getCursor(),cursor(4));
    ledger.recordResult({fileId:2,success:false,nowMs:201});
    assert.equal(ledger.recordBatch({state:'complete',fileIds:[2],newest:cursor(2)}).state,'held');
    ledger.recordFileIdBatch({state:'complete',sinceId:4,newestId:5,fileIds:[5],pendingFileIds:[]});
    assert.equal(ledger.nextDue(202),null);
    assert.equal(ledger.getCapacity().pending,3);
  });
});

test('capacity rollback preserves both the old import and the delayed retry',async()=>{
  await withLedger(({ledger})=>{
    ledger.bootstrap(cursor(1));
    ledger.recordBatch({state:'complete',fileIds:[2],newest:cursor(2)});
    ledger.recordResult({fileId:2,success:false,nowMs:1});
    const batch={state:'complete',fileIds:[2,4],newest:cursor(4),importedNs:{2:cursor(3).importedNs,4:cursor(4).importedNs}};
    assert.equal(ledger.recordBatch(batch).reason,'recent_backlog_full');
    assert.deepEqual(ledger.getCursor(),cursor(2));
    assert.equal(ledger.nextDue(2),null);
    assert.equal(ledger.recordBatch({...batch,importedNs:{2:'bad'}}).state,'held');
    assert.equal(ledger.nextDue(2),null);
  },{maxPending:1});
});
