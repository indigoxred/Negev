import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {publicRelease} from '../src/acquisition/release-selection.mjs';
import {assessRelease} from '../src/acquisition/release-preference.mjs';
import {selectedReleasePolicy} from '../src/acquisition/selected-file-evidence.mjs';

for(const [label,height] of [
 ['7680p',7680],['15360x8640',8640],['8192x5460',5460],['4K60',2160],['4K60fps',2160],
 ['8K',4320],['2160p60',2160],['3840x2160p60',2160],['2160p23.976',2160],['2160p50fps',2160],
 ['3840x2160i',2160],['3840✕2160',2160],['４Ｋ',2160],['２１６０ｐ',2160],
 ['2160x1080',1080],['1080p60',1080],['720 x 480',480],['3840x1600',1600],
 ['1080p 3840x2160',2160],['3840x2160 1080p',2160],['1920x1080 3840x2160',2160],
 ['3840×2160',2160],['3840 x 2160',2160],['3840x2160p',2160],['BD3840X2160p',2160],
 ['1080p 4320p',4320],['1920x1080 7680x4320',4320],['720p 1080p',1080],
 ['1080p 720p',1080],['1920 x 1080 AC3 2.0',1080],['1280×720',720]
])test('resolution evidence agrees on '+label,async t=>{
 const c=release('one','[Blue] Example S01E01 ['+label+']');
 const uhd=height>=2160;
 assert.equal(publicRelease(c).resolution,height);
 assert.equal(assessRelease(c).resolution,height);
 assert.equal(assessRelease(c).eligible,!uhd);
 assert.equal(assessRelease({...c,selectionPolicy:{allowUhd:true}}).eligible,true);
 for(const caption of [true,false]){
   const item=caption?c:release('one','[Blue] Example S01E01 WEB');
   item.names=['[Blue] Example - 01'+(caption?'':' ['+label+']')+'.mkv'];
   const files=item.names.map(name=>({name}));
   assert.equal(selectedReleasePolicy('series',item.title,files,false,true).state,'pass');
   assert.equal(selectedReleasePolicy('series',item.title,files,false,false).state,uhd?'reject':'pass');
   const f=await fixture(t,{native:true,completed:true,episodes:2,requested:[1],items:[item],prediction:false});
   for(let i=0;i<3&&!f.added.length;i++){f.setClock(NOW+i*60000);await f.run({requestId:f.requestId});f.reopen()}
   assert.equal(f.added.length,Number(!uhd));
   if(!uhd){await f.runStart(1);f.reopen();await f.runStart(1)}
   assert.equal(f.started.length,Number(!uhd));
 }
});

test('episode coordinates and parent directories are not member resolutions',()=>{
 for(const name of ['Example - 2160.mkv','Example S01E2160.mkv','3840x2160/Example - 02.mkv']){
   assert.equal(selectedReleasePolicy('series','Example S01 Complete',[{name}],false,false).state,'pass');
 }
});

for(const allow of [false,true])test('first Start uses the saved UHD policy after reopen, consent='+allow,async t=>{
 const item=release('old','[Blue] Example S01E01 WEB');
 const f=await fixture(t,{native:true,completed:true,episodes:2,requested:[1],items:[item],prediction:false});
 await f.run({requestId:f.requestId});
 assert.equal(f.added.length,1);
 const db=new DatabaseSync(f.dbPath);
 try{
   assert.equal(db.prepare("UPDATE acquisition_release_labels SET release_label=? WHERE attempt_id=1")
    .run(item.title+' [1080p 3840x2160]').changes,1);
   if(allow)assert.equal(db.prepare('UPDATE acquisition_track_policy SET uhd=1 WHERE attempt_id=1').run().changes,1);
 }finally{db.close()}
 f.reopen();
 await f.runStart(1);
 f.reopen();
 await f.runStart(1);
 assert.equal(f.started.length,Number(allow));
});

test('words and audio details cannot advertise UHD',()=>{
 for(const tag of ['4Kids','4koma','R8K2','AC3 2.0','S01E1080']){
   const row=assessRelease({title:'Example '+tag,seeders:10});
   assert.equal(row.eligible,true);
   assert.equal(row.resolution,0);
 }
});
