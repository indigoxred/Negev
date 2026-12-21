import { historicalIntent } from './legacy-stall-intent.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openShokoRescanLedger } from '../src/acquisition/shoko-rescan-ledger.mjs';
import { episodeRequestLabel } from '../src/web/public/detail-episode-rows.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openCompletionQueue } from '../src/acquisition/completion-queue.mjs';
import { openHandoffLedger } from '../src/acquisition/handoff-ledger.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { openAcquisitionRequestQueue,
  reconcileUnresolvedAcquisitionClaims } from '../src/acquisition/acquisition-request-queue.mjs';
import { evaluateHandoffEvidence } from '../src/acquisition/handoff-evidence.mjs';
import { openRequestProgress } from '../src/requests/request-progress.mjs';
import { createHandoffPublishWorker, openHandoffPublishQueue } from '../src/acquisition/handoff-publish-queue.mjs';
import { listOperationalReview } from '../src/acquisition/operational-review.mjs';
import { reviewReasonText } from '../src/web/public/review-reason.mjs';
import { requestPresentation } from '../src/web/public/request-progress-text.mjs';
import { preparePureMove } from '../src/acquisition/pure-move-handoff.mjs';
import { processPurePublish } from '../src/acquisition/process-pure-publish.mjs';
import { ed2kBuffer } from '../src/identity/ed2k.mjs';

for(const advisory of [false,true]) test('publication holds distinguish retry, administrator review, and completed playback, advisory='+advisory, async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'negev-publish-progress-')));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const { requestId } = requests.submit({ requesterId: 1, requestKey: 'held-publication',
    nowMs: 100, intent: { state: 'ready', anidbId: 42,
      kind: 'series', monitorFuture: false, episodeIds: [1001, 1002] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  let moves = openPureMoveLedger(dbPath);
  const progress = openRequestProgress(dbPath, { pureMode: true });
  let queue = openHandoffPublishQueue(dbPath, { pureMode: true });
  try {
    const hash = 'a'.repeat(40);
    const candidate = { indexerId: 7, guid: 'held-publication' };
    const { attemptId } = acquisitions.reserve({ requestId, candidate,
      episodeIds: [1002], nowMs: 200 });
    acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
    acquisitions.beginDispatch({ attemptId, nowMs: 202 });
    acquisitions.recordTorrent({ attemptId, hash, nowMs: 203 });
    acquisitions.beginStart({ attemptId, hash, manifestDigest: 'c'.repeat(64), nowMs: 204 });
    const stagingHostPath = path.join(root, 'staging');
    const stagingRoot = path.join(stagingHostPath, hash);
    const holdingRoot = path.join(root, 'holding');
    const importRoot = path.join(root, 'import');
    const media = Buffer.from('test-video');
    await Promise.all([stagingRoot, holdingRoot, importRoot].map(dir => mkdir(dir, { recursive: true })));
    await writeFile(path.join(stagingRoot, '02.mkv'), media);
    const prepared = await preparePureMove({ attemptId, torrentHash: hash, stagingRoot, holdingRoot, importRoot,
      files: [{ name: '02.mkv', size: media.length, episodeIds: [1002] }],
      recordIntent: intent => moves.recordIntent({ ...intent, nowMs: 205 }) });
    assert.equal(prepared.state, 'prepared');
    moves.markPrepared({ attemptId, nowMs: 206 });
    const read = (availableEpisodeIds = [1001]) => progress.read(requestId, { availableEpisodeIds });
    const present = (availableEpisodeIds = [1001]) => requestPresentation({
      ...read(availableEpisodeIds), publicAvailability: 'verified_recently',
      publicVerifiedTargets: availableEpisodeIds.length,
    }, 'series');

    assert.equal(present().note, 'Queued for verification');
    assert.equal(progress.episodeStates(requests.ownTargets(1,42)).get(1002).state,'verification_queued');
    const first = queue.claimNext({ nowMs: 207 });
    assert.deepEqual(queue.recordResult({ ...first, state: 'held',
      reason: 'manifest_changed', checkedMs: 207 }), { state: 'recorded' });
    const search = openAcquisitionRequestQueue(dbPath);
    try {
      const check = search.claimNext({nowMs:209});
      search.recordResult({requestId,pass:check.pass,state:'held',reason:'no_safe_release',checkedMs:209});
      assert.equal(progress.timing(requestId).stage,'Release search');
      assert.equal(progress.timing(requestId).checked,209);
      assert.equal(progress.timing(requestId,[1001]).stage,'Publication');
      assert.equal(progress.timing(requestId,[1001]).checked,207);
      assert.equal(progress.timing(requestId,[1001,1002]),null);
    } finally {search.close()}
    assert.equal(read().reviewRequired, true);
    assert.deepEqual(present(), { stage: 'Partly available',
      detail: '1 of 2 requested episodes playable in Plex.',
      note: 'An administrator needs to check the remaining import.', group: 'attention' });
    assert.equal(read([1001, 1002]).reviewRequired, false);
    assert.equal(present([1001, 1002]).stage, 'Ready to watch');

    assert.equal(queue.retryReview({ attemptId, actorId: 2, nowMs: 208 }).state, 'retry_scheduled');
    assert.equal(read().reviewRequired, false);
    assert.equal(present().note, 'Waiting to retry the import');
    const retry = queue.claimNext({ nowMs: 208 });
    assert.equal(present().note, 'Verifying download');
    assert.equal(progress.episodeStates(requests.ownTargets(1,42)).get(1002).state,'private_verification');
    assert.equal(queue.recordResult({ ...retry, state: 'held', reason: 'extra_identity_unavailable',
      detailReason: 'registry_no_matching_digest', checkedMs: 209 }).state, 'recorded');
    assert.equal(present().note, 'Waiting to verify file identity');
    const owned=requests.ownTargets(1,42);
    const statuses=()=>progress.episodeStates(owned);
    assert.equal(statuses().get(1001).state,'waiting_release');
    assert.equal(statuses().get(1002).state,'import_identity_waiting');

    let next = queue.getResult(attemptId).nextDueMs;
    const outage = queue.claimNext({ nowMs: next });
    assert.equal(queue.recordResult({ ...outage, state: 'held', reason: 'extra_identity_unavailable',
      detailReason: 'registry_provider_unavailable', checkedMs: next }).state, 'recorded');
    assert.equal(statuses().get(1002).state,'private_verification');
    assert.notEqual(queue.getResult(attemptId).nextDueMs, null);
    const delays = [30, 60, 120, 240, 360, 360, 360, 1440];
    let bytesRead = 0;
    let identity = () => ({ state: 'held', reason: 'registry_no_matching_digest' });
    const createWorker = (current=false) => createHandoffPublishWorker({ queue, now: () => next,
      processAttempt: ({ attemptId }) => processPurePublish({ attemptId, pureMoves: moves,
        nowMs: next, stagingHostPath, holdingRoot, importRoot, verifyMainIdentity: true,
        ...(current ? {checkMedia:async()=>null}:{}),
        readPacer: { afterBytes: bytes => { bytesRead += bytes; } },
        readExtraIdentity: async ({ ed2k }) => {
          assert.equal(ed2k, ed2kBuffer(media));
          return identity();
        },
      }),
    });
    let worker = createWorker();
    for (const delay of delays) {
      next = queue.getResult(attemptId).nextDueMs;
      assert.equal((await worker.runOnce()).result.reason, 'extra_identity_unavailable');
      assert.equal(queue.getResult(attemptId).nextDueMs, next + delay * 60_000);
    }
    assert.equal(bytesRead, media.length);
    assert.equal(moves.getIntent(attemptId).status, 'prepared');
    assert.deepEqual(acquisitions.getAttempt(attemptId).episodeIds, [1002]);
    assert.equal(present().note, 'Waiting to verify file identity');

    if(advisory) {
      queue.close(); moves.close();
      moves=openPureMoveLedger(dbPath);
      queue=openHandoffPublishQueue(dbPath,{pureMode:true,advisoryRegistration:true});
      next++;
      worker=createWorker(true);
      assert.equal((await worker.runOnce()).result.state,'published_observed');
      assert.equal((await worker.runOnce()).state,'idle');
      assert.equal(bytesRead,media.length);
      assert.equal(moves.getIntent(attemptId).manifest.files[0].registeredEd2k,undefined);
      assert.notEqual(present().stage,'Ready to watch');
      assert.equal(present([1001,1002]).stage,'Ready to watch');
      return;
    }
    const empty = { listReviewNeeded: () => [] };
    const review = listOperationalReview({ acquisitions, publishQueue: queue,
      startQueue: empty, completionQueue: empty });
    assert.equal(review.items[0].stage, 'import_hold');
    assert.equal(reviewReasonText(review.items[0].reason), 'No exact AniDB registration matches the downloaded file');
    assert.equal(queue.retryReview({ attemptId, actorId: 2, nowMs: next + 1 }).state, 'retry_scheduled');
    assert.equal(queue.getResult(attemptId).nextDueMs, next + 1);
    assert.equal(queue.retryReview({ attemptId, actorId: 2, nowMs: next + 1 }).reason, 'not_in_review');

    // Earlier releases parked this exact hold indefinitely.
    queue.close();
    moves.close();
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE pure_move_publish_checks SET next_due_ms=NULL WHERE attempt_id=?').run(attemptId);
    db.close();
    moves = openPureMoveLedger(dbPath);
    queue = openHandoffPublishQueue(dbPath, { pureMode: true });
    worker = createWorker();
    assert.equal(queue.getResult(attemptId).nextDueMs, next + 1440 * 60_000);
    next += 1440 * 60_000 - 1;
    assert.equal((await worker.runOnce()).state, 'idle');
    next++;
    identity = () => ({ state: 'accepted', isCorrupted: false,
      coverage: [{ episodeId: 1002, start: 0, end: 100 }] });
    assert.equal((await worker.runOnce()).result.state, 'published_observed');
    assert.equal(bytesRead, media.length);
    assert.deepEqual(await readFile(path.join(importRoot, path.basename(prepared.holdingPath), '02.mkv')), media);
    assert.equal(present().note, 'Adding to the library');
  } finally {
    queue.close(); progress.close(); moves.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('pure move progress reads the move journal rather than legacy handoffs',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-pure-progress-'));
    const dbPath = path.join(root, 'state.sqlite');
    const requests = openRequestLedger(dbPath);
    const saved = requests.submit({ requesterId: 1, requestKey: 'pure-progress',
      nowMs: 100, intent: { state: 'ready', anidbId: 42,
        kind: 'movie', monitorFuture: false, episodeIds: [1001] } });
    const acquisitions = openAcquisitionLedger(dbPath);
    const hash = 'a'.repeat(40);
    const candidate = { indexerId: 7, guid: 'pure-progress' };
    const attempt = acquisitions.reserve({ requestId: saved.requestId,
      candidate, episodeIds: [1001], nowMs: 200 });
    const attemptId = attempt.attemptId;
    acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
    acquisitions.beginDispatch({ attemptId, nowMs: 202 });
    acquisitions.recordTorrent({ attemptId, hash, nowMs: 203 });
    acquisitions.beginStart({ attemptId, hash,
      manifestDigest: 'c'.repeat(64), nowMs: 204 });
    const moves = openPureMoveLedger(dbPath);
    const progress = openRequestProgress(dbPath, { pureMode: true });
    try {
      assert.equal(progress.read(saved.requestId).state, 'download_unverified');
      assert.deepEqual(moves.recordIntent({ attemptId, torrentHash: hash,
        stagingRoot: path.join(root, 'staging', hash),
        holdingPath: path.join(root, 'holding', `negev-${attemptId}-${hash.slice(0, 16)}`),
        files: [{ name: 'Movie.mkv', size: 10, episodeIds: [1001],
          dev: '1', ino: '2', mtimeNs: '3' }], nowMs: 205 }),
      { state: 'recorded' });
      assert.equal(moves.markPrepared({ attemptId, nowMs: 206 }).state,
        'prepared');
      assert.equal(progress.read(saved.requestId).state, 'private_copy_recorded');
      assert.equal(moves.beginPublish({ attemptId, nowMs: 207 }).state,
        'publish_unknown');
      assert.equal(moves.markPublished({ attemptId, nowMs: 208 }).state,
        'published_observed');
      assert.deepEqual(progress.read(saved.requestId), {
        state: 'import_unverified', targetCount: 1,
        privateVerifiedTargets: 1, activeAttempts: 1,
        reviewRequired: false, publicAvailability: 'unverified' });

      const rescan = openShokoRescanLedger(dbPath);
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("CREATE TABLE shoko_inventory_files(file_id INTEGER PRIMARY KEY,state TEXT); CREATE TABLE shoko_inventory_pairs(file_id INTEGER,anidb_id INTEGER,episode_id INTEGER)");
        db.prepare("INSERT INTO shoko_rescan_files VALUES (?,'Movie.mkv',88,'observed',209,209)").run(attemptId);
        function verify(state) {
          assert.equal(progress.read(saved.requestId).state,state);
          assert.equal(progress.episodeStates([{requestId:saved.requestId,episodeId:1001}]).get(1001)?.state,state);
        }
        verify('identifying');
        db.exec("UPDATE shoko_rescan_files SET status='unresolved'");
        verify('identification_review');
        assert.match(episodeRequestLabel('identification_review'),/identification/);
        assert.equal(progress.read(saved.requestId).manualRecovery,undefined);
        const mixed = requestPresentation({...progress.read(saved.requestId),targetCount:2,
          publicVerifiedTargets:1,publicAvailability:'verified_recently'},'series',{monitorFuture:true});
        assert.equal(mixed.stage,'Partly available');
        assert.match(mixed.note,/identif/);
        db.exec("INSERT INTO shoko_inventory_files VALUES (88,'linked'); INSERT INTO shoko_inventory_pairs VALUES (88,42,1002)");
        verify('identification_review');
        db.exec('UPDATE shoko_inventory_pairs SET episode_id=1001');
        verify('import_unverified');
        assert.equal(progress.read(saved.requestId,{availableEpisodeIds:[1001]}).reviewRequired,false);
        db.exec("DELETE FROM shoko_inventory_pairs; UPDATE shoko_inventory_files SET state='provisional'");
        verify('identification_review');
        const reopened=openRequestProgress(dbPath,{pureMode:true});
        try { assert.equal(reopened.read(saved.requestId).state,'identification_review'); }
        finally { reopened.close(); }
      } finally {db.close();rescan.close();}
    } finally {
      progress.close(); moves.close(); acquisitions.close(); requests.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test('an unstarted cutover hold is visible even when the queue opens after progress',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-cutover-progress-'));
    const dbPath = path.join(root, 'state.sqlite');
    const requests = openRequestLedger(dbPath);
    const saved = requests.submit({ requesterId: 1, requestKey: 'cutover',
      nowMs: 100, intent: { state: 'ready', anidbId: 42,
        kind: 'series', monitorFuture: false, episodeIds: [1001] } });
    const acquisitions = openAcquisitionLedger(dbPath);
    const handoffs = openHandoffLedger(dbPath);
    const progress = openRequestProgress(dbPath);
    const queue = openAcquisitionRequestQueue(dbPath);
    try {
      queue.suspendUnstarted({ requestId: saved.requestId,
        reason: 'cutover_review', nowMs: 101 });
      assert.deepEqual(progress.read(saved.requestId), {
        state: 'owner_review_pending', targetCount: 1,
        privateVerifiedTargets: 0, activeAttempts: 0,
        reviewRequired: true, publicAvailability: 'unverified' });
      queue.resumeSuspended({ requestId: saved.requestId });
      assert.equal(progress.read(saved.requestId).state, 'saved');
    } finally { queue.close(); progress.close(); handoffs.close();
      acquisitions.close(); requests.close();
      await rm(root, { recursive: true, force: true }); }
  });

test('request progress distinguishes private proof from public availability', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-progress-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'series', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false,
      episodeIds: [1001, 1002] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const progress = openRequestProgress(dbPath);
  try {
    assert.deepEqual(progress.read(saved.requestId), { state: 'saved',
      targetCount: 2, privateVerifiedTargets: 0, activeAttempts: 0,
      reviewRequired: false, publicAvailability: 'unverified' });
    const candidate = { indexerId: 7, guid: 'first' };
    const hash = 'a'.repeat(40);
    const claim = acquisitions.reserve({ requestId: saved.requestId, candidate,
      episodeIds: [1001], nowMs: 200 });
    acquisitions.bindPreparedTorrent({ attemptId: claim.attemptId, candidate,
      hash, nowMs: 201 });
    acquisitions.recordFilePlan({ attemptId: claim.attemptId, hash,
      plannedFiles: [{ name: '01.mkv', size: 10, episodeIds: [1001] }], nowMs: 202 });
    acquisitions.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
    acquisitions.recordTorrent({ attemptId: claim.attemptId, hash, nowMs: 204 });
    acquisitions.beginStart({ attemptId: claim.attemptId, hash,
      manifestDigest: 'b'.repeat(64), nowMs: 205 });
    assert.deepEqual(progress.read(saved.requestId), { state: 'download_unverified',
      targetCount: 2, privateVerifiedTargets: 0, activeAttempts: 1,
      reviewRequired: false, publicAvailability: 'unverified' });
    const completion = openCompletionQueue(dbPath);
    try {
      const check = completion.claimNext({ nowMs: 205 });
      assert.equal(check.attemptId, claim.attemptId);
      assert.equal(progress.read(saved.requestId).completionChecking, true);
      completion.recordResult({ attemptId: claim.attemptId, pass: check.pass,
        state: 'held', reason: 'file_lookup_inconclusive', checkedMs: 206 });
      assert.deepEqual(progress.read(saved.requestId), {
        state: 'release_identity_unverified', targetCount: 2,
        privateVerifiedTargets: 0, activeAttempts: 1,
        reviewRequired: false, publicAvailability: 'unverified' });
    } finally { completion.close(); }
    const manifest = { anidbId: 42, torrentHash: hash,
      files: [{ name: '01.mkv', size: 10, ed2k: 'A'.repeat(32),
        anidbFileId: 51, episodeIds: [1001] }], subtitles: [] };
    handoffs.recordPrepared({ attemptId: claim.attemptId,
      prepared: { ...manifest, state: 'handoff_prepared', publishReady: false,
        holdingPath: path.join(root, 'holding'),
        evidenceDigest: evaluateHandoffEvidence(manifest).digest }, nowMs: 206 });
    assert.deepEqual(progress.read(saved.requestId), { state: 'partial_private_copy',
      targetCount: 2, privateVerifiedTargets: 1, activeAttempts: 1,
      reviewRequired: false, publicAvailability: 'unverified' });
    const acquisitionQueue=openAcquisitionRequestQueue(dbPath);
    try {
      const check=acquisitionQueue.claimNext({nowMs:206});
      acquisitionQueue.recordResult({requestId:saved.requestId,pass:check.pass,state:'held',reason:'no_safe_release',checkedMs:206});
      const remaining=progress.read(saved.requestId,{availableEpisodeIds:[1001]});
      assert.equal(remaining.state,'saved','an already playable handoff cannot imply the next episode is being imported');
      assert.equal(remaining.waitingForRelease,true);
      assert.equal(progress.read(saved.requestId,{availableEpisodeIds:[1002]}).state,'partial_private_copy',
        'equal public and private counts cannot hide a handoff for a different episode');
    } finally {acquisitionQueue.close();}
    const secondCandidate = { indexerId: 7, guid: 'second' };
    const secondHash = 'c'.repeat(40);
    const second = acquisitions.reserve({ requestId: saved.requestId,
      candidate: secondCandidate, episodeIds: [1002], nowMs: 207 });
    acquisitions.bindPreparedTorrent({ attemptId: second.attemptId,
      candidate: secondCandidate, hash: secondHash, nowMs: 208 });
    acquisitions.recordFilePlan({ attemptId: second.attemptId, hash: secondHash,
      plannedFiles: [{ name: '02.mkv', size: 10, episodeIds: [1002] }], nowMs: 209 });
    acquisitions.beginDispatch({ attemptId: second.attemptId, nowMs: 210 });
    acquisitions.recordTorrent({ attemptId: second.attemptId, hash: secondHash, nowMs: 211 });
    acquisitions.beginStart({ attemptId: second.attemptId, hash: secondHash,
      manifestDigest: 'd'.repeat(64), nowMs: 212 });
    assert.equal(progress.read(saved.requestId,{availableEpisodeIds:[1001]}).state,'download_unverified',
      'a new download remains visible independently of an older playable handoff');
    const secondCompletion = openCompletionQueue(dbPath);
    try {
      const check = secondCompletion.claimNext({ nowMs: 213 });
      assert.equal(check.attemptId, second.attemptId);
      secondCompletion.recordResult({ attemptId: second.attemptId,
        pass: check.pass, state: 'held', reason: 'file_lookup_inconclusive',
        checkedMs: 214 });
      assert.deepEqual(progress.read(saved.requestId), {
        state: 'partial_private_copy', targetCount: 2,
        privateVerifiedTargets: 1, activeAttempts: 2,
        reviewRequired: false, publicAvailability: 'unverified',
        identityCheckPending: true });
      assert.equal(historicalIntent(dbPath, {
        attemptId: second.attemptId, hash: secondHash, nowMs: 215 }).state,
      'retirement_requested');
      assert.deepEqual(progress.read(saved.requestId), {
        state: 'partial_private_copy', targetCount: 2,
        privateVerifiedTargets: 1, activeAttempts: 2,
        reviewRequired: false, publicAvailability: 'unverified',
        identityRetirementPending: true });
    } finally { secondCompletion.close(); }
    assert.equal(progress.read(999), null);
  } finally {
    progress.close(); handoffs.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a future-only Airing watch has readable zero-target progress', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-future-progress-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'future', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      monitorFuture: true, episodeIds: [] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const progress = openRequestProgress(dbPath);
  try {
    assert.deepEqual(progress.read(saved.requestId), { state: 'saved',
      targetCount: 0, privateVerifiedTargets: 0, activeAttempts: 0,
      reviewRequired: false, publicAvailability: 'unverified' });
  } finally { progress.close(); handoffs.close(); acquisitions.close();
    requests.close(); await rm(root, { recursive: true, force: true }); }
});

test('one-time completion remains visible after its recent Plex proof expires', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-completed-progress-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'complete', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'series',
      monitorFuture: false, episodeIds: [1001] } });
  const airing = requests.submit({ requesterId: 1, requestKey: 'airing', nowMs: 101,
    intent: { state: 'ready', anidbId: 43, kind: 'series',
      monitorFuture: true, episodeIds: [2001] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  // The account service opens progress before the opt-in acquisition queue.
  const progress = openRequestProgress(dbPath);
  const queue = openAcquisitionRequestQueue(dbPath);
  try {
    const claim = queue.claimNext({ nowMs: 200 });
    assert.equal(claim.requestId, saved.requestId);
    queue.recordResult({ requestId: saved.requestId, pass: claim.pass,
      state: 'held', reason: 'request_fully_available', checkedMs: 201 });
    const airingClaim = queue.claimNext({ nowMs: 202 });
    queue.recordResult({ requestId: airing.requestId, pass: airingClaim.pass,
      state: 'held', reason: 'request_fully_available', checkedMs: 203 });
    assert.deepEqual(progress.read(saved.requestId), { state: 'saved',
      targetCount: 1, privateVerifiedTargets: 0, activeAttempts: 0,
      reviewRequired: false, publicAvailability: 'unverified',
      oneTimeAcquisitionComplete: true });
    assert.deepEqual(progress.read(airing.requestId), { state: 'saved',
      targetCount: 1, privateVerifiedTargets: 0, activeAttempts: 0,
      reviewRequired: false, publicAvailability: 'unverified' });
  } finally { queue.close(); progress.close(); handoffs.close();
    acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true }); }
});

test('an interrupted request with an uncertain prior dispatch is shown as needing review', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-interrupted-progress-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'airing-interrupted',
    nowMs: 100, intent: { state: 'ready', anidbId: 42, kind: 'series',
      monitorFuture: true, episodeIds: [1001] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const queue = openAcquisitionRequestQueue(dbPath);
  const progress = openRequestProgress(dbPath);
  try {
    const reserved=acquisitions.reserve({ requestId: saved.requestId,
      candidate: { indexerId: 7, guid: 'earlier-episode' },
      episodeIds: [1001], nowMs: 101 });
    const candidate={indexerId:7,guid:'earlier-episode'};
    acquisitions.bindPreparedTorrent({attemptId:reserved.attemptId,candidate,hash:'a'.repeat(40),nowMs:102});
    acquisitions.beginDispatch({attemptId:reserved.attemptId,nowMs:103});
    const claim = queue.claimNext({ nowMs: 200 });
    assert.equal(claim.requestId, saved.requestId);
    assert.deepEqual(await reconcileUnresolvedAcquisitionClaims({ queue,
      inspectRequest: (requestId) => acquisitions.inspectRequestAttempts(requestId),
      now: () => 201 }), { state: 'reviewed',
      resolved: [saved.requestId], held: [] });
    assert.deepEqual(progress.read(saved.requestId), {
      state: 'request_interrupted', targetCount: 1,
      privateVerifiedTargets: 0, activeAttempts: 1,
      reviewRequired: true, publicAvailability: 'unverified' });
  } finally { progress.close(); queue.close(); handoffs.close();
    acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true }); }
});

test('a held stopped-add check is shown as scheduled for retry', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-retry-progress-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'retry', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'movie',
      monitorFuture: false, episodeIds: [1001] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const handoffs = openHandoffLedger(dbPath);
  const progress = openRequestProgress(dbPath);
  const queue = openAcquisitionRequestQueue(dbPath);
  try {
    const queued = queue.claimNext({ nowMs: 200 });
    const candidate = { indexerId: 7, guid: 'settling-release' };
    const claim = acquisitions.reserve({ requestId: saved.requestId,
      candidate, episodeIds: [1001], nowMs: 201 });
    acquisitions.bindPreparedTorrent({ attemptId: claim.attemptId,
      candidate, hash: 'a'.repeat(40), nowMs: 202 });
    acquisitions.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
    queue.recordResult({ requestId: saved.requestId, pass: queued.pass,
      state: 'held', reason: 'not_pristine_stopped', checkedMs: 204 });
    assert.deepEqual(progress.read(saved.requestId), {
      state: 'release_check_retrying', targetCount: 1,
      privateVerifiedTargets: 0, activeAttempts: 1,
      reviewRequired: false, publicAvailability: 'unverified' });
  } finally { queue.close(); progress.close(); handoffs.close();
    acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true }); }
});
