import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openShokoRecentLedger } from '../src/availability/shoko-recent-ledger.mjs';
import { createShokoRecentWorker } from '../src/availability/shoko-recent-worker.mjs';
import { readShokoOneFile } from '../src/availability/shoko-one-file.mjs';
import { readShokoFileIdPage } from '../src/availability/shoko-fileid-catchup.mjs';
import { readShokoRecentPage } from '../src/availability/shoko-recent-catchup.mjs';

for (const scenario of ['listed','removed','index_outage']) test(`exact 404 retirement needs independent index evidence: ${scenario}`,async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-recent-404-'));
  const ledger=openShokoRecentLedger(path.join(root,'recent.sqlite'));
  t.after(async()=>{ledger.close();await rm(root,{recursive:true,force:true});});
  const stamp=id=>`2026-11-${String(id).padStart(2,'0')}T00:00:00Z`;
  assert.equal(ledger.bootstrap({fileId:20,importedNs:String(BigInt(Date.parse(stamp(20)))*1000000n)},[20]).state,'baseline_saved');
  let nowMs=1000, restored=false,exactReads=0;const sorts=[];
  const provider={baseUrl:'http://shoko/',apiKey:'synthetic',fetchImpl:async url=>{
    if(url.pathname==='/api/v3/File/20'){
      exactReads++;
      return restored?Response.json({ID:20,Updated:stamp(20),SeriesIDs:[{SeriesID:{AniDB:42},EpisodeIDs:[{AniDB:1001}]}]}):new Response(null,{status:404});
    }
    assert.equal(url.pathname,'/api/v3/File');
    const sort=url.searchParams.get('sortOrder');sorts.push(sort);
    if(scenario==='index_outage'&&sort==='-FileID')return new Response(null,{status:503});
    const ids=scenario==='removed'?[10]:[20,10];
    return Response.json({Total:ids.length,List:ids.map(ID=>({ID,Imported:stamp(ID)}))});
  }};
  const worker=createShokoRecentWorker({ledger,now:()=>nowMs,
    isKnownFileId:fileId=>fileId===10,
    readPage:input=>readShokoRecentPage({...provider,...input}),
    readFileIdPage:input=>readShokoFileIdPage({...provider,...input}),
    isRetirementCurrent:()=>true,refreshFile:async fileId=>{
      const result=await readShokoOneFile({...provider,fileId,includeMissing:true});
      return result.state==='not_found'?{state:'missing_file',fileId,generation:0,observedRevision:null}:
        result.state==='file'?{state:'recorded_file',fileId,recognition:result.item.state}:result;
    }});
  const first=await worker.drainOne();
  assert.equal(first.state,scenario==='removed'?'retired':'retry_scheduled',JSON.stringify(first));
  assert.equal(exactReads,2);
  if(scenario==='removed'){assert.equal(ledger.getCapacity().pending,0);return;}
  assert.equal(ledger.getCapacity().pending,1);
  for(let turn=0;turn<3;turn++){
    await worker.scan();nowMs+=300001;
    if(turn===2)restored=true;
    const out=await worker.drainOne();
    assert.equal(out.state,restored?'acknowledged':'retry_scheduled',JSON.stringify(out));
  }
  assert.equal(ledger.getCapacity().pending,0);
  assert.ok(sorts.includes('-ImportedAt,-FileID'));
  assert.ok(sorts.includes('-FileID'));
});
