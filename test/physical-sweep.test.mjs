import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {physicalRenewal} from '../src/availability/physical-renewal.mjs';

function fixture(t,n,width,missing){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE file_availability_proofs(file_id,library_id,rating_key,part_id,anidb_id,episode_id,components_json,verified_ms);
 CREATE TABLE shoko_inventory_pairs(file_id,anidb_id,episode_id);
 CREATE TABLE file_backfill_priority(file_id INTEGER PRIMARY KEY);
 CREATE TABLE plex_part_candidates(library_id,rating_key,part_id,plex_path,candidate_key);
 CREATE INDEX part_lookup ON plex_part_candidates(library_id,rating_key,part_id);
 CREATE TABLE shoko_inventory_file_hints(file_id,paths_json);`);
 for(let i=0;i<n;i++){
  const ids=Array.from({length:width},(_,j)=>i*width+j+1);
  db.prepare('INSERT INTO file_availability_proofs VALUES(?,2,3,?,5,?,?,10)').run(ids[0],ids[0],i+1,JSON.stringify(ids.map(fileId=>({fileId,partId:fileId}))));
  for(const id of ids)db.prepare("INSERT INTO plex_part_candidates VALUES(2,3,?,?,?)").run(id,'/data/'+(id<5?'a':'b')+'/'+id,'1:'+id+':1');
 }
 let at=0,calls=0;
 const seen=new Set(),lost=[],denied=new Set();
 const inspect=async p=>{
  calls++;
  if(p==='/mnt')return {isDirectory:()=>true,dev:1};
  const id=Number(p.split(/[\\/]/).at(-1));seen.add(id);
  if(denied.has(id)||missing.has(id))throw Object.assign(Error(),{code:denied.has(id)?'EACCES':'ENOENT'});
  return {isFile:()=>true,dev:1,ino:id,size:1};
 };
 let last;
 async function run(turns){
  for(let i=0;i<turns;i++){
   calls=0;at+=60000;
   last=await physicalRenewal({plex:{plexMount:{appRoot:'/data',localRoot:'/mnt'}},db,now:()=>at,inspect,invalidate:id=>{
    lost.push(id);db.prepare('DELETE FROM file_availability_proofs WHERE episode_id=?').run(Math.ceil(id/width));
   }})();
   assert.ok(calls<=32,'bounded stat calls '+calls);
  }
 }
 return {run,db,lost,seen,denied,result:()=>last};
}
for(const list of [[1],[1,2,3,4],[1,3,5,6]])test('same mount survives removal '+list,async t=>{
 const f=fixture(t,6,1,new Set(list));await f.run(40);
 assert.deepEqual(f.lost.sort(),list);
});
for(const [n,w] of [[12,4],[1,96],[25,5]])test('persistent component sweep '+n+' x '+w,async t=>{
 const f=fixture(t,n,w,new Set());await f.run(40);
 assert.equal(f.seen.size,n*w);f.seen.clear();await f.run(40);assert.equal(f.seen.size,n*w);
});
test('a missing final component is withdrawn independently',async t=>{
 const f=fixture(t,12,4,new Set([47]));await f.run(40);
 assert.deepEqual(f.lost,[47]);assert.equal(f.db.prepare('select count(*) n from file_availability_proofs').get().n,11);
});
for(const n of [1,6])test('empty mountpoint or inaccessible controls never establish loss '+n,async t=>{
 const f=fixture(t,n,1,new Set([1,2,3,4]));f.denied.add(5);f.denied.add(6);
 await f.run(40);assert.deepEqual(f.lost,[]);
});

test('sweep has a finite end under appends and inaccessible pending work',async t=>{
 const f=fixture(t,90,1,new Set([1,2,3,4,5]));
 await f.run(1);
 for(const id of [1,2,3,4])f.denied.add(id);
 for(let i=0;i<6;i++){
  f.db.exec('INSERT INTO file_availability_proofs SELECT * FROM file_availability_proofs LIMIT 32');
  await f.run(1);
 }
 assert.ok(f.seen.has(90));assert.ok(f.lost.includes(5));
});
test('repeated production-size passes inspect the tail after restart',async t=>{
 const f=fixture(t,15409,1,new Set());
 const start=performance.now();
 for(let i=0;i<2;i++){
  f.seen.clear();await f.run(514);
  assert.equal(f.seen.size,15409);
 }
 t.diagnostic('Two passes over 15409 synthetic paths in '+Math.round(performance.now()-start)+'ms');
});
test('cursor progress does not certify unavailable and unmapped files',async t=>{
 const f=fixture(t,30,1,new Set());
 f.db.exec('DELETE FROM plex_part_candidates WHERE part_id=3');f.denied.add(5);
 await f.run(1);
 const get=()=>f.db.prepare('SELECT pos FROM physical_cursor WHERE id=1').get().pos;
 assert.equal(get(),30);
 const status=f.result();
 assert.equal(status.probes,29);
 t.diagnostic(JSON.stringify({cursor:get(),...status,queue:f.db.prepare('SELECT count(*) n FROM physical_pending').get().n}));
 assert.equal(status.sweep.traversed,30);
 assert.equal(status.sweep.verified,28);
 assert.equal(status.sweep.unmapped,1);
 assert.equal(status.sweep.inaccessible,1);
 assert.deepEqual(f.lost,[]);
 f.denied.clear();
 f.db.exec("INSERT INTO plex_part_candidates VALUES(2,3,3,'/data/a/3','1:3:1')");
 await f.run(1);
 assert.equal(f.result().sweep.verified,30);
 assert.equal(f.result().previous.verified,28);
});

test('a distinct path for one file cannot hide behind a successful first stat',async t=>{
 const f=fixture(t,2,1,new Set());
 f.db.exec(`UPDATE file_availability_proofs SET components_json='[{"fileId":1,"partId":2}]' WHERE part_id=2;
  INSERT INTO file_availability_proofs SELECT * FROM file_availability_proofs WHERE part_id=1`);
 f.denied.add(2);
 await f.run(2);
 assert.ok(f.seen.has(2));
 const {sweep}=f.result();
 assert.equal(sweep.inaccessible,1);assert.equal(sweep.duplicate,1);assert.equal(sweep.verified,1);
 assert.deepEqual(f.lost,[]);
});
test('bounded restart accounting for a multipart proof with a pending component',async t=>{
 const f=fixture(t,1,96,new Set());
 physicalRenewal({db:f.db});
 f.db.exec("INSERT INTO physical_pending VALUES(2,1,'{}',0,'control',0,900000)");
 await f.run(4);
 const r=f.result();
 assert.equal(r.sweep.verified,95);assert.equal(r.sweep.deferred,1);
 assert.equal(r.sweep.traversed,96);assert.equal(r.pending,1);
 assert.equal(r.sweep.turns,4);assert.equal(r.sweep.completed,240000);
 assert.equal(r.sweep.partial,false);
});
test('an inherited cursor counts only the observed tail',async t=>{
 const f=fixture(t,60,1,new Set());
 await f.run(1);f.db.exec('DELETE FROM physical_coverage');
 await f.run(1);
 assert.equal(f.result().sweep.partial,true);
 assert.equal(f.result().sweep.verified,30);
 await f.run(2);
 assert.equal(f.result().sweep.verified,60);
 assert.equal(f.result().previous.partial,true);
});

test('same-size scalar drift nominates immediately and a missed refresh still withdraws and retries',async t=>{
 const f=fixture(t,27,1,new Set());
 f.db.exec("UPDATE file_availability_proofs SET components_json=NULL; UPDATE plex_part_candidates SET candidate_key='1:'||(100+part_id)||':1' WHERE part_id>1");
 const queued=()=>f.db.prepare('SELECT file_id FROM file_backfill_priority').all().map(x=>x.file_id);
 await f.run(1);
 const first=queued();
 assert.ok(first.length>0 && first.length<=10);
 assert.deepEqual(f.lost,[]);
 // Leave one failed refresh. A new, independent proof supersedes each other pending observation.
 const failed=first[0];
 for(const id of first.slice(1)){
   f.db.prepare("UPDATE plex_part_candidates SET candidate_key='1:'||part_id||':1' WHERE part_id=?").run(id);
   f.db.prepare('UPDATE file_availability_proofs SET verified_ms=20 WHERE file_id=?').run(id);
 }
 f.db.exec('DELETE FROM file_backfill_priority');
 await f.run(1);
 assert.deepEqual(f.lost,[failed]);
 assert.ok(first.slice(1).every(id=>!queued().includes(id)));
 assert.ok(queued().includes(failed));
 await f.run(1);
 assert.ok(queued().includes(failed));
});
test('absent, resized and composite paths cannot nominate early',async t=>{
 const f=fixture(t,5,1,new Set([1]));
 f.db.exec("UPDATE file_availability_proofs SET components_json=NULL WHERE file_id IN (1,2); UPDATE plex_part_candidates SET candidate_key='1:8:2' WHERE part_id=2; UPDATE plex_part_candidates SET candidate_key='1:7:1' WHERE part_id=3");
 await f.run(1);
 assert.equal(f.db.prepare('SELECT count(*) n FROM file_backfill_priority').get().n,0);
});
