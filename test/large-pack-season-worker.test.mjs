import {openQualityInspectionRetry} from '../src/acquisition/quality-inspection-retry.mjs';
import { collectAniDbDetail } from '../src/catalogue/collect-detail.mjs';
import {openStartQueue,createStartWorker} from '../src/acquisition/start-queue.mjs';
import {DatabaseSync} from 'node:sqlite';
import {mkdir,writeFile,readFile,rename} from 'node:fs/promises';
import {openPureMoveLedger} from '../src/acquisition/pure-move-ledger.mjs';
import {processPureCompletedAttempt} from '../src/acquisition/process-pure-completed-attempt.mjs';
import {publishPureMove} from '../src/acquisition/publish-pure-move.mjs';
import {observePureMoveImport} from '../src/acquisition/observe-pure-move-import.mjs';
import {readShokoImportActivity} from '../src/availability/shoko-import-activity.mjs';
import {evaluateExactAvailability} from '../src/availability/exact-availability.mjs';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { createAcquisitionStageProcessors } from '../src/acquisition/acquisition-stage-processors.mjs';
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { prepareStoppedCandidate } from '../src/acquisition/prepare-stopped-candidate.mjs';
import { inspectTorrentMetainfo } from '../src/acquisition/inspect-torrent-metainfo.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker } from '../src/acquisition/acquisition-request-queue.mjs';

import {NOW,encode,release,fixture} from './helpers/season-workflow.mjs';

for(const count of [6,51,104,220,500])test(`completed ${count}-video pack reaches the actual Auto worker and starts once`,async t=>{
 const numbers=Array.from({length:count},(_,i)=>i+1);
 const f=await fixture(t,{episodes:count,requested:numbers,completed:true,registered:true,pureMode:true,items:[release('batch','[G] Example Complete 1080p Batch',numbers)]});
 const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify({selected,previews:f.previews}));
 assert.equal(f.acquisitions.getFilePlan(selected.attemptId).length,count);if(count>100)assert.ok(f.metadataPages.includes(Math.ceil(count/100)));assert.deepEqual(f.added,['batch']);
 const started=await f.runStart(selected.attemptId);assert.equal(started.state,'start_unknown',JSON.stringify(started));
 await f.runStart(selected.attemptId);assert.deepEqual(f.started,['batch']);
});

test('whole-season Auto uses a full pack for only missing episodes and keeps completion after reopen',async t=>{
 const numbers=[1,2,3,4,5,6],names=numbers.map(n=>`Example - 0${n}.mkv`);
 const f=await fixture(t,{episodes:6,wholeShow:true,owned:[1,2],completed:true,registered:true,
  items:[{...release('full','[G] Example Complete 1080p Batch',numbers),names:[...names,'Example - 01.en.ass','Example - 03.en.ass']}]});
 assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds,[1003,1004,1005,1006]);
 const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify({selected,previews:f.previews}));
 assert.deepEqual(f.acquisitions.getFilePlan(selected.attemptId).map(file=>file.episodeIds),[[1003],[1004],[1005],[1006]]);
 f.reopen();assert.equal((await f.runStart(selected.attemptId)).state,'start_unknown');
 assert.deepEqual(f.startPriorities[0].map(file=>file.priority),[0,0,1,1,1,1,0,1]);
 const hash=f.acquisitions.getAttempt(selected.attemptId).torrentHash;
 const stagingHostPath=path.join(f.root,'stage'),stagingRoot=path.join(stagingHostPath,hash),holdingRoot=path.join(f.root,'holding'),importRoot=path.join(f.root,'import');
 const originals=path.join(f.root,'existing');await mkdir(originals);for(const n of [1,2])await writeFile(path.join(originals,n+'.mkv'),'original-'+n);
 for(const dir of [stagingRoot,holdingRoot,importRoot])await mkdir(dir,{recursive:true});
 for(const file of f.startPriorities[0].filter(file=>file.priority!==0))await writeFile(path.join(stagingRoot,file.name),Buffer.alloc(1000,42));
 const moves=openPureMoveLedger(f.dbPath);f.cleanup(()=>moves.close());f.finishDownload();
 const completed=await processPureCompletedAttempt({attemptId:selected.attemptId,requests:f.requests,acquisitions:f.acquisitions,pureMoves:moves,nowMs:NOW+1000,stagingHostPath,qbitStagingRoot:'/Downloads/negev',holdingRoot,importRoot,qbittorrent:{baseUrl:'http://qb:8080/',sessionId:'syntheticSID'},fetchImpl:f.qbitFetch,verifyStagingRoot:async()=>({state:'verified_staging_root'}),verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'})});
 assert.equal(completed.state,'handoff_prepared',JSON.stringify(completed));
 assert.deepEqual(moves.getIntent(selected.attemptId).manifest.files.map(file=>file.name).sort(),[...names.slice(2),'Example - 03.en.ass'].sort());
 assert.equal((await publishPureMove({attemptId:selected.attemptId,ledger:moves,holdingRoot,importRoot,nowMs:NOW+2000})).state,'published_observed');
 const move=moves.getIntent(selected.attemptId),prefix=path.basename(move.manifest.holdingPath);
 const files=move.manifest.files.filter(file=>file.episodeIds).map((file,i)=>({fileId:2000+i,anidbId:42,size:file.size,episodeIds:file.episodeIds,coverage:file.episodeIds.map(episodeId=>({episodeId,start:0,end:100})),sourcePaths:['/pure/'+prefix+'/'+file.name],releaseEvidence:'offline_identified',storageKey:'file-'+i}));
 assert.equal((await observePureMoveImport({move,target:{anidbId:42,episodeIds:[1003,1004,1005,1006]},shokoMount:{localRoot:importRoot,appRoot:'/pure'},readEpisode:async({episodeId})=>({state:'ok',complete:true,files:files.filter(file=>file.episodeIds.includes(episodeId))})})).state,'shoko_files_identified');
 for(const id of [1003,1004,1005,1006]){assert.equal(evaluateExactAvailability({target:{anidbId:42,episodeId:id},publicLibraryIds:[102],shoko:{state:'ok',complete:true,files},plex:{state:'ok',complete:true,parts:files.map(file=>({storageKey:file.storageKey,libraryId:102,readable:true}))}}).state,'available');f.available.add(id);}
 let queue=openAcquisitionRequestQueue(f.dbPath);let visits=0;
 const run=()=>createAcquisitionPageWorker({queue,now:()=>NOW+3000,processRequest:async input=>{visits++;return f.run(input)}}).runOnce();
 await run();assert.equal(queue.getResult(f.requestId).reason,'request_fully_available');queue.close();f.reopen();queue=openAcquisitionRequestQueue(f.dbPath);await run();queue.close();assert.equal(visits,1);
 assert.deepEqual(f.added,['full']);assert.deepEqual(f.started,['full']);
 for(const n of [1,2])assert.equal(await readFile(path.join(originals,n+'.mkv'),'utf8'),'original-'+n);
});

test('whole-season pack cannot start if the downloader ignores exclusions',async t=>{
 const f=await fixture(t,{episodes:6,wholeShow:true,owned:[1,2],completed:true,registered:true,ignorePriorities:true,
  items:[release('full','[G] Example Complete 1080p Batch',[1,2,3,4,5,6])]});
 assert.equal((await f.run()).state,'held');assert.deepEqual(f.started,[]);
});

test('trusted year-suffixed textual season alias survives preflight, submission and start',async t=>{
 const f=await fixture(t,{title:'Example Season 2',aliases:['Example Second Season (2025)'],completed:true,registered:true,episodes:2,requested:[1,2],items:[{...release('alias','[G] Example Season 2 1080p Batch',[1,2]),names:['Example Second Season - 01.mkv','Example Second Season - 02.mkv']}]});
 const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify(selected));
 assert.equal((await f.runStart(selected.attemptId)).state,'start_unknown');assert.deepEqual(f.started,['alias']);
});

for(const count of [52,220,500])test(`${count}-video pack passes actual completion, journal reopen, physical publication and exact import confirmation`,async t=>{
 const numbers=Array.from({length:count},(_,i)=>i+1);
 const f=await fixture(t,{episodes:count,requested:numbers,completed:true,registered:true,pureMode:true,items:[release('pack','[G] Example Complete 1080p Batch',numbers)]});
 const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify(selected));await f.runStart(selected.attemptId);
 const hash=f.acquisitions.getAttempt(selected.attemptId).torrentHash;
 const stagingHostPath=path.join(f.root,'stage'),stagingRoot=path.join(stagingHostPath,hash),holdingRoot=path.join(f.root,'holding'),importRoot=path.join(f.root,'import');
 for(const dir of [stagingRoot,holdingRoot,importRoot])await mkdir(dir,{recursive:true});
 for(const file of f.records[0].metadata.files){const target=path.join(stagingRoot,file.name);await mkdir(path.dirname(target),{recursive:true});await writeFile(target,Buffer.alloc(file.size,42));}
 let moves=openPureMoveLedger(f.dbPath);f.cleanup(()=>moves.close());f.finishDownload();
 const completed=await processPureCompletedAttempt({attemptId:selected.attemptId,requests:f.requests,acquisitions:f.acquisitions,pureMoves:moves,nowMs:NOW+1000,stagingHostPath,qbitStagingRoot:'/Downloads/negev',holdingRoot,importRoot,qbittorrent:{baseUrl:'http://qb:8080/',sessionId:'syntheticSID'},fetchImpl:f.qbitFetch,verifyStagingRoot:async()=>({state:'verified_staging_root'}),verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'})});
 assert.equal(completed.state,'handoff_prepared',JSON.stringify(completed));
 moves.close();moves=openPureMoveLedger(f.dbPath);
 const published=await publishPureMove({attemptId:selected.attemptId,ledger:moves,holdingRoot,importRoot,nowMs:NOW+2000,...(count>52?{renamePrepared:async(source,dest)=>{await rename(source,dest);throw Error('synthetic lost journal receipt')}}:{})});assert.equal(published.state,count>52?'held':'published_observed',JSON.stringify(published));
 const move=moves.getIntent(selected.attemptId),prefix=path.basename(move.manifest.holdingPath);
 const shokoFiles=move.manifest.files.map((file,i)=>({fileId:2000+i,anidbId:42,size:file.size,episodeIds:file.episodeIds,coverage:file.episodeIds.map(episodeId=>({episodeId,start:0,end:100})),sourcePaths:['/pure/'+prefix+'/'+file.name],releaseEvidence:'offline_identified',storageKey:'file-'+i}));
 const imported=await observePureMoveImport({move,target:{anidbId:42,episodeIds:f.requests.getRequest(f.requestId).episodeIds},shokoMount:{localRoot:importRoot,appRoot:'/pure'},readEpisode:async({episodeId})=>({state:'ok',complete:true,files:shokoFiles.filter(file=>file.episodeIds.includes(episodeId))})});
 assert.equal(imported.state,'shoko_files_identified',JSON.stringify(imported));assert.equal(imported.files.length,count);
 if(count>52)assert.equal(moves.recordContentPresent({attemptId:selected.attemptId,files:imported.files,nowMs:NOW+3000}).state,'content_present');
 const parts=shokoFiles.map(file=>({storageKey:file.storageKey,libraryId:102,readable:true}));
 for(const episodeId of f.requests.getRequest(f.requestId).episodeIds)assert.equal(evaluateExactAvailability({target:{anidbId:42,episodeId},publicLibraryIds:[102],shoko:{state:'ok',complete:true,files:shokoFiles},plex:{state:'ok',complete:true,parts}}).state,'available');
 for(const file of move.manifest.files)assert.equal((await readFile(path.join(importRoot,prefix,file.name))).length,file.size);
 await f.run();assert.deepEqual(f.added,['pack']);assert.deepEqual(f.started,['pack']);
});

test('Manual Pick retains an exact 104-video unknown-registration choice through ledger reopen',async t=>{
 const numbers=Array.from({length:104},(_,i)=>i+1),f=await fixture(t,{episodes:104,requested:numbers,completed:true,registered:false,pureMode:true,items:[release('manual','[G] Example Complete 1080p Batch',numbers)]});
 const begun=f.selection.begin(f.requestId,'manual',f.selection.snapshot(f.requestId).revision),found=await f.selection.search(f.requestId);
 assert.equal(found.items.length,1);const token=found.items[0].token;
 assert.equal((await f.selection.inspect(f.requestId,token)).files.length,104);
 const choice=await f.selection.choose(f.requestId,token,begun.control.revision);assert.equal(choice.state,'updated',JSON.stringify(choice));
 const reopened=openRequestLedger(f.dbPath);try{assert.equal(reopened.getReleaseControl(f.requestId,NOW).selection.preview.files.length,104)}finally{reopened.close()}
 const result=await f.run();assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.deepEqual(f.added,['manual']);
});


test('legacy year-alias start hold re-evaluates once through the actual worker without request recreation',async t=>{
 const f=await fixture(t,{title:'Example Season 2',aliases:['Example Second Season (2025)'],completed:true,registered:true,episodes:2,requested:[1,2],items:[{...release('alias','[G] Example Season 2 1080p Batch',[1,2]),names:['Example Second Season - 01.mkv','Example Second Season - 02.mkv']}]});
 const selected=await f.run();assert.equal(selected.state,'stopped_observed');
 let q=openStartQueue(f.dbPath);f.cleanup(()=>q.close());const claim=q.claimNext({nowMs:NOW});
 q.recordResult({attemptId:claim.attemptId,version:claim.version,state:'held',reason:'related_installment_mismatch',checkedMs:NOW});q.close();
 const db=new DatabaseSync(f.dbPath);db.prepare('UPDATE start_checks SET title_policy_revision=1 WHERE attempt_id=?').run(selected.attemptId);db.close();
 q=openStartQueue(f.dbPath);assert.equal(q.getResult(selected.attemptId).nextDueMs,NOW+60000);assert.equal(f.acquisitions.getStart(selected.attemptId),null);
 f.setClock(NOW+60000);const worker=createStartWorker({queue:q,now:()=>NOW+60000,processAttempt:({attemptId})=>f.runStart(attemptId)});
 assert.equal((await worker.runOnce()).result.state,'start_unknown');assert.deepEqual(f.started,['alias']);
 q.close();q=openStartQueue(f.dbPath);assert.equal((await createStartWorker({queue:q,now:()=>NOW+120000,processAttempt:({attemptId})=>f.runStart(attemptId)}).runOnce()).state,'idle');assert.deepEqual(f.started,['alias']);
});

for(const mixed of [false,true])test(`explicit Special ${mixed?'alongside regular 01':'alone'} reaches actual discovery, stopped submission and start`,async t=>{
 const f=await fixture(t,{episodes:1,specials:[1],requested:mixed?[1]:[],requestedSpecials:[1],items:[
  {...release('special','[G] Example Special 01 1080p',[1]),names:['Example S00E01.mkv']},
  {...release('regular','[G] Example - 01 1080p',[1]),names:['Example - 01.mkv']}]});
 const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify(selected));
 const files=f.acquisitions.getFilePlan(selected.attemptId);const expected=f.added[0]==='special'?2001:1001;
 assert.deepEqual(files.map(x=>x.episodeIds),[[expected]]);if(!mixed)assert.equal(expected,2001);
 assert.equal((await f.runStart(selected.attemptId)).state,'start_unknown');assert.deepEqual(f.started,[f.added[0]]);
 if(mixed){const next=await f.run();assert.equal(next.state,'stopped_observed',JSON.stringify(next));assert.notEqual(next.attemptId,selected.attemptId);assert.deepEqual(new Set(f.acquisitions.getFilePlan(next.attemptId).flatMap(x=>x.episodeIds).concat(expected)),new Set([1001,2001]));assert.equal((await f.runStart(next.attemptId)).state,'start_unknown');assert.equal(new Set(f.started).size,2);}
});
for (const withRegular of [false, true]) test('a mixed pack preserves the selected Special with' +
  (withRegular ? '' : 'out') + ' a regular episode and excludes unrelated files before start', async t => {
  const names = ['Example.S01E01.mkv', 'Example.S00E21.mkv', 'Example.S00E22.mkv',
    'Example - NCOP1.mkv', 'Example.S00E21.en.ass', 'Example.S00E22.en.ass'];
  const fixturePack = { ...release('mixed-special', '[G] Example Complete 1080p Batch'), names };
  const f = await fixture(t, { completed: true, registered: true, episodes: 2,
    specials: [21, 22], requested: withRegular ? [1] : [], requestedSpecials: [21], items: [fixturePack] });
  const selected = await f.run();
  assert.equal(selected.state, 'stopped_observed', JSON.stringify({ selected, previews: f.previews }));
  assert.deepEqual(f.acquisitions.getFilePlan(selected.attemptId),
    [{ name: names[1], size: 1000, episodeIds: [2021] },
      ...(withRegular ? [{ name: names[0], size: 1000, episodeIds: [1001] }] : [])]);
  f.reopen();
  assert.equal((await f.runStart(selected.attemptId)).state, 'start_unknown');
  await f.runStart(selected.attemptId);
  assert.deepEqual(f.added, ['mixed-special']);
  assert.deepEqual(f.started, ['mixed-special']);
  assert.deepEqual(f.startPriorities[0].map(file => file.priority), [Number(withRegular), 1, 0, 0, 1, 0]);
});

for(const recovered of [true,false])test(`temporary alias Shoko failure ${recovered?'recovers high quality':'permits fallback only after budget'}`,async t=>{
 let ready=false;
 const f=await fixture(t,{title:'Himitsu no Mise (2025)',aliases:['Secret Shop (2025)'],completed:true,registered:true,episodes:2,requested:[1,2],prediction:filename=>ready||!filename.startsWith('Secret Shop')?true:{status:503},items:[
  {...release('strong','[G] Secret Shop Season 02 [2025] Complete 1080p',[1,2],30),names:['Secret Shop S02E01.mkv','Secret Shop S02E02.mkv']},
  {...release('weak','[G] Himitsu no Mise (2025) 720p Batch',[1,2],30),names:['Himitsu no Mise - 01.mkv','Himitsu no Mise - 02.mkv']}]});
 const held=await f.run();assert.equal(held.state,'held',JSON.stringify(held));assert.deepEqual(f.added,[],'temporary provider failure must not downgrade immediately');
 f.restart();ready=recovered;f.setClock(NOW+(recovered?61000:181000));const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify(selected));
 assert.deepEqual(f.added,[recovered?'strong':'weak']);assert.equal((await f.runStart(selected.attemptId)).state,'start_unknown');
});

test('alias provider failure only at final submission never dispatches and recovers through the worker',async t=>{
 let calls=0,recovered=false;
 const f=await fixture(t,{title:'Himitsu no Mise (2025)',aliases:['Secret Shop (2025)'],completed:true,registered:true,episodes:2,requested:[1,2],prediction:()=>++calls<=2||recovered?true:{status:503},items:[
 {...release('strong','[G] Secret Shop Season 02 [2025] Complete 1080p',[1,2],30),names:['Secret Shop S02E01.mkv','Secret Shop S02E02.mkv']}]});
 const first=await f.run();assert.equal(first.state,'held',JSON.stringify(first));assert.equal(first.reason,'release_preflight_unavailable');assert.deepEqual(f.added,[]);assert.equal(f.acquisitions.getAttempt(1),null);
 f.restart();recovered=true;f.setClock(NOW+61000);const result=await f.run();assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.deepEqual(f.added,['strong']);assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
});

test('broad Special dash hit survives overlapping regular search and leaves regular pending',async t=>{
 const f=await fixture(t,{episodes:1,specials:[1],requested:[1],requestedSpecials:[1],items:[{...release('special','[G] Example Special - 01 1080p'),names:['Example S00E01.mkv']}]});
 const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify({selected,previews:f.previews}));
 assert.deepEqual(f.acquisitions.getFilePlan(selected.attemptId).flatMap(x=>x.episodeIds),[2001]);
 assert.equal((await f.runStart(selected.attemptId)).state,'start_unknown');
 f.restart();await f.run();assert.deepEqual(f.added,['special']);assert.deepEqual(f.started,['special']);
 assert.deepEqual(f.requests.getRequest(f.requestId).episodeIds,[1001,2001]);
});
for(const mode of ['recover','expire','known'])test('absolute-offset outage '+mode+' through actual stage and restart',async t=>{
 let ready=false;const f=await fixture(t,{title:'Example Season 2',completed:true,registered:true,episodes:2,requested:[1,2],prequelEpisodes:mode==='known'?24:null,
 prediction:filename=>{if(!/ - (25|26)/.test(filename))return true;if(!ready)return{status:503};const id=filename.includes('25')?1001:1002;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}}},
 items:[{...release('strong','[G] Example Season 2 1080p Batch',[25,26],30)},release('weak','[G] Example Season 2 720p Batch',[1,2],30)]});
 const first=await f.run();if(mode==='known'){assert.equal(first.state,'stopped_observed',JSON.stringify(first));assert.deepEqual(f.added,['strong']);return;}
 assert.equal(first.state,'held',JSON.stringify({first,previews:f.previews}));assert.deepEqual(f.added,[]);
 f.restart();ready=mode==='recover';f.setClock(NOW+(ready?61000:181000));const selected=await f.run();assert.equal(selected.state,'stopped_observed',JSON.stringify({selected,previews:f.previews}));
 assert.deepEqual(f.added,[ready?'strong':'weak']);assert.equal((await f.runStart(selected.attemptId)).state,'start_unknown');
});

for(const failure of ['pending','unavailable','throw','relations'])for(const recovers of [true,false])test('temporary prequel '+failure+' '+(recovers?'recovers1080p':'expires to normal fallback')+' across actual stage restart',async t=>{
 let ready=false;const fail=value=>{if(ready)return value;if(failure==='throw')throw Error('synthetic unavailable');return{state:failure==='pending'?'detail_pending':'unavailable',anidbId:41};};
 const f=await fixture(t,{title:'Example Season 2',episodes:2,requested:[1,2],completed:true,registered:true,prequelEpisodes:24,prediction:false,
  ...(failure==='relations'?{prequelRelationRead:fail}:{prequelRead:fail}),
  items:[release('strong','[G] Example Season 2 1080p Batch',[25,26],30),release('weak','[G] Example Season 2 720p Batch',[1,2],30)]});
 const first=await f.run();assert.equal(first.state,'held',JSON.stringify({first,previews:f.previews}));assert.deepEqual(f.added,[]);
 f.restart();ready=recovers;f.setClock(NOW+(recovers?61000:181000));const next=await f.run();assert.equal(next.state,'stopped_observed',JSON.stringify({next,previews:f.previews}));assert.deepEqual(f.added,[recovers?'strong':'weak']);assert.equal((await f.runStart(next.attemptId)).state,'start_unknown');
});
for(const recovers of [true,false])test('partial absolute filename503 '+(recovers?'recovers1080p':'allows expired fallback')+' through actual stage restart',async t=>{
 let ready=false;const f=await fixture(t,{title:'Example Season 2',episodes:4,requested:[1,2,3,4],completed:true,registered:true,prequelEpisodes:24,
  prediction:filename=>{const n=Number(/ - (\d+)/.exec(filename)?.[1]);if(n<25)return true;if(!ready&&n===28)return{status:503};if(n<27)return{status:204};const id=1000+n-26;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}}},
  items:[release('strong','[G] Example Season 2 1080p Batch',[25,26,27,28],30),release('weak','[G] Example Season 2 720p Batch',[1,2,3,4],30)]});
 const first=await f.run();assert.equal(first.state,'held',JSON.stringify({first,previews:f.previews}));assert.deepEqual(f.added,[]);assert.ok(f.previews.some(x=>x.reason==='provider_unavailable'));assert.equal(f.previews.some(x=>x.reason==='shoko_preview_wrong_identity'),false);
 f.restart();ready=recovers;f.setClock(NOW+(recovers?61000:181000));const next=await f.run();assert.equal(next.state,'stopped_observed',JSON.stringify({next,previews:f.previews}));assert.deepEqual(f.added,[recovers?'strong':'weak']);assert.equal((await f.runStart(next.attemptId)).state,'start_unknown');
});
test('prequel provider failure appearing only at final submission retries without dispatch',async t=>{
 let reads=0,ready=false;const f=await fixture(t,{title:'Example Season 2',episodes:2,requested:[1,2],completed:true,registered:true,prequelEpisodes:24,prediction:false,prequelRead:value=>++reads===1||ready?value:{state:'detail_pending',anidbId:41},items:[release('strong','[G] Example Season 2 1080p Batch',[25,26],30)]});
 const first=await f.run();assert.equal(first.state,'held');assert.equal(first.reason,'release_preflight_unavailable');assert.deepEqual(f.added,[]);
 f.restart();ready=true;f.setClock(NOW+61000);const next=await f.run();assert.equal(next.state,'stopped_observed',JSON.stringify(next));assert.deepEqual(f.added,['strong']);
});

test('exact filename evidence proceeds despite temporarily missing prequel metadata',async t=>{
 const f=await fixture(t,{title:'Example Season 2',episodes:2,requested:[1,2],completed:true,registered:true,prequelEpisodes:24,prequelRead:()=>({state:'detail_pending',anidbId:41}),
  prediction:filename=>{const id=filename.includes('25')?1001:1002;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}}},items:[release('strong','[G] Example Season 2 1080p Batch',[25,26],30)]});
 const result=await f.run();assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.deepEqual(f.added,['strong']);assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
});
test('sufficient consistent offsets proceed during an unrelated partial filename outage',async t=>{
 const f=await fixture(t,{title:'Example Season 2',episodes:5,requested:[1,2,3,4,5],completed:true,registered:true,prequelEpisodes:24,
  prediction:filename=>{const n=Number(/ - (\d+)/.exec(filename)[1]);if(n===29)return{status:503};if(n<27)return{status:204};const id=1000+n-26;return{status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,OriginalFilename:filename,ID:'offline://42-'+id,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}}},items:[release('strong','[G] Example Season 2 1080p Batch',[25,26,27,28,29],30)]});
 const result=await f.run();assert.equal(result.state,'stopped_observed',JSON.stringify({result,previews:f.previews}));assert.deepEqual(f.added,['strong']);
});

for(const recover of [true,false]) test('explicit Auto listing outage delegates bounded worker '+(recover?'1080p recovery':'720p fallback')+' across reopen',async t=>{
 let ready=false;
 const f=await fixture(t,{title:'Himitsu no Mise (2025)',aliases:['Secret Shop (2025)'],completed:true,registered:true,episodes:2,requested:[1,2],prediction:filename=>ready||!filename.startsWith('Secret Shop')?true:{status:503},items:[
  {...release('strong','[G] Secret Shop Season 02 [2025] Complete 1080p',[1,2],30),names:['Secret Shop S02E01.mkv','Secret Shop S02E02.mkv']},
  {...release('weak','[G] Himitsu no Mise (2025) 720p Batch',[1,2],30),names:['Himitsu no Mise - 01.mkv','Himitsu no Mise - 02.mkv']}]});
 assert.equal(f.selection.begin(f.requestId,'auto',f.selection.snapshot(f.requestId).revision).state,'updated');
 const found=await f.selection.search(f.requestId),strong=found.items.find(c=>c.title==='[G] Secret Shop Season 02 [2025] Complete 1080p');
 const inspected=await f.selection.inspect(f.requestId,strong.token);
 assert.equal(inspected.state,'inspection');assert.equal(inspected.reason,'provider_unavailable');assert.equal(inspected.files.length,2);
 assert.equal((await f.selection.auto(f.requestId,f.selection.snapshot(f.requestId).revision)).state,'updated');
 assert.equal(f.selection.snapshot(f.requestId).phase,'consumed','temporary stronger listing failure must not pin weak release');
 let clock=NOW,queue=openAcquisitionRequestQueue(f.dbPath);f.cleanup(()=>queue.close());
 const run=()=>createAcquisitionPageWorker({queue,now:()=>clock,limit:1,processRequest:input=>f.run(input)}).runOnce({priorityRequestId:f.requestId});
 let result=(await run()).results[0];assert.equal(result.state,'held');assert.deepEqual(f.added,[]);
 queue.close();f.reopen();queue=openAcquisitionRequestQueue(f.dbPath);ready=recover;
 for(let tick=0;tick<12&&!f.added.length;tick++){
  clock=Math.max(clock+1000,queue.getResult(f.requestId).nextDueMs);f.setClock(clock);result=(await run()).results[0];
 }
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.deepEqual(f.added,[recover?'strong':'weak']);
 assert.ok(clock-NOW<=183000,'normal bounded worker preference must expire');
 assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');assert.deepEqual(f.started,[recover?'strong':'weak']);
});

test('explicit Auto deterministic listed rejection still selects valid lower quality immediately',async t=>{
 const f=await fixture(t,{episodes:2,requested:[1],registered:true,items:[
  {...release('wrong','[G] Example - 01 1080p'),names:['Example - 02.mkv']},
  release('valid','[G] Example - 01 720p') ]});
 assert.equal(f.selection.begin(f.requestId,'auto',f.selection.snapshot(f.requestId).revision).state,'updated');
 const found=await f.selection.search(f.requestId),wrong=found.items.find(c=>c.title==='[G] Example - 01 1080p');
 const inspected=await f.selection.inspect(f.requestId,wrong.token);assert.equal(inspected.state,'inspection');assert.equal(inspected.reason,'no_requested_video');
 const result=await f.selection.auto(f.requestId,f.selection.snapshot(f.requestId).revision);assert.equal(result.state,'updated');
 assert.equal(f.selection.snapshot(f.requestId).phase,'chosen');assert.equal(f.selection.snapshot(f.requestId).selection.candidate.guid,'valid');
});

test('normal request worker retries refused stopped add after reopen and starts exact candidate once',async t=>{
 let refused=true;
 const f=await fixture(t,{episodes:2,requested:[1,2],registered:true,addResponse:()=>refused?403:200,items:[release('exact','[G] Example - 01 1080p'),release('next','[G] Example - 02 1080p',[2],5)]});
 let clock=NOW,queue=openAcquisitionRequestQueue(f.dbPath);f.cleanup(()=>queue.close());
 const run=()=>createAcquisitionPageWorker({queue,now:()=>clock,limit:1,processRequest:input=>f.run(input)}).runOnce({priorityRequestId:f.requestId});
 const first=(await run()).results[0];assert.equal(first.state,'held');assert.deepEqual(f.added,[]);assert.deepEqual(f.started,[]);
 assert.equal(f.acquisitions.getAttempt(1).status,'dispatch_rejected');assert.equal(queue.getResult(f.requestId).nextDueMs,NOW+60000);
 queue.close();f.reopen();queue=openAcquisitionRequestQueue(f.dbPath);refused=false;clock=NOW+60000;f.setClock(clock);
 const second=(await run()).results[0];assert.equal(second.state,'stopped_observed',JSON.stringify(second));assert.deepEqual(f.added,['exact']);
 assert.notEqual(second.attemptId,1);assert.equal(f.acquisitions.getAttempt(second.attemptId).torrentHash,f.records[0].metadata.hash);
 assert.equal((await f.runStart(second.attemptId)).state,'start_unknown');await f.runStart(second.attemptId);assert.deepEqual(f.started,['exact']);
 f.available.add(1001);clock=queue.getResult(f.requestId).nextDueMs;f.setClock(clock);
 const next=(await run()).results[0];assert.equal(next.state,'stopped_observed',JSON.stringify(next));assert.deepEqual(f.added,['exact','next']);
 assert.deepEqual(f.acquisitions.getFilePlan(next.attemptId).flatMap(file=>file.episodeIds),[1002]);
 assert.equal((await f.runStart(next.attemptId)).state,'start_unknown');assert.deepEqual(f.started,['exact','next']);
});
