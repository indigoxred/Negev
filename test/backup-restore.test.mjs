import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {snapshot,restore,verify} from '../src/admin/backup.mjs';
test('WAL snapshot restores independently and refuses collisions, drift and altered secrets',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'negev-backup-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const src=path.join(root,'data'),dest=path.join(root,'backup'),copy=path.join(root,'restored');
 fs.mkdirSync(src);fs.mkdirSync(path.join(src,'secrets'));
 fs.writeFileSync(path.join(src,'session.key'),Buffer.alloc(32,1));
 fs.writeFileSync(path.join(src,'secrets','provider'),'test');
 const db=new DatabaseSync(path.join(src,'negev.sqlite'));
 try{
 db.exec('pragma journal_mode=wal;create table requests(id integer primary key);insert into requests values(72)');
 await snapshot(src,dest);
 db.exec('delete from requests');
 assert.equal(verify(dest).counts.requests,1);
 restore(dest,copy);
 const {attest,record}=await import('../src/admin/restore-receipt.mjs');
 const {operations}=await import('../src/acquisition/operations.mjs');
 const ops=operations(db);
 const {mark}=await import('../src/admin/maintenance.mjs');
 for(const key of ['backup_attempt','backup_failed','backup_integrity','backup_success','restore_failed'])mark(src,key);
 assert.throws(()=>mark(src,'restore_test'));
 assert.equal(ops.events('backup').length,5);
 const receipt=attest(copy);
 assert.throws(()=>record(src,{...receipt,signature:'0'.repeat(64)},receipt.fields[0]));
 assert.throws(()=>record(src,receipt,'wrong'));
 record(src,receipt,receipt.fields[0]);record(src,receipt,receipt.fields[0]);
 assert.equal(db.prepare("SELECT count(*) n FROM operational_events WHERE action='restore_test'").get().n,1);
 for(let i=0;i<1001;i++)ops.record('request','updated',1,2,'ok');
 record(src,receipt,receipt.fields[0]);
 assert.equal(ops.events('backup').length,0);
 const status=db.prepare('SELECT * FROM maintenance_status').all();
 assert.equal(status.length,6);
 assert.equal(status.find(r=>r.action==='restore_test').at,receipt.fields[2]);
 assert.throws(()=>restore(dest,copy));
 assert.throws(()=>restore(dest,src));
 await assert.rejects(snapshot(src,dest));
 fs.appendFileSync(path.join(dest,'secrets','provider'),'tampered');
 assert.throws(()=>verify(dest));
 }finally{db.close()}
});


test('manual operations cannot reset daily backup status after rotation and restart',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'daily-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const {operations}=await import('../src/acquisition/operations.mjs');
 const {mark}=await import('../src/admin/maintenance.mjs');
 const open=()=>new DatabaseSync(path.join(root,'negev.sqlite'));
 let db=open();
 try{
  db.exec("CREATE TABLE users(id); CREATE TABLE operational_events(id INTEGER PRIMARY KEY,at INTEGER,category TEXT,action TEXT,actor INTEGER,object INTEGER,outcome TEXT);CREATE TRIGGER maintenance_record AFTER INSERT ON operational_events BEGIN SELECT 1; END;");
  const ops=operations(db);
  mark(root,'daily_success');
  const at=ops.overview().maintenance.daily_success.at;
  for(const key of ['daily_attempt','daily_integrity','daily_failed','daily_restore_failed','daily_retention_failed','backup_success'])mark(root,key);
  assert.equal(ops.events('backup').length,7);
  for(let i=0;i<1001;i++)ops.record('request','updated',1,2,'ok');
  db.close();db=open();
  const state=operations(db).overview().maintenance;
  assert.equal(state.daily_success.at,at);
  assert.equal(state.daily_retention_failed.outcome,'failed');
  assert.equal(state.daily_restore_failed.outcome,'failed');
 }finally{db.close()}
});
