import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, statSync, renameSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReviewedWitness, reviewedIdentities, readIdentityReviews } from '../src/availability/reviewed-identities.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';

const order=[25,1,2,7,3,10,9,11,28,4,27,26,5,6,8,12,13,14,15,16,17,18,19,20,21,22,23,24];
const source=(file,anime,registered)=>({file,anime,registered,part:file,media:file,library:10,
  rating:500+file,path:'/public/'+file, stamp:'1:'+file+':10:20',segments:['Story '+file]});
const episode=(number,...parts)=>({episodeId:100+number,number,count:parts.length,parts});
const chronology=()=>({anidbId:2,evidence:'Embedded episode title and dialogue markers',
  sources:order.map((n,i)=>source(i+1,i<14?1:2,i<14?i+1:101+i-14)),
  episodes:order.map((n,i)=>episode(n,[i+1,1]))});
const grouped=()=>({anidbId:2,evidence:'Four stories verified independently',
  sources:[1,2].map(i=>({...source(i,2,300+i),alternate:true,segments:['First','Second']})),
  episodes:[episode(6,[1,1],[2,2]),episode(8,[2,1],[1,2])]});
const proof={state:'available',unique:true,verifiedAtMs:300};
const options={index:()=>({regularEpisodes:order.map(number=>({id:100+number,number})),alternateIds:[301,302]}),
  sections:new Set([10]),trusted:()=>true,witness:()=>proof};
const target=episodeId=>({anidbId:2,episodeId});
const view=(edition,overrides)=>reviewedIdentities({...options,editions:[edition],...overrides});

test('14 original and 14 new releases resolve to 28 distinct chronological destinations, preserving original order',()=>{
  const v=view(chronology()), entries=new Map(), raw=new Set(Array.from({length:14},(_,i)=>101+i));
  assert.equal(v.project(2,raw,entries).size,28);
  order.forEach((n,i)=>assert.deepEqual(entries.get(100+n),[[10,501+i]]));
  assert.deepEqual(v.resolve(target(123)).destinations,[{libraryId:10,keys:[527]}]);
  assert.deepEqual(v.resolve(target(113)).destinations,[{libraryId:10,keys:[517]}]);
  const original=new Set(order.slice(0,14));
  assert.equal(v.project(1,original),original);
  assert.equal(original.size,14);
  assert.equal(v.resolve(target(999)),null);
});

test('regrouping uses both files, with opposite entry orders and no partial positives',()=>{
  const v=view(grouped());
  assert.deepEqual(v.resolve(target(106)).destinations[0].keys,[501,502]);
  assert.deepEqual(v.resolve(target(108)).destinations[0].keys,[502,501]);
  assert.equal(v.resolve(target(108)).grouped,true);
  for(const state of ['unknown','absent']) {
    const partial=view(grouped(),{witness:s=>s.file===2?{state}:proof});
    assert.deepEqual([...partial.project(2,new Set([106,108,301]))],[301]);
    assert.equal(partial.resolve(target(108)).state,'unknown');
  }
});

test('fail closed on conflicts, duplicate segments, empty review, incomplete or mixed groups',()=>{
  for(const change of [
    e=>e.sources[0].library++,e=>e.episodes[0].parts.pop(),e=>e.episodes[1].parts[1]=[1,1],
    e=>e.sources[1].rating=e.sources[0].rating,e=>e.sources[0].segments.push('Extra'),
    e=>e.episodes.push(e.episodes[0]),e=>e.evidence='',e=>e.sources[0].stamp='invalid',
  ]) {const e=grouped();change(e);assert.throws(()=>view(e));}
  assert.throws(()=>view(grouped(),{editions:[grouped(),grouped()]}));
});

test('withdrawals, outages, catalogue changes and restricted sections suppress disputed raw positives only',()=>{
  for(const change of [{trusted:()=>false},{sections:new Set()},{index:()=>null},{witness:()=>({state:'unknown'})}])
    assert.deepEqual([...view(chronology(),change).project(2,new Set([113,999]))],[999]);
  const v=view(chronology(),{witness:s=>s.file===17?{state:'absent'}:proof});
  assert.equal(v.project(2,new Set([113])).size,27);
  assert.equal(v.resolve(target(113)).state,'absent');
  assert.equal(v.resolve(target(123)).state,'available');
  assert.deepEqual(view(grouped(),{witness:()=>({...proof,unique:false})}).resolve(target(106)).destinations,[]);
});

test('real proof join after restart, modified physical identity, ambiguity and confirmed absence',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'review-identity-')));
  const dbPath=join(root,'test.sqlite'),path=join(root,'1');
  let db=new DatabaseSync(dbPath);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  writeFileSync(path,'fixture');
  const st=statSync(path,{bigint:true}),key=[st.dev,st.ino,st.size].join(':');
  const s={...source(1,1,1),stamp:key+':'+st.mtimeNs};
  const editions=[{anidbId:2,evidence:'Verified test fixture',sources:[s],episodes:[episode(1,[1,1])]}];
  const sha256=createHash('sha256').update(JSON.stringify(editions)).digest('hex');
  const install=hash=>writeFileSync(dbPath+'.identities.json',JSON.stringify({version:1,sha256:hash,editions}));
  assert.deepEqual(readIdentityReviews(dbPath),[]);
  install('invalid');assert.throws(()=>readIdentityReviews(dbPath));install(sha256);
  db.exec(`CREATE TABLE file_availability_proofs(anidb_id,episode_id,file_id,library_id,rating_key,part_id,verified_ms,components_json);
    INSERT INTO file_availability_proofs VALUES (1,1,1,10,501,1,300,NULL);
    CREATE TABLE shoko_inventory_files(file_id,state,updated);
    INSERT INTO shoko_inventory_files VALUES (1,'linked','a');
    CREATE TABLE shoko_inventory_pairs(file_id,anidb_id,episode_id);
    INSERT INTO shoko_inventory_pairs VALUES(1,1,1);
    CREATE TABLE shoko_inventory_file_hints(file_id,updated,size,paths_json);
    INSERT INTO shoko_inventory_file_hints VALUES (1,'a',7,'["/public/1"]');
    CREATE TABLE plex_card_observations(library_id,rating_key,kind,identity_signature);
    INSERT INTO plex_card_observations VALUES(10,501,'episode',NULL);
    CREATE TABLE plex_part_candidates(library_id,rating_key,part_id,file_size,plex_path,candidate_key);`);
  db.prepare("INSERT INTO plex_part_candidates VALUES(10,501,1,7,'/public/1',?)").run(key);
  const p=[1,7,'/public/1',null,null,null,key,null,null,null,1,false];
  const set=parts=>db.prepare('UPDATE plex_card_observations SET identity_signature=?').run(JSON.stringify(['episode',parts]));
  set([p]);
  const mount={appRoot:'/public',localRoot:root};
  let time=310;
  const open=()=>reviewedIdentities({...options,editions:readIdentityReviews(dbPath),
    witness:createReviewedWitness({db,plex:{shokoMount:mount,plexMounts:[mount]},now:()=>time,lifetime:100})});
  let v=open();
  const result=()=>v.resolve(target(101));
  assert.equal(result().state,'available');
  db.close();db=new DatabaseSync(dbPath);v=open();
  assert.equal(result().state,'available');
  set([p,[2]]);assert.deepEqual(result().destinations,[]);set([p]);
  renameSync(path,path+'-new');
  db.exec(`UPDATE shoko_inventory_file_hints SET paths_json='["/public/1-new"]';
   UPDATE plex_card_observations SET rating_key=909;
   UPDATE plex_part_candidates SET rating_key=909,part_id=909,plex_path='/public/1-new';
   UPDATE file_availability_proofs SET rating_key=909,part_id=909`);
  set([[909,7,'/public/1-new',null,null,null,key,null,null,null,999,false]]);
  assert.deepEqual(result().destinations,[{libraryId:10,keys:[909]}]);
  // A supported link now agrees directly with the reviewed story.
  db.exec('DELETE FROM shoko_inventory_pairs');
  assert.equal(result().state,'unknown');
  db.exec('INSERT INTO shoko_inventory_pairs VALUES(1,2,101)');
  assert.equal(result().state,'unknown','Relay and Plex proof still stale');
  db.exec('UPDATE file_availability_proofs SET anidb_id=2,episode_id=101');
  db.close();db=new DatabaseSync(dbPath);v=open();
  assert.deepEqual(result().destinations,[{libraryId:10,keys:[909]}]);
  assert.equal(result().sources[0].registered,101);
  db.exec('INSERT INTO shoko_inventory_pairs VALUES(1,2,102)');
  assert.equal(result().state,'unknown','ambiguous reassociation');
  db.exec('DELETE FROM shoko_inventory_pairs;INSERT INTO shoko_inventory_pairs VALUES(1,1,1);UPDATE file_availability_proofs SET anidb_id=1,episode_id=1');
  renameSync(path+'-new',path);
  db.exec(`UPDATE shoko_inventory_file_hints SET paths_json='["/public/1"]';
   UPDATE plex_card_observations SET rating_key=501;
   UPDATE plex_part_candidates SET rating_key=501,part_id=1,plex_path='/public/1';
   UPDATE file_availability_proofs SET rating_key=501,part_id=1`);set([p]);
  time=400;assert.equal(result().state,'unknown');time=310;
  const submit=createHeldRequestSubmitter({ledger:{findSubmission:()=>null,submit:()=>({state:'accepted'})},confirmKnownTitle:async()=>true,
    authorizeRequester:()=>({active:true,adultAllowed:true}),now:()=>Date.parse('2026-12-01'),today:()=> '2026-12-01',
    recentlyAvailable:()=>result().state==='unknown'?'identity_pending':result().state==='available',
    loadDetail:async()=>({state:'details',anidbId:2,title:'Fixture',kind:'series',restricted:false,complete:true,page:1,
      total:1,nextPage:null,airDate:'2022-01-01',endDate:'2022-01-01',episodeCount:1,
      episodes:[{id:101,number:1,type:'Episode',title:'One',airDate:'2022-01-01'}]})});
  const request=()=>submit({requesterId:1,anidbId:2,scope:'episodes',episodeIds:[101],requestKey:'identity-check'});
  assert.equal((await request()).reason,'already_available');
  renameSync(path,path+'.original');writeFileSync(path,'changed');
  assert.equal(result().state,'unknown');
  assert.equal((await request()).reason,'availability_unverified');
  rmSync(path);assert.equal(result().state,'unknown');
  renameSync(path+'.original',path);assert.equal(result().state,'available');
  // Allocate while the first file still exists. Linux may immediately reuse
  // its inode and a collision must remain held even after a publication.
  const next=join(root,'2');writeFileSync(next,'another');
  assert.equal(v.independent(target(101),2,key),false);
  renameSync(path,path+'.kept');
  db.exec("DELETE FROM file_availability_proofs;DELETE FROM shoko_inventory_pairs;UPDATE shoko_inventory_files SET state='unverified'");
  assert.equal(result().state,'unknown');
  db.exec('DELETE FROM plex_part_candidates');
  assert.equal(result().state,'absent');
  assert.equal((await request()).state,'accepted');
  const ns=statSync(next,{bigint:true}),newKey=[ns.dev,ns.ino,ns.size].join(':');
  const {openRequestLedger}=await import('../src/requests/request-ledger.mjs');
  const {openAcquisitionLedger}=await import('../src/acquisition/acquisition-ledger.mjs');
  const {openPureMoveLedger}=await import('./helpers/historical-pure-move-ledger.mjs');
  const {openShokoRescanLedger}=await import('./helpers/historical-shoko-rescan-ledger.mjs');
  const requests=openRequestLedger(dbPath),acquisitions=openAcquisitionLedger(dbPath);
  const {requestId}=requests.submit({requesterId:1,requestKey:'replacement',nowMs:100,
    intent:{state:'ready',anidbId:2,kind:'series',monitorFuture:false,episodeIds:[101]}});
  const candidate={indexerId:7,guid:'replacement'},torrentHash='a'.repeat(40);
  const {attemptId}=acquisitions.reserve({requestId,candidate,episodeIds:[101],nowMs:200});
  acquisitions.bindPreparedTorrent({attemptId,candidate,hash:torrentHash,nowMs:201});
  acquisitions.beginDispatch({attemptId,nowMs:202});
  acquisitions.recordTorrent({attemptId,hash:torrentHash,nowMs:203});
  acquisitions.beginStart({attemptId,hash:torrentHash,manifestDigest:'c'.repeat(64),nowMs:204});
  requests.close();acquisitions.close();
  const fileName='new.mkv',file={name:fileName,episodeIds:[101],dev:String(ns.dev),ino:String(ns.ino),size:7,mtimeNs:String(ns.mtimeNs)};
  let moves=openPureMoveLedger(dbPath);
  assert.equal(moves.recordIntent({attemptId,torrentHash,stagingRoot:join(root,torrentHash),
    holdingPath:join(root,'negev-'+attemptId+'-'+torrentHash.slice(0,16)),files:[file],nowMs:205}).state,'recorded');
  moves.markPrepared({attemptId,nowMs:206});
  moves.close();
  moves=openPureMoveLedger(dbPath);
  const ed2k='A'.repeat(32);
  assert.equal(moves.beginPublish({attemptId,nowMs:207,registrations:[{name:fileName,ed2k}]}).state,'publish_unknown');
  moves.close();moves=openPureMoveLedger(dbPath);
  assert.equal(moves.markPublished({attemptId,nowMs:208}).state,'published_observed');
  moves.close();
  const links=openShokoRescanLedger(dbPath);
  try{
    assert.equal(links.listDue({nowMs:300209})[0].manifest.files[0].registeredEd2k,ed2k);
    assert.equal(links.observeFile({attemptId,fileName,fileId:2,nowMs:210}).state,'observed');
    assert.equal(links.markLinked({attemptId,fileName,fileId:2,nowMs:211}).state,'linked');
  }finally{links.close();}
  db.exec(`
    INSERT INTO file_availability_proofs VALUES(2,101,2,10,502,2,300,NULL);
    INSERT INTO shoko_inventory_files VALUES(2,'linked','b');
    INSERT INTO shoko_inventory_pairs VALUES(2,2,101);
    INSERT INTO shoko_inventory_file_hints VALUES(2,'b',7,'["/public/2"]');
    UPDATE plex_card_observations SET rating_key=502`);
  set([[2,7,'/public/2',null,null,null,newKey,null,null,null,22,false]]);
  db.prepare("INSERT INTO plex_part_candidates VALUES(10,502,2,7,'/public/2',?)").run(newKey);
  const {manifest_json:raw,manifest_digest:hash}=db.prepare('SELECT * FROM pure_move_intents').get();
  const manifest=JSON.parse(raw);
  const write=m=>db.prepare('UPDATE pure_move_intents SET manifest_json=?,manifest_digest=?').run(JSON.stringify(m),createHash('sha256').update(JSON.stringify(m)).digest('hex'));
  v=open();
  assert.deepEqual(result().destinations,[{libraryId:10,keys:[502]}]);
  db.exec('DELETE FROM pure_move_registrations');
  write({...manifest,files:[{...file,registeredEd2k:ed2k}]});
  assert.equal(result().state,'available');
  for(const change of [{episodeIds:[102]},{dev:'999'},{ino:'0'},{size:3},{mtimeNs:'9'},{scope:'bonus'}]){
    write({...manifest,files:[{...file,registeredEd2k:ed2k,...change}]});
    assert.notEqual(result().state,'available');
  }
  write(manifest);
  const save=(name=fileName,ed2k='B'.repeat(32),attempt=attemptId,digest=hash)=>{
    db.prepare('INSERT OR REPLACE INTO pure_move_registrations VALUES(?,?,?)').run(attempt,digest,JSON.stringify([{name,ed2k}]));
  };
  assert.notEqual(result().state,'available');
  assert.throws(()=>save(fileName,undefined,3),/FOREIGN KEY/);assert.notEqual(result().state,'available');
  save('other');assert.notEqual(result().state,'available');
  save(fileName,'invalid');assert.notEqual(result().state,'available');
  save(fileName,undefined,attemptId,'old');assert.notEqual(result().state,'available');
  save();
  db.close();db=new DatabaseSync(dbPath);v=open();
  assert.deepEqual(result().destinations,[{libraryId:10,keys:[502]}]);
  assert.equal((await request()).reason,'already_available');
  db.exec("UPDATE pure_move_registrations SET registrations_json='[]'");
  assert.notEqual(result().state,'available');
  save();
  renameSync(next,next+'.missing');
  assert.notEqual(result().state,'available');
  renameSync(next+'.missing',next);
  db.exec("UPDATE pure_move_intents SET manifest_digest='bad'");
  assert.notEqual(result().state,'available');
  write(manifest);
  renameSync(path+'.kept',path);
  db.exec(`INSERT INTO file_availability_proofs VALUES (1,1,1,10,501,1,300,NULL);
   UPDATE shoko_inventory_files SET state='linked' WHERE file_id=1;
   INSERT INTO shoko_inventory_pairs VALUES(1,1,1)`);
  db.prepare("INSERT INTO plex_part_candidates VALUES(10,501,1,7,'/public/1',?)").run(key);
  db.prepare("INSERT INTO plex_card_observations VALUES(10,501,'episode',?)").run(JSON.stringify(['episode',[p]]));
  assert.deepEqual(result().destinations,[{libraryId:10,keys:[501]}]);
  assert.equal((await request()).reason,'already_available');
});
