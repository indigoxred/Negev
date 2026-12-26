import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,readFile,writeFile,copyFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {materializeHistoricalCode} from './historical-code.mjs';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openPendingTitleLedger} from '../src/requests/pending-title-ledger.mjs';
import {processRecordedStart} from '../src/acquisition/process-recorded-start.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
import {previewRequestCandidate} from '../src/acquisition/request-candidate-preflight.mjs';
import {submitMissingCandidate} from '../src/acquisition/submit-missing-candidate.mjs';
import {openHandoffLedger} from '../test/helpers/historical-handoff-ledger.mjs';

const repo=fileURLToPath(new URL('../',import.meta.url));
const output=path.resolve(process.argv[2]??path.join(repo,'../../outputs/Negev-Reconstructed-Acceptance-20261129'));
await mkdir(output,{recursive:true});
const oldRoot=path.join(output,'historical');await mkdir(oldRoot,{recursive:true});
const provenance=[];
provenance.push(await materializeHistoricalCode({repo,output:path.join(oldRoot,'v336'),tag:'v0.0.336',roots:[
  'src/requests/request-ledger.mjs','src/acquisition/acquisition-ledger.mjs',
  'src/acquisition/qbittorrent-add-form.mjs','src/acquisition/submit-stopped-candidate.mjs',
  'src/acquisition/process-recorded-start.mjs','src/acquisition/handoff-ledger.mjs']}));
provenance.push(await materializeHistoricalCode({repo,output:path.join(oldRoot,'v326'),tag:'v0.0.326',roots:[
  'src/requests/request-ledger.mjs','src/requests/pending-title-ledger.mjs']}));
const helper=await readFile(path.join(repo,'test/helpers/stopped-pack.mjs'),'utf8');
await writeFile(path.join(oldRoot,'stopped-v336.mjs'),helper.replaceAll('../../src/','./v336/src/'));
const {stoppedPack}=await import(pathToFileURL(path.join(oldRoot,'stopped-v336.mjs')));
const old326Requests=await import(pathToFileURL(path.join(oldRoot,'v326/src/requests/request-ledger.mjs')));
const old326Pending=await import(pathToFileURL(path.join(oldRoot,'v326/src/requests/pending-title-ledger.mjs')));
const old336Handoffs=await import(pathToFileURL(path.join(oldRoot,'v336/src/acquisition/handoff-ledger.mjs')));
const old336Evidence=await import(pathToFileURL(path.join(oldRoot,'v336/src/acquisition/handoff-evidence.mjs')));
const results=[];
const idempotentClose=ledger=>{const close=ledger.close.bind(ledger);let closed=false;ledger.close=()=>{if(!closed){closed=true;close();}};};

for(const scenario of ['U01_reserved','U02_stopped','U03_priority_before','U04_priority_after','U05_manual_subset','sent_start_guard']){
  const cleanups=[],selected=scenario==='U05_manual_subset'||scenario.startsWith('U03')||scenario.startsWith('U04')?[2,4,6]:[1,2,3,4,5,6];
  const x=await stoppedPack({after:fn=>cleanups.push(fn)},{count:6,selected,reserve:scenario!=='U05_manual_subset',
    priorityFailure:scenario==='U03_priority_before'?'before':scenario==='U04_priority_after'?'after':'none'});
  let requests,acquisitions;
  try{
    idempotentClose(x.ledger);idempotentClose(x.requests);
    const preference={group:'G',audio:'japanese',knownEpisodeIds:x.ids,createdMs:100};
    if(scenario==='U05_manual_subset'){
      assert.equal(x.requests.updateReleaseControl(x.requestId,0,{mode:'manual',phase:'chosen',preference,
        selection:{candidate:x.candidate,preview:{state:'preflight',requestId:x.requestId,anidbId:42,torrentHash:x.hash,
          episodeIds:x.selectedFiles.flatMap(file=>file.episodeIds),files:x.selectedFiles}}},100).state,'updated');
      const reserved=x.ledger.reserve({requestId:x.requestId,candidate:x.candidate,episodeIds:x.selectedFiles.flatMap(file=>file.episodeIds),
        preparedHash:x.hash,plannedFiles:x.selectedFiles,nowMs:200});assert.equal(reserved.state,'reserved');x.useAttempt(reserved.attemptId);
      x.ledger.bindPreparedTorrent({attemptId:x.attemptId,candidate:x.candidate,hash:x.hash,nowMs:201});
      x.ledger.recordFilePlan({attemptId:x.attemptId,hash:x.hash,plannedFiles:x.selectedFiles,nowMs:202});
    }
    if(scenario!=='U01_reserved'){
      const old=await x.submit();
      assert.equal(old.state,scenario==='U03_priority_before'?'held':'stopped_observed',JSON.stringify(old));
      assert.equal(x.state.adds,1);
    }
    if(scenario==='sent_start_guard')assert.equal((await x.start()).state,'start_unknown');
    const before={adds:x.state.adds,starts:x.state.starts,priorities:x.state.priorities,scope:x.requests.getRequest(x.requestId).episodeIds};
    x.ledger.close();x.requests.close();
    await copyFile(x.dbPath,path.join(output,scenario+'-v336.sqlite'));
    requests=openRequestLedger(x.dbPath);acquisitions=openAcquisitionLedger(x.dbPath);
    const owned=new Set(['U01_reserved','U02_stopped'].includes(scenario)?x.ids.slice(0,2):[]);
    const readPublicCoverage=async request=>({targetCount:request.episodeIds.length,
      verifiedTargets:request.episodeIds.filter(id=>owned.has(id)).length,
      availableEpisodeIds:request.episodeIds.filter(id=>owned.has(id)),uncertainEpisodeIds:[]});
    const readEvidence=async({episodeIds})=>({anidbId:42,episodeIds,observedAtMs:x.state.clock,
      importFence:{state:'settled',anidbId:42,episodeIds,beforeObservedAtMs:x.state.clock,afterObservedAtMs:x.state.clock},
      shoko:{state:'ok',complete:true,files:episodeIds.filter(id=>owned.has(id)).map(id=>({fileId:id,anidbId:42,episodeIds:[id],coverage:[{episodeId:id,start:0,end:100}],storageKey:'owned-'+id}))},
      plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:episodeIds.filter(id=>owned.has(id)).map(id=>({storageKey:'owned-'+id,libraryId:102,readable:true}))}});
    const detail={state:'details',complete:true,total:6,page:1,nextPage:null,anidbId:42,kind:'series',title:'Example',restricted:false,
      airDate:'1960-01-01',endDate:'1960-02-01',episodeCount:6,
      episodes:x.ids.map((id,index)=>({id,number:index+1,type:'Episode',title:'Episode '+(index+1)}))};
    if(scenario==='U01_reserved'){
      const process=createAcquisitionRequestProcessor({readRequest:id=>requests.getRequest(id),readPublicCoverage,
        discoverCandidates:async()=>({state:'candidates',requestId:x.requestId,anidbId:42,items:[x.candidate]}),
        previewCandidate:()=>previewRequestCandidate({requestId:x.requestId,candidate:x.candidate,readRequest:id=>requests.getRequest(id),loadDetail:async()=>detail,prepare:async()=>x.prepared}),
        loadDetail:async()=>detail,now:()=>x.state.clock,
        submitCandidate:input=>submitMissingCandidate({...input,ledger:acquisitions,readEvidence,readPublicCoverage,publicLibraryIds:[102],authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
          prowlarr:{baseUrl:'http://prowlarr.invalid/',apiKey:'synthetic',indexerIds:[7],releaseQueries:['Example'],
            fetchImpl:async url=>new URL(url).pathname.includes('/download')?new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}}):Response.json([{...x.candidate,protocol:'torrent',downloadUrl:'http://prowlarr.invalid/7/download?apikey=synthetic&link=season-pack&file=Example'}])},
          qbittorrent:{hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',saveRoot:x.saveRoot,verifyStagingRoot:x.verifyStagingRoot,fetchImpl:x.fetchImpl}})});
      const submitted=await process({requestId:x.requestId});assert.equal(submitted.state,'stopped_observed',JSON.stringify(submitted));
      assert.equal(submitted.attemptId,x.attemptId);
    }
    const start=()=>processRecordedStart({attemptId:x.attemptId,requests,acquisitions,stagingHostPath:'/staging',qbitStagingRoot:x.saveRoot,
      qbittorrent:{baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID'},verifyStagingRoot:x.verifyStagingRoot,fetchImpl:x.fetchImpl,
      authorizeRequest:x.authorizeRequest,readEvidence,readPublicCoverage,publicLibraryIds:[102],now:()=>x.state.clock});
    let last;
    for(let turn=0;turn<4;turn++){
      last=await start();if(last.state==='start_unknown'||scenario==='sent_start_guard')break;
      assert.ok(['file_selection_changed','passive_exclusion_unconfirmed'].includes(last.reason),JSON.stringify(last));
      acquisitions.close();requests.close();requests=openRequestLedger(x.dbPath);acquisitions=openAcquisitionLedger(x.dbPath);x.state.clock+=100;
    }
    if(scenario!=='sent_start_guard')assert.equal(last.state,'start_unknown',JSON.stringify(last));
    assert.equal(x.state.adds,1);assert.equal(x.state.starts,1);
    const wanted=['U01_reserved','U02_stopped'].includes(scenario)?[3,4,5,6]:selected;
    assert.deepEqual(x.files.map(file=>file.priority),x.ids.map((_,index)=>wanted.includes(index+1)?1:0));
    assert.deepEqual(requests.getRequest(x.requestId).episodeIds,x.ids);
    if(scenario==='U05_manual_subset'){
      const control=requests.getReleaseControl(x.requestId,300);assert.equal(control.mode,'manual');assert.deepEqual(control.preference,preference);
    }
    await start();assert.equal(x.state.adds,1);assert.equal(x.state.starts,1);
    results.push({scenario,state:'passed',before,after:{adds:x.state.adds,starts:x.state.starts,priorities:x.state.priorities,scope:requests.getRequest(x.requestId).episodeIds},wanted});
    acquisitions.close();requests.close();acquisitions=requests=null;
    await copyFile(x.dbPath,path.join(output,scenario+'-current.sqlite'));
  }finally{acquisitions?.close();requests?.close();for(const cleanup of cleanups)await cleanup();}
}

{
 const cleanups=[],x=await stoppedPack({after:fn=>cleanups.push(fn)},{count:1,selected:[1],priorityFailure:'none'});
 let oldHandoff,currentHandoff;
 try{
  idempotentClose(x.ledger);idempotentClose(x.requests);
  assert.equal((await x.submit()).state,'stopped_observed');assert.equal((await x.start()).state,'start_unknown');
  const details={anidbId:42,torrentHash:x.hash,files:[{name:x.files[0].name,size:100,ed2k:'A'.repeat(32),anidbFileId:51,episodeIds:[1001]}],subtitles:[]};
  const evidence=old336Evidence.evaluateHandoffEvidence(details);assert.equal(evidence.state,'valid');
  oldHandoff=old336Handoffs.openHandoffLedger(x.dbPath);
  const saved=oldHandoff.recordPrepared({attemptId:x.attemptId,prepared:{...details,state:'handoff_prepared',publishReady:false,holdingPath:path.join(x.root,'holding'),evidenceDigest:evidence.digest},nowMs:400});
  assert.equal(saved.state,'prepared');assert.equal(oldHandoff.beginPublish({attemptId:x.attemptId,evidenceDigest:evidence.digest,nowMs:401}).sendNow,true);
  oldHandoff.close();oldHandoff=null;x.ledger.close();x.requests.close();
  await copyFile(x.dbPath,path.join(output,'legacy-publish-unknown-v336.sqlite'));
  currentHandoff=openHandoffLedger(x.dbPath);
  assert.equal(currentHandoff.getHandoff(x.attemptId).status,'publish_unknown');
  assert.equal(currentHandoff.beginPublish({attemptId:x.attemptId,evidenceDigest:evidence.digest,nowMs:500}).sendNow,false);
  assert.equal(currentHandoff.cancelUnsentPublish({attemptId:x.attemptId,evidenceDigest:evidence.digest,sendToken:'11111111-1111-4111-8111-111111111111',nowMs:501}).state,'held');
  assert.equal(currentHandoff.getHandoff(x.attemptId).status,'publish_unknown');
  currentHandoff.close();currentHandoff=null;
  await copyFile(x.dbPath,path.join(output,'legacy-publish-unknown-current.sqlite'));
  results.push({scenario:'actual336_legacy_publish_unknown',state:'passed',automaticResend:false,automaticReset:false,operatorDisposition:'docs/legacy-publication-recovery.md'});
 }finally{oldHandoff?.close();currentHandoff?.close();for(const cleanup of cleanups)await cleanup();}
}

for(const mismatch of ['none','owner','title','scope']){
  const root=await mkdtemp(path.join(tmpdir(),'negev-actual326-')),dbPath=path.join(root,'state.sqlite');
  let oldRequests=old326Requests.openRequestLedger(dbPath),oldPending=old326Pending.openPendingTitleLedger(dbPath);
  let currentRequests,currentPending;
  try{
    const prep=oldPending.enqueue({requesterId:7,anidbId:4158,title:'Pale Cocoon',requestKey:'actual326',releaseMode:'auto_review',nowMs:1000});
    const claim=oldPending.claimDue({nowMs:1000,leaseMs:1000});
    oldPending.defer({intentId:claim.id,version:claim.version,nowMs:1000,delayMs:1000,reason:'already_monitored_elsewhere'});
    const anidbId=mismatch==='title'?9999:4158;
    const saved=oldRequests.submit({requesterId:mismatch==='owner'?8:7,requestKey:'actual326',
      commandKey:JSON.stringify([anidbId,mismatch==='scope'?'episodes':'installment',mismatch==='scope'?[88]:null]),nowMs:2000,
      intent:{state:'ready',anidbId,title:'Pale Cocoon',kind:'series',monitorFuture:true,episodeIds:[88]}});
    oldPending.close();oldRequests.close();oldPending=oldRequests=null;
    await copyFile(dbPath,path.join(output,'promotion-'+mismatch+'-v326.sqlite'));
    currentRequests=openRequestLedger(dbPath);currentPending=openPendingTitleLedger(dbPath);
    const recovered=currentPending.get(prep.intentId);
    if(mismatch==='none'){assert.equal(recovered.state,'resolved');assert.equal(recovered.normalRequestId,saved.requestId);}
    else assert.notEqual(recovered.state,'resolved');
    assert.equal(currentRequests.countRequests(),1);
    currentPending.close();currentRequests.close();currentPending=currentRequests=null;
    await copyFile(dbPath,path.join(output,'promotion-'+mismatch+'-current.sqlite'));
    currentRequests=openRequestLedger(dbPath);currentPending=openPendingTitleLedger(dbPath);
    assert.equal(currentRequests.countRequests(),1);assert.equal(currentPending.get(prep.intentId).state,recovered.state);
    results.push({scenario:'actual326_promotion_'+mismatch,state:'passed',preparationId:prep.intentId,requestId:saved.requestId,after:recovered.state});
  }finally{oldPending?.close();oldRequests?.close();currentPending?.close();currentRequests?.close();await rm(root,{recursive:true,force:true});}
}
const revision=spawnSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8',windowsHide:true}).stdout.trim();
await writeFile(path.join(output,'historical-upgrades.json'),JSON.stringify({revision,provenance,results},null,2));
console.log(JSON.stringify({revision,passed:results.length,scenarios:results.map(result=>result.scenario)}));
