import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openPureMoveLedger} from '../src/acquisition/pure-move-ledger.mjs';
import {processBonusImport} from '../src/acquisition/process-bonus-import.mjs';
import {preparePureMove} from '../src/acquisition/pure-move-handoff.mjs';
import {processPurePublish} from '../src/acquisition/process-pure-publish.mjs';
import {openShokoRescanLedger} from '../src/acquisition/shoko-rescan-ledger.mjs';
test('a later explicit OVA request can reserve after an old optional claim expires, without releasing the main claim',async()=>{
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'negev-bonus-expiry-'))),dbPath=path.join(root,'state.sqlite');let requests,acquisitions,moves;
 try{
  requests=openRequestLedger(dbPath);const main=requests.submit({requesterId:1,requestKey:'main',nowMs:100,intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001],monitorFuture:false}}).requestId;
  const explicit=requests.submit({requesterId:2,requestKey:'ova',nowMs:101,intent:{state:'ready',anidbId:43,kind:'series',episodeIds:[2001],monitorFuture:false}}).requestId;
  acquisitions=openAcquisitionLedger(dbPath);const candidate={indexerId:7,guid:'pack'},hash='a'.repeat(40);
  const {attemptId}=acquisitions.reserve({requestId:main,candidate,episodeIds:[1001],nowMs:200});
  acquisitions.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201});acquisitions.recordFilePlan({attemptId,hash,plannedFiles:[{name:'main.mkv',size:100,episodeIds:[1001]}],nowMs:202});
  const bonus={name:'OVA.mkv',size:20,anidbId:43,episodeIds:[2001],kind:'ova',evidence:'shoko_filename_prediction'};
  acquisitions.recordBonusPlan({attemptId,hash,files:[bonus],nowMs:202});acquisitions.beginDispatch({attemptId,nowMs:203});acquisitions.recordTorrent({attemptId,hash,nowMs:204});acquisitions.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:205});
  moves=openPureMoveLedger(dbPath);
  const stagingHostPath = path.join(root, 'staging'), stagingRoot = path.join(stagingHostPath, hash);
  const holdingRoot = path.join(root, 'holding'), importRoot = path.join(root, 'Import');
  for (const dir of [stagingRoot, holdingRoot, importRoot]) await mkdir(dir, {recursive:true});
  const files = [{name:'main.mkv',size:100,episodeIds:[1001]}, {...bonus,scope:'bonus'}];
  for (const file of files) await writeFile(path.join(stagingRoot,file.name), Buffer.alloc(file.size));
  const prepared = await preparePureMove({attemptId, torrentHash:hash, stagingRoot, holdingRoot,
    importRoot, files, recordIntent: input => moves.recordIntent({...input, nowMs:206})});
  assert.equal(prepared.state,'prepared');
  moves.markPrepared({attemptId,nowMs:207});
  let clock = 209;
  const reserve = () => acquisitions.reserve({requestId:explicit,candidate:{indexerId:7,guid:'explicit'},
    episodeIds:[2001],nowMs:clock});
  const publication = await processPurePublish({attemptId, pureMoves:moves, stagingHostPath,
    holdingRoot, importRoot, nowMs:clock, now:()=>clock, verifyMainIdentity:true,
    betweenFiles: async () => { clock += 901000; assert.equal(reserve().reason,'target_busy'); },
    readExtraIdentity: async ({file}) => file.scope === 'bonus'
      ? {state:'accepted',isCorrupted:false,coverage:[{episodeId:2001,start:0,end:100}]}
      : {state:'held',reason:'registry_no_matching_digest'},
    checkMedia: async () => null});
  assert.equal(publication.state,'published_observed');
  const finished = clock;
  acquisitions.close();moves.close();acquisitions=openAcquisitionLedger(dbPath);moves=openPureMoveLedger(dbPath);
  const observe = () => processBonusImport({item:acquisitions.listPendingBonuses({nowMs:clock})[0],
    acquisitions,pureMoves:moves,now:()=>clock,readEpisode:async()=>({state:'ok',complete:true,files:[]}),
    verifyPublic:async()=>{throw Error('No file identified')},shokoMount:{appRoot:'/pure',localRoot:root}});
  assert.equal((await observe()).state,'bonus_waiting');
  assert.equal(reserve().reason,'target_busy');
  const rescans = openShokoRescanLedger(dbPath);
  try {
    assert.deepEqual(rescans.listDue({nowMs:finished + 299999}),[]);
    assert.equal(rescans.listDue({nowMs:finished + 300000})[0].publishedMs, finished);
  } finally { rescans.close(); }
  clock = finished + 840000;
  assert.equal((await observe()).state,'bonus_waiting');
  assert.equal(reserve().reason,'target_busy');
  clock = finished + 900000;
  const result = await observe();
  assert.equal(result.state,'bonus_review');assert.equal(reserve().state,'reserved');
  assert.equal(acquisitions.reserve({requestId:main,candidate:{indexerId:7,guid:'duplicate-main'},episodeIds:[1001],nowMs:clock+1}).reason,'target_busy');
  assert.deepEqual(moves.getIntent(attemptId).manifest.files,prepared.files.map(({evidence,...f})=>f).sort((a,b)=>a.name.localeCompare(b.name,'en')));
 }finally{moves?.close();acquisitions?.close();requests?.close();await rm(root,{recursive:true,force:true});}
});
