import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture, release } from './helpers/season-workflow.mjs';
import { matchesReleaseFilters, releaseLanguageSuitability } from '../src/web/public/release-choice-fields.mjs';
import { selectedLanguageConflict } from '../src/acquisition/selected-file-evidence.mjs';

const dual='[Dual Audio] [English Dub Only]';
for (const [tag,automatic,english] of [
  [dual,false,true],['[Multi Audio] (ENG_DUBBED_ONLY)',false,true],
  ['[Multi Audio] English Dub Only',false,true],['No Japanese Audio',false,false],
  ['[No JPN Audio Track]',false,false],['[No Japanese Audio] [English Dub]',false,true],
  ['[English Dub Only] [No English Subtitles]',false,false],
  ['[Dual Audio] [English Subs Only]',true,false],['[Japanese Audio] [English Dub]',true,false],
  ['[Japanese Audio] [English Dub Only in Trailer]',true,false],
  ['[Japanese Audio] [No Japanese Audio Commentary]',true,false],
  ['[Japanese Audio] [No Japanese Audio Description]',true,false],['',true,false]
]) test('explicit audio fields and manual consent '+tag,()=>{
  const title='Example S01E03 WEB 1080p '+tag;
  assert.equal(releaseLanguageSuitability(title).eligible,automatic);
  assert.equal(matchesReleaseFilters({title},{quality:'all',audio:'english'}),english);
  const files=[{name:'Example S01E02.mkv'},{name:'Folder/'+title+'.mkv'}];
  assert.equal(!selectedLanguageConflict('Example',files,false),automatic);
});

for(const pack of [false,true])for(const policy of ['japanese','dual','english']){
  test('stopped release rechecks exclusive audio after reopen, pack='+pack+' policy='+policy,async t=>{
    const requested=pack?[1,2,3]:[1];
    const item=release('one','[Cloud] Example '+(pack?'S01 Complete Batch':'S01E01')+' WEB 1080p',requested);
    const f=await fixture(t,{native:true,completed:pack,requested,episodes:3,items:[item],prediction:false});
    f.detail.format='TV Series';
    let turn={};
    for(let i=0;i<6&&!f.added.length;i++){
      const result=await f.run(turn);
      turn={candidateOffset:result.nextCandidateOffset,candidateFingerprint:result.nextCandidateFingerprint};
    }
    assert.equal(f.added.length,1);
    // Recreate an older stopped receipt in this disposable database.
    const db=new DatabaseSync(f.dbPath);
    try{
      db.prepare('UPDATE acquisition_release_labels SET release_label=? WHERE attempt_id=1').run(item.title+' '+dual);
      db.prepare('UPDATE acquisition_track_policy SET audio=? WHERE attempt_id=1').run(policy);
    }finally{db.close()}
    f.reopen();
    await f.runStart(1);
    f.reopen();
    await f.runStart(1);
    assert.equal(f.started.length,Number(policy==='english'));
  });
}
