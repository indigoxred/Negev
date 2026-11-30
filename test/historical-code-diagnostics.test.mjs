import assert from 'node:assert/strict';import test from 'node:test';
import {spawnSync} from 'node:child_process';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {materializeHistoricalCode} from '../tools/historical-code.mjs';
test('missing Git executable reports the executable prerequisite, not a missing tag',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-no-git-'));
  try{
    const source='import {materializeHistoricalCode} from '+JSON.stringify(new URL('../tools/historical-code.mjs',import.meta.url).href)+';process.env.PATH='+JSON.stringify(path.join(root,'no-bin'))+';try{await materializeHistoricalCode({repo:process.cwd(),output:'+JSON.stringify(root)+',tag:"v0.0.336",roots:["src/requests/request-ledger.mjs"]});process.exitCode=2;}catch(error){process.stdout.write(error.message);}';
    const result=spawnSync(process.execPath,['--input-type=module','-e',source],{cwd:process.cwd(),encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/Git executable unavailable.*install Git/i);assert.doesNotMatch(result.stdout,/fetch the pinned/);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('available Git still requires the exact pinned historical objects',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'negev-no-tag-'));
  try{await assert.rejects(materializeHistoricalCode({repo:root,output:path.join(root,'out'),tag:'v0.0.336',roots:['src/requests/request-ledger.mjs']}),/Historical Git object unavailable; fetch the pinned v0.0.336 tag first/);}
  finally{await rm(root,{recursive:true,force:true});}
});
