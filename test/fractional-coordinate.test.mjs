import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release} from './helpers/season-workflow.mjs';
import {episodeNumbers} from '../src/acquisition/plan-torrent-targets.mjs';
import {hasTargetEpisodeHint} from '../src/acquisition/release-preference.mjs';
import {releaseCoverageHint} from '../src/web/public/release-choice-fields.mjs';

test('decimal coordinates never provide an integer coverage hint',()=>{
 for(const marker of ['S01E12.5','E12.50','EP12.5v2','- 12.5','S01E12.５','Episode 12.25','S01E12.5.WEB.1080p','S01E12.5话','S01E12.5—13','S01E12.5&','S01E12.5{WEB}',
   'S01E12.5!','S01E12.5SP','S01E12.5【1080p】','S01E12.5。','S01E12.５　[END]','S01E12.5e','S01E12.5@','S01E12.5#1']){
  const title='Example '+marker;
  assert.equal(episodeNumbers(title+'.mkv'),null);
  assert.equal(releaseCoverageHint(title).kind,'unknown');
  assert.equal(hasTargetEpisodeHint({title},12),false);
 }
});
const regular=Array.from({length:12},(_,i)=>i+1);
for(const pack of [false,true])for(const marker of ['S01E12.5','S01E12.5v2','S01E12．5','Ｓ０１Ｅ１２．５','S01E12.５','S01E12.05','S01E12.5END','S01E12.5【END】','S01E12.5v2END','E12.50','S01E12.5-13','S01E12½','S01E12.1080p','S01E12.AAC2.0','S01E12.10bit','S01E12.10-bit','S01E12.1080','S01E12.2026','S01E12.1920x1080']){
 test('fractional boundary '+marker+' pack='+pack,async t=>{
  const numbers=pack?regular:[12];
  const item=release('one','[Group] Example '+(pack?'Batch':'S01E12')+' 1080p',numbers);
  item.names[item.names.length-1]='Example '+marker+'.mkv';
  const f=await fixture(t,{native:true,completed:true,episodes:12,requested:numbers,items:[item],prediction:false});
  f.detail.format='TV Series';
  const input={};
  for(let turn=0;turn<6&&!f.added.length;turn++){
   const result=await f.run(input);
   input.candidateOffset=result.nextCandidateOffset;
   input.candidateFingerprint=result.nextCandidateFingerprint;
   if(!input.candidateOffset&&!input.candidateFingerprint)break;
  }
  if(f.added.length){f.reopen();await f.runStart(1);}
  const wanted=/1080|AAC|10-?bit|2026/.test(marker)?1:0;
  assert.deepEqual([f.added.length,f.started.length],[wanted,wanted]);
 });
}
