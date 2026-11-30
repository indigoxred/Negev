import { MULTIPART_METADATA_VERSION } from '../src/availability/multipart-proof-components.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {openDirectAvailabilityQueue} from '../src/availability/direct-availability-queue.mjs';
import {openTitleCheckLedger} from '../src/availability/title-check-ledger.mjs';
const target={anidbId:42,episodeId:1001};
for(const lane of ['direct','title'])for(const mode of ['legacy','v345','verified','scalar'])test(lane+' cache provenance across restart: '+mode,async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'negev-multipart-provenance-')),dbPath=path.join(root,'state.sqlite');
  let ledger;
  try{
    const parts=[7,8].map((fileId,i)=>({fileId,libraryId:102,ratingKey:500,partId:600+i,mediaId:700,partIndex:i,partCount:2,metadataVersion:MULTIPART_METADATA_VERSION}));
    const proof=mode==='scalar'?{fileId:7,libraryId:102,ratingKey:500,partId:600}:{...parts[0],parts};
    const open=()=>lane==='direct'?openDirectAvailabilityQueue(dbPath):openTitleCheckLedger(dbPath,{requireProof:true});
    ledger=open();
    if(lane==='direct'){
      ledger.enqueue({...target,observedMs:1});const claim=ledger.claimNext({nowMs:2});
      assert.equal(ledger.recordResult({claim,state:'available',checkedMs:3,proof}).state,'recorded');
    }else{
      ledger.start({anidbId:42,nowMs:1});const page=ledger.claimNext({nowMs:2});
      ledger.recordPage({claim:page,detail:{state:'details',anidbId:42,page:1,kind:'series',total:1,nextPage:null,episodes:[{id:1001}]},checkedMs:3});
      const claim=ledger.claimNext({nowMs:4});assert.equal(ledger.recordTarget({claim,status:'available',checkedMs:5,proof}).state,'recorded_target');
    }
    ledger.close();ledger=null;
    if(['legacy','v345'].includes(mode)){
      const db=new DatabaseSync(dbPath),table=lane==='direct'?'direct_availability_targets':'title_check_positive_proofs',column=lane==='direct'?'proof_components_json':'proof_json';
      try{const json=JSON.parse(db.prepare('SELECT '+column+' AS value FROM '+table).get().value);
        for(const part of json){if(mode==='v345')part.metadataVersion=1;else delete part.metadataVersion;}
        db.prepare('UPDATE '+table+' SET '+column+'=?').run(JSON.stringify(json));}finally{db.close();}
    }
    ledger=open();
    const status=lane==='direct'?ledger.getStatus({...target,nowMs:10}):ledger.getTargetStatus({...target,nowMs:10});
    assert.equal(status.state,['legacy','v345'].includes(mode)?'unknown':'available');
    assert.deepEqual(ledger.getRecentAvailableIds({anidbId:42,nowMs:10}),['legacy','v345'].includes(mode)?[]:[1001]);
    if(lane==='direct')assert.equal(ledger.getCoverage({anidbId:42,episodeIds:[1001],nowMs:10}).verifiedTargets,['legacy','v345'].includes(mode)?0:1);
    else{
      const p=ledger.getProgress({anidbId:42,nowMs:10});
      assert.equal(p.recentAvailableCount,['legacy','v345'].includes(mode)?0:1);assert.equal(p.lastVerifiedAvailableCount,['legacy','v345'].includes(mode)?0:1);
    }
  }finally{ledger?.close();await rm(root,{recursive:true,force:true});}
});
