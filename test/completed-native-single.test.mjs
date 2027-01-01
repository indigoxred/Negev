import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
import {openShokoInventoryLedger} from '../src/availability/shoko-inventory-worker.mjs';
import {openFileProofLedger} from '../src/availability/file-proof-ledger.mjs';

const hash='a'.repeat(40), episodeIds=[1001], file={name:'Example - 01.mkv',size:1000,episodeIds};
const candidate={...release('first','Example S01E01 1080p WEB'),infoHash:hash};

for(const variant of ['same','registered','pending','unlinked','ambiguous','missing']) {
  test('native single requires one current ordinary plan and proof after restart '+variant,async t=>{
    const f=await fixture(t,{requested:[1,2],owned:[1],episodes:2,completed:true,items:[candidate]});
    const a=f.acquisitions,requestId=f.requestId,delivery={hash,savePath:'/Shoko',downloadPath:''};
    const {attemptId}=a.reserve({requestId,candidate,episodeIds,nowMs:NOW-200});
    a.bindPreparedTorrent({attemptId,candidate,hash,nowMs:NOW-190});
    const plan=variant==='registered'?{...file,registeredEd2k:'B'.repeat(32)}:file;
    assert.equal(a.recordFilePlan({attemptId,hash,plannedFiles:[plan],nowMs:NOW-180}).state,'planned');
    a.beginDispatch({attemptId,delivery,nowMs:NOW-170});
    a.recordTorrent({attemptId,hash,nowMs:NOW-160});
    a.beginStart({attemptId,hash,manifestDigest:'e'.repeat(64),nowMs:NOW-150});
    if(variant!=='pending')assert.equal(a.recordNativeCompletion(attemptId,delivery,NOW-140).state,'download_complete');
    const inventory=openShokoInventoryLedger(f.dbPath);
    const proofs=openFileProofLedger(f.dbPath,{positiveLifetimeMs:604800000,now:()=>NOW});
    try{
      for(const fileId of variant==='ambiguous'?[101,102]:[101]){
        const target={anidbId:42,episodeId:1001};
        if(variant!=='unlinked')inventory.recordFileObservation({item:{fileId,updated:'2026-01-01T01:00:00Z',
          state:'linked',pairs:[target]},observedMs:NOW-100});
        if(variant!=='missing')proofs.observe({...target,checkedMs:NOW-50,
          proof:{fileId,libraryId:102,ratingKey:fileId+200,partId:fileId+300}});
      }
    }finally{inventory.close();proofs.close();}
    f.reopen();
    const read=(h,ms)=>f.acquisitions.completedNativeSingle(requestId,42,h,ms);
    assert.equal(read(hash,NOW-100),null);
    assert.equal(read('c'.repeat(40),NOW),null);
    const row=read(hash,NOW);
    if(variant!=='same')assert.equal(row,null);
    else assert.deepEqual({...row},{attemptId,episodeId:1001,name:file.name,size:file.size});
  });
}

test('only a verified advertised descriptor saves a non-renewing, plan-specific receipt',async t=>{
  const f=await fixture(t,{requested:[1,2],owned:[1],episodes:2,completed:true,items:[candidate]});
  let ms=NOW;
  const open=()=>openCandidateCheckCache(f.dbPath,{now:()=>ms});
  const prior={attemptId:2,episodeId:1001,name:file.name,size:file.size};
  const request={id:f.requestId,kind:'series',anidbId:42,episodeIds:[1001,1002]};
  const key={candidate,request,prior,numbering:'original'};
  const prepared={files:[file],expected:{hash}};
  let cache=open();
  try{
    assert.equal(cache.completedDescriptor(key),false);
    for(const files of [[],[file,file],[{...file,size:999}],[{...file,name:'other.mkv'}]])
      assert.equal(cache.completedDescriptor({...key,prepared:{...prepared,files}}),false);
    assert.equal(cache.completedDescriptor({...key,prepared,candidate:{...candidate,infoHash:undefined}}),false);
    assert.equal(cache.completedDescriptor({...key,prepared}),true);
  }finally{cache.close();}
  cache=open();
  try{
    assert.equal(cache.singleTarget(key),undefined);
    for(const change of [{attemptId:3},{episodeId:1002},{name:'other.mkv'},{size:998}])
      assert.equal(cache.completedDescriptor({...key,prior:{...prior,...change}}),false);
    for(const delta of [-1,0,1800000,3599999,3600000]){
      ms=NOW+delta;
      assert.equal(cache.completedDescriptor(key),delta>=0&&delta<3600000);
    }
  }finally{cache.close();}
});
