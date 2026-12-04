import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';

// Historical SQL models, with closure injected explicitly: the archived seed
// itself is an OPEN watch despite its filename. This is not an actual old-API run.
for(const version of [319,320,321])test('reconstructed historical closed watch v'+version+' keeps closure and scope through a paced recheck',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'negev-closed-fixture-')),file=path.join(root,'state.sqlite');
 const db=new DatabaseSync(file);let requests,queue;
 try{
  db.exec(await readFile(new URL('./fixtures/closed-watch-v0.0.'+version+'.sql',import.meta.url),'utf8'));
  db.exec('UPDATE requests SET watch_closed=1');
  const before=db.prepare('SELECT * FROM requests').all().map(row=>Object.assign(row,{eligible_after_ms:null}));
  requests=openRequestLedger(file);queue=openAcquisitionRequestQueue(file);
  const process=createAcquisitionRequestProcessor({readRequest:id=>requests.getRequest(id),
   loadDetail:async()=>({state:'details',complete:true,total:1,anidbId:100,title:'Example',kind:'series',restricted:false,episodes:[{id:1001,number:1,type:'Episode'}]}),
   discoverCandidates:async()=>({state:'candidates',requestId:1,anidbId:100,items:[]}),
   previewCandidate:async()=>{throw Error('No candidate');},submitCandidate:async()=>{throw Error('No download');}});
  const outcome=await createAcquisitionPageWorker({queue,processRequest:process,now:()=>10000000,limit:1}).runOnce({priorityRequestId:1});
  assert.equal(outcome.results.length,1);assert.equal(outcome.results[0].state,'held');
  assert.ok(queue.getResult(1).nextDueMs>10000000);
  assert.deepEqual(db.prepare('SELECT * FROM requests').all(),before);
  assert.deepEqual(requests.getRequest(1).episodeIds,[1001]);assert.deepEqual(requests.listActiveAirings(),[]);
  queue.close();requests.close();requests=openRequestLedger(file);queue=openAcquisitionRequestQueue(file);
  assert.deepEqual(db.prepare('SELECT * FROM requests').all(),before);
  assert.notEqual(queue.claimNext({nowMs:10000001,priorityRequestId:1}).state,'claimed');
 }finally{queue?.close();requests?.close();db.close();await rm(root,{recursive:true,force:true});}
});
