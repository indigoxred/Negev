import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {loadIdentityInstallation} from '../src/availability/identity-installation.mjs';
import {mediaPage,ranges,classifyMedia} from '../src/web/media-reconciliation.mjs';
import {reconcile} from '../tools/reconcile-comparison.mjs';

test('manifest survives omitted, reverted, corrupted and restored editions and guards unrelated IDs',t=>{
 const dir=mkdtempSync(join(tmpdir(),'negev-manifest-')),path=join(dir,'fixture.sqlite'),file=path+'.identities.json';
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const options={index:()=>({regularEpisodes:[{id:1,number:1}]}),trusted:()=>true,sections:new Set([10]),
  witness:()=>({state:'available',unique:true,verifiedAtMs:3})};
 const target={anidbId:2,episodeId:1};
 const write=evidence=>{
   const editions=[{anidbId:2,evidence,sources:[{anime:2,file:1,registered:1,library:10,rating:4,
     part:3,media:2,stamp:'1:2:3:4',path:'/video',segments:['A']}],episodes:[{episodeId:1,number:1,count:1,parts:[[1,1]]}]}];
   const sha256=createHash('sha256').update(JSON.stringify(editions)).digest('hex');
   writeFileSync(file,JSON.stringify({version:1,editions,sha256}));return sha256;
 };
 const open=opts=>loadIdentityInstallation(path,options,opts);
 assert.equal(open(),undefined);
 const first=write('Reviewed in isolation');
 assert.equal(open().resolve(target).state,'available');
 rmSync(file);
 for(const change of [()=>{},()=>writeFileSync(file,'{'),()=>write('Second revision')]){
   change();const view=open();assert.equal(view.warning,true);assert.equal(view.resolve(target).state,'unknown');
   assert.deepEqual([...view.project(2,new Set([1,5]))],[5]);assert.equal(view.resolve({anidbId:1,episodeId:1}),null);
 }
 assert.throws(()=>open({replace:'0'.repeat(64)}));
 assert.equal(open({replace:first}).resolve(target).state,'available');
 write('Reviewed in isolation');assert.equal(open().warning,true);
 write('Second revision');assert.equal(open().resolve(target).state,'available');
});
test('reconciliation prevents double counts and preserves original findings',()=>{
 const rows=[{a:2,id:4,original:'Regular',classification:'Regular'}],entry={current:'Verified • exact',resolved:true,date:'2026-01-01',action:'None',evidence:[1]};
 const by=new Map([['2:4',entry]]);
 assert.equal(reconcile(rows,by,1).out[0].original,'Regular');
 assert.throws(()=>reconcile(rows,by));assert.throws(()=>reconcile([...rows,...rows],new Map([...by,['a',entry]]),2));
 assert.throws(()=>reconcile(rows,new Map([['2:4',{...entry,resolved:false}]]),1));
});
test('admin filters, ranges, paging and per-coordinate evidence categories',()=>{
 assert.equal(ranges([3,4,5,9,9]),'3–5, 9');
 const base={episode:{number:3,airDate:'2010-01-01'},asOf:'2026-01-01'};
 for(const [category,extra] of Object.entries({identity:{review:{state:'unknown'}},withdrawn:{review:{state:'absent'}},verified:{present:true},gap:{},recap:{episode:{...base.episode,title:'Summary 1'}},provisional:{registered:{provisional:true}},future:{episode:{airDate:'2030-01-01'}},undated:{episode:{}},unaired:{episode:{...base.episode,title:'Unaired'}},unverified:{registered:{parts:1}},registered:{registered:{parts:0}},checking:{observed:{priority:1}},edition:{edition:true},search:{request:{searching:true}},processing:{request:{processing:true}},registration:{request:{registration:true}},stale:{observed:{verified:5}}}))
   assert.equal(classifyMedia({...base,...extra}),category);
 const groups=Array.from({length:1000},(_,i)=>({id:i+1,title:'Title '+(i+1),verified:i,total:1000,library:true,rows:[{category:'gap',action:true,number:2}]}));
 const data=mediaPage({groups},{page:'2',expand:'985'});
 assert.equal(data.total,1000);assert.equal(data.items[0].details.length,1);
 assert.equal(mediaPage({groups},{episode:'3'}).total,0);
 assert.equal(mediaPage({groups},{q:'Title 1000'}).total,1);
});

test('identity exceptions and active requests survive loss of the last Library file',()=>{
 const groups=[{title:'Outside',id:1,library:false,rows:[{category:'identity',action:true},{request:3,category:'search',action:true},{category:'gap',action:true}]}];
 assert.equal(mediaPage({groups}).episodes,2);
 assert.equal(mediaPage({groups},{scope:'library'}).episodes,0);
 assert.equal(mediaPage({groups},{scope:'all'}).episodes,3);
});
test('validated clip programme classification is bound to catalogue id, date and title',()=>{
 const episode={id:38161,number:121,airDate:'2005-03-24',title:'Ash & May! Heated Battles in Hoenn!!'};
 const classify=e=>classifyMedia({anidbId:1041,episode:e,asOf:'2026-12-16'});
 assert.equal(classify(episode),'recap');
 for(const field of ['title','number','id','airDate'])assert.notEqual(classify({...episode,[field]:null}),'recap');
});
test('incomplete registered intervals have their own category',()=>{
 assert.equal(classifyMedia({episode:{airDate:'2005-03-24'},registered:{coverage:{partial:true}},asOf:'2026-12-16'}),'partial');
});
test('unindexed targets retain per-request attribution and mixed monitoring, excluding cancelled and completed',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {readRequests,coverageDetails}=await import('../src/web/reconciliation-evidence.mjs');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE requests(id,title,anidb_id,kind,monitor_future,watch_closed,cancelled_ms);
 CREATE TABLE request_monitoring(request_id,paused);
 CREATE TABLE targets(id,anidb_id,episode_id);
 CREATE TABLE request_targets(request_id,target_id);
 CREATE TABLE acquisition_request_checks(request_id,reason,checked_ms,next_due_ms);
 CREATE TABLE acquisition_target_claims(attempt_id,anidb_id,episode_id,active);
 CREATE TABLE acquisition_attempts(id,request_id);
 CREATE TABLE pure_move_publish_checks(attempt_id,state,reason,detail_reason,next_due_ms);
 INSERT INTO targets VALUES(1,400,123);
 INSERT INTO requests VALUES(1,'Test',400,'series',1,0,NULL),(2,'Test',400,'series',1,0,NULL),
 (3,'Test',400,'series',1,0,1),(4,'Test',400,'series',0,0,NULL);
 INSERT INTO request_targets VALUES(1,1),(2,1),(3,1),(4,1);
 INSERT INTO request_monitoring VALUES(1,1);
 INSERT INTO acquisition_request_checks VALUES(1,'no_safe_release',100,200),(2,'pending',50,90),(4,'request_fully_available',99,999);
 INSERT INTO acquisition_attempts VALUES(99,2);
 INSERT INTO acquisition_target_claims VALUES(99,400,123,1);
 INSERT INTO pure_move_publish_checks VALUES(99,'held','pending','registry_no_matching_digest',150);`);
 const {requests,watches,titles}=readRequests(db,true);
 assert.deepEqual([...titles.get(400).ids],[123]);
 assert.deepEqual([...watches.get(400)],[[2,0],[1,1]]);
 assert.deepEqual(requests.get('400:123').map(r=>[r.request,r.checked,r.retry,r.attempt,r.identification]),[[2,50,90,99,150],[1,100,200,null,null]]);
 db.exec('UPDATE acquisition_request_checks SET reason=NULL,checked_ms=NULL,next_due_ms=NULL WHERE request_id=1');
 const scanning=readRequests(db,true).requests.get('400:123')[1];
 assert.equal(scanning.scanning,1);
 assert.equal(scanning.retry,null);
 assert.deepEqual(coverageDetails([[0,49]]).gaps,[[49,100]]);
 assert.equal(coverageDetails([[0,70],[50,100]]).overlap,true);
 assert.equal(coverageDetails([[0,100]]),undefined);
});
