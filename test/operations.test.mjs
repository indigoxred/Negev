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

import {observeProviders} from '../src/acquisition/operations.mjs';
import {readShokoOneFile} from '../src/availability/shoko-one-file.mjs';
test('Shoko missing exact file is a successful lookup, unknown endpoint is not',async()=>{
 const ops={},baseUrl='http://shoko';
 const fetchImpl=observeProviders(async()=>new Response(null,{status:404}),{Shoko:baseUrl},ops);
 assert.equal((await readShokoOneFile({baseUrl,fileId:42,apiKey:'fixture',includeMissing:true,fetchImpl})).state,'not_found');
 assert.equal(ops.providers()[0].state,'responding');
 await fetchImpl(baseUrl+'/broken');assert.equal(ops.providers()[0].state,'degraded');
});
test('fresh operations retain storage and event history without backup reporting',()=>{
 const db=new DatabaseSync(':memory:'); db.exec('CREATE TABLE users(id)');
 const o=operations(db);
 assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='maintenance_status'").get(),undefined);
 assert.ok(!('maintenance' in o.overview())&&!('backup' in o.overview()));
 o.record('storage','sample',null,null,'ok');
 assert.equal(o.events('storage')[0].action,'sample');
 db.close();
});
test('a routine storage refresh must not clear a blocked reservation',async()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE acquisition_attempts(id,status,request_id);
 CREATE TABLE acquisition_torrent_selections(attempt_id,torrent_hash,manifest_json,excluded_json);
 INSERT INTO acquisition_attempts VALUES(1,'reserved',1),(2,'reserved',2);
 INSERT INTO acquisition_torrent_selections VALUES(1,'a','[{"name":"a","size":800}]','[]'),(2,'b','[{"name":"a","size":900}]','[]');`);
 let free=500;
 const read=async()=>({at:Date.now(),paths:[1,2,3].map(()=>({device:'shared',free,headroom:100}))});
 for(const restart of [false,true]){
 const o=operations(db,read);o.configure(['a','b','c'],true);clearInterval(o.timer);
 if(!restart)for(const i of [1,2])assert.equal(o.check(i,await read()),'storage_low');
 await o.sample();assert.equal(o.storage().reason,'storage_low');
 assert.equal(o.storage().blocked.length,2);
 if(restart){
 free=950;await o.sample();assert.equal(o.storage().blocked.length,1);
 free=1100;await o.sample();assert.equal(o.storage().reason,null);
 }
 }
 db.close();
});

test('event pages retain a stable boundary during insertion and rotation',()=>{
 const db=new DatabaseSync(':memory:');const o=operations(db);
 for(let i=0;i<1000;i++)o.record('storage','waiting',null,i,'storage_low');
 let rows=o.events('storage');o.record('request','changed',null,1,'ok');
 let before=rows.at(-1).id;
 for(let i=0;i<10;i++){
 const next=o.events('storage',before);if(!next.length)break;
 assert.ok(next.every(e=>e.id<before));rows.push(...next);before=next.at(-1).id;
 }
 assert.equal(rows.length,999);assert.equal(new Set(rows.map(r=>r.id)).size,999);db.close();
});

import {readBoundedJson} from '../src/http/bounded-response.mjs';
test('provider outcomes are scoped to the operation and bounded parser',async()=>{
 for(const [name,path] of Object.entries({Shoko:'/api/v3/Episode/AniDB/1/Episode',Plex:'/library/metadata/1',qBittorrent:'/api/v2/torrents/files',Prowlarr:'/1/download?link=abc&file=abc'})){
 const ops={},url='http://local';
 let status=404;
 const send=observeProviders(async()=>{if(!status)throw new DOMException('timeout','TimeoutError');return new Response('invalid',{status})},{[name]:url},ops);
 const state=()=>ops.providers()[0];
 assert.equal(state().state,'unknown');await send(url+path);assert.equal(state().state,'responding');
 await send(url+'/wrong');assert.equal(state().state,'degraded');
 for(const [code,reason] of [[401,'authentication'],[429,'rate_limited'],[503,'outage']]){
 status=code;await send(url+path);assert.equal(state().reason,reason);
 }
 status=200;await assert.rejects(readBoundedJson(await send(url+path),100));
 assert.equal(state().reason,'malformed_response');
 status=0;await assert.rejects(send(url+path));assert.equal(state().reason,'timeout');
 }
});

test('upgrade retires both reporting hooks without touching old receipts or unrelated triggers',()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE users(id);
 CREATE TABLE operational_events(id INTEGER PRIMARY KEY,at INTEGER,category TEXT,action TEXT,actor INTEGER,object INTEGER,outcome TEXT);
 INSERT INTO operational_events VALUES(1,42,'configuration','restore_test',NULL,NULL,'verified');
 CREATE TABLE maintenance_status(action TEXT PRIMARY KEY,at INTEGER,outcome TEXT);
 INSERT INTO maintenance_status VALUES('restore_test',42,'verified');
 CREATE TRIGGER maintenance_record AFTER INSERT ON operational_events BEGIN SELECT 1; END;
 CREATE TRIGGER daily_maintenance_record AFTER INSERT ON operational_events BEGIN SELECT 1; END;
 CREATE TRIGGER unrelated AFTER INSERT ON users BEGIN SELECT 1; END;`);
 operations(db);
 const o=operations(db);
 assert.equal(o.events('configuration')[0].action,'restore_test');
 assert.equal(db.prepare('SELECT at FROM maintenance_status').get().at,42);
 assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' ORDER BY name").all().map(r=>r.name),['operational_bound','unrelated']);
 assert.ok(!('maintenance' in o.overview())&&!('backup' in o.overview()));
 db.close();
});

test('dashboard ignores cancelled, retired, started and completed checks but retains live waits',()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE requests(id,status,cancelled_ms,requester_id);
 INSERT INTO requests VALUES(1,'held',1,1),(2,'held',NULL,1),(3,'held',NULL,1),(4,'held',NULL,1),(5,'held',NULL,1);
 CREATE TABLE acquisition_attempts(id,request_id,status);
 INSERT INTO acquisition_attempts SELECT id,id,'torrent_observed' FROM requests;
 CREATE TABLE acquisition_retirements(attempt_id);
 INSERT INTO acquisition_retirements VALUES(2);
 CREATE TABLE acquisition_starts(attempt_id);
 INSERT INTO acquisition_starts VALUES(3);
 CREATE TABLE acquisition_releases(attempt_id);
 CREATE TABLE acquisition_rejections(attempt_id);
 CREATE TABLE acquisition_stall_retirement_intents(attempt_id,satisfied_checked_ms);
 CREATE TABLE acquisition_request_suspensions(request_id);
 CREATE TABLE start_checks(attempt_id,state,reason,next_due_ms);
 INSERT INTO start_checks SELECT id,'held','metadata_reader_busy',1 FROM requests WHERE id<=4;
 CREATE TABLE acquisition_request_checks(request_id,state,reason,next_due_ms);
 INSERT INTO acquisition_request_checks VALUES(5,'held','request_fully_available',1),(1,'held','provider_unavailable',1);
 CREATE TABLE pure_move_publish_checks(attempt_id,state,reason,next_due_ms);
 CREATE TABLE pure_move_intents(attempt_id,status);
 INSERT INTO pure_move_intents VALUES(5,'prepared');
 INSERT INTO pure_move_publish_checks VALUES(5,'held','extra_identity_unavailable',9223372036854);`);
 const o=operations(db);
 assert.deepEqual(o.issues().map(r=>r.requestId).sort(),[4,5]);
 db.exec("UPDATE pure_move_intents SET status='published_observed'; INSERT INTO acquisition_request_suspensions VALUES(4)");
 assert.deepEqual(o.issues(),[]);db.close();
});
