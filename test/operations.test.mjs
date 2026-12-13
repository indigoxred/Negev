import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {capacity, operations, commitments} from '../src/acquisition/operations.mjs';
test('shared disk reservations, exhaustion, mount loss, recovery and stale readings',()=>{
 const roots=[1,2,3].map(()=>({device:'a',free:1000,headroom:100}));
 const check=(n,paths=roots,age=1)=>capacity({paths,at:1},n,1+age,true);
 assert.equal(check(900),null);
 assert.equal(check(901),'storage_low');
 assert.equal(check(1,roots.slice(1)),'storage_unavailable');
 assert.equal(check(1,roots,31000),'storage_unavailable');
 assert.equal(check(900),null);
 assert.equal(check(1,[...roots.slice(1),{...roots[0],device:'b'}]),'storage_unavailable');
});
test('in-flight selections survive reopening and shared files count once',()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE acquisition_attempts(id,status,request_id);
 CREATE TABLE acquisition_torrent_selections(attempt_id,torrent_hash,manifest_json,excluded_json);
 CREATE TABLE acquisition_releases(attempt_id); CREATE TABLE acquisition_retirements(attempt_id);
 CREATE TABLE pure_move_intents(attempt_id);
 INSERT INTO acquisition_attempts VALUES(1,'dispatch_unknown',1),(2,'reserved',2);
 INSERT INTO acquisition_torrent_selections VALUES(1,'a','[{"name":"a","size":300},{"name":"skip","size":400}]','["skip"]'),
 (2,'b','[{"name":"a","size":300}]','[]');`);
 assert.equal(commitments(db,2),600);
 db.exec("UPDATE acquisition_torrent_selections SET torrent_hash='a'");
 assert.equal(commitments(db,2),300);
 db.exec("INSERT INTO pure_move_intents VALUES(1)");
 assert.equal(commitments(db,null),0);
 db.close();
});
test('event history is bounded, filterable and omits payloads',()=>{
 const db=new DatabaseSync(':memory:');
 const ops=operations(db);
 for(let i=0;i<1100;i++)ops.record('account','change',3,4,'ok',{password:'secret'});
 assert.equal(db.prepare('select count(*) n from operational_events').get().n,1000);
 assert.equal(ops.events('account').length,100);
 assert.equal(ops.events('configuration').length,0);
 assert.ok(!JSON.stringify(ops.events()).includes('secret'));
 db.close();
});
