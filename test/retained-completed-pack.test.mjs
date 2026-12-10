import assert from 'node:assert/strict';
import { access, mkdir, open, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { stoppedPack } from './helpers/stopped-pack.mjs';
import { multiTorrentQbit } from './helpers/multi-torrent-qbit.mjs';
import { withRescanPublicProof } from './helpers/rescan-public-proof.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { processPureCompletedAttempt } from '../src/acquisition/process-pure-completed-attempt.mjs';
import { publishPureMove } from '../src/acquisition/publish-pure-move.mjs';
import { openShokoRescanLedger } from '../src/acquisition/shoko-rescan-ledger.mjs';
import { processShokoRescan } from '../src/acquisition/process-shoko-rescan.mjs';
import { createStartWorker, openStartQueue } from '../src/acquisition/start-queue.mjs';
import { submitMissingCandidate } from '../src/acquisition/submit-missing-candidate.mjs';

for(const mode of ['ordinary','interrupted priority update','cancel before mutation','foreign entry',
  'reserved restart same candidate','ongoing same candidate','late selected path','sparse partial','sparse enable restart','zero placeholder restart','zero progress with bytes','late positive restart']) {
  test('same retained pack stops, moves only its selections and protects the original ('+mode+')', async t => {
    const f=await stoppedPack(t,{selected:[1],count:3,priorityFailure:'none'});
    const qbit=multiTorrentQbit({saveRoot:f.saveRoot,allowRestartAfterRemoval:true});
    qbit.register({hash:f.hash,bytes:f.bytes,files:f.prepared.files});
    const root=await realpath(f.root), stagingHostPath=path.join(root,'staging');
    const stagingRoot=path.join(stagingHostPath,f.hash);
    const holdingRoot=path.join(root,'Holding'), importRoot=path.join(root,'Import');
    await Promise.all([stagingRoot,holdingRoot,importRoot].map(directory=>mkdir(directory,{recursive:true})));
    const moves=openPureMoveLedger(f.dbPath), rescans=openShokoRescanLedger(f.dbPath);
    try {
    const zeroPlaceholder=mode==='zero placeholder restart';
    const zeroProgress=zeroPlaceholder || mode==='zero progress with bytes';
    let prioritized=false, offline=false, reusing=false;
    let starts=0;
    const priorityWrites=[];
    const transfer=()=>qbit.observed.get(f.hash);
    const fetch=async(url,init={})=>{
      const endpoint=new URL(url).pathname.split('/').at(-1);
      if(['info','files','properties'].includes(endpoint) && offline) throw Error('qBittorrent unavailable');
      if(reusing && endpoint==='start'){
        assert.equal(transfer().torrent.state,zeroProgress?'stoppedDL':'stoppedUP');
        assert.notEqual(mode,'foreign entry');
        qbit.starts.push(f.hash);
        starts++;
        transfer().torrent.state='downloading';
        return new Response('');
      }
      if(endpoint==='properties'){
        const row=transfer().torrent;
        return Response.json({save_path:row.save_path,download_path:'',piece_size:1024});
      }
      const reply=await qbit.fetch(url,init);
      if(endpoint==='add'){
        transfer().torrent.added_on=1;
        transfer().files.forEach((file,i)=>file.piece_range=[i,i+1]);
      }
      if(reusing && endpoint==='filePrio'){
        const body=new URLSearchParams(init.body);
        const [ids,priority]=[body.get('id'),body.get('priority')];
        priorityWrites.push([ids,priority]);
        if(zeroProgress && ids==='1' && priority==='1'){
          const name=path.join(stagingRoot,f.prepared.files[1].name+'.!qB');
          transfer().torrent.state='stoppedDL';
          if(zeroPlaceholder){
            const file=await open(name,'wx');
            try {
              // Linux reports the real zero allocation for this sparse shape.
              if(process.platform==='linux') await file.truncate(f.prepared.files[1].size);
            } finally { await file.close(); }
            assert.equal((await stat(name,{bigint:true})).blocks,0n);
            offline=true;
            throw Error('placeholder created before lost enable response');
          }
          await writeFile(name,Buffer.alloc(100,0x44),{flag:'wx'});
        }
        if(['sparse partial','sparse enable restart'].includes(mode) && ids==='1' && priority==='1'){
          const suffix=mode==='sparse enable restart'?'.!qB':'';
          await writeFile(path.join(stagingRoot,f.prepared.files[1].name+suffix),Buffer.alloc(100));
          if(suffix){offline=true;throw Error('enable accepted before lost response');}
        }
        if(mode==='late positive restart' && ids==='1' && priority==='0'){
          offline=true;
          throw Error('park reset accepted before timeout');
        }
        if(mode==='interrupted priority update' && !prioritized){
          prioritized=true;offline=true;
          throw Error('response lost after qBittorrent applied it');
        }
      }
      return reply;
    };
    const original=f.attemptId;
    f.state.clock=1000;
    assert.equal((await f.submit({fetchImpl:fetch})).state,'stopped_observed');
    assert.equal((await f.start({fetchImpl:fetch})).state,'start_unknown');
    assert.deepEqual(transfer().files.map(file=>file.priority),[1,0,0]);
    const finish=async(attemptId,index)=>{
      const file=f.prepared.files[index];
      const downloader=transfer();
      downloader.files[index].progress=1;
      downloader.files[0].is_seed=true;
      Object.assign(downloader.torrent,{state:'uploading',progress:1,amount_left:0,downloaded:(index+1)*100});
      if((mode==='sparse enable restart' || zeroPlaceholder) && index===1) await unlink(path.join(stagingRoot,file.name+'.!qB'));
      await writeFile(path.join(stagingRoot,file.name),Buffer.alloc(file.size,index));
      f.state.clock+=100;
      const completed=await processPureCompletedAttempt({
        requests:f.requests,acquisitions:f.ledger,pureMoves:moves,attemptId,nowMs:f.state.clock,
        stagingHostPath,qbitStagingRoot:f.saveRoot,holdingRoot,importRoot,
        qbittorrent:{baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID'},
        fetchImpl:fetch,verifyStagingRoot:f.verifyStagingRoot,
        verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'}),
      });
      assert.equal(completed.state,'handoff_prepared',JSON.stringify(completed));
      assert.equal(transfer().torrent.state,'stoppedUP');
      assert.equal((await publishPureMove({attemptId,ledger:moves,holdingRoot,importRoot,nowMs:f.state.clock})).state,
        'published_observed');
      await assert.rejects(access(path.join(stagingRoot,file.name)),{code:'ENOENT'});
      f.state.clock+=301_000;
      const item=rescans.listDue({nowMs:f.state.clock}).find(row=>row.attemptId===attemptId);
      assert.ok(item);
      const result=await processShokoRescan(withRescanPublicProof({item,ledger:rescans,importRoot,
        shokoMount:{localRoot:root,appRoot:'/pure'},nowMs:f.state.clock,now:()=>f.state.clock,
        readQueue:async()=>({state:'queue_idle_unverified'}),
        readFile:async({sourcePath})=>[{ID:71+index,Size:file.size,
          Locations:[{AbsolutePath:sourcePath,IsAccessible:true}],
          SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:f.ids[index]}]}]}],
        verifyPlex:async()=>({state:'available',fileId:71+index}),
        rescan:async()=>assert.fail('ordinary observed linkage requires no rescan dispatch')}));
      assert.equal(result.state,'linked',JSON.stringify(result));
      return path.join(importRoot,'negev-'+attemptId+'-'+f.hash.slice(0,16),file.name);
    };
    const originalPublished=await finish(original,0);
    const originalStat=await stat(originalPublished);
    const detail={state:'details',complete:true,total:3,anidbId:42,kind:'series',title:'Example',restricted:false,
      page:1,nextPage:null,episodes:f.ids.map((id,i)=>({id,number:i+1,type:'Episode'}))};
    const candidate=['reserved restart same candidate','ongoing same candidate'].includes(mode) ? f.candidate :
      {...f.candidate,indexerId:9,guid:'only-seeded-mirror'};
    const readEvidence=async({episodeIds})=>({anidbId:42,episodeIds,observedAtMs:f.state.clock,
      shoko:{state:'ok',complete:true,files:[]},
      plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]},
      importFence:{state:'settled',anidbId:42,episodeIds,beforeObservedAtMs:f.state.clock,afterObservedAtMs:f.state.clock}});
    const create=(member,episodeIndexes=[1])=>f.requests.submit({requesterId:member,requestKey:'member-'+member,nowMs:f.state.clock,
      intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:episodeIndexes.map(index=>f.ids[index])}}).requestId;
    const submit=(id,index=1)=>submitMissingCandidate({request:f.requests.getRequest(id),candidate,detail,episodeIds:[f.ids[index]],
      plannedFiles:[{...f.prepared.files[index],episodeIds:[f.ids[index]]}],expectedHash:f.hash,
      ledger:f.ledger,readEvidence,publicLibraryIds:[102],authorizeRequest:f.authorizeRequest,
      readPublicCoverage:async({episodeIds})=>({targetCount:episodeIds.length,verifiedTargets:0,availableEpisodeIds:[]}),
      now:()=>f.state.clock,prowlarr:{baseUrl:'http://prowlarr.invalid/',apiKey:'synthetic',indexerIds:[candidate.indexerId],
        releaseQueries:['Example'],fetchImpl:async url=>new URL(url).pathname.includes('/download')
          ?new Response(f.bytes,{headers:{'content-type':'application/x-bittorrent'}})
          :Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.invalid/'+candidate.indexerId+'/download?apikey=synthetic&link=mirror&file=Example'}])},
      qbittorrent:{hostPath:stagingHostPath,baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',
        saveRoot:f.saveRoot,verifyStagingRoot:f.verifyStagingRoot,fetchImpl:fetch}});
    let requestId=create(2,mode==='ongoing same candidate'?[1,2]:[1]);
    reusing=true;
    transfer().files[1].progress=zeroProgress?0:0.01; // A boundary can already cover a piece of B.
    if(mode==='foreign entry'){
      transfer().torrent.category='managedElsewhere';
      assert.equal((await submit(requestId)).reason,'candidate_hash_in_use');
      assert.deepEqual(priorityWrites,[]);
      return;
    }
    if(['cancel before mutation','reserved restart same candidate'].includes(mode)){
      const record=f.ledger.recordFilePlan;
      f.ledger.recordFilePlan=()=>({state:'held',reason:'test_interrupts_before_mutation'});
      const interrupted=await submit(requestId);
      assert.equal(interrupted.reason,'test_interrupts_before_mutation',JSON.stringify(interrupted));
      f.ledger.recordFilePlan=record;
      assert.deepEqual(priorityWrites,[]);
      assert.deepEqual(transfer().files.map(file=>file.priority),[1,0,0]);
      if(mode==='cancel before mutation'){
        assert.equal(f.requests.cancelRequest({requesterId:2,requestId,nowMs:f.state.clock}).state,'cancelled');
        requestId=create(3);
      }
      f.reopen();
    }
    const outcome=await submit(requestId);
    if(mode==='zero progress with bytes'){
      assert.equal(outcome.reason,'retained_pack_changed');
      assert.equal(starts,0);
      assert.deepEqual(qbit.adds,[f.hash]);
      return;
    }
    if(['interrupted priority update','sparse enable restart','zero placeholder restart'].includes(mode)){
      assert.equal(outcome.reason,'provider_unavailable',JSON.stringify(outcome));
      assert.equal(f.requests.cancelRequest({requesterId:2,requestId,nowMs:f.state.clock}).reason,'acquisition_started');
      f.useAttempt(original+1);
      offline=false;
    } else {
      assert.equal(outcome.state,'stopped_observed',JSON.stringify(outcome));
      f.useAttempt(outcome.attemptId);
    }
    f.reopen();
    let replacement=f.attemptId, selectedIndex=1;
    if(mode==='late selected path'){
      const chosen=path.join(stagingRoot,f.prepared.files[1].name);
      await writeFile(chosen,Buffer.alloc(100,0x44));
      assert.equal((await f.start({fetchImpl:fetch,stagingHostPath,readEvidence})).reason,'retained_pack_changed');
      assert.equal(starts,0);
      await unlink(chosen);
    }
    if(mode==='sparse partial'){
      assert.ok(f.ledger.getRetainedPack(replacement).pathEvidence[0][1]);
    }
    if(mode==='reserved restart same candidate') assert.equal(replacement,original+1);
    if(mode==='late positive restart'){
      const readPublicCoverage=async()=>({targetCount:1,verifiedTargets:1,availableEpisodeIds:[f.ids[1]]});
      const firstPark=await f.start({fetchImpl:fetch,stagingHostPath,readEvidence,readPublicCoverage});
      assert.equal(firstPark.reason,'retained_pack_changed',JSON.stringify(firstPark));
      assert.equal(f.ledger.getRetainedPack(replacement).phase,'parking');
      assert.deepEqual(transfer().files.map(file=>file.priority),[0,0,0]);
      f.reopen();
      offline=false;
      assert.equal((await f.start({fetchImpl:fetch,stagingHostPath,readEvidence,readPublicCoverage})).reason,
        'target_already_available');
      assert.equal(f.ledger.getRetainedPack(replacement).phase,'parked');
      assert.equal(starts,0);
      const next=await submit(create(3,[2]),2);
      assert.equal(next.state,'stopped_observed',JSON.stringify(next));
      replacement=next.attemptId;
      selectedIndex=2;
      f.useAttempt(replacement);
    }
    let started;
    const startQueue=openStartQueue(f.dbPath,{acquisitions:f.ledger});
    try{
      const worker=createStartWorker({queue:startQueue,now:()=>f.state.clock,
        processAttempt:({attemptId})=>{
          assert.equal(attemptId,replacement);
          return f.start({fetchImpl:fetch,stagingHostPath,readEvidence,attemptOperationHeld:true});
        }});
      const processed=await worker.runOnce();
      assert.equal(processed.state,'processed',JSON.stringify(processed));
      started=processed.result;
    } finally { startQueue.close(); }
    assert.equal(started.state,'start_unknown',JSON.stringify(started));
    assert.equal((await f.start({fetchImpl:fetch,stagingHostPath,readEvidence})).sendNow,false);
    assert.equal(starts,1);
    if(mode==='sparse enable restart' || zeroPlaceholder) assert.equal(f.ledger.getRetainedPack(replacement).pathEvidence[0][1][0],'.!qB');
    assert.deepEqual(priorityWrites,mode==='late positive restart' ? [['0','0'],['1','1'],['1','0'],['2','1']] :
      [['0','0'],['1','1']]);
    assert.deepEqual(transfer().files.map(file=>file.priority),selectedIndex===1?[0,1,0]:[0,0,1]);
    assert.deepEqual(qbit.adds,[f.hash]);
    await finish(replacement,selectedIndex);
    const oldAfter=await stat(originalPublished);
    assert.equal(oldAfter.ino,originalStat.ino);
    assert.equal(oldAfter.mtimeMs,originalStat.mtimeMs);
    assert.deepEqual(f.ledger.getAttempt(original).episodeIds,[f.ids[0]]);
    assert.deepEqual(f.ledger.getAttempt(replacement).episodeIds,[f.ids[selectedIndex]]);
    await assert.rejects(access(path.join(stagingRoot,f.prepared.files[2].name)),{code:'ENOENT'});
    if(mode==='ongoing same candidate'){
      const third=await submit(requestId,2);
      assert.equal(third.state,'stopped_observed',JSON.stringify(third));
      f.useAttempt(third.attemptId);
      f.reopen();
      assert.equal((await f.start({fetchImpl:fetch,stagingHostPath,readEvidence})).state,'start_unknown');
      assert.deepEqual(priorityWrites,[['0','0'],['1','1'],['1','0'],['2','1']]);
      assert.equal(starts,2);
      assert.deepEqual(qbit.adds,[f.hash]);
      await finish(third.attemptId,2);
    }
    } finally {
      rescans.close();
      moves.close();
    }
  });
}
