import assert from 'node:assert/strict';
import test from 'node:test';
import {assessRelease} from '../src/acquisition/release-preference.mjs';
import {matchesReleaseFilters} from '../src/web/public/release-choice-fields.mjs';
const candidate=tag=>({title:'[Group] Example 1080p '+tag,seeders:20});
test('Auto and Japanese+dual manual selection reject explicit incompatible language declarations',()=>{
 for(const tag of ['Russian Dub','French Dub','German Dub','Spanish Dub','No Subs','No Subtitles','Unsubbed','RAW Only','Dual Audio Russian Dub','Russian Audio','Dubbed in French','Portuguese Dub','No English Subs','Russian Dub Japanese Subs','English Dub Japanese Subs']){
  assert.equal(assessRelease(candidate(tag)).eligible,false,tag);
  assert.equal(matchesReleaseFilters(candidate(tag),{quality:'all',audio:'japanese_dual'}),false,tag);
 }
});
test('unknown, burned-in English and Japanese+English dual releases remain eligible',()=>{
 for(const tag of ['','Hardsub','Japanese Audio English Subs','Dual Audio English Subs','Japanese Audio English Dub English Subs']){
  assert.equal(assessRelease(candidate(tag)).eligible,true,tag);
  assert.equal(matchesReleaseFilters(candidate(tag),{quality:'all',audio:'japanese_dual'}),true,tag);
 }
 assert.equal(assessRelease({...candidate('English Dub English Subs'),selectionPolicy:{allowEnglishDub:true}}).eligible,true);
 assert.equal(assessRelease({...candidate('Russian Dub'),selectionPolicy:{allowEnglishDub:true}}).eligible,false);
 assert.equal(matchesReleaseFilters(candidate('English Dub English Subs'),{quality:'all',audio:'english'}),true);
 assert.equal(matchesReleaseFilters(candidate('Dual Audio'),{quality:'all',audio:'japanese'}),false);
});

test('underscore-separated explicit audio and subtitle declarations follow the same policy',()=>{
 for(const title of ['Example_1080p_Russian_Dub','Example_1080p_NoSubs','Example_1080p_English_Dub']){
  const c={title,seeders:20};assert.equal(assessRelease(c).eligible,false,title);assert.equal(matchesReleaseFilters(c,{quality:'all',audio:'japanese_dual'}),false,title);
 }
});

for(const declaration of ['German Subtitles Only','French Subtitles Only','Spanish_Subtitles_Only','Only Japanese Subs','Subs: German Only','Subtitles French Only','Only Russian Subtitles','Français Subtitles Only','Español Subs Only','German / French Subs Only','French Subtitles Only Multi-Subs'])test('both pick modes reject explicit foreign-only subtitles: '+declaration,()=>{
 const c=candidate('[Japanese Audio] ['+declaration+']');assert.equal(assessRelease(c).eligible,false);for(const audio of ['japanese','japanese_dual','dual','english'])assert.equal(matchesReleaseFilters(c,{quality:'all',audio}),false);
});

test('foreign subtitle declarations including English and unlabelled burned-in releases remain eligible',()=>{
 for(const tag of ['Japanese Audio English and German Subtitles Only','Japanese Audio German / English Subs Only','Japanese Audio Subs: English / French Only','Japanese Audio Sub French / English Only','Japanese Audio Multi-Subs','Dual Audio English Subs','Japanese Audio French Subtitles English Subtitles','Hardsub','']){
  const c=candidate(tag);assert.equal(assessRelease(c).eligible,true,tag);assert.equal(matchesReleaseFilters(c,{quality:'all',audio:'japanese_dual'}),true,tag);
 }
});

test('a bracketed multilingual subtitle roster cannot turn into a foreign audio declaration', () => {
  for (const tag of [
    '[Multiple Subtitle] [ENG][POR-BR][SPA-LA][SPA][ARA][FRE][GER][ITA][RUS]',
    '[Multi-Subs][RUS][ENG][JPN]',
  ]) {
    const c = candidate(tag);
    assert.equal(assessRelease(c).eligible, true, tag);
    assert.equal(matchesReleaseFilters(c, { quality: 'bd1080', audio: 'japanese_dual' }), true, tag);
    assert.equal(assessRelease(candidate(tag + ' [Russian Audio]')).eligible, false, tag);
    assert.equal(assessRelease(candidate(tag + ' [French Subtitles Only]')).eligible, false, tag);
  }
  for (const tag of ['[RUS]', '[Multi-Subs][RUS][FRE]', '[Multi-Subs] [ENG Audio][RUS]']) {
    assert.equal(assessRelease(candidate(tag)).eligible, false, tag);
  }
});

test('whole subtitle clauses preserve English and unknown list members or modifiers',()=>{
 for(const tag of ['English / Dutch / German Subtitles Only','English SDH / German Subtitles Only','English / Klingon / German Subtitles Only','English Hearing Impaired / German Subtitles Only','Subtitles: English / Dutch / German Only','Only English SDH / German Subs','Klingon / German Subtitles Only','German / Klingon Subtitles Only','Klingon German Subtitles Only','Mystery SDH German Subtitles Only']){
  const c=candidate('[Japanese Audio] ['+tag+']');assert.equal(assessRelease(c).eligible,true,tag);assert.equal(matchesReleaseFilters(c,{quality:'bd1080',audio:'japanese_dual'}),true,tag);
 }
 for(const tag of ['Only Japanese Subs','Only German SDH Subs','English Audio German Subtitles Only','German / French SDH Subtitles Only','Subs: German / French Only','German Subtitles Only [English Audio]'])assert.equal(assessRelease(candidate(tag)).eligible,false,tag);
});

import {releaseLanguageSuitability} from '../src/web/public/release-choice-fields.mjs';
for (const tag of ['(AUDIO ENGLISH ONLY)','(AUDIO LATINO ONLY)','[ESP AUDIO ONLY]',
  '[ENG SUBS] [NO JPN AUDIO]','[NO JAPANESE AUDIO] [Dual Audio]','[Audio: English only] [Japanese Subs]']){
 test('explicit language contradiction '+tag,()=>{
   const offer=candidate(tag);
   assert.equal(assessRelease(offer).eligible,false);
   assert.equal(matchesReleaseFilters(offer,{quality:'all',audio:'japanese_dual'}),false);
 });
}
test('audio lists and negations stay separate from subtitle and title words',()=>{
 const parse=(tag,allowEnglishDub=false)=>releaseLanguageSuitability('Example - 01 '+tag,{allowEnglishDub});
 assert.equal(parse('(AUDIO ENG - LAT - JPN) (2000s DUB)').audio,'dual');
 assert.equal(parse('(AUDIO ENG - LAT - JPN) [Spanish Subtitles Only]').eligible,false);
 assert.equal(parse('(AUDIO LAT - JPN)').audio,'japanese');
 assert.equal(parse('[Audio ENG only]',true).eligible,true);
 assert.equal(parse('[ESP Audio Only]',true).eligible,false);
 assert.equal(parse('[No JPN Audio] [ENG Audio]',true).eligible,true);
 for(const s of ['(LATIN)','[JPN Subs]','[No Japanese Subtitles]','[Team Audio] English Only Story','[Audio English Club]','[Team] English Only Adventure']){
   assert.equal(parse(s).eligible,true,s);
   assert.equal(parse(s).audio,'unknown',s);
 }
});

for(const tag of ['[JPN Audio] [No English Dialogue Subs]','[JPN Audio] [ENG Subtitles: Signs Only]',
 '[Subtitles: None]','[Subtitles: Signs Only]','[Subtitles: English Signs and Songs Only]',
 '[Signs & Songs Only]','[Subtitles: No English]','(EN Subs - None)','[Subtitles - No ENG]',
 '[Audio ENG/JPN] [English Signs & Songs Only]','(AUDIO ENG - LAT - JPN) (SUB LAT ONLY)']){
 test('explicit subtitle limits '+tag,()=>{
   assert.equal(assessRelease(candidate(tag)).reason,'no_english_subtitles');
   assert.equal(matchesReleaseFilters(candidate(tag),{quality:'all',audio:'japanese_dual'}),false);
 });
}
test('an extra signs track and an unspecified forced track do not exclude full dialogue',()=>{
 for(const tag of ['[English Full Subs] [English Signs & Songs Only]','[ENG Subtitles: Signs Only] [Full English Subtitles]',
    '[Subtitles: English Signs and Songs Only] [Full English Subtitles]','[Signs & Songs Only] [Subtitles: English Full]',
    '[English Subtitles: Forced Only]','[Commentary Subtitles: None]','[Subtitles: No English Commentary]',
    '[Subtitles: Signs Only for Extras]','English Signs and Songs Only - 01','[No English Club]',
    '[ENG Subtitles: Forced]','[English Signs]','[ENG Subs] [LAT Subs]','[Audio ENG - LAT - JPN] (LATIN)']){
   assert.equal(assessRelease(candidate(tag)).eligible,true,tag);
 }
});

test('explicit signs-only and no-dialogue subtitle fields require a full alternative',()=>{
  for(const tag of ['[Signs Only]','[English Subtitles (Signs Only)]','[Subtitles: Only English Signs]',
    '[English Subs - Only Signs and Songs]','[ENG Subs - No Dialogue]','[Subs - English - No Dialogue]',
    '[Subtitles - English (Signs Only)]','[English Subs (No Dialogue)]',
    '[Subs: ENG (Only Signs & Songs)]','[EN Subtitles (Signs & Songs Only)]']){
    assert.equal(assessRelease(candidate(tag)).reason,'no_english_subtitles',tag);
    assert.equal(matchesReleaseFilters(candidate(tag),{quality:'all',audio:'japanese_dual'}),false,tag);
    for(const other of ['[Full English Subtitles]','[English Subs (Full)]','[Subtitles - English (Dialogue)]']){
      assert.equal(assessRelease(candidate(tag+' '+other)).eligible,true,tag+' '+other);
    }
    assert.equal(assessRelease(candidate(tag+' [French Subs (Full)]')).eligible,false,tag);
  }
});
test('incidental signs and secondary track descriptions do not exclude dialogue',()=>{
  for(const tag of ['Signs Only','[Signs Only for Extras]','[Commentary (Signs Only)]','[Commentary [Signs Only]]',
    '[English Commentary Subtitles (Signs Only)]','[English Subs - Only Signs for Extras]',
    '[English Subs - No Dialogue Commentary]','[English Subtitles - Forced Only]',
    '[English Subs - Signs and Songs]','[English Subs (Dialogue)]','[Foreign Signs Only]',
    '[English Commentary (Signs & Songs Only)]','[Spanish Subs (Signs & Songs Only)]',
    '[English Subs (Signs Only) for Extras]','[Subs - English Commentary (No Dialogue)]'])
    assert.equal(assessRelease(candidate(tag)).eligible,true,tag);
  assert.equal(assessRelease({title:'[Signs Only] Example 1080p',seeders:20}).eligible,true);
});

test('a subtitle list keeps restrictive qualifiers with their language',()=>{
  for(const tag of ['[Subs: English (Signs Only), Spanish]','[Subtitles - Spanish, EN (No Dialogue)]',
    '[Subs: French (Full), ENG (Only Signs & Songs), Japanese]',
    '[English (Signs Only), Spanish Subtitles]','[Subs: EN (Signs Only) / French (Full)]',
    '[Subs: English (Signs Only), Spanish (Dialogue)]','[Subs: English (Signs Only), English (Forced)]']){
    assert.equal(assessRelease(candidate(tag)).reason,'no_english_subtitles',tag);
    assert.equal(matchesReleaseFilters(candidate(tag),{quality:'all',audio:'japanese_dual'}),false,tag);
    assert.equal(assessRelease(candidate(tag+' [English Full Subs]')).eligible,true,tag);
  }
  for(const tag of ['[Subs: English (Signs Only), Spanish, English (Full)]',
    '[Subs: ENG (Dialogue), English (No Dialogue)]','[Subs: English (Forced), Spanish]',
    '[Subs: English (Full), French (Signs Only)]','[Subs: English Commentary (Signs Only), Spanish]',
    '[Subs: English (Signs Only) for Extras, Spanish]','[Audio: English (Signs Only), Spanish]',
    '[English Signs Only] [Subtitles: English (Full), Spanish]']){
    assert.equal(assessRelease(candidate(tag)).eligible,true,tag);
  }
});
