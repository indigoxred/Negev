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
 async function run(turns){
  for(let i=0;i<turns;i++){
   calls=0;at+=60000;
   await physicalRenewal({plex:{plexMount:{appRoot:'/data',localRoot:'/mnt'}},db,now:()=>at,inspect,invalidate:id=>{
    lost.push(id);db.prepare('DELETE FROM file_availability_proofs WHERE episode_id=?').run(Math.ceil(id/width));
   }})();
   assert.ok(calls<=32,'bounded stat calls '+calls);
  }
 }
 return {run,db,lost,seen,denied};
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
