import {test} from 'node:test';
import assert from 'node:assert/strict';
import {libraryBrowse} from '../src/web/library-browse.mjs';

const evidence=Array.from({length:63},(_,i)=>({anidbId:i+1,ids:'[1]',lastVerifiedMs:i+1,addedMs:i===2?100:null}));
const formats=new Map([[60,{type:'OVA'}],[62,{type:'ONA'}],[61,{releaseStatus:'ONGOING'}]]);
function read(filter,sort='id',afterAnidbId=0) {
  return libraryBrowse({filter,sort,afterAnidbId,limit:2,evidence,formats,
    title:id=>'Series '+(64-id),coverage:id=>({total:2,verified:id<=60?2:1,kind:id===59?'movie':'series',filmAvailable:true})});
}
test('selection precedes visible pagination and sorted continuations use the prior ID',()=>{
 const p=read('partial','alpha');
 assert.deepEqual(p.items.map(x=>x.anidbId),[63,62]);
 assert.deepEqual(read('partial','alpha',p.nextAfterAnidbId).items.map(x=>x.anidbId),[61]);
 for(const [filter,id] of [['film',59],['ova',60],['ona',62],['airing',61],['series',1],['complete',1]]) {
   assert.equal(read(filter).items[0].anidbId,id);
 }
 assert.equal(read('all','recent').items[0].anidbId,3);
});
