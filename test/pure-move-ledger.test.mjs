import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openHandoffPublishQueue } from '../src/acquisition/handoff-publish-queue.mjs';
import { preparePureMove } from '../src/acquisition/pure-move-handoff.mjs';
import { publishPureMove } from '../src/acquisition/publish-pure-move.mjs';
import { ed2kBuffer } from '../src/identity/ed2k.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';

for (const publishedName of [undefined, 'Show/01 [negev-0123456789abcdef01234567].mkv'])
test('one saved torrent gets one durable move intent and publish transition' +
  (publishedName ? ' with a separate published name' : ''), async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-pure-ledger-'));
  const dbPath = path.join(root, 'state.sqlite');
  const hash = 'a'.repeat(40);
  const files = [{ name: 'Show/01.mkv', size: 3, episodeIds: [1001],
    dev: '1', ino: '2', mtimeNs: '3', ...(publishedName ? { publishedName } : {}) }];
  let attemptId;
  try {
    const requests = openRequestLedger(dbPath);
    const request = requests.submit({ requesterId: 1, requestKey: 'one', nowMs: 100,
      intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false,
        episodeIds: [1001] } });
    requests.close();
    const acquisition = openAcquisitionLedger(dbPath);
    const candidate = { indexerId: 7, guid: 'synthetic-release' };
    const attempt = acquisition.reserve({ requestId: request.requestId, candidate,
      episodeIds: [1001], nowMs: 200 });
    attemptId = attempt.attemptId;
    acquisition.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
    acquisition.beginDispatch({ attemptId, nowMs: 202 });
    acquisition.recordTorrent({ attemptId, hash, nowMs: 203 });
    acquisition.beginStart({ attemptId, hash,
      manifestDigest: 'c'.repeat(64), nowMs: 204 });
    acquisition.close();
    const input = { attemptId, torrentHash: hash,
      stagingRoot: path.join(root, '.negev-staging', hash),
      holdingPath: path.join(root, 'holding', `negev-${attemptId}-${hash.slice(0, 16)}`),
      files, nowMs: 205 };
    const ledger = openPureMoveLedger(dbPath);
    try {
      for (const invalid of ['../01.mkv', 'other/01.mkv', 'Show/01.ass']) {
        assert.throws(() => ledger.recordIntent({ ...input,
          files: [{ ...files[0], publishedName: invalid }] }), /Invalid move intent/);
      }
      assert.deepEqual(ledger.recordIntent(input), { state: 'recorded' });
      assert.deepEqual(ledger.recordIntent(input), { state: 'recorded' });
      assert.deepEqual(ledger.recordIntent({ ...input, files: [{ ...files[0], size: 4 }] }),
        { state: 'held', reason: 'move_intent_conflict' });
      assert.equal(ledger.getIntent(attemptId).status, 'moving');
      assert.deepEqual(ledger.markPrepared({ attemptId, nowMs: 206 }),
        { state: 'prepared' });
    } finally { ledger.close(); }
    const restarted = openPureMoveLedger(dbPath);
    try {
      assert.equal(restarted.getIntent(attemptId).status, 'prepared');
      assert.deepEqual(restarted.getIntent(attemptId).manifest.files, files);
      assert.deepEqual(restarted.beginPublish({ attemptId, nowMs: 207 }),
        { state: 'publish_unknown', sendNow: true });
      assert.deepEqual(restarted.beginPublish({ attemptId, nowMs: 208 }),
        { state: 'publish_unknown', sendNow: false });
      const observed = [{ name: 'Show/01.mkv', fileId: 77,
        releaseEvidence: 'registered' }];
      assert.deepEqual(restarted.recordContentPresent({ attemptId,
        files: observed, nowMs: 209 }),
      { state: 'content_present', publicationProven: false, files: observed });
      assert.deepEqual(restarted.getContentObservation(attemptId),
        { state: 'content_present', publicationProven: false, files: observed });
      assert.deepEqual(restarted.recordContentPresent({ attemptId,
        files: [{ ...observed[0], fileId: 78 }], nowMs: 210 }),
      { state: 'held', reason: 'content_observation_conflict' });
      assert.deepEqual(restarted.markPublished({ attemptId, nowMs: 209 }),
        { state: 'published_observed' });
      assert.equal(restarted.getIntent(attemptId).status, 'published_observed');
    } finally { restarted.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('bonus manifest persists its separate identity and does not enter main content completion',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'negev-bonus-move-')),dbPath=path.join(root,'state.sqlite');const requests=openRequestLedger(dbPath),acq=openAcquisitionLedger(dbPath);let moves;
 try{
  const request=requests.submit({requesterId:1,requestKey:'main',nowMs:100,intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[1001]}});
  const candidate={indexerId:7,guid:'pack'},hash='a'.repeat(40),attemptId=acq.reserve({requestId:request.requestId,candidate,episodeIds:[1001],nowMs:200}).attemptId;
  acq.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201});const main={name:'01.mkv',size:3,episodeIds:[1001]};const bonus={name:'Extras/film.mkv',size:4,anidbId:84,episodeIds:[9001],kind:'movie',evidence:'shoko_filename_prediction'};
  acq.recordFilePlan({attemptId,hash,plannedFiles:[main],nowMs:202});acq.recordBonusPlan({attemptId,hash,files:[bonus],nowMs:203});acq.beginDispatch({attemptId,nowMs:204});acq.recordTorrent({attemptId,hash,nowMs:205});acq.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:206});
  moves=openPureMoveLedger(dbPath);const files=[{...main,dev:'1',ino:'2',mtimeNs:'3'},{...bonus,scope:'bonus',dev:'1',ino:'4',mtimeNs:'5'}];
  const intent={attemptId,torrentHash:hash,stagingRoot:path.join(root,'staging',hash),holdingPath:path.join(root,'holding',`negev-${attemptId}-${hash.slice(0,16)}`),files,nowMs:207};
  assert.equal(moves.recordIntent(intent).state,'recorded');assert.equal(moves.getIntent(attemptId).manifest.files.find(f=>f.scope==='bonus').anidbId,84);
  moves.markPrepared({attemptId,nowMs:208});moves.beginPublish({attemptId,nowMs:209});assert.equal(moves.recordContentPresent({attemptId,files:[{name:main.name,fileId:77,releaseEvidence:'registered'}],nowMs:210}).state,'content_present');
  assert.equal(acq.listPendingBonuses({nowMs:210}).length,1);assert.deepEqual(acq.getAttempt(attemptId).episodeIds,[1001]);
 }finally{moves?.close();acq.close();requests.close();await rm(root,{recursive:true,force:true});}
});

test('pre-start bonus exclusions survive restart and permit a main-only physical move',async()=>{const root=await mkdtemp(path.join(tmpdir(),'negev-bonus-excluded-move-')),dbPath=path.join(root,'state.sqlite');const requests=openRequestLedger(dbPath);let acq=openAcquisitionLedger(dbPath),moves;try{const saved=requests.submit({requesterId:1,requestKey:'excluded',nowMs:1,intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:false,episodeIds:[1001]}}),candidate={indexerId:7,guid:'pack'},hash='a'.repeat(40),attemptId=acq.reserve({requestId:saved.requestId,candidate,episodeIds:[1001],nowMs:2}).attemptId;const main={name:'01.mkv',size:3,episodeIds:[1001]},bonus={name:'Extras/OVA.mkv',size:4,anidbId:43,episodeIds:[2001],kind:'ova',evidence:'shoko_filename_prediction'};acq.bindPreparedTorrent({attemptId,candidate,hash,nowMs:3});acq.recordFilePlan({attemptId,hash,plannedFiles:[main],nowMs:4});acq.recordBonusPlan({attemptId,hash,files:[bonus],nowMs:5});acq.beginDispatch({attemptId,nowMs:6});acq.recordTorrent({attemptId,hash,nowMs:7});assert.equal(acq.excludeUnstartedBonuses({attemptId,names:[bonus.name],nowMs:8}).state,'excluded');acq.close();acq=openAcquisitionLedger(dbPath);assert.deepEqual(acq.getBonusPlan(attemptId),[]);assert.deepEqual(acq.getRecordedBonusPlan(attemptId).files,[]);acq.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:9});assert.equal(acq.excludeUnstartedBonuses({attemptId,names:[],nowMs:10}).reason,'bonus_exclusion_closed');moves=openPureMoveLedger(dbPath);assert.equal(moves.recordIntent({attemptId,torrentHash:hash,stagingRoot:path.join(root,'staging',hash),holdingPath:path.join(root,'holding','negev-'+attemptId+'-'+hash.slice(0,16)),files:[{...main,dev:'1',ino:'2',mtimeNs:'3'}],nowMs:10}).state,'recorded');}finally{moves?.close();acq.close();requests.close();await rm(root,{recursive:true,force:true});}});

test('a verified alternate takes a private registration claim once, even across restart', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'negev-registration-alternate-')));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  let acquisitions = openAcquisitionLedger(dbPath);
  let moves = openPureMoveLedger(dbPath);
  let queue = openHandoffPublishQueue(dbPath, { pureMode: true });
  try {
    const episodeIds = [1001];
    const { requestId } = requests.submit({ requesterId: 1, requestKey: 'alternate',
      nowMs: 100, intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds } });
    const original = { indexerId: 7, guid: 'original' };
    const hash = 'a'.repeat(40);
    const { attemptId } = acquisitions.reserve({ requestId, candidate: original, episodeIds, nowMs: 101 });
    acquisitions.bindPreparedTorrent({ attemptId, candidate: original, hash, nowMs: 102 });
    acquisitions.beginDispatch({ attemptId, nowMs: 103 });
    acquisitions.recordTorrent({ attemptId, hash, nowMs: 104 });
    acquisitions.beginStart({ attemptId, hash, manifestDigest: 'c'.repeat(64), nowMs: 105 });
    const holdingRoot = path.join(root, 'holding');
    const importRoot = path.join(root, 'import');
    async function prepare(id, torrentHash, files, bytes, nowMs) {
      const stagingRoot = path.join(root, 'staging', torrentHash);
      await Promise.all([stagingRoot, holdingRoot, importRoot].map(dir => mkdir(dir, { recursive: true })));
      await writeFile(path.join(stagingRoot, files[0].name), bytes);
      const result = await preparePureMove({ attemptId: id, torrentHash, stagingRoot, holdingRoot, importRoot,
        files, recordIntent: intent => moves.recordIntent({ ...intent, nowMs }) });
      assert.equal(result.state, 'prepared');
      assert.equal(moves.markPrepared({ attemptId: id, nowMs: nowMs + 1 }).state, 'prepared');
      return result;
    }
    const old = await prepare(attemptId, hash, [{ name: 'old.mkv', size: 3, episodeIds }], 'old', 106);
    let nowMs = 108;
    for (let i = 0; i < 2; i++) {
      const token = queue.claimNext({ nowMs });
      assert.equal(token.attemptId, attemptId);
      const state = await publishPureMove({ attemptId, ledger: moves, holdingRoot, importRoot, nowMs,
        verifyMainIdentity: true, readExtraIdentity: async () =>
          ({ state: 'held', reason: 'registry_no_matching_digest' }) });
      assert.equal(state.detailReason, 'registry_no_matching_digest');
      queue.recordResult({ ...token, ...state, checkedMs: nowMs });
      nowMs = queue.getResult(attemptId).nextDueMs;
    }
    // Stay clear of the next publication turn while testing reservation.
    nowMs -= 60_000;
    const candidate = { indexerId: 8, guid: 'verified-alternate' };
    const preparedHash = 'b'.repeat(40);
    const plannedFiles = [{ name: 'new.mkv', size: 3, episodeIds, registeredEd2k: ed2kBuffer(Buffer.from('new')) }];
    assert.equal(acquisitions.inspectCandidateTargets({ requestId, candidate, episodeIds,
      plannedFiles, preparedHash }).state, 'eligible');
    const input = { requestId, candidate, episodeIds, preparedHash, plannedFiles,
      claimPreparedTorrent: true, missingEvidenceObservedMs: nowMs - 2, absentTorrentHash: preparedHash,
      absentTorrentObservedMs: nowMs - 1, stoppedRegistrationHashes: [hash], nowMs };
    assert.equal(acquisitions.reserve({ ...input, plannedFiles: [{ name: 'unknown.mkv', size: 3, episodeIds }] }).reason, 'target_busy');
    assert.equal(acquisitions.reserve({ ...input, preparedHash: hash, absentTorrentHash: hash }).reason, 'target_busy');
    assert.equal(acquisitions.reserve({ ...input, stoppedRegistrationHashes: [] }).reason, 'target_busy');
    assert.equal(acquisitions.reserve({ ...input, plannedFiles: [{ ...plannedFiles[0],
      registeredEd2k: ed2kBuffer(Buffer.from('old')) }] }).reason, 'target_busy');
    assert.equal(acquisitions.reserve({ ...input, missingEvidenceObservedMs: nowMs - 31_000 }).reason, 'target_busy');
    const replacement = acquisitions.reserve(input);
    assert.equal(replacement.state, 'reserved');
    assert.notEqual(replacement.attemptId, attemptId);
    assert.deepEqual(acquisitions.getAttempt(attemptId).episodeIds, episodeIds);

    queue.close(); moves.close(); acquisitions.close();
    acquisitions = openAcquisitionLedger(dbPath);
    moves = openPureMoveLedger(dbPath);
    queue = openHandoffPublishQueue(dbPath, { pureMode: true });
    assert.equal(acquisitions.reserve(input).attemptId, replacement.attemptId);
    const later = { indexerId: 9, guid: 'another-release' };
    assert.equal(acquisitions.inspectCandidateTargets({ requestId, candidate: later, episodeIds })
      .state, 'skip_active');
    assert.equal(acquisitions.reserve({ ...input, candidate: later }).reason, 'replacement_attempt_exhausted');
    assert.equal(moves.beginPublish({ attemptId, nowMs: nowMs + 1 }).reason, 'registration_replaced');
    assert.equal(queue.claimNext({ nowMs: nowMs + 86_400_000 }).state, 'idle');
    assert.equal(queue.retryReview({ attemptId, actorId: 2, nowMs: nowMs + 1 }).reason, 'not_in_review');
    const late = await publishPureMove({ attemptId, ledger: moves, holdingRoot, importRoot, nowMs: nowMs + 1,
      verifyMainIdentity: true, readExtraIdentity: async () =>
        ({ state: 'accepted', isCorrupted: false, coverage: [{ episodeId: 1001, start: 0, end: 100 }] }) });
    assert.equal(late.state, 'held');
    assert.equal(await readFile(path.join(old.holdingPath, 'old.mkv'), 'utf8'), 'old');
    await assert.rejects(stat(path.join(importRoot, path.basename(old.holdingPath))), { code: 'ENOENT' });

    const id = replacement.attemptId;
    assert.equal(acquisitions.recordFilePlan({ attemptId: id, hash: preparedHash,
      plannedFiles, nowMs: nowMs + 2 }).state, 'planned');
    acquisitions.beginDispatch({ attemptId: id, nowMs: nowMs + 3 });
    acquisitions.recordTorrent({ attemptId: id, hash: preparedHash, nowMs: nowMs + 4 });
    acquisitions.beginStart({ attemptId: id, hash: preparedHash, manifestDigest: 'd'.repeat(64), nowMs: nowMs + 5 });
    const fresh = await prepare(id, preparedHash, plannedFiles, 'new', nowMs + 6);
    const token = queue.claimNext({ nowMs: nowMs + 8 });
    assert.equal(token.attemptId, id);
    const published = await publishPureMove({ attemptId: id, ledger: moves, holdingRoot, importRoot, nowMs: nowMs + 8 });
    assert.equal(published.state, 'published_observed');
    assert.equal(queue.recordResult({ ...token, ...published, checkedMs: nowMs + 8 }).state, 'recorded');
    assert.equal(await readFile(path.join(importRoot, path.basename(fresh.holdingPath), 'new.mkv'), 'utf8'), 'new');
  } finally {
    queue.close(); moves.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
});
