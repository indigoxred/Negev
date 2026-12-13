import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verify } from './backup.mjs';

function sign(root,fields){
  return createHmac('sha256',readFileSync(path.join(root,'session.key')))
    .update('negev/isolated-restore/v1\0').update(JSON.stringify(fields)).digest();
}
// Only the isolated verifier reads restored data. Its receipt contains
// neither a reusable session credential nor any backup material.
export function attest(restored){
  const {version,createdMs,schema}=verify(restored);
  const fields=[version,createdMs,Date.now(),schema];
  return {fields,signature:sign(restored,fields).toString('hex')};
}
export function record(root,{fields,signature},expected){
  if(!Array.isArray(fields)||fields.length!==4||fields[0]!==expected||
    !fields.slice(1,3).every(Number.isSafeInteger)||fields[1]>fields[2]||
    fields[2]>Date.now()+5000||Date.now()-fields[2]>300000||
    !/^[0-9a-f]{64}$/.test(signature)||!timingSafeEqual(sign(root,fields),Buffer.from(signature,'hex')))
    throw Error('Invalid restore receipt');
  const db=new DatabaseSync(path.join(root,'negev.sqlite'),{timeout:5000});
  try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='operational_events'").get())throw Error('Missing audit log');
    db.prepare(`INSERT INTO operational_events(at,category,action,outcome)
      SELECT ?,'configuration','restore_test','verified'
      WHERE NOT EXISTS(SELECT 1 FROM maintenance_status WHERE action='restore_test' AND at>=?)`)
      .run(fields[2],fields[2]);
  }finally{db.close()}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [, ,action,root]=process.argv;
    if(action==='attest')console.log(JSON.stringify(attest(root)));
    else if(action==='record')record(root,JSON.parse(readFileSync(0,'utf8')),JSON.parse(readFileSync('package.json')).version);
    else throw Error();
  }catch{console.error('Restore test receipt could not be verified');process.exitCode=1}
}
