import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {physicalRenewal} from '../src/availability/physical-renewal.mjs';

function scope(t,mode){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE file_availability_proofs(file_id,library_id,rating_key,part_id,components_json);
 CREATE TABLE shoko_inventory_pairs(file_id,anidb_id,episode_id);
 CREATE TABLE file_backfill_priority(file_id INTEGER PRIMARY KEY);
 CREATE TABLE plex_part_candidates(library_id,rating_key,part_id,plex_path,candidate_key);
 CREATE TABLE shoko_inventory_file_hints(file_id,paths_json);
 CREATE TABLE physical_cursor(id INTEGER PRIMARY KEY,pos INTEGER);
 INSERT INTO physical_cursor VALUES(2,0);
 INSERT INTO file_availability_proofs VALUES(1,1,10,1,NULL);
 INSERT INTO plex_part_candidates VALUES(1,10,1,'/a/show/one','1:3:7');`);
 const insert=()=>db.prepare("INSERT INTO plex_part_candidates VALUES(?,20,2,?,?)").run(mode==='libraries'?2:1,
   mode==='mounts'?'/b/show/two':'/a/show/two',mode==='hardlink'?'1:3:7':'1:4:7');
 if(mode!=='single')insert();
 const plex={plexMounts:['a','b'].map(k=>({appRoot:'/'+k,localRoot:'/disk/'+k}))};
 const state={db,plex,insert,loss:0,missing:false};
 let clock=0;
 const inspect=async path=>{
   const name=path.split(/[\\/]/).pop();
   if(name==='one'&&state.mutate){state.mutate();state.mutate=null;}
   if((name==='one'&&state.missing)||(name==='show'&&state.noDir))
     throw Object.assign(Error(),{code:state.error??'ENOENT'});
   if(name==='one'||name==='two')return {isFile:()=>true,dev:1,ino:name==='one'?state.ino??3:mode==='hardlink'?3:4,size:7};
   return {isDirectory:()=>true,dev:1,ino:name==='show'?state.parent??2:state.root??1};
 };
 state.run=async turns=>{while(turns--){
   clock+=60000;
   const r=await physicalRenewal({db,plex,now:()=>clock,inspect,invalidate:id=>{
    assert.equal(id,1);state.loss++;db.exec('DELETE FROM file_availability_proofs WHERE file_id=1');
   }})();
   state.report=r;
   assert.ok(r.probes<=32);
 }};
 return state;
}
for(const mode of ['single','libraries','mounts','ordinary','hardlink'])test('physical loss in scope '+mode,async t=>{
 const s=scope(t,mode);await s.run(2);s.missing=true;await s.run(40);assert.equal(s.loss,1);
});
for(const mode of ['noDir','parent','root','library','mount','permission','race'])test('hold ambiguous loss '+mode,async t=>{
 const s=scope(t,'single');await s.run(1);s.missing=true;await s.run(1);
 if(mode==='mount')s.plex.plexMounts[0].localRoot='/remapped';
 else if(mode==='library')s.db.exec('UPDATE plex_part_candidates SET library_id=2;UPDATE file_availability_proofs SET library_id=2');
 else if(mode==='permission')s.error='EACCES';
 else if(mode==='race')s.mutate=()=>s.db.exec("UPDATE plex_part_candidates SET plex_path='/a/other/one'");
 else s[mode]=9;
 await s.run(10);assert.equal(s.loss,0);
});
test('last independent candidate acquires a fresh directory witness after peer removal',async t=>{
 const s=scope(t,'ordinary');await s.run(1);s.db.exec('DELETE FROM plex_part_candidates WHERE part_id=2');
 await s.run(1);s.missing=true;await s.run(1);s.missing=false;await s.run(1);assert.equal(s.loss,0);
 s.ino=7;await s.run(3);assert.equal(s.loss,1);
});
test('overlapping mappings are observable and never count as successful stats',async t=>{
 const f=scope(t,'single');
 f.plex.plexMounts.push({appRoot:'/a',localRoot:'/different'});
 await f.run(2);assert.equal(f.report.sweep.ambiguous,1);assert.equal(f.report.probes,0);
 assert.equal(f.report.sweep.verified,0);assert.equal(f.loss,0);
 f.plex.plexMounts.pop();await f.run(1);assert.equal(f.report.sweep.verified,1);
 f.missing=true;f.error='EPERM';await f.run(1);assert.equal(f.report.sweep.permissionDenied,1);
 assert.equal(f.loss,0);
});
