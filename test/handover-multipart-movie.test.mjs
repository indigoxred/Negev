import assert from 'node:assert/strict';
import {mkdir,writeFile,stat,rm} from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openPlexCardIndex} from '../src/availability/plex-card-index.mjs';
import {openShokoInventoryLedger} from '../src/availability/shoko-inventory-worker.mjs';
import {openFileProofLedger} from '../src/availability/file-proof-ledger.mjs';
import {openFileBackfillCursor} from '../src/availability/file-backfill-cursor.mjs';
import {createFileBackfillWorker} from '../src/availability/file-backfill-worker.mjs';
import {observeFileCandidateTarget} from '../src/availability/observe-file-candidate-target.mjs';
import test from 'node:test';
for(const mode of ['current','stale','additional','native','legacy-v345'])test('fresh multipart movie mapping: '+mode,async()=>{
 const stale=mode==='stale',native=mode==='native',freshIds=mode==='additional'?[101,202]:native?[303]:[202], selected=stale||mode==='additional'?101:202;
 const root=path.resolve('.superpowers/sdd/2026-12-01-handover-17/availability/movie-'+mode);await mkdir(root,{recursive:true});const dbPath=path.join(root,'state.sqlite');
 const index=openPlexCardIndex(dbPath),inventory=openShokoInventoryLedger(dbPath),proofs=openFileProofLedger(dbPath,{positiveLifetimeMs:10000,now:()=>300}),cursor=openFileBackfillCursor(dbPath);const candidates=[],parts=[],files=[],target={anidbId:42,episodeId:1001,kind:'movie'};
 try{
 for(let i=0;i<2;i++){
  const fileId=51+i,size=5+i,name='part'+i+'.mkv',coverage=[{episodeId:1001,start:i*50,end:(i+1)*50}];await writeFile(path.join(root,name),Buffer.alloc(size,97));const p=await stat(path.join(root,name),{bigint:true});
  const candidate={state:'candidate',fileId,size,updated:'2026-11-23T00:00:00Z',anidbFileId:800+i,releaseEvidence:'registered',pairs:[{anidbId:42,episodeId:1001}],coverage,identities:[{anidbId:42,episodeId:1001,shokoEpisodeId:555,shokoSeriesId:99,tmdbMovieIds:freshIds}],sourcePaths:['/pure/'+name]};candidates.push(candidate);
  inventory.recordFileObservation({item:{fileId,updated:candidate.updated,state:'linked',pairs:candidate.pairs,hint:{size,sourcePaths:candidate.sourcePaths}},observedMs:100});
  parts.push({libraryId:102,partId:600+i,ratingKey:500,mediaId:700,partIndex:i,partCount:2,size,plexPath:'/plex/'+name,candidateKey:`${p.dev}:${p.ino}:${size}`,cardType:native?'episode':'movie',itemGuid:native?'tv.plex.agents.custom.shoko://episode/e555':'tmdb://'+selected,showGuid:native?'tv.plex.agents.custom.shoko://show/99':undefined});
  files.push({fileId,anidbFileId:800+i,releaseEvidence:'registered',anidbId:42,episodeIds:[1001],coverage,size,sourcePaths:candidate.sourcePaths});
 }
 index.recordCard({libraryId:102,ratingKey:500,kind:native?'episode':'movie',parts,observedMs:200});
 const readIds=[];const worker=createFileBackfillWorker({cursor,inventory,proofs,now:()=>300,readCandidate:async({fileId})=>candidates.find(c=>c.fileId===fileId),resolveKind:async()=> 'movie',observeCandidate:input=>observeFileCandidateTarget({...input,publicLibraryIds:[102],cardIndex:index,shokoMount:{appRoot:'/pure',localRoot:root},plexMount:{appRoot:'/plex',localRoot:root},now:()=>300,readFileCandidate:async({fileId})=>{readIds.push(fileId);return candidates.find(c=>c.fileId===fileId);},readShoko:async()=>({state:'ok',complete:true,shokoEpisodeId:555,shokoSeriesId:99,tmdbMovieIds:[selected],files}),readPlex:async()=>({state:'ok',complete:true,parts})})});
 cursor.prioritizeFile({fileId:51,observedMs:200});const result=await worker.runOnce();const db=new DatabaseSync(dbPath);const rows=db.prepare('SELECT rating_key,components_json FROM file_availability_proofs').all();if(mode==='legacy-v345'){
  // Reproduce the pre-upgrade wrong-TMDB Movie101 cache, retaining exactly
  // the source/card generation fields that its read admission used to trust.
  const row=rows[0],components=JSON.parse(row.components_json);
  const signature=components[0].cardSignature.replaceAll('tmdb://202','tmdb://101');
  for(const part of components){part.metadataVersion=1;delete part.tmdbMovieId;part.cardSignature=signature;}
  db.prepare('UPDATE file_availability_proofs SET components_json=?').run(JSON.stringify(components));
  db.prepare('UPDATE plex_card_observations SET identity_signature=?').run(signature);
 }
 db.close();assert.equal(result.available,stale?0:1);assert.equal(proofs.getCurrent(target).state,stale||mode==='legacy-v345'?'unknown':'available');
 if(mode==='legacy-v345'){assert.deepEqual(proofs.listCurrentTitles().items,[]);assert.deepEqual(proofs.getRecentAvailableIds({anidbId:42}),[]);const reopened=openFileProofLedger(dbPath,{positiveLifetimeMs:10000,now:()=>300});try{assert.equal(reopened.getCurrent(target).state,'unknown');assert.deepEqual(reopened.listCurrentTitles().items,[]);}finally{reopened.close();}}
 if(!stale && mode!=='legacy-v345' && !native)for(const row of rows)for(const part of JSON.parse(row.components_json))assert.equal(part.tmdbMovieId,selected,'the selected movie identity must survive durable file components');
 }finally{cursor.close();proofs.close();inventory.close();index.close();await rm(root,{recursive:true,force:true});}
});
