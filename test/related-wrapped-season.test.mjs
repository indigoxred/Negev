import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release} from './helpers/season-workflow.mjs';
import {stoppedPack} from './helpers/stopped-pack.mjs';
const requested=Array.from({length:12},(_,i)=>i+1);
const episodeIds=requested.map(n=>1000+n);
const relatedRows=id=>id===42?[{anidbId:43,title:'Example Season 2',relation:'Sequel'}]:
  id===43?[{anidbId:42,title:'Example',relation:'Prequel'}]:[];
const readRelatedTitles=async({anidbId})=>({state:'related_titles',anidbId,items:relatedRows(anidbId)});
for(const side of ['listing','member'])for(const [suffix,allowed] of [
 [' [2nd Season]',false],[' [Season Two Complete (2026)]',false],[' [Season Two (Complete)]',false],
 [' [1st Season]',true],[' [Season One Complete (2026)]',true],[' [Season Two (Bonus)]',true],
 [' [Season Two Complete]',false],[' (Second Season (2026))',false],[' [Season Two Bonus]',true],
 [' [Season Two]',false],[' (Second Season)',false],[' [S02E01]',false],
 [' [Season One]',true],[' [Season Two Subs]',true],[' [13]',true]
])test('first installment with a separately catalogued sequel: '+side+suffix,async t=>{
 const label='[Cloud] Example (Season 01) [WEB 1080p]'+(side==='listing'?suffix:'');
 const item=release('only',label,requested);
 item.names=requested.map(i=>'[Cloud] Example - S01E'+String(i).padStart(2,'0')+
   (side==='member'&&i===12?suffix:'')+'.mkv');
 const f=await fixture(t,{native:true,completed:true,episodes:12,requested,items:[item],prediction:true,relatedRows});
 f.detail.format='TV Series';
 let turn={};
 for(let i=0;i<5&&!f.added.length;i++){
   const r=await f.run(turn);
   if(!r.nextCandidateFingerprint||!r.nextCandidateOffset&&r.reason==='no_safe_release')break;
   turn={candidateOffset:r.nextCandidateOffset,candidateFingerprint:r.nextCandidateFingerprint};
 }
 // Older stopped evidence must be checked independently of preview.
 const x=await stoppedPack(t,{episodeIds,count:12,selected:requested,releaseTitle:label,fileNames:item.names,priorityFailure:'none'});
 assert.equal((await x.submit()).state,'stopped_observed');
 x.reopen();
 await x.start({loadDetail:async()=>f.detail,releaseQueries:async()=>[],readRelatedTitles,
   offlineLookup:async()=>({status:204})});
 assert.deepEqual([f.added.length,x.state.starts],allowed?[1,1]:[0,0]);
});

import {contradictsCatalogueSeason} from '../src/acquisition/selected-file-evidence.mjs';
test('sequel tags need a current same-title relation and a separate first-season coordinate',()=>{
 const detail={title:'Example',anidbId:42,format:'TV Series',episodes:[{id:1001,type:'Episode'}]};
 const files=[{name:'Example S01E01.mkv',episodeIds:[1001]}];
 const second=relatedRows(42)[0];
 const check=(title,items=[second])=>contradictsCatalogueSeason(detail,[],null,title,files,undefined,undefined,
   {state:'related_titles',anidbId:42,items});
 const conflict='[Cloud] Example S01E01 [Season Two]';
 assert.equal(check(conflict),true);
 assert.equal(check(conflict,[]),false);
 assert.equal(check(conflict,[{...second,title:'Other Season 2'}]),false);
 assert.equal(check(conflict,[second,{...second,anidbId:41,relation:'Prequel'}]),false);
 assert.equal(check('[S01] Example [Season Two]'),false);
 assert.equal(check('[Season Two] Example S01E01'),false);
 assert.equal(check('Example S01E01 [1920x1080]'),false);
 assert.equal(check('Example S01E01 [2×01]'),true);
 assert.equal(check('Example S01E01 - Season Two Memories'),false);
});
