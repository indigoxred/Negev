import assert from 'node:assert/strict';
import test from 'node:test';
import {catalogueAvailability,validRegularCoverage} from '../src/web/public/card-availability.mjs';
import {cachedRegularCoverage} from '../src/web/card-coverage.mjs';
const full={total:28,verified:8,aired:28,verifiedAired:8,upcoming:0,undated:0};
test('catalogue coverage is partial, complete or up-to-date without counting future episodes missing',()=>{
 const presence=regularCoverage=>({state:'in_library',verifiedEpisodeCount:99,regularCoverage});
 assert.equal(catalogueAvailability(presence(full),'FINISHED').text,'Partial · 8/28 episodes');
 assert.equal(catalogueAvailability(presence({...full,verified:28,verifiedAired:28}),'FINISHED').text,'28/28 episodes available');
 assert.equal(catalogueAvailability(presence({...full,total:12,aired:8,upcoming:4}),'ONGOING').text,'All 8 aired episodes available');
 assert.equal(catalogueAvailability(presence({...full,total:8,aired:8}),'ONGOING').text,'All 8 aired episodes available');
});
test('verified item counts stay visible without a cached regular episode list',()=>{
 assert.deepEqual(catalogueAvailability({state:'in_library',verifiedEpisodeCount:8}),
  {text:'8 items verified in Plex',state:'available'});
 assert.equal(catalogueAvailability({state:'in_library',verifiedEpisodeCount:1,
  regularCoverage:{...full,verified:40}}).text,'1 item verified in Plex');
 assert.equal(validRegularCoverage({...full,verified:40}),false);
 assert.equal(catalogueAvailability({state:'in_library',verifiedEpisodeCount:0}).text,'In library');
 assert.equal(catalogueAvailability({state:'unknown',verifiedEpisodeCount:0}),null);
});
test('cached projection intersects exact regular IDs and excludes Specials',()=>{
 const episodes=[{id:1,type:'Episode',airDate:'2026-01-01'},{id:2,type:'Episode',airDate:'2026-01-08'},{id:3,type:'Episode',airDate:'2026-12-01'}];
 const coverage=cachedRegularCoverage({index:{regularIds:[1,2,3],regularEpisodes:episodes},verifiedIds:new Set([1,900]),asOf:'2026-11-21'});
 assert.deepEqual(coverage,{total:3,verified:1,aired:2,verifiedAired:1,upcoming:1,undated:0});
 assert.equal(cachedRegularCoverage({index:null,verifiedIds:new Set([1]),asOf:'2026-11-21'}),undefined);
});

test('the card shows regular coverage without advertising a generic Special count',()=>{
 const index={kind:'series',regularIds:[1,2],regularEpisodes:[{id:1,type:'Episode',airDate:'2026-01-01'},{id:2,type:'Episode',airDate:'2026-01-02'}],specialEpisodes:[{id:900,type:'Special'}]};
 const regularCoverage=cachedRegularCoverage({index,verifiedIds:new Set([1,900]),asOf:'2026-11-21'});
 const badge=catalogueAvailability({state:'in_library',regularCoverage});
 assert.equal(regularCoverage.specialVerified,1);
 assert.deepEqual(badge,{text:'Partial · 1/2 episodes',state:'partial'});
});

test('incomplete schedule leads with aired availability',()=>{
 const badge=catalogueAvailability({state:'in_library',regularCoverage:{kind:'series',total:12,
  declaredTotal:13,verified:10,aired:10,verifiedAired:10,upcoming:2,undated:0}});
 assert.equal(badge.text,'10/10 aired available · 12 of 13 listed');
});

test('a complete numbered recap sequence stays separate from ordinary titles',async()=>{
 const {recapBreakdown}=await import('../src/web/public/season-availability-presentation.mjs');
 const rows=Array.from({length:26},(_,i)=>{
   const n=[6,11,16].indexOf(i+1);
   return {type:'Episode',number:i+1,title:n<0?'Story Summary':'Summary '+(n+1),availability:n<0?'available':'unknown'};
 });
 assert.deepEqual(recapBreakdown(rows,26),{story:23,storyVerified:23,recap:3,recapVerified:0,numbers:[6,11,16]});
 assert.equal(recapBreakdown(rows.slice(1),26),null);
 rows[10].title='Summary of the day';
 assert.equal(recapBreakdown(rows,26),null);
});
