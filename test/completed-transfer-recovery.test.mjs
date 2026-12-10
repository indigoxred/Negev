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
