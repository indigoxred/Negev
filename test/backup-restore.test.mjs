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
 operations(db);
 const receipt=attest(copy);
 assert.throws(()=>record(src,{...receipt,signature:'0'.repeat(64)},receipt.fields[0]));
 assert.throws(()=>record(src,receipt,'wrong'));
 record(src,receipt,receipt.fields[0]);record(src,receipt,receipt.fields[0]);
 assert.equal(db.prepare("SELECT count(*) n FROM operational_events WHERE action='restore_test'").get().n,1);
 assert.throws(()=>restore(dest,copy));
 assert.throws(()=>restore(dest,src));
 await assert.rejects(snapshot(src,dest));
 fs.appendFileSync(path.join(dest,'secrets','provider'),'tampered');
 assert.throws(()=>verify(dest));
 }finally{db.close()}
});
