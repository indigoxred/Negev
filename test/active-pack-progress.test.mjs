import { historicalIntent } from './legacy-stall-intent.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { stoppedPack, encode } from './helpers/stopped-pack.mjs';
import { multiTorrentQbit } from './helpers/multi-torrent-qbit.mjs';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { submitMissingCandidate } from '../src/acquisition/submit-missing-candidate.mjs';
import { retireStalledAbsent } from '../src/acquisition/retire-stalled-absent.mjs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

for (const scenario of ['same_request', 'disjoint_release', 'public_first', 'other_member', 'manual_choice', 'manual_claim_withdrawn', 'auto_claim_withdrawn', 'quality_rejected', 'claim_race', 'combined_file', 'startup_version_outage', 'auto_reguid_outage', 'outage_after_retirement', 'uncertain_active', 'uncertain_retained', 'uncertain_combined', 'manual_outage', 'manual_outage_retired', 'outage_public_progress', 'manual_outage_public_progress']) {
  test(`whole-season pack progress preserves an active singleton: ${scenario}`, async t => {
    const x = await stoppedPack(t, { count: 6, selected: [1, 2, 3, 4, 5, 6], reserve: false, priorityFailure: 'none' });
    const qbit = multiTorrentQbit({ saveRoot: x.saveRoot });
    qbit.register({ hash: x.hash, bytes: x.bytes, files: x.prepared.files });
    const disjoint=scenario==='disjoint_release';
    const packInfo={name:'Example',files:x.prepared.files.slice(1).map(file=>({length:file.size,path:file.name.split('/')})),
      'piece length':16384,pieces:Buffer.alloc(20,97)};
    const packHash=disjoint?createHash('sha1').update(encode(packInfo)).digest('hex'):x.hash;
    const packBytes=disjoint?encode({info:packInfo}):x.bytes;
    const packPrepared=disjoint?{...x.prepared,files:x.prepared.files.slice(1),expected:{...x.prepared.expected,hash:packHash}}:x.prepared;
    if(disjoint)qbit.register({hash:packHash,bytes:packBytes,files:packPrepared.files});
    const singletonInfo = { name: 'Example', files: [{ length: 100, path: [x.files[0].name] }],
      'piece length': 16384, pieces: Buffer.alloc(20, 97) };
    const singletonHash = createHash('sha1').update(encode(singletonInfo)).digest('hex');
    const singletonBytes = encode({ info: singletonInfo });
    qbit.register({ hash: singletonHash, bytes: singletonBytes, files: [x.prepared.files[0]] });
    assert.notEqual(singletonHash, x.hash);
    const singleton = { ...x.candidate, guid: 'singleton', title: 'Example - 01 BD 720p', size: 100 };
    const pack = { ...x.candidate, title: scenario === 'quality_rejected' ? 'Example 01-06 BD 2160p' : disjoint?'Example 02-06 BD 720p':'Example 01-06 BD 720p' };
    const detail = { state: 'details', complete: true, total: 6, anidbId: 42, kind: 'series',
      title: 'Example', restricted: false, page: 1, nextPage: null,
      episodes: x.ids.map((id, i) => ({ id, number: i + 1, type: 'Episode', title: `Episode ${i + 1}` })) };
    let publicFirst=false, uncertainty=false, failedVersion=false;
    const outage = scenario.includes('outage');
    let publicSecond=false;
    const readPublicCoverage = async ({ episodeIds }) => {
      const availableEpisodeIds=episodeIds.filter(id => publicFirst && id===x.ids[0] || publicSecond && id===x.ids[1]);
      return {targetCount:episodeIds.length,verifiedTargets:availableEpisodeIds.length,availableEpisodeIds,
        uncertainEpisodeIds: uncertainty ? episodeIds.filter(id => id === x.ids[scenario === 'uncertain_retained' ? 1 : 0]) : []};
    };
    const readEvidence = async ({ episodeIds }) => ({ anidbId: 42, episodeIds, observedAtMs: x.state.clock,
      shoko: { state: 'ok', complete: true, files: [] },
      plex: { state: 'ok', complete: true, sourceVerified: true, libraryIds: [102], parts: [] },
      importFence: { state: 'settled', anidbId: 42, episodeIds,
        beforeObservedAtMs: x.state.clock, afterObservedAtMs: x.state.clock } });
    const makeSubmit = request => async ({ candidate, episodeIds, plannedFiles, activeEpisodeIds, expectedHash,unsentReplacements }) => {
      const proxy = 'http://prowlarr.invalid/7/download?apikey=synthetic&link=' + candidate.guid + '&file=Example';
      return submitMissingCandidate({ request, candidate, detail, episodeIds, plannedFiles, activeEpisodeIds, expectedHash,unsentReplacements,
        ledger: x.ledger, readEvidence, readPublicCoverage, publicLibraryIds: [102],
        authorizeRequest: x.authorizeRequest, now: () => x.state.clock,
        prowlarr: { baseUrl: 'http://prowlarr.invalid/', apiKey: 'synthetic', indexerIds: [7],
          releaseQueries: ['Example'], fetchImpl: async url => new URL(url).pathname.includes('/download')
            ? new Response(candidate.guid === 'singleton' ? singletonBytes : packBytes,
              { headers: { 'content-type': 'application/x-bittorrent' } })
            : Response.json([{ ...candidate, protocol: 'torrent', downloadUrl: proxy }]) },
        qbittorrent: { hostPath: '/staging', baseUrl: 'http://qbit.invalid/', sessionId: 'syntheticSID',
          saveRoot: x.saveRoot, verifyStagingRoot: x.verifyStagingRoot, fetchImpl: async (...args) => {
            if (outage && candidate.guid !== 'singleton' && !failedVersion && new URL(args[0]).pathname.endsWith('/version')) {
              failedVersion = true;
              return new Response(null, { status: 503 });
            }
            return qbit.fetch(...args);
          } } });
    };
    const manual = scenario.startsWith('manual_');
    const firstRequest = scenario === 'other_member' || manual ? x.requests.submit({ requesterId: 2,
      requestKey: 'another-member', nowMs: x.state.clock, intent: { state: 'ready', anidbId: 42,
        kind: 'series', monitorFuture: false, episodeIds: [x.ids[0]] } }).requestId : x.requestId;
    const first = await makeSubmit(x.requests.getRequest(firstRequest))({ candidate: singleton,
      episodeIds: [x.ids[0]], plannedFiles: [{ ...x.prepared.files[0], episodeIds: [x.ids[0]] }] });
    assert.equal(first.state, 'stopped_observed', JSON.stringify(first));
    x.useAttempt(first.attemptId);
    assert.equal((await x.start({ fetchImpl: qbit.fetch, readEvidence, readPublicCoverage })).state, 'start_unknown');
    x.reopen();
    const firstClaims = x.ledger.getAttempt(first.attemptId).episodeIds;
    assert.deepEqual(firstClaims, [x.ids[0]]);
    publicFirst=scenario==='public_first';
    uncertainty=scenario.startsWith('uncertain_');
    if (manual) {
      const preview = await previewRequestCandidate({ requestId: x.requestId, candidate: pack,
          readRequest: id => x.requests.getRequest(id), loadDetail: async () => detail, prepare: async () => packPrepared });
      const control = x.requests.getReleaseControl(x.requestId, x.state.clock);
      assert.equal(x.requests.updateReleaseControl(x.requestId, control.revision, {
        mode: 'manual', phase: 'chosen', selection: { candidate: pack, preview },
      }, x.state.clock).state, 'updated');
    }
    let raced = false;
    const process = createAcquisitionRequestProcessor({ requireReleasePolicy: true,
      readRequest: id => x.requests.getRequest(id), readPublicCoverage,
      ...(manual ? {
        readReleaseControl: (id, nowMs) => x.requests.getReleaseControl(id, nowMs),
        consumeReleaseChoice: (id, revision) => x.requests.consumeReleaseChoice(id, revision),
      } : {}),
      discoverCandidates: async () => ({ state: 'candidates', requestId: x.requestId, anidbId: 42,
        releaseState: 'completed', items: [pack] }),
      previewCandidate: async () => {
        const preview = await previewRequestCandidate({ requestId: x.requestId, candidate: pack,
          readRequest: id => x.requests.getRequest(id), loadDetail: async () => detail, prepare: async () => packPrepared });
        assert.equal(preview.state, 'preflight', JSON.stringify(preview));
        return ['combined_file', 'uncertain_combined'].includes(scenario) ? { ...preview,
          files: [{ name: 'Example - 01-06.mkv', size: 600, episodeIds: [...x.ids] }] } : preview;
      },
      inspectCandidateTargets: input => {
        const observation = x.ledger.inspectCandidateTargets(input);
        if (scenario === 'claim_race' && !raced) {
          raced = true;
          assert.equal(x.ledger.reserve({ requestId: x.requestId,
            candidate: { ...pack, guid: 'racing-request' }, episodeIds: [x.ids[1]], nowMs: x.state.clock }).state, 'reserved');
        }
        return observation;
      },
      loadDetail: async () => detail, now: () => x.state.clock,
      submitCandidate: input => {
        if (scenario.endsWith('claim_withdrawn')) {
          // Another connection withdraws the observed claim between preview
          // and reserve. The transaction must reject the now unjustified cut.
          const db = new DatabaseSync(x.dbPath);
          try { db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=?').run(first.attemptId); }
          finally { db.close(); }
        }
        return makeSubmit(input.request)(input);
      },
    });
    let result = await process({ requestId: x.requestId });
    if (outage) {
      assert.equal(failedVersion, true, 'exercise a failure before the pack add');
      assert.equal(qbit.adds.length, 1);
      const reservation = x.ledger.getAttempt(2);
      assert.equal(reservation.status, 'reserved');
      assert.deepEqual(reservation.episodeIds, x.ids.slice(1));
      if (['outage_after_retirement', 'manual_outage_retired'].includes(scenario)) {
        x.state.clock += 1000;
        assert.equal(historicalIntent(x.dbPath, { attemptId: first.attemptId, hash: singletonHash, nowMs: x.state.clock }).state, 'retirement_requested');
        assert.equal(historicalIntent(x.dbPath, { attemptId: first.attemptId, hash: singletonHash, nowMs: x.state.clock }, true).sendNow, true);
        qbit.observed.delete(singletonHash);
        assert.equal((await retireStalledAbsent({ ledger: x.ledger, attemptId: first.attemptId,
          baseUrl: 'http://qbit.invalid/', sessionId: 'syntheticSID', stagingRoot: '/audit',
          verifyStagingRoot: x.verifyStagingRoot, nowMs: x.state.clock, fetchImpl: qbit.fetch,
          lstatImpl: leaf => lstat(path.join(x.root, path.posix.basename(leaf)), { bigint: true }),
          authorizeRetirement: () => true })).state, 'retired_stalled');
      }
      if(scenario==='auto_reguid_outage')pack.guid='replacement-pack-guid';
      publicSecond=scenario.endsWith('outage_public_progress');
      x.reopen();
      for (let retry = 0; retry < 12 && result.state !== 'stopped_observed'; retry++) {
        x.state.clock += 300_000;
        if (retry === 5) x.reopen();
        result = await process({ requestId: x.requestId });
      }
    }
    for(let pass=2;disjoint&&result.state!=='stopped_observed'&&pass<=9;pass++) result=await process({requestId:x.requestId,pass,
      candidateOffset:result.nextCandidateOffset??0,candidateFingerprint:result.nextCandidateFingerprint??null});
    if (['manual_claim_withdrawn', 'auto_claim_withdrawn', 'quality_rejected', 'claim_race', 'combined_file', 'uncertain_retained', 'uncertain_combined'].includes(scenario)) {
      assert.equal(qbit.adds.length, 1, 'a claim race or combined video cannot authorize another add');
      assert.equal(qbit.starts.length, 1);
    } else {
      const retainedIds=publicSecond?x.ids.slice(2):x.ids.slice(1);
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.deepEqual(x.ledger.getAttempt(result.attemptId).episodeIds, retainedIds);
      x.useAttempt(result.attemptId);
      assert.equal((await x.start({ fetchImpl: qbit.fetch, readEvidence, readPublicCoverage })).state, 'start_unknown');
      assert.deepEqual(qbit.adds, [singletonHash, packHash]);
      assert.deepEqual(qbit.starts, [singletonHash, packHash]);
      assert.deepEqual(qbit.observed.get(packHash).files.map(file => file.priority), disjoint?[1,1,1,1,1]:publicSecond?[0,0,1,1,1,1]:[0, 1, 1, 1, 1, 1]);
      const db = new DatabaseSync(x.dbPath);
      try {
        assert.deepEqual(db.prepare('SELECT episode_id,COUNT(*) AS n FROM acquisition_target_claims WHERE active=1 GROUP BY episode_id ORDER BY episode_id').all()
          .map(row => ({ ...row })), (['outage_after_retirement', 'manual_outage_retired'].includes(scenario) ? x.ids.slice(1) : x.ids).filter(id=>!publicSecond||id!==x.ids[1]).map(episode_id => ({ episode_id, n: 1 })));
      } finally { db.close(); }
      for (let turn = 0; turn < 9; turn++) await process({ requestId: x.requestId });
      assert.equal(qbit.adds.length, 2); assert.equal(qbit.starts.length, 2);
    }
    assert.deepEqual(x.ledger.getAttempt(first.attemptId).episodeIds, firstClaims);
    assert.deepEqual(x.requests.getRequest(x.requestId).episodeIds, x.ids);
  });
}
