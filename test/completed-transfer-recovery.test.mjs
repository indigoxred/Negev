import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { stoppedPack, encode } from './helpers/stopped-pack.mjs';
import { multiTorrentQbit } from './helpers/multi-torrent-qbit.mjs';
import { longReplacementScope } from './helpers/long-replacement-scope.mjs';
import { withRescanPublicProof } from './helpers/rescan-public-proof.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { preparePureMove } from '../src/acquisition/pure-move-handoff.mjs';
import { publishPureMove } from '../src/acquisition/publish-pure-move.mjs';
import { openShokoRescanLedger } from '../src/acquisition/shoko-rescan-ledger.mjs';
import { processShokoRescan } from '../src/acquisition/process-shoko-rescan.mjs';
import { submitMissingCandidate } from '../src/acquisition/submit-missing-candidate.mjs';
import { collectTargetScopedUncertain } from '../src/acquisition/collect-target-scoped-uncertain.mjs';
import { collectReplacementAbsence } from '../src/acquisition/collect-replacement-absence.mjs';

for (const [replacement, firstAcquisition, accepts, priorHistory] of [
  [false,false,true], [false,true,true], [true,false,true], [true,true,false],
  [false,true,false,'released'], [false,true,false,'bonus'], [false,true,false,'available'],
]) {
  test(`another member ${replacement ? 'replaces a withdrawn episode with a different hash' :
    'starts only the previously excluded file from a completed pack mirror'} (first acquisition policy: ${firstAcquisition}, history: ${priorHistory ?? 'none'})`, async t => {
    const x = await stoppedPack(t, {selected:[1], priorityFailure:'none'});
    const qbit = multiTorrentQbit({saveRoot:x.saveRoot, allowRestartAfterRemoval:true});
    qbit.register({hash:x.hash,bytes:x.bytes,files:x.prepared.files});
    const first = await x.submit({fetchImpl:qbit.fetch});
    assert.equal(first.state,'stopped_observed',JSON.stringify(first));
    assert.equal((await x.start({fetchImpl:qbit.fetch})).state,'start_unknown');
    assert.deepEqual(qbit.observed.get(x.hash).files.map(f=>f.priority),[1,0]);

    const root = await realpath(x.root);
    const stagingRoot = path.join(root,'.staging',x.hash);
    const holdingRoot = path.join(root,'Holding');
    const importRoot = path.join(root,'Import');
    const [file] = x.selectedFiles;
    await Promise.all([stagingRoot,holdingRoot,importRoot].map(dir=>mkdir(dir,{recursive:true})));
    await writeFile(path.join(stagingRoot,file.name),Buffer.alloc(file.size));
    const moves = openPureMoveLedger(x.dbPath);
    const rescans = openShokoRescanLedger(x.dbPath);
    let replacementScope;
    try {
      const attemptId = x.attemptId;
      x.state.clock += 100;
      const prepared = await preparePureMove({attemptId,torrentHash:x.hash,stagingRoot,holdingRoot,importRoot,
        files:[file],recordIntent:input=>moves.recordIntent({...input,nowMs:x.state.clock})});
      assert.equal(prepared.state,'prepared',JSON.stringify(prepared));
      assert.equal(moves.markPrepared({attemptId,nowMs:x.state.clock}).state,'prepared');
      assert.equal((await publishPureMove({attemptId,ledger:moves,holdingRoot,importRoot,
        nowMs:x.state.clock})).state,'published_observed');

      const episodeId = x.ids[replacement?0:1];
      const member = x.requests.submit({requesterId:2,requestKey:'different-member',nowMs:x.state.clock,
        intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[episodeId]}});
      const request = x.requests.getRequest(member.requestId);
      const info = {name:'Example',files:x.prepared.files.map(f=>({length:f.size,path:f.name.split('/')})),
        'piece length':16384,pieces:Buffer.alloc(20,98)};
      const hash = replacement ? createHash('sha1').update(encode(info)).digest('hex') : x.hash;
      const bytes = replacement ? encode({info}) : x.bytes;
      qbit.register({hash,bytes,files:x.prepared.files});
      const candidate = {...x.candidate,indexerId:9,guid:replacement?'replacement':'mirror',
        title:'Example 01-02 1080p'};
      const detail = {state:'details',complete:true,total:2,anidbId:42,kind:'series',title:'Example',
        restricted:false,page:1,nextPage:null,episodes:x.ids.map((id,i)=>({id,number:i+1,type:'Episode'}))};
      let startingReplacement = false, replacementReads = 0;
      if (replacement && !firstAcquisition) replacementScope = await longReplacementScope({
        dbPath: x.dbPath, root, now: () => x.state.clock, targetEpisodeId: episodeId,
      });
      const evidence = replacement && !firstAcquisition ? (input, context) => {
        assert.equal(context.requestId, request.id);
        if (startingReplacement) assert.equal(x.ledger.requiresPublishedReplacementProof({
          requestId: context.requestId, episodeIds: input.episodeIds,
        }), true, 'the persisted withdrawal receipt survives into the Start check');
        return collectReplacementAbsence({ ...input, publicLibraryIds:[102], now:()=>x.state.clock,
          readImportActivity:async()=>({state:'quiet_observed',fingerprint:'same import scope'}),
          readEpisode:async target=>({...target,state:'replacement_identity',
            shokoEpisodeId:81,shokoSeriesId:21,tmdbEpisodeIds:[91],tvdbEpisodeIds:[]}),
          readPlex:async (...args) => {
            replacementReads++;
            return replacementScope.read(...args);
          } });
      } : firstAcquisition ? input => collectTargetScopedUncertain({
        ...input, publicLibraryIds:[102], now:()=>x.state.clock,
        readEpisode: async target=>({...target,state:'empty_episode'}),
        probePublic: async()=>({state:'healthy_unconfirmed',libraryIds:[102],parts:[],complete:false,
          sourceVerified:true,probeCoverage:'health_only'}),
      }) : async ({episodeIds})=>({anidbId:42,episodeIds,observedAtMs:x.state.clock,
        shoko:{state:'ok',complete:true,files:[]},
        plex:{state:'ok',complete:true,sourceVerified:true,libraryIds:[102],parts:[]},
        importFence:{state:'settled',anidbId:42,episodeIds,beforeObservedAtMs:x.state.clock,afterObservedAtMs:x.state.clock}});
      let publicPositive = false;
      const submit = () => submitMissingCandidate({request,candidate,detail,episodeIds:[episodeId],
        plannedFiles:[{...x.prepared.files[replacement?0:1],episodeIds:[episodeId]}],expectedHash:hash,
        ledger:x.ledger,readEvidence:evidence,publicLibraryIds:[102],authorizeRequest:x.authorizeRequest,
        firstTimePolicy:firstAcquisition?'single_uncertain_attempt':'strict',
        readPublicCoverage: async () => ({targetCount:1,verifiedTargets:Number(publicPositive),
          availableEpisodeIds:publicPositive?[episodeId]:[]}),
        now:()=>x.state.clock,
        prowlarr:{baseUrl:'http://prowlarr.invalid/',apiKey:'synthetic',indexerIds:[9],releaseQueries:['Example'],
          fetchImpl:async url=>new URL(url).pathname.includes('/download')
            ? new Response(bytes,{headers:{'content-type':'application/x-bittorrent'}})
            : Response.json([{...candidate,protocol:'torrent',
              downloadUrl:'http://prowlarr.invalid/9/download?apikey=synthetic&link=mirror&file=Example'}])},
        qbittorrent:{hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',
          saveRoot:x.saveRoot,verifyStagingRoot:x.verifyStagingRoot,fetchImpl:qbit.fetch}});
      assert.equal((await submit()).state,'held','a publication awaiting rescan cannot be reused');
      assert.equal(qbit.adds.length,1);

      x.state.clock += 301_000;
      const [item] = rescans.listDue({nowMs:x.state.clock});
      assert.ok(item);
      const verified = await processShokoRescan(withRescanPublicProof({item,ledger:rescans,importRoot,
        shokoMount:{localRoot:root,appRoot:'/pure'},nowMs:x.state.clock,now:()=>x.state.clock,
        readQueue:async()=>({state:'queue_idle_unverified'}),
        readFile:async ({sourcePath})=>[{ID:71,Size:file.size,
          Locations:[{AbsolutePath:sourcePath,IsAccessible:true}],
          SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:x.ids[0]}]}]}],
        verifyPlex:async()=>({state:'available',fileId:71}),
        rescan:async()=>assert.fail('ordinary linkage requires no dispatch')}));
      assert.equal(verified.state,'linked',JSON.stringify(verified));
      const db = new DatabaseSync(x.dbPath,{readOnly:true});
      try {
        assert.equal(db.prepare('SELECT status FROM acquisition_starts WHERE attempt_id=?').get(attemptId).status,'start_unknown');
      } finally {db.close();}

      assert.equal((await submit()).state,'held','the predecessor is still present');
      assert.equal(qbit.adds.length,1);
      const predecessorTransfer = qbit.observed.get(x.hash);
      qbit.observed.delete(x.hash);
      x.reopen();
      x.state.clock += 1000;
      if (priorHistory === 'available') publicPositive = true;
      if (['released', 'bonus'].includes(priorHistory)) {
        const olderRequest = x.requests.submit({requesterId:3,requestKey:'older-member',nowMs:x.state.clock,
          intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[episodeId]}}).requestId;
        const older = x.ledger.reserve({requestId:olderRequest,candidate:{...candidate,guid:'other-history'},
          episodeIds:[episodeId],nowMs:x.state.clock,restricted:false});
        assert.equal(older.state,'reserved',JSON.stringify(older));
        assert.equal(x.ledger.releaseReserved({attemptId:older.attemptId,nowMs:x.state.clock}).state,'released_pre_dispatch');
        if (priorHistory === 'bonus') {
          const history = new DatabaseSync(x.dbPath);
          try {
            // An old uploaded bonus can be playable in its journal while its
            // main claim has been released and its public copy has withdrawn.
            history.prepare('DELETE FROM acquisition_target_claims WHERE attempt_id=?').run(older.attemptId);
            history.prepare(`INSERT INTO acquisition_bonus_files
              (attempt_id,file_name,size,anidb_id,episode_id,kind,evidence,status,active,shoko_file_id,
              next_check_ms,checked_ms,created_ms) VALUES (?, ?, 100,42,?,'extra',
              'shoko_filename_prediction','playable',0,72,0,0,0)`)
              .run(older.attemptId,'older-extra.mkv',episodeId);
          } finally { history.close(); }
        }
      }
      if (replacement && !firstAcquisition) {
        replacementScope.survivingAlternate(true);
        assert.equal((await submit()).reason, 'target_already_available');
        assert.deepEqual(qbit.adds, [x.hash]);
        replacementScope.survivingAlternate(false);
        assert.equal((await submit()).reason, 'replacement_scope_check_pending');
        assert.deepEqual(qbit.adds, [x.hash]);
        replacementScope.reopen();
        x.reopen();
      }
      let second = await submit();
      for (let turn = 0; turn < 40 && second.reason === 'replacement_scope_check_pending'; turn++) {
        assert.deepEqual(qbit.adds, [x.hash]);
        x.state.clock += 60_000;
        second = await submit();
      }
      if (!accepts) {
        assert.equal(second.state,'held',JSON.stringify(second));
        assert.deepEqual(qbit.adds,[x.hash]);
        assert.deepEqual(qbit.starts,[x.hash]);
        return;
      }
      assert.equal(second.state,'stopped_observed',JSON.stringify(second));
      x.useAttempt(second.attemptId);
      if (replacement) {
        startingReplacement = true;
        x.reopen();
        replacementScope.reopen();
        replacementScope.survivingAlternate(true);
        assert.equal((await x.start({ fetchImpl: qbit.fetch, readEvidence: evidence })).reason, 'target_already_available');
        assert.deepEqual(qbit.starts, [x.hash]);
        replacementScope.survivingAlternate(false);
        qbit.observed.set(x.hash,predecessorTransfer);
        let status = await x.start({ fetchImpl: qbit.fetch, readEvidence: evidence });
        for (let turn = 0; turn < 40 && status.reason === 'replacement_scope_check_pending'; turn++) {
          assert.deepEqual(qbit.starts, [x.hash]);
          x.state.clock += 60_000;
          status = await x.start({ fetchImpl: qbit.fetch, readEvidence: evidence });
        }
        assert.equal(status.reason, 'torrent_still_present');
        assert.deepEqual(qbit.starts,[x.hash]);
        qbit.observed.delete(x.hash);
      }
      const readsBeforeStart = replacementReads;
      assert.equal((await x.start({fetchImpl:qbit.fetch,readEvidence:evidence})).state,'start_unknown');
      if (replacement) assert.equal(replacementReads - readsBeforeStart,2);
      assert.deepEqual(qbit.adds,[x.hash,hash]);
      assert.deepEqual(qbit.starts,[x.hash,hash]);
      assert.deepEqual(qbit.observed.get(hash).files.map(f=>f.priority),replacement?[1,0]:[0,1]);
      assert.deepEqual(x.ledger.getAttempt(attemptId).episodeIds,[x.ids[0]]);
      await submit();
      assert.equal(qbit.adds.length,2);
    } finally {
      replacementScope?.close();
      rescans.close();
      moves.close();
    }
  });
}

test('only a persistent single private hold with strict new evidence can change owners once',async t=>{
 const x=await stoppedPack(t,{selected:[1],priorityFailure:'none'});
 assert.equal((await x.submit()).state,'stopped_observed');
 assert.equal((await x.start()).state,'start_unknown');
 const moves=openPureMoveLedger(x.dbPath);
 const db=new DatabaseSync(x.dbPath);
 const {openHandoffPublishQueue}=await import('../src/acquisition/handoff-publish-queue.mjs');
 const queue=openHandoffPublishQueue(x.dbPath,{pureMode:true});
 try {
 const root=await realpath(x.root),stagingRoot=path.join(root,'.staging',x.hash),
 holdingRoot=path.join(root,'Holding'),importRoot=path.join(root,'Import');
 for(const dir of [stagingRoot,holdingRoot,importRoot])await mkdir(dir,{recursive:true});
 const [file]=x.selectedFiles,attemptId=x.attemptId,nowMs=x.state.clock+100;
 await writeFile(path.join(stagingRoot,file.name),Buffer.alloc(file.size));
 const result=await preparePureMove({attemptId,torrentHash:x.hash,stagingRoot,holdingRoot,importRoot,
 files:[file],recordIntent:input=>moves.recordIntent({...input,nowMs})});
 assert.equal(result.state,'prepared');moves.markPrepared({attemptId,nowMs});
 db.prepare("INSERT INTO pure_move_publish_checks(attempt_id,version,state,reason,detail_reason,reason_run,checked_ms,next_due_ms) VALUES(?,8,'held','extra_identity_unavailable','registry_no_matching_digest',7,?,?)").run(attemptId,nowMs,nowMs+500);
 const hash='b'.repeat(40);
 const input={requestId:x.requestId,episodeIds:file.episodeIds,candidate:{indexerId:9,guid:'other'},plannedFiles:[file],
 nowMs,claimPreparedTorrent:true,preparedHash:hash,absentTorrentHash:hash,absentTorrentObservedMs:nowMs,missingEvidenceObservedMs:nowMs,absentPredecessorHashes:[x.hash]};
 assert.equal(x.ledger.reserve(input).state,'held');
 db.exec("UPDATE pure_move_publish_checks SET reason_run=8");
 assert.equal(x.ledger.reserve({...input,absentPredecessorHashes:[]}).state,'held');
 assert.equal(x.ledger.reserve({...input,evidencePolicy:'first_time_permissive'}).state,'held');
 assert.deepEqual(x.ledger.listCompletedClaimHashes(input),[x.hash]);
 assert.equal(x.ledger.privateImportReview(attemptId)?.run,8);
 assert.equal(x.ledger.privateImportReview(attemptId)?.episodeId,file.episodeIds[0]);
 const next=x.ledger.reserve(input);assert.equal(next.state,'reserved',JSON.stringify(next));
 x.reopen();
 assert.equal(moves.beginPublish({attemptId,nowMs}).state,'held');
 assert.equal(queue.claimNext({nowMs:nowMs+1000}).state,'idle');
 assert.deepEqual(x.ledger.getPublishedReplacementPredecessors(next.attemptId),[x.hash]);
 } finally { queue.close();db.close();moves.close(); }
});
test('retained private predecessors must remain stopped, complete and in their own staging directory',async()=>{
 const {confirmReplacementDownloader}=await import('../src/acquisition/confirm-replacement-downloader.mjs');
 const hash='a'.repeat(40),row={hash,save_path:'/Downloads/negev/'+hash,category:'negev',auto_tmm:false,force_start:false,state:'stoppedUP',progress:1,amount_left:0,upspeed:0,dlspeed:0};
 const check=(changes,privateHashes=[hash])=>confirmReplacementDownloader({hashes:[hash],privateHashes,baseUrl:'http://localhost',sessionId:'a'.repeat(32),fetchImpl:async()=>Response.json([{...row,...changes}])});
 assert.equal(await check({}),null);
 for(const change of [{hash:'b'.repeat(40)},{state:'uploading'},{progress:0.9},{force_start:true},{category:'other'},{save_path:'/other'},{upspeed:10}])assert.equal((await check(change)).state,'held');
 assert.equal((await check({},[])).state,'held');
});
test('confirmed single-file recovery binds to the exact check and remains protected across restart',async t=>{
 const x=await stoppedPack(t,{selected:[1],priorityFailure:'none'});
 assert.equal((await x.submit()).state,'stopped_observed');
 assert.equal((await x.start()).state,'start_unknown');
 const moves=openPureMoveLedger(x.dbPath);
 const db=new DatabaseSync(x.dbPath);
 const {openHandoffPublishQueue}=await import('../src/acquisition/handoff-publish-queue.mjs');
 const queue=openHandoffPublishQueue(x.dbPath,{pureMode:true});
 try {
 const root=await realpath(x.root),stagingRoot=path.join(root,'.staging',x.hash),
 holdingRoot=path.join(root,'Holding'),importRoot=path.join(root,'Import');
 for(const dir of [stagingRoot,holdingRoot,importRoot])await mkdir(dir,{recursive:true});
 const [file]=x.selectedFiles,attemptId=x.attemptId,nowMs=x.state.clock+100;
 await writeFile(path.join(stagingRoot,file.name),Buffer.alloc(file.size));
 const result=await preparePureMove({attemptId,torrentHash:x.hash,stagingRoot,holdingRoot,importRoot,
 files:[file],recordIntent:input=>moves.recordIntent({...input,nowMs})});
 assert.equal(result.state,'prepared');moves.markPrepared({attemptId,nowMs});
 db.prepare("INSERT INTO pure_move_publish_checks(attempt_id,version,state,reason,detail_reason,reason_run,checked_ms,next_due_ms) VALUES(?,8,'held','extra_identity_unavailable','registry_no_matching_digest',7,?,?)").run(attemptId,nowMs,nowMs+500);
 const hash='b'.repeat(40);
 const input={requestId:x.requestId,episodeIds:file.episodeIds,candidate:{indexerId:9,guid:'other'},plannedFiles:[file],
 nowMs,claimPreparedTorrent:true,preparedHash:hash,absentTorrentHash:hash,absentTorrentObservedMs:nowMs,missingEvidenceObservedMs:nowMs,absentPredecessorHashes:[x.hash]};
 assert.equal(x.ledger.reserve(input).state,'held');
 db.exec("UPDATE pure_move_publish_checks SET reason='manifest_changed',detail_reason=NULL");
 db.exec("CREATE TABLE IF NOT EXISTS acquisition_request_checks(request_id INTEGER PRIMARY KEY,state TEXT,next_due_ms INTEGER,recovery_hold INTEGER)");
 db.prepare("INSERT OR REPLACE INTO acquisition_request_checks (request_id,state,next_due_ms,recovery_hold) VALUES(?,'held',?,0)").run(x.requestId,nowMs+1);
 assert.equal(x.ledger.reserve(input).state,'held');
 const preview=x.ledger.privateImportReview(attemptId);
 assert.ok(preview.confirmation,JSON.stringify(preview));
 const action={attemptId,nowMs,actorId:1,confirmation:preview.confirmation};
 assert.equal(x.ledger.confirmPrivateRecovery({...action,confirmation:'0'.repeat(64)}).state,'held');
 assert.equal(x.ledger.confirmPrivateRecovery(action).state,'held');
 await confirmAdminRecovery({x,attemptId,preview,nowMs,file,hash});
 assert.equal(x.ledger.confirmPrivateRecovery(action).state,'held');
 x.reopen();
 assert.equal(x.ledger.reserve({...input,absentPredecessorHashes:[]}).state,'held');
 assert.equal(x.ledger.reserve({...input,evidencePolicy:'first_time_permissive'}).state,'held');
 assert.deepEqual(x.ledger.listCompletedClaimHashes(input),[x.hash]);
 assert.equal(x.ledger.approvedPrivateHash(x.requestId,file.episodeIds[0]),hash);
 const substitute='c'.repeat(40);
 assert.equal(x.ledger.reserve({...input,preparedHash:substitute,absentTorrentHash:substitute}).state,'held');
 assert.equal(x.ledger.privateImportReview(attemptId)?.run,7);
 assert.equal(x.ledger.privateImportReview(attemptId)?.episodeId,file.episodeIds[0]);
 const next=x.ledger.reserve(input);assert.equal(next.state,'reserved',JSON.stringify(next));
 x.reopen();
 assert.equal(moves.beginPublish({attemptId,nowMs}).state,'held');
 assert.equal(queue.claimNext({nowMs:nowMs+1000}).state,'idle');
 assert.deepEqual(x.ledger.getPublishedReplacementPredecessors(next.attemptId),[x.hash]);
 } finally { queue.close();db.close();moves.close(); }
});
for(const scenario of ['control','edit','clear','repeat','stranded','changed check','cancelled'])
test('Manual recovery opens only the original owner selection and never grants Auto · '+scenario,async t=>{
 const x=await stoppedPack(t,{count:1,selected:[1],priorityFailure:'none'});
 assert.equal((await x.submit()).state,'stopped_observed');
 assert.equal((await x.start()).state,'start_unknown');
 const moves=openPureMoveLedger(x.dbPath);
 const db=new DatabaseSync(x.dbPath);
 const {openHandoffPublishQueue}=await import('../src/acquisition/handoff-publish-queue.mjs');
 const queue=openHandoffPublishQueue(x.dbPath,{pureMode:true});
 try {
 const root=await realpath(x.root),stagingRoot=path.join(root,'.staging',x.hash),
 holdingRoot=path.join(root,'Holding'),importRoot=path.join(root,'Import');
 for(const dir of [stagingRoot,holdingRoot,importRoot])await mkdir(dir,{recursive:true});
 const [file]=x.selectedFiles,attemptId=x.attemptId,nowMs=x.state.clock+100;
 await writeFile(path.join(stagingRoot,file.name),Buffer.alloc(file.size));
 const result=await preparePureMove({attemptId,torrentHash:x.hash,stagingRoot,holdingRoot,importRoot,
 files:[file],recordIntent:input=>moves.recordIntent({...input,nowMs})});
 assert.equal(result.state,'prepared');moves.markPrepared({attemptId,nowMs});
 db.prepare("INSERT INTO pure_move_publish_checks(attempt_id,version,state,reason,detail_reason,reason_run,checked_ms,next_due_ms) VALUES(?,8,'held','extra_identity_unavailable','registry_no_matching_digest',7,?,?)").run(attemptId,nowMs,nowMs+500);
 const hash='b'.repeat(40);
 const input={requestId:x.requestId,episodeIds:file.episodeIds,candidate:{indexerId:9,guid:'other'},plannedFiles:[file],
 nowMs,claimPreparedTorrent:true,preparedHash:hash,absentTorrentHash:hash,absentTorrentObservedMs:nowMs,missingEvidenceObservedMs:nowMs,absentPredecessorHashes:[x.hash]};
 assert.equal(x.ledger.reserve(input).state,'held');
 db.exec("UPDATE pure_move_publish_checks SET reason='manifest_changed',detail_reason=NULL");
 db.exec("CREATE TABLE IF NOT EXISTS acquisition_request_checks(request_id INTEGER PRIMARY KEY,state TEXT,next_due_ms INTEGER,recovery_hold INTEGER)");
 db.prepare("INSERT OR REPLACE INTO acquisition_request_checks (request_id,state,next_due_ms,recovery_hold) VALUES(?,'held',?,0)").run(x.requestId,nowMs+1);
 assert.equal(x.ledger.reserve(input).state,'held');
 db.prepare("UPDATE requests SET release_control=? WHERE id=?").run(JSON.stringify({mode:'manual',phase:'consumed',revision:4}),x.requestId);
 const preview=x.ledger.privateImportReview(attemptId);
 assert.ok(preview.confirmation,JSON.stringify(preview));
 const action={attemptId,nowMs,actorId:1,confirmation:preview.confirmation};
 assert.equal(x.ledger.confirmPrivateRecovery({...action,confirmation:'0'.repeat(64)}).state,'held');
 await confirmAdminRecovery({x,attemptId,preview,nowMs,file,hash});
 assert.equal(x.ledger.confirmPrivateRecovery(action).state,'held');
 const control=JSON.parse(db.prepare('SELECT release_control FROM requests WHERE id=?').get(x.requestId).release_control);
 assert.equal(control.mode,'manual');assert.equal(control.phase,'selecting');
 assert.equal(x.ledger.reserve(input).state,'held');
 const {openRequestLedger}=await import('../src/requests/request-ledger.mjs');
 let requests=openRequestLedger(x.dbPath);
 try{
   const before=db.prepare('SELECT control FROM private_recovery_approvals WHERE attempt_id=?').get(attemptId);
   const pref={group:'Example',audio:'japanese',createdMs:nowMs,knownEpisodeIds:file.episodeIds};
   let revision=control.revision;
   for(const preference of scenario==='control'?[]:scenario==='repeat'?[pref,null,pref]:[scenario==='clear'?null:pref]){
     const changed=requests.updateReleasePreference(x.requestId,revision++,preference,nowMs);
     assert.equal(changed.state,'updated');
   }
   if(scenario==='stranded')db.prepare('UPDATE private_recovery_approvals SET control=? WHERE attempt_id=?').run(before.control,attemptId);
   if(scenario==='changed check')db.exec('UPDATE pure_move_publish_checks SET version=version+1');
   if(scenario==='cancelled')db.prepare('UPDATE requests SET cancelled_ms=? WHERE id=?').run(nowMs,x.requestId);
   requests.close();requests=openRequestLedger(x.dbPath);
   const choose=()=>requests.updateReleaseControl(x.requestId,revision,{mode:'manual',phase:'chosen',
     selection:{candidate:input.candidate,preview:{torrentHash:hash,episodeIds:file.episodeIds,files:[file]}}},nowMs);
   assert.equal(x.ledger.confirmPrivateRecovery(action).state,'held');
   if(scenario==='stranded'){
     assert.equal(choose().reason,'release_already_processing');
     const fresh=x.ledger.privateImportReview(attemptId);
     assert.ok(fresh.confirmation);
     assert.notEqual(fresh.confirmation,preview.confirmation);
     await confirmAdminRecovery({x,attemptId,preview:fresh,nowMs,file,hash});
     assert.equal(choose().reason,'stale_release_selection');
     revision=requests.getReleaseControl(x.requestId,nowMs).revision;
   }
   const selected=choose();
   if(['changed check','cancelled'].includes(scenario)){assert.equal(selected.state,'held');return;}
   assert.equal(selected.state,'updated',JSON.stringify(selected));
   assert.equal(choose().state,'held');
   assert.equal(requests.getReleaseControl(x.requestId,nowMs).mode,'manual');
   const reservation=x.ledger.reserve(input);
   assert.equal(reservation.state,'reserved',JSON.stringify(reservation));
   assert.equal(db.prepare('SELECT count(*) n FROM acquisition_attempts WHERE request_id=?').get(x.requestId).n,2);
   assert.notEqual(x.ledger.reserve(input).created,true);
   assert.equal(db.prepare('SELECT count(*) n FROM acquisition_attempts WHERE request_id=?').get(x.requestId).n,2);
 }finally{requests.close();}
 } finally {queue.close();db.close();moves.close();}
});

import {confirmAdminRecovery} from './helpers/confirm-recovery.mjs';
