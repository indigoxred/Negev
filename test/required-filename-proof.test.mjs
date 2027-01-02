import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fixture,release} from './helpers/season-workflow.mjs';

for(const scenario of ['legacy','exact','contrary','absent','unavailable'])
test('a required filename proof survives reopen before first Start, '+scenario,async t=>{
  let reopened=false,checks=0;
  const item=release('offer','[Studio] Example S01E03 1080p WEB',[3]);
  const f=await fixture(t,{native:true,items:[item],episodes:3,owned:[1],requested:[1,2,3],
    prediction:name=>{
      if(!reopened)return true;
      checks++;
      if(scenario==='exact')return true;
      if(scenario==='contrary')return {status:200,release:{ProviderName:'Offline Importer',
        OriginalFilename:name,IsCorrupted:false,ID:'offline://42-1002',
        CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1002,PercentageStart:0,PercentageEnd:100}]}};
      return {status:scenario==='unavailable'?503:204};
    }});
  f.detail.format='TV Series';
  await f.run({requestId:f.requestId});
  assert.deepEqual(f.added,['offer']);
  const db=new DatabaseSync(f.dbPath);
  try{
    // This release only reads the additional restriction. No ordinary
    // selection may acquire a new requirement.
    assert.equal(db.prepare('SELECT count(*) AS n FROM acquisition_filename_requirements').get().n,0);
    if(scenario!=='legacy')db.prepare('INSERT INTO acquisition_filename_requirements(attempt_id) VALUES(?)').run(1);
  }finally{db.close();}
  f.reopen();
  reopened=true;
  await f.runStart(1);
  assert.equal(checks,scenario==='legacy'?0:1);
  assert.deepEqual(f.started,['legacy','exact'].includes(scenario)?['offer']:[]);
});
