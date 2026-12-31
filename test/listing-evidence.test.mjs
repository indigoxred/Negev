import test from 'node:test';
import assert from 'node:assert/strict';
import {publicRelease} from '../src/acquisition/release-selection.mjs';
import {selectedLanguageConflict} from '../src/acquisition/selected-file-evidence.mjs';
import {assessListing,assessRelease} from '../src/acquisition/release-preference.mjs';
import {matchesReleaseFilters} from '../src/web/public/release-choice-fields.mjs';

for(const [label,audio,reason,message] of [
 ['[Dual Audio] [English Dub Only]','english','english_dub_only',/English dub advertised/],
 ['[Multi Audio] [No Japanese Audio]','other','incompatible_audio',/incompatible/i],
 ['[Dual Audio] [No English Subs]','dual','no_english_subtitles',/no english subtitles/i],
 ['[Japanese Audio] [English Audio]','dual',null,/dual audio advertised/i],
 ['[Japanese Audio]','japanese',null,/Japanese audio advertised/],
 ['[1080p]','unknown',null,/not advertised/i]
])test('listing and eligibility agree on '+label,()=>{
 const candidate={title:'Example S01E02 '+label,seeders:6,indexerId:1,guid:'item'};
 const row=publicRelease(candidate);
 assert.equal(row.audio,audio);
 assert.equal(row.reason,reason);
 assert.equal(assessRelease(candidate).reason,reason);
 assert.equal(matchesReleaseFilters(candidate,{quality:'all',audio:'japanese_dual'}),!reason);
 assert.match(row.languageHints,message);
});

test('a listing snapshot cannot replace new text, fresh consent or member evidence',()=>{
 const c={title:'Example_S01E02_WEB1080p [Japanese Audio]',seeders:3};
 const {evidence,assessment}=assessListing(c);
 assert.equal(assessment.eligible,true);
 assert.equal(evidence.coordinates.raw,c.title);
 assert.equal(evidence.coordinates.normalized,'Example S01E02 WEB1080p [Japanese Audio]');
 assert.deepEqual(evidence.coordinates.coverage,{kind:'single_episode',episodeNumber:2});
 assert.equal(evidence.coordinates.single.season,1);
 assert.equal(assessment.trackVerified,false);
 assert.equal(selectedLanguageConflict(c.title,[{name:'Example S01E02 [English Dub Only].mkv'}]),'english_dub_only');
 c.title='Example S01E02.５ [English Dub Only]';
 c.evidence=evidence;
 assert.equal(assessListing(c).evidence.coordinates.coverage.kind,'unknown');
 assert.equal(assessListing(c).evidence.coordinates.fractional.coordinate,'02.5');
 assert.equal(assessRelease(c,{manual:true}).reason,'english_dub_only');
 c.selectionPolicy={allowEnglishDub:true};
 assert.equal(assessRelease(c,{manual:true}).reason,null);
 c.selectionPolicy.allowEnglishDub=false;
 assert.equal(assessRelease(c,{manual:true}).reason,'english_dub_only');
 assert.equal(evidence.coordinates.single.episodeNumber,2);
});

test('only the existing low supply exception differs by selection mode',()=>{
 for(const seeders of [null,-1,0,1,2,3,5,10]){
   const c={title:'Example S01E01',seeders};
   const row=assessListing(c,{manual:true}),auto=assessListing(c);
   assert.equal(row.state,seeders>=1?'inspect':'reject');
   assert.equal(auto.state,seeders>=3?'inspect':'reject');
   assert.equal(row.assessment.eligible,seeders>=1);
   assert.equal(auto.assessment.eligible,seeders>=3);
   assert.deepEqual(row.evidence.facts,auto.evidence.facts);
   assert.deepEqual(row.evidence.coordinates.single,auto.evidence.coordinates.single);
 }
});
