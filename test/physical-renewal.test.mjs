import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {physicalRenewal} from '../src/availability/physical-renewal.mjs';

test('mount failure, outage and concurrent proof changes cannot authorize a withdrawal',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE file_availability_proofs(file_id,library_id,rating_key,part_id,anidb_id,episode_id,components_json,verified_ms);
 CREATE TABLE shoko_inventory_pairs(file_id,anidb_id,episode_id);
 CREATE TABLE file_backfill_priority(file_id INTEGER PRIMARY KEY);
 CREATE TABLE plex_part_candidates(library_id,rating_key,part_id,plex_path,candidate_key);
 CREATE TABLE shoko_inventory_file_hints(file_id,paths_json);
 INSERT INTO file_availability_proofs VALUES(1,2,3,4,5,6,NULL,10),(2,2,7,8,5,6,NULL,10);
 INSERT INTO plex_part_candidates VALUES(2,3,4,'/data/one','1:1:1'),(2,7,8,'/data/two','1:2:1')`);
 let at=1000,mode='mount',calls=0;
 const plex={plexMounts:[{appRoot:'/data',localRoot:'/mounted'}]},lost=[];
 const inspect=async p=>{
   calls++;
   if(mode==='mount')throw Object.assign(Error(),{code:'ENOENT'});
   if(mode==='busy')throw Object.assign(Error(),{code:'EACCES'});
   if(p.endsWith('one')){
     if(mode==='replace')db.exec('UPDATE file_availability_proofs SET verified_ms=11 WHERE file_id=1');
     if(mode!=='healthy')throw Object.assign(Error(),{code:'ENOENT'});
   }
   return {isDirectory:()=>true,isFile:()=>true,dev:1,ino:p.endsWith('two')?2:1,size:1};
 };
 const tick=()=>physicalRenewal({plex,db,now:()=>at+=60000,inspect,invalidate:f=>{
   lost.push(f);db.prepare('DELETE FROM file_availability_proofs WHERE file_id=?').run(f);
 }})();
 for(mode of ['mount','mount','busy','busy','missing','replace','missing','healthy','missing'])await tick();
 assert.deepEqual(lost,[]);
 await tick();assert.deepEqual(lost,[1]);
 assert.equal(db.prepare('SELECT file_id FROM file_availability_proofs').get().file_id,2);
 mode='healthy';await tick();
 assert.equal(db.prepare('SELECT file_id FROM file_backfill_priority').get().file_id,1);
 assert.ok(calls<50);
});
