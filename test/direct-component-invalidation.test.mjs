import { MULTIPART_METADATA_VERSION } from '../src/availability/multipart-proof-components.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';import path from 'node:path';
import {openDirectAvailabilityQueue} from '../src/availability/direct-availability-queue.mjs';
import {openShokoInventoryLedger} from '../src/availability/shoko-inventory-worker.mjs';
test('completed multipart direct positive is withdrawn when second component changes',()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'direct-components-')),dbPath=path.join(dir,'state.sqlite');const queue=openDirectAvailabilityQueue(dbPath),inventory=openShokoInventoryLedger(dbPath);const target={anidbId:42,episodeId:1001};
 try{
 for(const fileId of [7,8])inventory.recordFileObservation({item:{fileId,updated:'2026-11-01T00:00:00Z',state:'linked',pairs:[target]},observedMs:1});
 queue.enqueue({...target,observedMs:2});const receipt=queue.claimNext({nowMs:3});
 const parts=[7,8].map((fileId,i)=>({fileId,libraryId:102,ratingKey:500,partId:600+i,mediaId:900,partIndex:i,partCount:2,metadataVersion:MULTIPART_METADATA_VERSION}));
 queue.recordResult({claim:receipt,state:'available',checkedMs:4,proof:{...parts[0],parts}});
 assert.equal(queue.getStatus({...target,nowMs:5}).state,'available');
 inventory.invalidateFileEvent({fileId:8,observedMs:6});
 assert.equal(queue.getStatus({...target,nowMs:7}).state,'unknown');
 assert.deepEqual(queue.getRecentAvailableIds({anidbId:42,nowMs:7}),[]);
 const inFlight=queue.claimNext({nowMs:8});
 inventory.invalidateFileEvent({fileId:8,observedMs:9});
 assert.equal(queue.recordResult({claim:inFlight,state:'available',checkedMs:10,proof:{...parts[0],parts}}).reason,'source_generation_changed');
 assert.equal(queue.getStatus({...target,nowMs:11}).state,'unknown');
 }finally{inventory.close();queue.close();rmSync(dir,{recursive:true,force:true});}
});

test('delayed direct and title results cannot restore a withdrawn nonfirst split member', async t => {
  const { openTitleCheckLedger } = await import('../src/availability/title-check-ledger.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'negev-split-withdrawal-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const direct = openDirectAvailabilityQueue(dbPath);
  const title = openTitleCheckLedger(dbPath, { requireProof: true });
  const inventory = openShokoInventoryLedger(dbPath);
  t.after(() => {
    title.close();
    direct.close();
    inventory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const target={anidbId:42,episodeId:1001};
  const part=(fileId,coverageStart,coverageEnd)=>({
    fileId, anidbFileId:10000+fileId, libraryId:102, ratingKey:500+fileId, partId:600+fileId,
    mediaId:900+fileId, partIndex:0, partCount:1, metadataVersion:MULTIPART_METADATA_VERSION,
    storageKey:'1:'+fileId+':5', showGuid:'tv.plex.agents.custom.shoko://show/77',
    parentShowKey:444,itemGuid:'tv.plex.agents.custom.shoko://episode/e'+(100+fileId),
    splitEpisode:true,coverageStart,coverageEnd
  });
  const first=part(7,0,50), second=part(8,50,100), replacementFirst=part(9,0,50);
  const available={...first,parts:[first,second]};
  direct.enqueue({...target,observedMs:2});
  assert.equal(direct.recordResult({claim:direct.claimNext({nowMs:3}),
    state:'available',checkedMs:4,proof:available}).state,'recorded');
  direct.enqueue({...target,observedMs:5});
  const directClaim=direct.claimNext({nowMs:6});
  title.start({anidbId:42,nowMs:1});
  title.recordPage({claim:title.claimNext({nowMs:2}),checkedMs:3,
    detail:{state:'details',anidbId:42,kind:'series',page:1,total:1,nextPage:null,episodes:[{id:1001}]}});
  const titleClaim=title.claimNext({nowMs:6});
  const expectedVersion=inventory.getWitnessVersion();
  const delayed={...replacementFirst,parts:[replacementFirst,second],observationVersion:expectedVersion};
  const contradicted=inventory.withdrawContradictedProofs({target,parts:available.parts,contradicted:[second],
    expectedVersion,observedMs:7});
  assert.equal(contradicted.state,'invalidated');
  assert.equal(direct.recordResult({claim:directClaim,state:'available',checkedMs:8,proof:delayed})
    .reason,'source_generation_changed');
  assert.equal(title.recordTarget({claim:titleClaim,status:'available',checkedMs:8,proof:delayed})
    .reason,'source_generation_changed');
  assert.equal(direct.getStatus({...target,nowMs:9}).state,'unknown');
  assert.equal(title.getTargetStatus({...target,nowMs:9}).state,'unknown');
});

test('all saved proof readers hide a legacy scalar pointing at sequential Media', async t => {
  const { openTitleCheckLedger } = await import('../src/availability/title-check-ledger.mjs');
  const { openPlexCardIndex } = await import('../src/availability/plex-card-index.mjs');
  const { openFileProofLedger } = await import('../src/availability/file-proof-ledger.mjs');
  const dir=mkdtempSync(path.join(os.tmpdir(),'negev-legacy-part-'));
  const dbPath=path.join(dir,'proof.sqlite');
  const index=openPlexCardIndex(dbPath);
  index.recordCard({libraryId:102,ratingKey:500,kind:'episode',observedMs:1,parts:[
    {libraryId:102,partId:601,size:5,plexPath:'/root/one.mkv',mediaId:701,partIndex:0,partCount:2},
    {libraryId:102,partId:602,size:5,plexPath:'/root/two.mkv',mediaId:701,partIndex:1,partCount:2},
    {libraryId:102,partId:603,size:10,plexPath:'/root/complete-other-version.mkv'}
  ]});
  const direct=openDirectAvailabilityQueue(dbPath);
  const title=openTitleCheckLedger(dbPath,{requireProof:true});
  const proofs=openFileProofLedger(dbPath,{positiveLifetimeMs:1000,now:()=>30});
  t.after(()=>{
    proofs.close();
    title.close();
    direct.close();
    index.close();
    rmSync(dir,{recursive:true,force:true});
  });
  title.start({anidbId:42,nowMs:1});
  title.recordPage({claim:title.claimNext({nowMs:2}),checkedMs:3,
    detail:{state:'details',anidbId:42,kind:'series',page:1,total:2,nextPage:null,episodes:[{id:1001},{id:1002}]}});
  for(const [i,partId] of [601,603].entries()){
    const target={anidbId:42,episodeId:1001+i};
    const proof={fileId:7+i,libraryId:102,ratingKey:500,partId};
    direct.enqueue({...target,observedMs:10+i});
    direct.recordResult({claim:direct.claimNext({nowMs:15+i}),state:'available',checkedMs:20+i,proof});
    title.recordTarget({claim:title.claimNext({nowMs:15+i}),status:'available',checkedMs:20+i,proof});
    proofs.observe({...target,proof,checkedMs:20+i});
    const expected=i===0?'unknown':'available';
    assert.equal(direct.getStatus({...target,nowMs:30}).state,expected);
    assert.equal(title.getTargetStatus({...target,nowMs:30}).state,expected);
    assert.equal(proofs.getCurrent(target).state,expected);
    assert.deepEqual(proofs.destinations(target),i?[{libraryId:102,keys:[500]}]:[]);
  }
});
