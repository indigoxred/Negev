import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fixture, NOW, release } from './helpers/season-workflow.mjs';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { nativeRecoverySource } from '../src/web/user-server-config.mjs';

for(const mode of ['opaque','advertised','ordinal','withdraw-before-reserve','withdraw-before-add'])test('signed recovery keeps all twelve claims with '+mode,async t=>{
  const alternate=mode==='ordinal',advertisedFirst=mode==='advertised';
  const title=alternate?'Pale Fortress (2026)':'Example Season 2';
  const ordinal='northern castle 2nd season';
  const label=alternate?'[Team] Northern Castle 2nd Season - 01 [1080p]':'Example Season 2 - 01 [1080p]';
  let activeAlias=true;
  const admin=generateKeyPairSync('ed25519'), witness=generateKeyPairSync('ed25519');
  const key=pair=>pair.publicKey.export({format:'jwk'}).x;
  const hash='a'.repeat(40), registeredEd2k='B'.repeat(32);
  const pin={instance:'c'.repeat(32),actorId:1,requestId:1,attemptId:1,episodeId:1001,
    originalHash:hash,approvalKey:key(admin),witnessKey:key(witness)};
  const numbers=Array.from({length:12},(_,i)=>i+1), episodeIds=numbers.map(i=>1000+i);
  const name=alternate?'Northern Castle 2nd Season - 01 [ABCD1234].mkv':'Example S02E01 [ABCD1234].mkv';
  let registry=null, freshReads=0, failAt=0, current=true;
  let advertised;
  const crowd=Array.from({length:advertisedFirst?8:0},(_,i)=>({...release('other'+i,'[Team'+i+'] Example Season 2 - 01 [1080p]',[1],70),
    names:['Example S02E01 [F012100'+i+'].mkv'],fileSize:200001000+i}));
  const x=await fixture(t,{native:true,completed:true,title,
    aliases:alternate?[title,'Northern Castle (2026)']:[title],
    catalogueAliases:alternate?()=>activeAlias?[ordinal]:[]:undefined,
    episodes:12,requested:numbers,registered:false,prediction:false,readRegisteredIdentity:async({fresh,retainCheck})=>{
      if(fresh && ++freshReads===failAt)return null;
      retainCheck?.(()=>current);
      return registry;
    },
    saveThrough:async({requests,dbPath})=>{
      const accounts=openAccountLedger(dbPath,{now:()=>90});
      const {id}=await accounts.bootstrapAdmin({username:'ReviewAdmin',password:'local-admin-fixture-pass'});
      accounts.close();
      assert.equal(id,1);
      return requests.submit({requesterId:id,requestKey:'desired',nowMs:100,intent:{
        state:'ready',anidbId:42,kind:'series',title,monitorFuture:false,episodeIds}});
    },
    nativeRecovery:(root,now)=>({...nativeRecoverySource(root,JSON.stringify(pin),[102]),now}),
    searchWith:async({query},rows)=>({state:'candidates',items:rows.filter(()=>!alternate||query===ordinal).map(r=>({...r,evidence:'unverified',
      ...(r.guid==='correct'?{infoHash:advertised}:{})}))}),
    items:[{...release('original','Example Season 1 [1080p]',numbers),infoHash:hash},
      {...release('correct',label),names:[name],fileSize:200000000},...crowd]});
  if(alternate){x.detail.format='TV';x.detail.airDate='2026-01-01';}
  if(advertisedFirst)advertised=x.records[1].metadata.hash;
  const db=new DatabaseSync(x.dbPath);

  x.cleanup(()=>db.close());
  const delivery={hash,savePath:'/Shoko',downloadPath:''};
  x.reopen();const l=x.acquisitions, candidate={indexerId:3,guid:'earlier'};
  const saved=l.reserve({requestId:1,candidate,episodeIds,restricted:false,nowMs:110});const {attemptId}=saved;
  assert.equal(attemptId,1,JSON.stringify([saved,x.requestId]));
  const files=episodeIds.map((id,i)=>({name:'Example S01E'+String(i+1).padStart(2,'0')+'.mkv',size:300+i,episodeIds:[id]}));
  l.bindPreparedTorrent({attemptId,candidate,hash,nowMs:111});
  l.recordFilePlan({attemptId,hash,plannedFiles:files,nowMs:112});
  l.beginDispatch({attemptId,delivery,nowMs:113});
  l.recordTorrent({attemptId,hash,nowMs:114});
  l.beginStart({attemptId,hash,manifestDigest:'e'.repeat(64),nowMs:115});
  assert.equal(l.recordNativeCompletion(attemptId,delivery,116).state,'download_complete');
  const inventory=openShokoInventoryLedger(x.dbPath);
  const proofs=openFileProofLedger(x.dbPath,{positiveLifetimeMs:30000,now:()=>NOW});
  const members=files.map((file,i)=>({fileId:51+i,locationId:81+i,actualAnimeId:41,ratingKey:251+i,
    partId:351+i,episodeId:1001+i,actualEpisodeId:901+i,size:file.size}));
  for(const {fileId,actualEpisodeId:episodeId} of members){
    inventory.recordFileObservation({item:{fileId,updated:'2026-01-01T01:00:00Z',state:'linked',
      pairs:[{anidbId:41,episodeId}]},observedMs:120});
    proofs.observe({anidbId:41,episodeId,checkedMs:121,proof:{fileId,libraryId:102,ratingKey:fileId+200,partId:fileId+300}});
  }
  inventory.close();proofs.close();
  const scope={originalHash:hash,anidbId:42,attemptId,requestId:1};
  const archive={...scope,state:'verified_delivery',capturedMs:119,members:members.map((m,i)=>({...m,name:files[i].name}))};
  const shared={...scope,publicLibraryId:102,actualAnimeId:41,episodeId:1001,members,replacementHash:x.records[1].metadata.hash,
    plannedFile:{name,size:200000000,episodeIds:[1001],registeredEd2k}};
  const grant={...shared,actorId:1,requesterId:1,sessionVersion:1,approvedMs:NOW-100,expiresMs:NOW+60000};
  const disposition={...shared,state:'confirmed_wrong_season',observedMs:NOW-1,prequelVerified:true,complete:true,
    registration:'absent',requested:'absent',replacementRegistered:true,replacementEpisodeId:1001,registeredEd2k};
  const body=['negev-native-v1',pin.instance,grant,archive];
  const signed=(pair,data)=>sign(null,Buffer.from(JSON.stringify(data)),pair.privateKey).toString('base64url');
  const dir=path.join(x.root,'secrets'),packet=path.join(dir,'native-recovery.json');
  await mkdir(dir,{mode:0o700});
  const publish=()=>writeFile(packet,JSON.stringify({grant,archive,disposition,
    approval:signed(admin,body),witness:signed(witness,[...body,disposition])}),{mode:0o600});
  const retained=()=>assert.equal(db.prepare('SELECT count(*) AS n FROM acquisition_target_claims WHERE active=1').get().n,12);
  const run=async fetchImpl=>{
    let result,opts={};
    for(let i=0;i<4;i++){
      result=await x.run({...opts,fetchImpl});
      if(result.state!=='held' || !result.nextCandidateOffset || result.reason==='replacement_scope_unverified' || result.reason==='target_busy')break;
      opts={candidateOffset:result.nextCandidateOffset,candidateFingerprint:result.nextCandidateFingerprint};
    }
    return result;
  };
  assert.equal((await run(x.qbitFetch)).reason,'awaiting_availability_evidence');
  await publish();
  await run(x.qbitFetch);
  assert.deepEqual(x.added,[]);
  registry=registeredEd2k;
  x.reopen();
  if(mode.startsWith('withdraw-')){
    const turn=mode==='withdraw-before-reserve'?1:2;
    let checks=0;
    await run(async(url,options)=>{
      if(new URL(url).searchParams.get('hashes')?.split('|').includes(hash) && ++checks===turn)current=false;
      return x.qbitFetch(url,options);
    });
    assert.equal(checks,turn);
    assert.deepEqual(x.added,[]);
    assert.equal(db.prepare('SELECT count(*) n FROM acquisition_attempts').get().n,turn);
    retained();
    current=true;
    x.reopen();
    await run(x.qbitFetch);
    assert.deepEqual(x.added,['correct']);
    retained();
    return;
  }
  let seen=0;
  const active=async(url,options)=>{
    if(new URL(url).searchParams.get('hashes')?.split('|').includes(hash)){
      seen++;
      return Response.json([{hash,category:'negev',state:'stoppedUP',progress:1,amount_left:0,save_path:'/Shoko'}]);
    }
    return x.qbitFetch(url,options);
  };
  const held=await run(active);
  assert.ok(seen,JSON.stringify([held,x.previews,x.inspected]));
  assert.deepEqual(x.added,[]);retained();
  x.reopen();
  failAt=freshReads+1;
  await run(x.qbitFetch);
  assert.equal(db.prepare('SELECT count(*) n FROM acquisition_attempts').get().n,1);
  assert.deepEqual(x.added,[]);
  // Withdraw the packet between reservation and dispatch. A reserved
  // successor still needs its registry-backed scope on the next turn.
  let checked=0;
  const interrupted=await run(async(url,options)=>{
    if(new URL(url).searchParams.get('hashes')?.split('|').includes(hash) && ++checked===2)await unlink(packet);
    return x.qbitFetch(url,options);
  });
  assert.equal(interrupted.reason,'replacement_scope_unverified');
  assert.equal(db.prepare("SELECT count(*) n FROM acquisition_attempts WHERE status='reserved'").get().n,1);
  retained();
  x.reopen();
  await publish();
  failAt=freshReads+1;
  await run(x.qbitFetch);
  assert.deepEqual(x.added,[]);
  retained();
  x.reopen();
  const prior=x.inspected.length;
  const added=await run(x.qbitFetch);
  assert.deepEqual(x.inspected.slice(prior),['correct']);
  assert.deepEqual(x.added,['correct'],JSON.stringify([added,x.previews]));
  retained();
  x.reopen();
  const id=added.attemptId;
  await unlink(packet);
  await x.runStart(id);
  assert.deepEqual(x.started,[]);
  await publish();
  await x.runStart(id,active);
  assert.deepEqual(x.started,[]);
  x.reopen();
  failAt=freshReads+1;
  await x.runStart(id);
  assert.deepEqual(x.started,[]);
  for(registry of [null,'F'.repeat(32)]){
    await x.runStart(id);
    assert.deepEqual(x.started,[]);
    retained();
    x.reopen();
  }
  registry=registeredEd2k;
  if(alternate){
    activeAlias=false;
    x.reopen();
    assert.equal((await x.runStart(id)).reason,'release_title_mismatch');
    assert.deepEqual(x.started,[]);
    activeAlias=true;
    x.reopen();
  }
  const started=await x.runStart(id);
  assert.deepEqual(x.started,['correct'],JSON.stringify(started));
  retained();
  assert.equal(db.prepare('SELECT count(*) AS n FROM native_completions').get().n,1);
});
