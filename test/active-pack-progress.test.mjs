import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { stoppedPack, encode } from './helpers/stopped-pack.mjs';
import { multiTorrentQbit } from './helpers/multi-torrent-qbit.mjs';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
import { previewRequestCandidate } from '../src/acquisition/request-candidate-preflight.mjs';
import { submitMissingCandidate } from '../src/acquisition/submit-missing-candidate.mjs';

for (const scenario of ['same_request', 'disjoint_release', 'public_first', 'other_member', 'manual_choice', 'manual_claim_withdrawn', 'auto_claim_withdrawn', 'quality_rejected', 'claim_race', 'combined_file']) {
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
    let publicFirst=false;
    const readPublicCoverage = async ({ episodeIds }) => {
      const availableEpisodeIds=publicFirst?episodeIds.filter(id=>id===x.ids[0]):[];
      return {targetCount:episodeIds.length,verifiedTargets:availableEpisodeIds.length,availableEpisodeIds,uncertainEpisodeIds:[]};
    };
    const readEvidence = async ({ episodeIds }) => ({ anidbId: 42, episodeIds, observedAtMs: x.state.clock,
      shoko: { state: 'ok', complete: true, files: [] },
      plex: { state: 'ok', complete: true, sourceVerified: true, libraryIds: [102], parts: [] },
      importFence: { state: 'settled', anidbId: 42, episodeIds,
        beforeObservedAtMs: x.state.clock, afterObservedAtMs: x.state.clock } });
    const makeSubmit = request => async ({ candidate, episodeIds, plannedFiles, activeEpisodeIds, expectedHash }) => {
      const proxy = 'http://prowlarr.invalid/7/download?apikey=synthetic&link=' + candidate.guid + '&file=Example';
      return submitMissingCandidate({ request, candidate, detail, episodeIds, plannedFiles, activeEpisodeIds, expectedHash,
        ledger: x.ledger, readEvidence, readPublicCoverage, publicLibraryIds: [102],
        authorizeRequest: x.authorizeRequest, now: () => x.state.clock,
        prowlarr: { baseUrl: 'http://prowlarr.invalid/', apiKey: 'synthetic', indexerIds: [7],
          releaseQueries: ['Example'], fetchImpl: async url => new URL(url).pathname.includes('/download')
            ? new Response(candidate.guid === 'singleton' ? singletonBytes : packBytes,
              { headers: { 'content-type': 'application/x-bittorrent' } })
            : Response.json([{ ...candidate, protocol: 'torrent', downloadUrl: proxy }]) },
        qbittorrent: { hostPath: '/staging', baseUrl: 'http://qbit.invalid/', sessionId: 'syntheticSID',
          saveRoot: x.saveRoot, verifyStagingRoot: x.verifyStagingRoot, fetchImpl: qbit.fetch } });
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
        return scenario === 'combined_file' ? { ...preview,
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
    for(let pass=2;disjoint&&result.state!=='stopped_observed'&&pass<=9;pass++) result=await process({requestId:x.requestId,pass,
      candidateOffset:result.nextCandidateOffset??0,candidateFingerprint:result.nextCandidateFingerprint??null});
    if (['manual_claim_withdrawn', 'auto_claim_withdrawn', 'quality_rejected', 'claim_race', 'combined_file'].includes(scenario)) {
      assert.equal(qbit.adds.length, 1, 'a claim race or combined video cannot authorize another add');
      assert.equal(qbit.starts.length, 1);
    } else {
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.deepEqual(x.ledger.getAttempt(result.attemptId).episodeIds, x.ids.slice(1));
      x.useAttempt(result.attemptId);
      assert.equal((await x.start({ fetchImpl: qbit.fetch, readEvidence, readPublicCoverage })).state, 'start_unknown');
      assert.deepEqual(qbit.adds, [singletonHash, packHash]);
      assert.deepEqual(qbit.starts, [singletonHash, packHash]);
      assert.deepEqual(qbit.observed.get(packHash).files.map(file => file.priority), disjoint?[1,1,1,1,1]:[0, 1, 1, 1, 1, 1]);
      const db = new DatabaseSync(x.dbPath);
      try {
        assert.deepEqual(db.prepare('SELECT episode_id,COUNT(*) AS n FROM acquisition_target_claims WHERE active=1 GROUP BY episode_id ORDER BY episode_id').all()
          .map(row => ({ ...row })), x.ids.map(episode_id => ({ episode_id, n: 1 })));
      } finally { db.close(); }
      for (let turn = 0; turn < 9; turn++) await process({ requestId: x.requestId });
      assert.equal(qbit.adds.length, 2); assert.equal(qbit.starts.length, 2);
    }
    assert.deepEqual(x.ledger.getAttempt(first.attemptId).episodeIds, firstClaims);
    assert.deepEqual(x.requests.getRequest(x.requestId).episodeIds, x.ids);
  });
}
