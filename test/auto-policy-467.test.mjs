import test from 'node:test';
import assert from 'node:assert/strict';
import {assessRelease,compareReleases} from '../src/acquisition/release-preference.mjs';
import * as policy from '../src/acquisition/request-candidate-discovery.mjs';
const release=(seeders,res=1080)=>({seeders,title:'[Group] Example 01 '+res+'p'});
test('Auto floor, Manual consent and supply tiers retain resolution preference',()=>{
 for(const n of [undefined,0,1,2,3,4,5,9,10]){
  assert.equal(assessRelease(release(n)).eligible,n>=3);
  assert.equal(assessRelease(release(n),{manual:true}).eligible,n>=1);
 }
 assert.ok(compareReleases(release(1),release(12,720))>0);
 assert.ok(compareReleases(release(3),release(12,720))<0);
 for(const [a,b] of [[3,5],[5,10]])assert.ok(compareReleases(release(a),release(b))>0);
});
test('pack policy uses the latest possible end and exact regular episode scope',()=>{
 const request={kind:'series',episodeIds:[1]};
 const detail={endDate:'2023',format:'TV Series',episodeCount:2,episodes:[{id:1,type:'Episode'},{id:2,type:'Episode'}]};
 const rules=(change={},state='completed',today='2027-01-01')=>policy.seasonRules(request,{...detail,...change},state,today);
 assert.equal(rules().older,true);
 assert.equal(rules({},'completed','2026-12-31').older,false);
 assert.equal(rules({endDate:null}).older,false);
 for(const format of ['OVA','Movie','TV Special']) assert.equal(rules({format}),null);
 assert.equal(rules({},'airing'),null);
});
