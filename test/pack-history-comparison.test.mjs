import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openFileProofLedger} from '../src/availability/file-proof-ledger.mjs';
import {openPureMoveLedger} from './helpers/historical-pure-move-ledger.mjs';
import {createAniDbCorrespondence} from '../src/identity/anidb-correspondence.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

function historical(f,candidate,variant,slot=0,retain=true) {
  const hash=candidate.metadata.hash,ledger=f.acquisitions;
  const plannedFiles=candidate.names.map((name,i)=>({name,size:1000,episodeIds:[1001+i]}));
  const episodeIds=plannedFiles.flatMap(x=>x.episodeIds);
  const {attemptId}=ledger.reserve({requestId:f.requestId,candidate,episodeIds,nowMs:200});
  assert.equal(ledger.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201}).state,'prepared');
  assert.equal(ledger.recordFilePlan({attemptId,hash,plannedFiles,nowMs:202}).state,'planned');
  ledger.beginDispatch({attemptId,nowMs:203});
  ledger.recordTorrent({attemptId,hash,nowMs:204});
  ledger.beginStart({attemptId,hash,manifestDigest:'b'.repeat(64),nowMs:205});
  const root=path.parse(f.dbPath).root;
  const moves=openPureMoveLedger(f.dbPath), proofs=openFileProofLedger(f.dbPath,{positiveLifetimeMs:60000,now:()=>NOW});
  try{
    moves.recordIntent({attemptId,torrentHash:hash,stagingRoot:path.join(root,'staging',hash),
      holdingPath:path.join(root,'holding','negev-'+attemptId+'-'+hash.slice(0,16)),
      files:plannedFiles.map((file,i)=>({...file,dev:'1',ino:String(slot+i+1),mtimeNs:'3'})),nowMs:206});
    moves.markPrepared({attemptId,nowMs:207});
    moves.beginPublish({attemptId,nowMs:208});
    moves.markPublished({attemptId,nowMs:209});
    for(const [i,episodeId] of episodeIds.entries())if(retain && (variant!=='missing'||i!==1))
      proofs.observe({anidbId:42,episodeId,proof:{fileId:slot+i+1,libraryId:1,ratingKey:i+10,partId:i+20},checkedMs:NOW-100});
  }finally{proofs.close();moves.close()}
  if(variant==='active')return;
  // A legacy retirement in this isolated database, not a worker operation.
  const db=new DatabaseSync(f.dbPath);
  try{
    db.prepare("INSERT INTO acquisition_retirements VALUES(?,?,'policy_reset',300)").run(attemptId,variant==='retirement-mismatch'?'f'.repeat(40):hash);
    db.prepare("UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=?").run(attemptId);
  }finally{db.close()}
}

for(const variant of ['higher','peer','none','missing','stale','active','conflict','lower',
    'retirement-mismatch','lost-proof','lost-after-add','moved-guid','lower-supply','no-match']){
 test('prior evidence beyond a resolution change '+variant,async t=>{
   const requested=[1,2,3];
   const items=['BD 1080p',variant==='lower'?'BD 720p':'WEB 1440p','WEB 1080p'].map((format,i)=>{
     const item=release('P'+i,'[Cloud'+i+'] Example S01 Complete Batch '+format,requested,10);
     item.names=requested.map(n=>'[Cloud'+i+'] Example - 0'+n+' [CC000'+i+'0'+n+'].mkv');
     if(variant==='lower-supply'&&i>0)item.seeders=4;
     return item;
   });
   let reads=0;
   const inspect=createAniDbCorrespondence({
     readPreviouslyVerified:({anidbId,torrentHash,file})=>{
       const prior=f.acquisitions.findPreviouslyVerifiedFile({anidbId,torrentHash,file});
       if(!prior || variant==='stale')return null;
       return {size:prior.size,ed2k:file.name.match(/CC\d{6}/)[0].repeat(4)};
     },
     fetchImpl:async url=>{
       reads++;
       const digest=url.searchParams.get('ed2k');
       const crc=url.searchParams.get('crc32')??digest.slice(0,8);
       return Response.json([{anidb_file_id:100+Number(crc.slice(-3)),anidb_id:42,size:1000,
         anidb_episode_id:variant==='conflict'&&digest?2000:1000+Number(crc.at(-1)),crc32:crc,ed2k:crc.repeat(4)}]);
     }});
   const inspectAndRecheck=async input=>{
     const result=await inspect(input);
     if(variant==='lost-proof' && result.state==='previously_verified'){
       const db=new DatabaseSync(f.dbPath);
       try{db.exec("UPDATE file_availability_proofs SET presentation='alternate_card'")}
       finally{db.close()}
     }
     return result;
   };
   const f=await fixture(t,{native:true,completed:true,episodes:3,requested,items,inspectCorrespondence:inspectAndRecheck,prediction:false});
   f.detail.format='TV Series';
   const peer=variant==='peer'?2:1;
   if(variant!=='none'){
     const old={...f.records[peer]};
     if(variant==='moved-guid')old.guid='previous';
     if(variant==='no-match')old.metadata={hash:'e'.repeat(40)};
     historical(f,old,variant);
   }
   f.reopen();
   const q=openAcquisitionRequestQueue(f.dbPath);
   try{await createAcquisitionPageWorker({queue:q,limit:1,now:()=>NOW,processRequest:f.run}).runOnce()}
   finally{q.close()}
   f.reopen();
   const attempt=variant==='none'?1:2;
   if(variant==='lost-after-add')for(const n of requested)f.available.add(1000+n);
   if(f.added.length){await f.runStart(attempt);f.reopen();await f.runStart(attempt)}
   const winner=['active','lost-proof'].includes(variant)?[]:['peer','higher','moved-guid','lost-after-add'].includes(variant)?['P'+peer]:['P0'];
   assert.deepEqual(f.added,winner);
   assert.deepEqual(f.started,variant==='lost-after-add'?[]:winner);
   if(['none','missing','retirement-mismatch','lower-supply'].includes(variant))assert.equal(reads,3);
 });
}

for(const kept of [1,2])for(const scenario of ['older','newest','ambiguous','bad-retirement','withdrawn','weak']){
  test('two published packs, retained '+kept+' '+scenario,async t=>{
    const requested=[1,2,3], other=3-kept;
    const items=['BD 1080p','WEB 1440p','WEB 1080p'].map((label,i)=>{
      const x=release('K'+i,'[Cloud'+i+'] Example S01 Complete Batch '+label,requested,10);
      x.names=requested.map(n=>'[Cloud'+i+'] Example - 0'+n+' [CC000'+i+'0'+n+'].mkv');
      return x;
    });
    const inspect=createAniDbCorrespondence({
      readPreviouslyVerified:({anidbId,torrentHash,file})=>{
        const record=f.acquisitions.findPreviouslyVerifiedFile({anidbId,torrentHash,file});
        if(!record || String(record.fileId)!==record.physical.ino ||
          (scenario==='weak'&&file.episodeIds.includes(1003)))return null;
        return {size:record.size,ed2k:file.name.match(/CC\d{6}/)[0].repeat(4)};
      },
      fetchImpl:async url=>{
        const crc=url.searchParams.get('crc32')??url.searchParams.get('ed2k').slice(0,8);
        return Response.json([{anidb_file_id:Number(crc.slice(-3))+100,anidb_id:42,
          anidb_episode_id:1000+Number(crc.at(-1)),size:1000,crc32:crc,ed2k:crc.repeat(4)}]);
      }});
    const f=await fixture(t,{native:true,completed:true,episodes:3,requested,items,prediction:false,
      inspectCorrespondence:async input=>{
        const result=await inspect(input);
        if(scenario==='withdrawn' && result.state==='previously_verified'){
          const db=new DatabaseSync(f.dbPath);
          try{db.exec("UPDATE acquisition_retirements SET torrent_hash='"+'f'.repeat(40)+"' WHERE attempt_id=1")}
          finally{db.close()}
        }
        return result;
      }});
    f.detail.format='TV Series';
    for(const i of scenario==='newest'?[other,kept]:[kept,other]){
      historical(f,f.records[i],scenario==='bad-retirement'&&i===kept?'retirement-mismatch':'peer',
        i*10,i===kept||scenario==='ambiguous');
    }
    f.reopen();
    const q=openAcquisitionRequestQueue(f.dbPath);
    try{await createAcquisitionPageWorker({queue:q,limit:1,now:()=>NOW,processRequest:f.run}).runOnce()}
    finally{q.close()}
    f.reopen();
    if(f.added.length){await f.runStart(3);f.reopen();await f.runStart(3)}
    const expected=['newest','older'].includes(scenario)?kept:0;
    assert.deepEqual(f.added,['K'+expected]);
    assert.deepEqual(f.started,f.added);
    assert.ok(f.inspected.length<=3);
  });
}
