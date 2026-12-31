import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
async function fixture(run){
 const dir=await mkdtemp(path.join(tmpdir(),'negev-group-processor-')),dbPath=path.join(dir,'state.sqlite');
 const requests=openRequestLedger(dbPath);requests.submit({requesterId:1,requestKey:'watch',nowMs:100,
   intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:true,episodeIds:[101,102]}});
 requests.updateReleasePreference(1,0,{group:'SubsPlease',audio:'japanese',knownEpisodeIds:[101],createdMs:100},100);
 let extra,clock=1000,fail=false,preferred=false,allMissing=false,allAvailable=false,claimed=false,includeHistorical=false,many=false,preferredPatch={};const submitted=[];
 const candidate={guid:'other',indexerId:1,title:'[Other] Example - 02 WEB 1080p',size:1000,seeders:20,evidence:'unverified'};
 const preview={state:'preflight',requestId:1,anidbId:42,torrentHash:'a'.repeat(40),shokoPreview:'uncertain',episodeIds:[102],files:[{name:'Example - 02.mkv',size:1000,episodeIds:[102]}]};
 const detail={state:'details',anidbId:42,complete:true,total:2,kind:'series',title:'Example',restricted:false,
   episodes:[{id:101,type:'Episode',number:1},{id:102,type:'Episode',number:2}]};
 const make=()=>createAcquisitionRequestProcessor({now:()=>clock,readRequest:id=>requests.getRequest(id),
   readReleaseControl:requests.getReleaseControl.bind(requests),checkPreferredRelease:requests.checkPreferredRelease.bind(requests),
   getPreferredFallback:requests.getPreferredFallback.bind(requests),closePreferredWaits:requests.closePreferredWaits.bind(requests),
   requireReleasePolicy:true,preferShokoPreview:true,preferRegisteredCorrespondence:true,
   readPublicCoverage:async()=>({targetCount:2,verifiedTargets:allAvailable?2:allMissing?0:1,availableEpisodeIds:allAvailable?[101,102]:allMissing?[]:[101]}),
   inspectCandidateTargets:async()=>({state:claimed?'skip_active':'eligible'}),
   discoverCandidates:async()=>fail?{state:'held',reason:'release_search_unavailable'}:{state:'candidates',requestId:1,anidbId:42,releaseState:'airing',
     items:many?[candidate,{...candidate,guid:'other2'},{...candidate,guid:'other3'},{...candidate,guid:'preferred',title:'[SubsPlease] Example - 02 WEB 720p'}]:includeHistorical?[candidate,{...candidate,guid:'historical',title:'[Other] Example WEB 1080p',seeders:10}]:preferred?[candidate,...(extra?[extra]:[]),{...candidate,guid:'preferred',title:'[SubsPlease] Example - 02 WEB 1080p',...preferredPatch}]:[candidate]},
   previewCandidate:async({candidate:c})=>c.guid==='historical'?{...preview,episodeIds:[101],files:[{name:'Example - 01.mkv',size:1000,episodeIds:[101]}]}:{...preview,correspondence:{files:preview.files.map(f=>({...f,state:c.guid==='other'?'likely':'unknown'}))}},
   loadDetail:async()=>detail,submitCandidate:async input=>{submitted.push(input);claimed=true;return {state:'stopped_observed',attemptId:77};}});
 try{await run({requests,make,submitted,setPeers:n=>{candidate.seeders=n},other:n=>{extra={...candidate,guid:"third",seeders:n}},setClock:v=>{clock=v},fail:()=>{fail=true},prefer:(patch={})=>{preferred=true;preferredPatch=patch},many:()=>{many=true},complete:()=>{allAvailable=true},missing:()=>{allMissing=true},historical:()=>{allMissing=true;includeHistorical=true}});}
 finally{requests.close();await rm(dir,{recursive:true,force:true});}
}
test('a new airing alternative waits once, then a restart preserves the deadline but requires current evidence',()=>fixture(async({make,setClock,fail,submitted})=>{
 const waiting=await make()({requestId:1});assert.equal(waiting.reason,'preferred_group_wait');assert.equal(waiting.retryAtMs,7_201_000);assert.equal(submitted.length,0);
 setClock(7_201_000);fail();const result=await make()({requestId:1});assert.equal(result.state,'held');
 assert.equal(submitted.length,0);
}));
test('a suitable preferred group is selected without waiting despite unknown registration',()=>fixture(async({make,prefer,submitted})=>{
 prefer();const result=await make()({requestId:1});assert.equal(result.state,'stopped_observed');assert.equal(submitted[0].candidate.guid,'preferred');
}));
test('a waiting future episode does not postpone independently missing historical episodes for two hours',()=>fixture(async({make,missing})=>{
 missing();const waiting=await make()({requestId:1});assert.equal(waiting.reason,'preferred_group_wait');assert.equal(waiting.retryAtMs,61_000);
}));

test('a higher-ranked waiting release is skipped so an independent historical episode is submitted in the same pass',()=>fixture(async({make,historical,submitted})=>{
 historical();const result=await make()({requestId:1});assert.equal(result.state,'stopped_observed');
 assert.equal(submitted[0].candidate.guid,'historical');assert.deepEqual(submitted[0].episodeIds,[101]);
}));

for(const [name,patch]of [['720p',{title:'[SubsPlease] Example - 02 WEB 720p'}],['unhealthy peers',{seeders:1}]])
 test(`a preferred group cannot override a stronger alternative's ${name} tier`,()=>fixture(async({make,prefer,submitted})=>{
   prefer(patch);assert.equal((await make()({requestId:1})).reason,'preferred_group_wait');assert.equal(submitted.length,0);
 }));

test('stronger observed tiers survive the preview-page cursor and expiry reuses the1080p alternative',()=>fixture(async({make,many,setClock,submitted})=>{
 many();const first=await make()({requestId:1});assert.equal(first.nextCandidateOffset,3);
 const second=await make()({requestId:1,pass:2,candidateOffset:first.nextCandidateOffset,candidateFingerprint:first.nextCandidateFingerprint});
 assert.equal(second.reason,'preferred_group_wait');assert.equal(submitted.length,0);
 setClock(7_201_000);const expired=await make()({requestId:1,pass:3,candidateOffset:3,candidateFingerprint:first.nextCandidateFingerprint});
 assert.equal(expired.state,'stopped_observed');assert.equal(submitted[0].candidate.title.includes('1080p'),true);
}));

test('a preferred release arriving after the fallback cannot duplicate its active or playable episode across processor restart',()=>fixture(async({make,prefer,setClock,complete,submitted})=>{
 const first=await make()({requestId:1});assert.equal(first.reason,'preferred_group_wait');
 setClock(first.retryAtMs);assert.equal((await make()({requestId:1})).state,'stopped_observed');
 prefer();assert.equal((await make()({requestId:1})).reason,'no_safe_release');
 assert.equal(submitted.length,1,'active fallback owns the target before Plex publication');
 complete();assert.equal((await make()({requestId:1})).reason,'request_fully_available');
 assert.equal(submitted.length,1,'playable fallback is not upgraded when the preferred group arrives');
}));

for(const [peers,preferred,resolution,ready] of [[4,5,1080,true],[4,5,720,false],[24,5,1080,false],[4,3,1080,true]])
test('fresh supply '+peers+' vs preferred '+preferred+' at '+resolution,()=>fixture(async({make,setClock,setPeers,prefer,submitted})=>{
 const first=await make()({requestId:1});
 assert.equal(first.reason,'preferred_group_wait');
 setClock(30240);
 setPeers(peers);
 const again=await make()({requestId:1});
 assert.equal(again.retryAtMs,first.retryAtMs);
 setClock(first.retryAtMs-1);
 prefer({title:'[SubsPlease] Example - 02 WEB '+resolution+'p',seeders:preferred});
 await make()({requestId:1});
 assert.deepEqual(submitted.map(s=>s.candidate.guid),ready?['preferred']:[]);
}));

test('preferred group already inspected on the same turn can use the updated fallback supply',()=>fixture(async({make,setClock,setPeers,prefer,submitted})=>{
 const first=await make()({requestId:1});
 assert.equal(first.reason,'preferred_group_wait');
 setClock(30240);
 setPeers(4);
 prefer({seeders:5});
 await make()({requestId:1});
 assert.deepEqual(submitted.map(s=>s.candidate.guid),['preferred']);
}));

for(const [otherPeers,ready] of [[4,true],[9,true],[10,false],[18,false]])
test('updated supply respects another inspected fallback at '+otherPeers+' peers',()=>fixture(async({make,setClock,setPeers,prefer,other,submitted})=>{
 const first=await make()({requestId:1});
 setClock(30240);
 setPeers(4);
 other(otherPeers);
 prefer({seeders:5});
 const result=await make()({requestId:1});
 if(!ready)assert.equal(result.retryAtMs,first.retryAtMs);
 assert.deepEqual(submitted.map(s=>s.candidate.guid),ready?['preferred']:[]);
}));

for(const [fallback,preferred,expect] of [[5,3,'other'],[9,4,'other'],[10,5,'other'],[24,9,'other'],
 [4,3,'preferred'],[9,5,'preferred'],[24,10,'preferred']])
for(const initial of [true,false])
test('soft group at '+(initial?'first inspection':'deadline')+' respects peers '+fallback+'/'+preferred,
 ()=>fixture(async({make,setClock,setPeers,prefer,submitted})=>{
   setPeers(fallback);
   if(initial)prefer({seeders:preferred});
   const first=await make()({requestId:1});
   if(!initial || expect==='other'){
     assert.equal(first.reason,'preferred_group_wait');
     assert.equal(submitted.length,0);
     setClock(first.retryAtMs);
     prefer({seeders:preferred});
     await make()({requestId:1});
   }
   assert.deepEqual(submitted.map(row=>row.candidate.guid),[expect]);
 }));
