import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync,backup} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

function requireTrue(value){ if(!value)throw Error('Invalid or incomplete backup'); }
function digest(file){
  requireTrue(fs.lstatSync(file).isFile());
  const hash=createHash('sha256'),chunk=Buffer.alloc(1024*1024);
  const fd=fs.openSync(file,'r');
  try {for(let n;(n=fs.readSync(fd,chunk,0,chunk.length,null));) hash.update(chunk.subarray(0,n));}
  finally {fs.closeSync(fd)}
  return hash.digest('hex');
}
function files(root){
  const list=['session.key'];
  if(fs.existsSync(path.join(root,'anime-titles.dat.gz'))) list.push('anime-titles.dat.gz');
  const secrets=path.join(root,'secrets');
  if(fs.existsSync(secrets)){
    requireTrue(fs.lstatSync(secrets).isDirectory());
    for(const name of fs.readdirSync(secrets).sort())list.push('secrets/'+name);
  }
  return list;
}
function fingerprints(root,list){
  return Object.fromEntries(list.map(name=>[name,digest(path.join(root,name))]));
}
function inspect(root){
  const db=new DatabaseSync(path.join(root,'negev.sqlite'),{readOnly:true});
  try{
    requireTrue(db.prepare('pragma integrity_check').get().integrity_check==='ok' && !db.prepare('pragma foreign_key_check').get());
    const schema=db.prepare('select name,sql from sqlite_schema order by type,name').all();
    const counts={};
    for(const table of ['users','requests','request_targets','acquisition_attempts','file_availability_proofs','shoko_rescan_attempts','user_sessions']){
      if(schema.some(s=>s.name===table))counts[table]=db.prepare('select count(*) n from '+table).get().n;
    }
    requireTrue(counts.requests!==undefined);
    return {schema:createHash('sha256').update(JSON.stringify(schema)).digest('hex'),counts};
  }finally{db.close()}
}
function copy(root,out,names){
  fs.mkdirSync(path.join(out,'secrets'),{mode:0o700});
  for(const name of names){
    const dest=path.join(out,name);
    fs.copyFileSync(path.join(root,name),dest,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest,0o600);
  }
}
export async function snapshot(root,out,version=JSON.parse(fs.readFileSync('package.json')).version){
  const names=files(root),before=fingerprints(root,names);
  fs.mkdirSync(out,{mode:0o700});
  const db=new DatabaseSync(path.join(root,'negev.sqlite'),{readOnly:true,timeout:5000});
  try{await backup(db,path.join(out,'negev.sqlite'),{rate:256});}finally{db.close()}
  copy(root,out,names);
  requireTrue(JSON.stringify(before)===JSON.stringify(fingerprints(root,files(root))));
  const result={version,createdMs:Date.now(),...inspect(out),hashes:{...before,'negev.sqlite':digest(path.join(out,'negev.sqlite'))}};
  fs.writeFileSync(path.join(out,'manifest.json'),JSON.stringify(result),{mode:0o600,flag:'wx',flush:true});
  return verify(out);
}
export function verify(root){
  const {hashes,version,createdMs,schema,counts}=JSON.parse(fs.readFileSync(path.join(root,'manifest.json')));
  const actual=fingerprints(root,[...files(root),'negev.sqlite']);
  requireTrue(JSON.stringify(actual)===JSON.stringify(hashes));
  requireTrue(JSON.stringify(inspect(root))===JSON.stringify({schema,counts}));
  return {version,createdMs,schema,counts};
}
export function restore(root,out){
  verify(root);
  fs.mkdirSync(out,{mode:0o700});
  copy(root,out,[...files(root),'negev.sqlite','manifest.json']);
  return verify(out);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [action,root,out]=process.argv.slice(2);
  const fn={snapshot,verify,restore};
  try{
    requireTrue(Object.hasOwn(fn,action));
    console.log(JSON.stringify(await fn[action](root,out)));
  }catch{console.error('Backup operation failed. Preserve the previous verified snapshot.');process.exitCode=1;}
}
