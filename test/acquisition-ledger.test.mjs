import { historicalIntent } from './legacy-stall-intent.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openStartQueue } from '../src/acquisition/start-queue.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { openPureMoveLedger } from './helpers/historical-pure-move-ledger.mjs';

async function withLedger(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-attempts-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const first = requests.submit({ requesterId: 1, requestKey: 'first', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false,
      episodeIds: [1001, 1002] } });
  const second = requests.submit({ requesterId: 2, requestKey: 'second', nowMs: 101,
    intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false,
      episodeIds: [1002, 1003] } });
  const third = requests.submit({ requesterId: 3, requestKey: 'third', nowMs: 102,
    intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false,
      episodeIds: [1004] } });
  try { await run({ dbPath, firstId: first.requestId, secondId: second.requestId,
    thirdId: third.requestId }); }
  finally { requests.close(); await rm(dir, { recursive: true, force: true }); }
}

const candidate = { indexerId: 7, guid: 'synthetic-private-candidate-guid' };

test('definitive refusal requires the exact unobserved dispatch and never migrates uncertainty away', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    let ledger = openAcquisitionLedger(dbPath);
    const hash = 'd'.repeat(40);
    const attemptId = ledger.reserve({ requestId: firstId, candidate,
      episodeIds: [1001], nowMs: 200 }).attemptId;
    const refusal = overrides => ledger.rejectDispatch({ attemptId, candidate, hash,
      nowMs: 204, httpStatus: 403, ...overrides });
    ledger.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
    assert.equal(refusal().reason, 'dispatch_not_rejectable');
    ledger.beginDispatch({ attemptId, nowMs: 202 });
    ledger.close();
    // A historical dispatch with no HTTP receipt stays unresolved after upgrade/restart.
    ledger = openAcquisitionLedger(dbPath);
    try {
      assert.equal(ledger.getAttempt(attemptId).status, 'dispatch_unknown');
      assert.equal(ledger.reserve({ requestId: firstId,
        candidate: { ...candidate, guid: 'other' }, episodeIds: [1001], nowMs: 203 }).reason,
      'target_busy');
      assert.equal(refusal({ candidate: { ...candidate, guid: 'wrong' } }).reason, 'candidate_conflict');
      assert.equal(refusal({ hash: 'e'.repeat(40) }).reason, 'dispatch_not_rejectable');
      assert.throws(() => refusal({ httpStatus: 503 }), /Invalid definitive dispatch refusal/);
      ledger.recordTorrent({ attemptId, hash, nowMs: 203 });
      assert.equal(refusal().reason, 'dispatch_not_rejectable');
      assert.equal(ledger.getAttempt(attemptId).status, 'torrent_observed');
      assert.equal(ledger.reserve({ requestId: firstId,
        candidate: { ...candidate, guid: 'other' }, episodeIds: [1001], nowMs: 205 }).reason,
      'target_busy');
    } finally { ledger.close(); }
  }));

test('prior correspondence needs the exact torrent, planned file and same-file episode proofs', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    const proofs = openFileProofLedger(dbPath, { positiveLifetimeMs: 1000, now: () => 500 });
    const hash = 'a'.repeat(40);
    const file = { name: 'show.mkv', size: 1000, episodeIds: [1001, 1002] };
    try {
      const attemptId = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: file.episodeIds, nowMs: 200 }).attemptId;
      ledger.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
      ledger.recordFilePlan({ attemptId, hash, plannedFiles: [file], nowMs: 202 });
      ledger.beginDispatch({ attemptId, nowMs: 203 });
      ledger.recordTorrent({ attemptId, hash, nowMs: 204 });
      const find = (changes = {}) => ledger.findPreviouslyVerifiedFile({
        anidbId: 42, torrentHash: hash, file, ...changes });
      assert.equal(find(), null);
      for (const episodeId of file.episodeIds) proofs.observe({ anidbId: 42, episodeId,
        proof: { fileId: 5, libraryId: 1, ratingKey: 2, partId: 3 }, checkedMs: 400 });
      // Existing same-episode playback is not proof that this torrent arrived.
      assert.equal(find(), null);
      ledger.beginStart({ attemptId, hash, manifestDigest: 'b'.repeat(64), nowMs: 205 });
      const moves = openPureMoveLedger(dbPath);
      try {
        const physical = { dev: '1', ino: '2', mtimeNs: '3' };
        moves.recordIntent({ attemptId, torrentHash: hash,
          stagingRoot: path.join(path.parse(dbPath).root, 'staging', hash),
          holdingPath: path.join(path.parse(dbPath).root, 'holding',
            `negev-${attemptId}-${hash.slice(0, 16)}`),
          files: [{ ...file, ...physical }], nowMs: 206 });
        moves.markPrepared({ attemptId, nowMs: 207 });
        moves.beginPublish({ attemptId, nowMs: 208 });
        moves.markPublished({ attemptId, nowMs: 209 });
        assert.deepEqual(find(), { fileId: 5, size: 1000, physical });
      } finally { moves.close(); }
      assert.equal(find({ torrentHash: 'b'.repeat(40) }), null);
      assert.equal(find({ anidbId: 43 }), null);
      assert.equal(find({ file: { ...file, size: 999 } }), null);
      assert.equal(find({ file: { ...file, name: 'other.mkv' } }), null);
    } finally { proofs.close(); ledger.close(); }
  }));

test('an audited policy reset preserves history and permits a new inspection of the same release', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const hash = 'e'.repeat(40);
    const first = openAcquisitionLedger(dbPath);
    let oldId;
    try {
      oldId = first.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 }).attemptId;
      first.bindPreparedTorrent({ attemptId: oldId, candidate, hash, nowMs: 201 });
      first.recordFilePlan({ attemptId: oldId, hash,
        plannedFiles: [{ name: 'show.mkv', size: 1000, episodeIds: [1001] }], nowMs: 202 });
      first.beginDispatch({ attemptId: oldId, nowMs: 203 });
      first.recordTorrent({ attemptId: oldId, hash, nowMs: 204 });
    } finally { first.close(); }
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`BEGIN IMMEDIATE;
        INSERT INTO acquisition_retirements(attempt_id,torrent_hash,reason,retired_ms)
          VALUES (${oldId},'${hash}','policy_reset',300);
        UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=${oldId};
        COMMIT;`);
    } finally { db.close(); }
    const second = openAcquisitionLedger(dbPath);
    try {
      const next = second.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 301 });
      assert.equal(next.state, 'reserved');
      assert.notEqual(next.attemptId, oldId);
      assert.equal(second.bindPreparedTorrent({ attemptId: next.attemptId,
        candidate, hash, nowMs: 302 }).state, 'prepared');
      assert.equal(second.getAttempt(oldId).status, 'retired_rejected');
    } finally { second.close(); }
  }));

test('unsuitable completed media keeps claims until exact absent retirement', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const hash = 'c'.repeat(40);
      const claim = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 });
      ledger.bindPreparedTorrent({ attemptId: claim.attemptId,
        candidate, hash, nowMs: 201 });
      ledger.recordFilePlan({ attemptId: claim.attemptId, hash,
        plannedFiles: [{ name: 'show.mkv', size: 1000,
          episodeIds: [1001] }], nowMs: 202 });
      ledger.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
      ledger.recordTorrent({ attemptId: claim.attemptId, hash, nowMs: 204 });
      ledger.beginStart({ attemptId: claim.attemptId, hash,
        manifestDigest: 'd'.repeat(64), nowMs: 205 });
      assert.deepEqual(ledger.requestMediaRetirement({
        attemptId: claim.attemptId, hash,
        reason: 'japanese_audio_missing', nowMs: 207 }),
      { state: 'retirement_requested' });
      assert.deepEqual(ledger.retireMedia({ attemptId: claim.attemptId,
        hash, nowMs: 208 }), { state: 'held', reason: 'delete_intent_missing' });
      assert.deepEqual(ledger.beginMediaDelete({ attemptId: claim.attemptId,
        hash, nowMs: 208 }), { state: 'delete_unknown', sendNow: true });
      assert.deepEqual(ledger.beginMediaDelete({ attemptId: claim.attemptId,
        hash, nowMs: 209 }), { state: 'delete_unknown', sendNow: false });
      assert.deepEqual(ledger.resetMediaDeleteAfterRejection({
        attemptId: claim.attemptId, hash, nowMs: 209 }),
      { state: 'retirement_requested' });
      assert.deepEqual(ledger.beginMediaDelete({ attemptId: claim.attemptId,
        hash, nowMs: 209 }), { state: 'delete_unknown', sendNow: true });
      assert.deepEqual(ledger.retireMedia({ attemptId: claim.attemptId,
        hash, nowMs: 210 }), { state: 'retired_media' });
      assert.equal(ledger.getAttempt(claim.attemptId).status, 'retired_media');
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 211 }),
      { state: 'held', reason: 'candidate_retired' });
      assert.equal(ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'replacement' },
        episodeIds: [1001], nowMs: 212 }).state, 'reserved');
    } finally { ledger.close(); }
  }));

test('a proven absent pre-start related-installment mismatch releases only its claims', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    const queue = openStartQueue(dbPath);
    try {
      const hash = 'a'.repeat(40);
      const claim = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001, 1002], nowMs: 200 });
      ledger.bindPreparedTorrent({ attemptId: claim.attemptId,
        candidate, hash, nowMs: 201 });
      ledger.recordFilePlan({ attemptId: claim.attemptId, hash,
        plannedFiles: [
          { name: '01.mkv', size: 1000, episodeIds: [1001] },
          { name: '02.mkv', size: 1000, episodeIds: [1002] },
        ], nowMs: 202 });
      ledger.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
      ledger.recordTorrent({ attemptId: claim.attemptId, hash, nowMs: 204 });
      assert.deepEqual(ledger.retirePrestartMismatch({ attemptId: claim.attemptId,
        hash, nowMs: 205 }), { state: 'held', reason: 'mismatch_not_recorded' });
      assert.deepEqual(ledger.requestPrestartMismatchRetirement({
        attemptId: claim.attemptId, hash, nowMs: 205 }),
      { state: 'held', reason: 'mismatch_not_recorded' });
      const next = queue.claimNext({ nowMs: 205 });
      queue.recordResult({ attemptId: next.attemptId, version: next.version,
        state: 'held', reason: 'related_installment_mismatch', checkedMs: 206 });
      assert.deepEqual(ledger.retirePrestartMismatch({ attemptId: claim.attemptId,
        hash, nowMs: 207 }),
      { state: 'held', reason: 'retirement_not_requested' });
      assert.deepEqual(ledger.requestPrestartMismatchRetirement({
        attemptId: claim.attemptId, hash, nowMs: 207 }),
      { state: 'retirement_requested' });
      assert.deepEqual(ledger.beginStart({ attemptId: claim.attemptId,
        hash, manifestDigest: 'b'.repeat(64), nowMs: 208 }),
      { state: 'held', reason: 'retirement_requested' });
      assert.deepEqual(ledger.beginPrestartMismatchDelete({
        attemptId: claim.attemptId, hash, nowMs: 208 }),
      { state: 'delete_unknown', sendNow: true });
      assert.deepEqual(ledger.retirePrestartMismatch({ attemptId: claim.attemptId,
        hash: 'b'.repeat(40), nowMs: 209 }),
      { state: 'held', reason: 'torrent_conflict' });
      assert.deepEqual(ledger.retirePrestartMismatch({ attemptId: claim.attemptId,
        hash, nowMs: 209 }), { state: 'retired_prestart_mismatch' });
      assert.equal(ledger.getAttempt(claim.attemptId).status,
        'retired_prestart_mismatch');
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 210 }),
      { state: 'held', reason: 'candidate_retired' });
      assert.equal(ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'correct-installment' },
        episodeIds: [1001, 1002], nowMs: 211 }).state, 'reserved');
    } finally { queue.close(); ledger.close(); }
  }));

test('a wrong-installment retirement can be reassigned to a different AniDB title', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const requests = openRequestLedger(dbPath);
    const sequel = requests.submit({ requesterId: 4,
      requestKey: 'sequel-cross-title', nowMs: 110,
      intent: { state: 'ready', anidbId: 468, kind: 'series',
        monitorFuture: false, episodeIds: [5351, 8124] } });
    const another = requests.submit({ requesterId: 5,
      requestKey: 'other-cross-title', nowMs: 111,
      intent: { state: 'ready', anidbId: 469, kind: 'series',
        monitorFuture: false, episodeIds: [9001] } });
    requests.close();
    let ledger = openAcquisitionLedger(dbPath);
    const queue = openStartQueue(dbPath);
    try {
      const hash = 'd'.repeat(40);
      const wrong = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 });
      assert.equal(wrong.state, 'reserved');
      ledger.bindPreparedTorrent({ attemptId: wrong.attemptId,
        candidate, hash, nowMs: 201 });
      ledger.recordFilePlan({ attemptId: wrong.attemptId, hash,
        plannedFiles: [{ name: 'sequel.mkv', size: 1000,
          episodeIds: [1001] }], nowMs: 202 });
      ledger.beginDispatch({ attemptId: wrong.attemptId, nowMs: 203 });
      ledger.recordTorrent({ attemptId: wrong.attemptId, hash, nowMs: 204 });
      const next = queue.claimNext({ nowMs: 205 });
      queue.recordResult({ attemptId: next.attemptId, version: next.version,
        state: 'held', reason: 'related_installment_mismatch', checkedMs: 206 });
      ledger.requestPrestartMismatchRetirement({
        attemptId: wrong.attemptId, hash, nowMs: 207 });
      ledger.beginPrestartMismatchDelete({
        attemptId: wrong.attemptId, hash, nowMs: 208 });
      assert.equal(ledger.retirePrestartMismatch({
        attemptId: wrong.attemptId, hash, nowMs: 209 }).state,
      'retired_prestart_mismatch');
      ledger.close();
      const old = new DatabaseSync(dbPath);
      old.exec('DROP INDEX acquisition_expected_hash');
      old.exec(`CREATE UNIQUE INDEX acquisition_expected_hash
        ON acquisition_attempts(expected_hash) WHERE expected_hash IS NOT NULL`);
      old.close();
      ledger = openAcquisitionLedger(dbPath);
      const migrated = new DatabaseSync(dbPath);
      assert.equal(migrated.prepare('PRAGMA index_list(acquisition_attempts)')
        .all().find((index) => index.name === 'acquisition_expected_hash').unique, 0);
      migrated.close();
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 210 }),
      { state: 'held', reason: 'candidate_retired' });
      const correct = ledger.reserve({ requestId: sequel.requestId, candidate,
        episodeIds: [5351, 8124], nowMs: 211 });
      assert.equal(correct.state, 'reserved');
      assert.notEqual(correct.attemptId, wrong.attemptId);
      assert.equal(ledger.bindPreparedTorrent({ attemptId: correct.attemptId,
        candidate, hash, nowMs: 212 }).state, 'prepared');
      assert.deepEqual(ledger.reserve({ requestId: sequel.requestId, candidate,
        episodeIds: [5351, 8124], nowMs: 213 }),
      { state: 'existing', attemptId: correct.attemptId, status: 'reserved' });
      const competing = ledger.reserve({ requestId: another.requestId, candidate,
        episodeIds: [9001], nowMs: 214 });
      assert.equal(competing.state, 'reserved');
      assert.deepEqual(ledger.bindPreparedTorrent({
        attemptId: competing.attemptId, candidate, hash, nowMs: 215 }),
      { state: 'held', reason: 'torrent_claimed' });
    } finally { queue.close(); ledger?.close(); }
  }));

test('a started attempt cannot enter the prestart mismatch deletion path', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    const queue = openStartQueue(dbPath);
    try {
      const hash = 'a'.repeat(40);
      const claim = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 });
      ledger.bindPreparedTorrent({ attemptId: claim.attemptId,
        candidate, hash, nowMs: 201 });
      ledger.beginDispatch({ attemptId: claim.attemptId, nowMs: 202 });
      ledger.recordTorrent({ attemptId: claim.attemptId, hash, nowMs: 203 });
      ledger.beginStart({ attemptId: claim.attemptId, hash,
        manifestDigest: 'b'.repeat(64), nowMs: 204 });
      assert.equal(historicalIntent(dbPath, { attemptId: claim.attemptId,
        hash, nowMs: 205 }).state, 'retirement_requested');
      assert.deepEqual(ledger.requestPrestartMismatchRetirement({
        attemptId: claim.attemptId, hash, nowMs: 206 }),
      { state: 'held', reason: 'prestart_state_changed' });
      assert.deepEqual(ledger.beginPrestartMismatchDelete({
        attemptId: claim.attemptId, hash, nowMs: 207 }),
      { state: 'held', reason: 'prestart_state_changed' });
    } finally { queue.close(); ledger.close(); }
  }));

test('active-claim preview skips other releases but preserves unfinished replay', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const input = { requestId: firstId, candidate,
        episodeIds: [1001] };
      const other = { indexerId: 7, guid: 'another-release' };
      assert.deepEqual(ledger.inspectCandidateTargets(input),
        { state: 'eligible' });
      const reserved = ledger.reserve({ ...input, nowMs: 200 });
      assert.equal(reserved.state, 'reserved');
      assert.deepEqual(ledger.inspectCandidateTargets(input),
        { state: 'eligible' });
      assert.equal(ledger.inspectCandidateTargets({ ...input,
        candidate: other }).state, 'eligible');
      assert.deepEqual(ledger.inspectCandidateTargets({ ...input,
        candidate: other, episodeIds: [1002] }), { state: 'eligible' });
      const hash = 'a'.repeat(40);
      ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
        candidate, hash, nowMs: 201 });
      ledger.beginDispatch({ attemptId: reserved.attemptId, nowMs: 202 });
      assert.deepEqual(ledger.inspectCandidateTargets({...input,candidate:other}),{state:'skip_active'},
        'uncertain dispatch is never a replaceable reservation');
      assert.deepEqual(ledger.inspectCandidateTargets(input),
        { state: 'eligible' });
      ledger.recordTorrent({ attemptId: reserved.attemptId, hash, nowMs: 203 });
      assert.deepEqual(ledger.inspectCandidateTargets(input),
        { state: 'skip_active' });
      assert.deepEqual(ledger.inspectCandidateTargets({ ...input,
        episodeIds: [1001, 1002] }), { state: 'skip_active' });
      ledger.beginStart({ attemptId: reserved.attemptId, hash,
        manifestDigest: 'b'.repeat(64), nowMs: 204 });
      assert.deepEqual(ledger.recordTerminalRejection({ attemptId: reserved.attemptId,
        hash, reason: 'file_wrong_identity', nowMs: 205 }),
      { state: 'rejected_held', reason: 'file_wrong_identity' });
      assert.equal(ledger.retireRejected({ attemptId: reserved.attemptId,
        hash, nowMs: 206 }).state, 'retired_rejected');
      assert.deepEqual(ledger.inspectCandidateTargets({ ...input,
        candidate: other }), { state: 'eligible' });
    } finally { ledger.close(); }
  }));

test('only a live same-owner unsent reservation exposes its exact retained subset', async () =>
  withLedger(async ({ dbPath, firstId, secondId }) => {
    let ledger = openAcquisitionLedger(dbPath);
    try {
      const input = { requestId: firstId, candidate, episodeIds: [1001, 1002] };
      const reserved = ledger.reserve({ ...input, episodeIds: [1002], nowMs: 200 });
      assert.deepEqual(ledger.inspectCandidateTargets(input), { state: 'reserved_subset', episodeIds: [1002] });
      assert.notEqual(ledger.inspectCandidateTargets({ ...input, requestId: secondId }).state, 'reserved_subset');
      assert.notEqual(ledger.inspectCandidateTargets({ ...input, episodeIds: [1001] }).state, 'reserved_subset');
      ledger.close(); ledger = openAcquisitionLedger(dbPath);
      assert.deepEqual(ledger.inspectCandidateTargets(input), { state: 'reserved_subset', episodeIds: [1002] });
      ledger.bindPreparedTorrent({ attemptId: reserved.attemptId, candidate, hash: 'a'.repeat(40), nowMs: 201 });
      ledger.beginDispatch({ attemptId: reserved.attemptId, nowMs: 202 });
      assert.notEqual(ledger.inspectCandidateTargets(input).state, 'reserved_subset', 'an ambiguous send must not regain unsent authority');
      assert.equal(ledger.beginDispatch({ attemptId: reserved.attemptId, nowMs: 203 }).sendNow, false);
    } finally { ledger.close(); }
  }));

test('a reserved subset loses dispatch authority if its retained claim is withdrawn before reserve', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const input = { requestId: firstId, candidate, episodeIds: [1001, 1002] };
      const reserved = ledger.reserve({ ...input, episodeIds: [1002], nowMs: 200 });
      assert.equal(ledger.inspectCandidateTargets(input).state, 'reserved_subset');
      const db = new DatabaseSync(dbPath);
      try { db.prepare('UPDATE acquisition_target_claims SET active=0 WHERE attempt_id=?').run(reserved.attemptId); }
      finally { db.close(); }
      assert.notEqual(ledger.inspectCandidateTargets(input).state, 'reserved_subset');
      assert.deepEqual(ledger.reserve({ ...input, episodeIds: [1002], nowMs: 201 }), { state: 'held', reason: 'active_claim_changed' });
    } finally { ledger.close(); }
  }));

test('only an exact owned observed candidate is peeked without changing its claim', async () =>
  withLedger(async ({ dbPath, firstId, secondId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const input = { requestId: firstId, candidate,
        episodeIds: [1001, 1002] };
      const reserved = ledger.reserve({ ...input, nowMs: 200 });
      assert.equal(ledger.getOwnedObservedCandidate(input), null);
      const hash = 'a'.repeat(40);
      ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
        candidate, hash, nowMs: 201 });
      ledger.beginDispatch({ attemptId: reserved.attemptId, nowMs: 202 });
      ledger.recordTorrent({ attemptId: reserved.attemptId, hash, nowMs: 203 });
      assert.deepEqual(ledger.getOwnedObservedCandidate(input),
        { state: 'owned_observed', attemptId: reserved.attemptId });
      for (const changed of [
        { requestId: secondId },
        { candidate: { ...candidate, guid: 'other' } },
        { episodeIds: [1001] },
      ]) assert.equal(ledger.getOwnedObservedCandidate({ ...input,
        ...changed }), null);
      assert.deepEqual(ledger.reserve({ ...input, nowMs: 204 }),
        { state: 'existing', attemptId: reserved.attemptId,
          status: 'torrent_observed' });
    } finally { ledger.close(); }
  }));

test('an existing reasonless retirement table gains the legacy reason', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const prior = openAcquisitionLedger(dbPath);
    const attemptId = prior.reserve({ requestId: firstId, candidate,
      episodeIds: [1001], nowMs: 150 }).attemptId;
    prior.close();
    const old = new DatabaseSync(dbPath);
    try {
      old.exec('DROP TABLE acquisition_retirements');
      old.exec(`CREATE TABLE acquisition_retirements (
        attempt_id INTEGER PRIMARY KEY,
        torrent_hash TEXT NOT NULL,
        retired_ms INTEGER NOT NULL
      ) STRICT`);
      old.exec(`INSERT INTO acquisition_retirements VALUES
        (${attemptId}, '${'a'.repeat(40)}', 200)`);
    } finally { old.close(); }
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const migrated = new DatabaseSync(dbPath);
      try {
        assert.equal(migrated.prepare('SELECT reason FROM acquisition_retirements WHERE attempt_id=?')
          .get(attemptId).reason, 'file_wrong_identity');
      } finally { migrated.close(); }
    } finally { ledger.close(); }
  }));

test('a released reservation preserves the one uncertain external attempt across restarts', async () =>
  withLedger(async ({ dbPath, firstId, thirdId }) => {
    const one = openAcquisitionLedger(dbPath);
    let attemptId;
    try {
      const first = one.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], evidencePolicy: 'first_time_permissive',
        nowMs: 200 });
      assert.equal(first.state, 'reserved');
      attemptId = first.attemptId;
      assert.equal(one.getAttempt(attemptId).evidencePolicy,
        'first_time_permissive');
      assert.deepEqual(one.releaseReserved({ attemptId, nowMs: 201 }),
        { state: 'released_pre_dispatch' });
    } finally { one.close(); }
    const two = openAcquisitionLedger(dbPath);
    try {
      const requests = openRequestLedger(dbPath);
      let sameTargetId;
      try {
        sameTargetId = requests.submit({ requesterId: 4,
          requestKey: 'same-target', nowMs: 202,
          intent: { state: 'ready', anidbId: 42, kind: 'series',
            monitorFuture: false, episodeIds: [1001] } }).requestId;
      } finally { requests.close(); }
      const alternate = { indexerId: 7, guid: 'alternate' };
      const second = two.reserve({ requestId: firstId,
        candidate: alternate,
        episodeIds: [1001], evidencePolicy: 'first_time_permissive',
        nowMs: 202 });
      assert.equal(second.state, 'reserved');
      const hash = 'a'.repeat(40);
      two.bindPreparedTorrent({ attemptId: second.attemptId,
        candidate: alternate, hash, nowMs: 203 });
      two.recordFilePlan({ attemptId: second.attemptId, hash,
        plannedFiles: [{ name: '01.mkv', size: 1000,
          episodeIds: [1001] }], nowMs: 204 });
      assert.deepEqual(two.beginDispatch({ attemptId: second.attemptId,
        nowMs: 205 }), { state: 'dispatch_unknown', sendNow: true });
      assert.deepEqual(two.reserve({ requestId: sameTargetId,
        candidate: { indexerId: 7, guid: 'overlap' },
        episodeIds: [1001], evidencePolicy: 'first_time_permissive',
        nowMs: 206 }), { state: 'held',
        reason: 'uncertain_attempt_exhausted' });
      assert.equal(two.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'later-episode' },
        episodeIds: [1002], evidencePolicy: 'first_time_permissive',
        nowMs: 207 }).state, 'reserved');
      assert.equal(two.reserve({ requestId: thirdId,
        candidate: { indexerId: 7, guid: 'other-target' },
        episodeIds: [1004], evidencePolicy: 'first_time_permissive',
        nowMs: 208 }).state, 'reserved');
    } finally { two.close(); }
  }));

test('restart recovery can distinguish an untouched request from any saved attempt', async () =>
  withLedger(async ({ dbPath, firstId, secondId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      assert.deepEqual(ledger.inspectRequestAttempts(firstId), { state: 'no_attempt' });
      const reserved = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 });
      assert.equal(reserved.state, 'reserved');
      assert.deepEqual(ledger.inspectRequestAttempts(firstId), { state: 'attempt_present' });
      assert.deepEqual(ledger.inspectRequestAttempts(secondId), { state: 'no_attempt' });
      assert.throws(() => ledger.inspectRequestAttempts(0), TypeError);
    } finally { ledger.close(); }
  }));

test('reserves an exact request once and blocks overlapping targets but not other targets', async () =>
  withLedger(async ({ dbPath, firstId, secondId, thirdId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const first = ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 });
      assert.equal(first.state, 'reserved');
      assert.ok(Number.isSafeInteger(first.attemptId));
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 201 }),
        { state: 'existing', attemptId: first.attemptId, status: 'reserved' });
      assert.deepEqual(ledger.reserve({ requestId: secondId, candidate, episodeIds: [1002, 1003], nowMs: 201 }),
        { state: 'held', reason: 'candidate_claimed' });
      assert.deepEqual(ledger.reserve({ requestId: secondId, episodeIds: [1002, 1003],
        candidate: { indexerId: 7, guid: 'other-release' }, nowMs: 202 }),
      { state: 'held', reason: 'target_busy' });
      assert.equal(ledger.reserve({ requestId: thirdId, episodeIds: [1004],
        candidate: { indexerId: 7, guid: 'later-episode' }, nowMs: 203 }).state, 'reserved');
      assert.deepEqual(ledger.getAttempt(first.attemptId), {
        id: first.attemptId, requestId: firstId, anidbId: 42,
        episodeIds: [1001, 1002], status: 'reserved', expectedHash: null, torrentHash: null,
      });
    } finally { ledger.close(); }
  }));

test('a request can reserve two disjoint explicit subsets for separate releases', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const first = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 });
      assert.equal(first.state, 'reserved');
      const second = ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'episode-2' },
        episodeIds: [1002], nowMs: 201 });
      assert.equal(second.state, 'reserved');
      assert.deepEqual(ledger.getAttempt(first.attemptId).episodeIds, [1001]);
      assert.deepEqual(ledger.getAttempt(second.attemptId).episodeIds, [1002]);
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1002], nowMs: 202 }),
      { state: 'held', reason: 'candidate_claimed' });
      assert.deepEqual(ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'outside-request' },
        episodeIds: [1003], nowMs: 202 }),
      { state: 'held', reason: 'target_not_requested' });
      assert.throws(() => ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'implicit' }, nowMs: 203 }), TypeError);
    } finally { ledger.close(); }
  }));

test('a large installment can reserve one exact episode without reading a 500-target ceiling', async () =>
  withLedger(async ({ dbPath }) => {
    const requests = openRequestLedger(dbPath);
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const episodes = Array.from({ length: 501 }, (_, index) => 2000 + index);
      const saved = requests.submit({ requesterId: 4, requestKey: 'large', nowMs: 150,
        intent: { state: 'ready', anidbId: 84, kind: 'series',
          monitorFuture: false, episodeIds: episodes } });
      const claim = ledger.reserve({ requestId: saved.requestId,
        candidate: { indexerId: 7, guid: 'large-episode-2500' },
        episodeIds: [2500], nowMs: 200 });
      assert.equal(claim.state, 'reserved');
      assert.deepEqual(ledger.getAttempt(claim.attemptId).episodeIds, [2500]);
      assert.deepEqual(ledger.reserve({ requestId: saved.requestId,
        candidate: { indexerId: 7, guid: 'outside-large' },
        episodeIds: [2501], nowMs: 201 }),
      { state: 'held', reason: 'target_not_requested' });
    } finally { ledger.close(); requests.close(); }
  }));

test('only an unsent, unbound candidate can release its claim for another release', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const first = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 200 });
      assert.deepEqual(ledger.releaseReserved({ attemptId: first.attemptId, nowMs: 201 }),
        { state: 'released_pre_dispatch' });
      assert.deepEqual(ledger.inspectRequestAttempts(firstId),
        { state: 'no_attempt' });
      assert.deepEqual(ledger.releaseReserved({ attemptId: first.attemptId, nowMs: 202 }),
        { state: 'released_pre_dispatch' });
      const reopened = openAcquisitionLedger(dbPath);
      try {
        assert.equal(reopened.getAttempt(first.attemptId).status, 'released_pre_dispatch');
        assert.deepEqual(reopened.beginDispatch({ attemptId: first.attemptId, nowMs: 203 }),
          { state: 'held', reason: 'candidate_released' });
      } finally { reopened.close(); }
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 203 }),
        { state: 'held', reason: 'candidate_released' });
      assert.deepEqual(ledger.bindPreparedTorrent({ attemptId: first.attemptId,
        candidate, hash: 'a'.repeat(40), nowMs: 203 }),
        { state: 'held', reason: 'candidate_released' });
      const second = ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'replacement' },
        episodeIds: [1001], nowMs: 204 });
      assert.equal(second.state, 'reserved');
      ledger.bindPreparedTorrent({ attemptId: second.attemptId,
        candidate: { indexerId: 7, guid: 'replacement' },
        hash: 'b'.repeat(40), nowMs: 205 });
      assert.deepEqual(ledger.releaseReserved({ attemptId: second.attemptId, nowMs: 206 }),
        { state: 'held', reason: 'candidate_bound_or_sent' });
    } finally { ledger.close(); }
  }));

test('a verified wrong-show candidate is durably rejected without freeing its live target', async () =>
  withLedger(async ({ dbPath, firstId, thirdId }) => {
    let ledger = openAcquisitionLedger(dbPath);
    const torrentHash = 'a'.repeat(40);
    const claim = ledger.reserve({ requestId: firstId, candidate,
      episodeIds: [1001], nowMs: 200 });
    ledger.bindPreparedTorrent({ attemptId: claim.attemptId, candidate,
      hash: torrentHash, nowMs: 201 });
    ledger.recordFilePlan({ attemptId: claim.attemptId, hash: torrentHash,
      plannedFiles: [{ name: '01.mkv', size: 1000, episodeIds: [1001] }], nowMs: 202 });
    ledger.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
    ledger.recordTorrent({ attemptId: claim.attemptId, hash: torrentHash, nowMs: 204 });
    assert.deepEqual(ledger.recordTerminalRejection({ attemptId: claim.attemptId,
      hash: torrentHash, reason: 'file_wrong_identity', nowMs: 205 }),
    { state: 'held', reason: 'start_intent_missing' });
    ledger.beginStart({ attemptId: claim.attemptId, hash: torrentHash,
      manifestDigest: 'b'.repeat(64), nowMs: 205 });
    assert.deepEqual(ledger.recordTerminalRejection({ attemptId: claim.attemptId,
      hash: 'c'.repeat(40), reason: 'file_wrong_identity', nowMs: 206 }),
    { state: 'held', reason: 'torrent_conflict' });
    assert.deepEqual(ledger.recordTerminalRejection({ attemptId: claim.attemptId,
      hash: torrentHash, reason: 'file_wrong_identity', nowMs: 206 }),
    { state: 'rejected_held', reason: 'file_wrong_identity' });
    ledger.close();
    ledger = openAcquisitionLedger(dbPath);
    try {
      assert.equal(ledger.getAttempt(claim.attemptId).status, 'rejected_held');
      assert.equal(ledger.getAttempt(claim.attemptId).rejectionReason, 'file_wrong_identity');
      assert.deepEqual(ledger.listRejectedNeedsReview(), [{
        attemptId: claim.attemptId, requestId: firstId, anidbId: 42,
        reason: 'file_wrong_identity', observedMs: 206,
      }]);
      assert.deepEqual(ledger.recordTerminalRejection({ attemptId: claim.attemptId,
        hash: torrentHash, reason: 'file_wrong_identity', nowMs: 207 }),
      { state: 'rejected_held', reason: 'file_wrong_identity' });
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 208 }),
      { state: 'held', reason: 'candidate_rejected' });
      assert.deepEqual(ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'replacement' },
        episodeIds: [1001], nowMs: 209 }),
      { state: 'held', reason: 'target_busy' });
      assert.equal(ledger.reserve({ requestId: thirdId,
        candidate: { indexerId: 7, guid: 'later-episode' },
        episodeIds: [1004], nowMs: 210 }).state, 'reserved');
    } finally { ledger.close(); }
  }));

test('recording rejected retirement frees the claim but not the rejected candidate', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    let ledger = openAcquisitionLedger(dbPath);
    try {
    const hash = 'a'.repeat(40);
    const claim = ledger.reserve({ requestId: firstId, candidate,
      episodeIds: [1001], nowMs: 200 });
    ledger.bindPreparedTorrent({ attemptId: claim.attemptId, candidate, hash, nowMs: 201 });
    ledger.recordFilePlan({ attemptId: claim.attemptId, hash,
      plannedFiles: [{ name: '01.mkv', size: 1000, episodeIds: [1001] }], nowMs: 202 });
    ledger.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
    ledger.recordTorrent({ attemptId: claim.attemptId, hash, nowMs: 204 });
    assert.equal(typeof ledger.retireRejected, 'function');
    assert.deepEqual(ledger.retireRejected({ attemptId: claim.attemptId, hash, nowMs: 205 }),
      { state: 'held', reason: 'candidate_not_rejected' });
    ledger.beginStart({ attemptId: claim.attemptId, hash,
      manifestDigest: 'b'.repeat(64), nowMs: 205 });
    ledger.recordTerminalRejection({ attemptId: claim.attemptId, hash,
      reason: 'file_wrong_identity', nowMs: 206 });
    assert.deepEqual(ledger.retireRejected({ attemptId: claim.attemptId,
      hash: 'c'.repeat(40), nowMs: 207 }),
    { state: 'held', reason: 'torrent_conflict' });
    assert.deepEqual(ledger.retireRejected({ attemptId: claim.attemptId, hash, nowMs: 207 }),
      { state: 'retired_rejected' });
    ledger.close();
    ledger = openAcquisitionLedger(dbPath);
      assert.equal(ledger.getAttempt(claim.attemptId).status, 'retired_rejected');
      assert.deepEqual(ledger.listRejectedNeedsReview(), []);
      assert.deepEqual(ledger.recordTerminalRejection({ attemptId: claim.attemptId,
        hash, reason: 'file_wrong_identity', nowMs: 208 }),
      { state: 'retired_rejected' });
      assert.deepEqual(ledger.retireRejected({ attemptId: claim.attemptId, hash, nowMs: 208 }),
        { state: 'retired_rejected' });
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], nowMs: 209 }),
      { state: 'held', reason: 'candidate_rejected' });
      assert.equal(ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'different-release' },
        episodeIds: [1001], nowMs: 210 }).state, 'reserved');
    } finally { ledger?.close(); }
  }));

test('a proved absent stalled torrent can retire without exhausting first-time acquisition', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    let ledger = openAcquisitionLedger(dbPath);
    const hash = 'a'.repeat(40);
    const claim = ledger.reserve({ requestId: firstId, candidate,
      episodeIds: [1001], evidencePolicy: 'first_time_permissive', nowMs: 200 });
    try {
    ledger.bindPreparedTorrent({ attemptId: claim.attemptId, candidate,
      hash, nowMs: 201 });
    ledger.recordFilePlan({ attemptId: claim.attemptId, hash,
      plannedFiles: [{ name: '01.mkv', size: 1000, episodeIds: [1001] }], nowMs: 202 });
    ledger.beginDispatch({ attemptId: claim.attemptId, nowMs: 203 });
    ledger.recordTorrent({ attemptId: claim.attemptId, hash, nowMs: 204 });
    assert.deepEqual(ledger.retireStalled({ attemptId: claim.attemptId,
      hash, nowMs: 205 }), { state: 'held', reason: 'start_intent_missing' });
    ledger.beginStart({ attemptId: claim.attemptId, hash,
      manifestDigest: 'b'.repeat(64), nowMs: 206 });
    assert.deepEqual(ledger.retireStalled({ attemptId: claim.attemptId,
      hash, nowMs: 207 }),
    { state: 'held', reason: 'retirement_not_requested' });
    for (const method of ['requestStalledRetirement','beginStalledDelete']) {
      assert.deepEqual(ledger[method]({attemptId:claim.attemptId,hash,nowMs:207}),
        {state:'held',reason:'destructive_retirement_disabled'});
      assert.equal(ledger.getStalledRetirementIntent(claim.attemptId),null);
    }
    historicalIntent(dbPath, {attemptId:claim.attemptId,hash,nowMs:207});
    assert.deepEqual(ledger.cancelStalledRetirement({ attemptId: claim.attemptId,
      hash: 'c'.repeat(40) }), { state: 'held', reason: 'torrent_conflict' });
    assert.deepEqual(ledger.cancelStalledRetirement({ attemptId: claim.attemptId,
      hash }), { state: 'retirement_cancelled' });
    assert.equal(ledger.getStalledRetirementIntent(claim.attemptId), null);
    assert.deepEqual(historicalIntent(dbPath, { attemptId: claim.attemptId,
      hash, nowMs: 207 }), { state: 'retirement_requested' });
    assert.deepEqual(ledger.retireStalled({ attemptId: claim.attemptId,
      hash, nowMs: 207 }),
    { state: 'held', reason: 'delete_intent_missing' });
    assert.deepEqual(historicalIntent(dbPath, { attemptId: claim.attemptId,
      hash, nowMs: 207 }, true), { state: 'delete_unknown', sendNow: true });
    assert.deepEqual(ledger.cancelStalledRetirement({ attemptId: claim.attemptId,
      hash }), { state: 'held', reason: 'delete_already_possible' });
    assert.deepEqual(historicalIntent(dbPath, { attemptId: claim.attemptId,
      hash, nowMs: 208 }, true), { state: 'delete_unknown', sendNow: false });
    assert.deepEqual(ledger.retireStalled({ attemptId: claim.attemptId,
      hash: 'c'.repeat(40), nowMs: 207 }),
    { state: 'held', reason: 'torrent_conflict' });
    assert.deepEqual(ledger.retireStalled({ attemptId: claim.attemptId,
      hash, nowMs: 207 }), { state: 'retired_stalled' });
    ledger.close();
    ledger = openAcquisitionLedger(dbPath);
      assert.equal(ledger.getAttempt(claim.attemptId).status, 'retired_stalled');
      assert.deepEqual(ledger.retireStalled({ attemptId: claim.attemptId,
        hash, nowMs: 208 }), { state: 'retired_stalled' });
      assert.deepEqual(ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001], evidencePolicy: 'first_time_permissive', nowMs: 209 }),
      { state: 'held', reason: 'candidate_retired' });
      assert.equal(ledger.reserve({ requestId: firstId,
        candidate: { indexerId: 7, guid: 'replacement-after-retirement' },
        episodeIds: [1001], evidencePolicy: 'first_time_permissive',
        nowMs: 210 }).state, 'reserved');
    } finally { ledger.close(); }
  }));

test('dispatch intent persists before network action and never auto-retries after restart', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    const reserved = ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 });
    const hash = 'a'.repeat(40);
    assert.deepEqual(ledger.beginDispatch({ attemptId: reserved.attemptId, nowMs: 200 }),
      { state: 'held', reason: 'torrent_not_prepared' });
    assert.deepEqual(ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
      candidate, hash, nowMs: 200 }), { state: 'prepared', expectedHash: hash });
    assert.deepEqual(ledger.recordTorrent({ attemptId: reserved.attemptId,
      hash, nowMs: 200 }), { state: 'held', reason: 'dispatch_not_recorded' });
    assert.deepEqual(ledger.beginDispatch({ attemptId: reserved.attemptId, nowMs: 201 }),
      { state: 'dispatch_unknown', sendNow: true });
    ledger.close();
    const restarted = openAcquisitionLedger(dbPath);
    try {
      assert.deepEqual(restarted.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 202 }),
        { state: 'existing', attemptId: reserved.attemptId, status: 'dispatch_unknown' });
      assert.deepEqual(restarted.beginDispatch({ attemptId: reserved.attemptId, nowMs: 202 }),
        { state: 'dispatch_unknown', sendNow: false });
      assert.deepEqual(restarted.recordTorrent({ attemptId: reserved.attemptId, hash, nowMs: 203 }),
        { state: 'torrent_observed' });
      assert.deepEqual(restarted.recordTorrent({ attemptId: reserved.attemptId, hash, nowMs: 204 }),
        { state: 'torrent_observed' });
      assert.deepEqual(restarted.recordTorrent({ attemptId: reserved.attemptId,
        hash: 'b'.repeat(40), nowMs: 205 }), { state: 'held', reason: 'torrent_conflict' });
    } finally { restarted.close(); }
  }));

test('prepared hash is bound durably to the exact reserved candidate', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    try {
      const reserved = ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 });
      const hash = 'a'.repeat(40);
      assert.deepEqual(ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
        candidate: { ...candidate, guid: 'other' }, hash, nowMs: 201 }),
      { state: 'held', reason: 'candidate_mismatch' });
      assert.deepEqual(ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
        candidate, hash, nowMs: 201 }), { state: 'prepared', expectedHash: hash });
      assert.deepEqual(ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
        candidate, hash: 'b'.repeat(40), nowMs: 202 }),
      { state: 'held', reason: 'torrent_conflict' });
      assert.deepEqual(ledger.recordTorrent({ attemptId: reserved.attemptId,
        hash: 'b'.repeat(40), nowMs: 202 }),
      { state: 'held', reason: 'torrent_conflict' });
      assert.equal(ledger.getAttempt(reserved.attemptId).expectedHash, hash);
    } finally { ledger.close(); }
  }));

test('the video-to-episode plan survives restart and cannot be reinterpreted', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    let ledger = openAcquisitionLedger(dbPath);
    try {
      const reserved = ledger.reserve({ requestId: firstId, candidate,
        episodeIds: [1001, 1002], nowMs: 200 });
      const hash = 'a'.repeat(40);
      const plannedFiles = [
        { name: 'Show/01.mkv', size: 1000, episodeIds: [1001] },
        { name: 'Show/02.mkv', size: 1100, episodeIds: [1002] },
      ];
      assert.equal(ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
        candidate, hash, nowMs: 201 }).state, 'prepared');
      assert.deepEqual(ledger.recordFilePlan({ attemptId: reserved.attemptId,
        hash, plannedFiles, nowMs: 202 }), { state: 'planned' });
      ledger.close();
      ledger = null;
      const restarted = openAcquisitionLedger(dbPath);
      try {
        assert.deepEqual(restarted.getFilePlan(reserved.attemptId), plannedFiles);
        assert.deepEqual(restarted.recordFilePlan({ attemptId: reserved.attemptId,
          hash, plannedFiles: [{ ...plannedFiles[0], episodeIds: [1002] },
            { ...plannedFiles[1], episodeIds: [1001] }], nowMs: 203 }),
        { state: 'held', reason: 'file_plan_conflict' });
        assert.deepEqual(restarted.recordFilePlan({ attemptId: reserved.attemptId,
          hash, plannedFiles, nowMs: 203 }), { state: 'planned' });
      } finally { restarted.close(); }
    } finally { ledger?.close(); }
  }));

test('registered byte identity survives restart and cannot be downgraded to a filename plan', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    let attemptId;
    const hash = 'a'.repeat(40);
    const file = { name: 'Franchise - 25 (OVA).mkv', size: 1000, episodeIds: [1001] };
    const registered = { ...file, registeredEd2k: 'B'.repeat(32) };
    try {
      ({ attemptId } = ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001], nowMs: 200 }));
      assert.equal(ledger.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 }).state, 'prepared');
      assert.equal(ledger.recordFilePlan({ attemptId, hash, plannedFiles: [registered], nowMs: 202 }).state, 'planned');
    } finally { ledger.close(); }
    const reopened = openAcquisitionLedger(dbPath);
    try {
      assert.deepEqual(reopened.getFilePlan(attemptId), [registered]);
      assert.deepEqual(reopened.recordFilePlan({ attemptId, hash, plannedFiles: [file], nowMs: 203 }),
        { state: 'held', reason: 'file_plan_conflict' });
    } finally { reopened.close(); }
  }));

test('two disjoint requests cannot claim the same torrent hash', async () =>
  withLedger(async ({ dbPath, firstId, thirdId }) => {
    const one = openAcquisitionLedger(dbPath);
    const two = openAcquisitionLedger(dbPath);
    try {
      const first = one.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 });
      const other = { indexerId: 8, guid: 'different-indexer-same-torrent' };
      const third = two.reserve({ requestId: thirdId, candidate: other, episodeIds: [1004], nowMs: 201 });
      assert.equal(third.state, 'reserved');
      assert.equal(one.bindPreparedTorrent({ attemptId: first.attemptId,
        candidate, hash: 'a'.repeat(40), nowMs: 202 }).state, 'prepared');
      assert.deepEqual(two.bindPreparedTorrent({ attemptId: third.attemptId,
        candidate: other, hash: 'a'.repeat(40), nowMs: 203 }),
      { state: 'held', reason: 'torrent_claimed' });
    } finally { one.close(); two.close(); }
  }));

test('two connections cannot reserve competing candidates for one target', async () =>
  withLedger(async ({ dbPath, firstId, secondId }) => {
    const one = openAcquisitionLedger(dbPath);
    const two = openAcquisitionLedger(dbPath);
    try {
      assert.equal(one.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 }).state, 'reserved');
      assert.deepEqual(two.reserve({ requestId: secondId, episodeIds: [1002, 1003],
        candidate: { indexerId: 8, guid: 'competing' }, nowMs: 201 }),
      { state: 'held', reason: 'target_busy' });
    } finally { one.close(); two.close(); }
  }));

test('raw indexer GUID is not stored in the private SQLite database', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 });
    ledger.close();
    assert.equal((await readFile(dbPath)).includes(Buffer.from(candidate.guid)), false);
  }));

test('an old uncertain attempt remains unsendable after the hash-column migration', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const old = new DatabaseSync(dbPath);
    old.exec(`CREATE TABLE acquisition_attempts (
      id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, anidb_id INTEGER NOT NULL,
      indexer_id INTEGER NOT NULL, candidate_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('reserved','dispatch_unknown','torrent_observed')),
      torrent_hash TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
      UNIQUE(indexer_id,candidate_digest)) STRICT`);
    const digest = (await import('node:crypto')).createHash('sha256').update(candidate.guid).digest('hex');
    old.prepare(`INSERT INTO acquisition_attempts
      (request_id,anidb_id,indexer_id,candidate_digest,status,created_ms,updated_ms)
      VALUES (?,?,?,?,'dispatch_unknown',200,201)`).run(firstId, 42, candidate.indexerId, digest);
    old.close();
    const ledger = openAcquisitionLedger(dbPath);
    try {
      assert.deepEqual(ledger.beginDispatch({ attemptId: 1, nowMs: 202 }),
        { state: 'dispatch_unknown', sendNow: false });
      assert.deepEqual(ledger.recordTorrent({ attemptId: 1, hash: 'a'.repeat(40), nowMs: 202 }),
        { state: 'held', reason: 'torrent_conflict' });
    } finally { ledger.close(); }
  }));

test('only an observed stopped torrent can receive one durable start intent', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    const attempt = ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001, 1002], nowMs: 200 });
    const hash = 'a'.repeat(40);
    const manifestDigest = 'b'.repeat(64);
    try {
      assert.deepEqual(ledger.beginStart({ attemptId: attempt.attemptId, hash,
        manifestDigest, nowMs: 201 }), { state: 'held', reason: 'torrent_not_observed' });
      ledger.bindPreparedTorrent({ attemptId: attempt.attemptId, candidate, hash, nowMs: 201 });
      ledger.beginDispatch({ attemptId: attempt.attemptId, nowMs: 202 });
      ledger.recordTorrent({ attemptId: attempt.attemptId, hash, nowMs: 203 });
      assert.deepEqual(ledger.beginStart({ attemptId: attempt.attemptId, hash,
        manifestDigest, nowMs: 204 }), { state: 'start_unknown', sendNow: true });
      assert.deepEqual(ledger.getStart(attempt.attemptId), {
        status: 'start_unknown', torrentHash: hash, manifestDigest,
      });
      assert.deepEqual(ledger.beginStart({ attemptId: attempt.attemptId, hash,
        manifestDigest, nowMs: 205 }), { state: 'start_unknown', sendNow: false });
      const restarted = openAcquisitionLedger(dbPath);
      try {
        assert.deepEqual(restarted.getStart(attempt.attemptId), {
          status: 'start_unknown', torrentHash: hash, manifestDigest,
        });
        assert.deepEqual(restarted.beginStart({ attemptId: attempt.attemptId, hash,
          manifestDigest, nowMs: 205 }), { state: 'start_unknown', sendNow: false });
      } finally { restarted.close(); }
      assert.deepEqual(ledger.beginStart({ attemptId: attempt.attemptId, hash,
        manifestDigest: 'c'.repeat(64), nowMs: 206 }),
      { state: 'held', reason: 'start_manifest_conflict' });
      assert.deepEqual(ledger.beginStart({ attemptId: attempt.attemptId,
        hash: 'd'.repeat(40), manifestDigest, nowMs: 207 }),
      { state: 'held', reason: 'torrent_conflict' });
    } finally { ledger.close(); }
  }));

test('an independently claimed pack bonus prevents another main request without entering the season targets',()=>withLedger(async({dbPath,firstId,thirdId})=>{
 const ledger=openAcquisitionLedger(dbPath);try{
  const reserved=ledger.reserve({requestId:firstId,candidate,episodeIds:[1001],nowMs:200});const attemptId=reserved.attemptId,hash='a'.repeat(40);
  ledger.bindPreparedTorrent({attemptId,candidate,hash,nowMs:201});ledger.recordFilePlan({attemptId,hash,plannedFiles:[{name:'01.mkv',size:3,episodeIds:[1001]}],nowMs:202});
  const bonus={name:'Extras/OVA.mkv',size:3,anidbId:42,episodeIds:[1004],kind:'special',evidence:'shoko_filename_prediction'};
  assert.equal(ledger.recordBonusPlan({attemptId,hash,files:[bonus],nowMs:203}).state,'planned');assert.deepEqual(ledger.getAttempt(attemptId).episodeIds,[1001]);
  assert.equal(ledger.reserve({requestId:thirdId,candidate:{indexerId:7,guid:'other'},episodeIds:[1004],nowMs:204}).reason,'target_busy');
 }finally{ledger.close()}
}));


for(const mode of ['subset-same-bytes','other-owner','uncertain','rollback'])test('atomic Auto unsent replacement controls: '+mode,async()=>withLedger(async({dbPath,firstId,secondId})=>{
  const ledger=openAcquisitionLedger(dbPath),db=new DatabaseSync(dbPath);
  try{
    const hash='a'.repeat(40),oldFiles=[{name:'02.mkv',size:10,episodeIds:[1002]}];
    const old=ledger.reserve({requestId:firstId,candidate,episodeIds:[1002],nowMs:200});
    ledger.bindPreparedTorrent({attemptId:old.attemptId,candidate,hash,nowMs:201});ledger.recordFilePlan({attemptId:old.attemptId,hash,plannedFiles:oldFiles,nowMs:202});
    if(mode==='uncertain')ledger.beginDispatch({attemptId:old.attemptId,nowMs:203});
    const input={requestId:mode==='other-owner'?secondId:firstId,candidate:{indexerId:7,guid:'fresh-verified'},episodeIds:mode==='other-owner'?[1002]:[1001,1002],preparedHash:hash,
      plannedFiles:mode==='other-owner'?oldFiles:[{name:'01.mkv',size:10,episodeIds:[1001]},...oldFiles],nowMs:204};
    input.unsentReplacements=ledger.inspectCandidateTargets(input).unsentReplacements??[];
    if(mode==='rollback')db.exec("CREATE TRIGGER fail_replacement BEFORE INSERT ON acquisition_target_claims WHEN NEW.attempt_id<>"+old.attemptId+" BEGIN SELECT RAISE(ABORT,'controlled replacement failure'); END");
    if(mode==='rollback')assert.throws(()=>ledger.reserve(input),/controlled replacement failure/);
    else{
      const result=ledger.reserve(input);assert.equal(result.state,mode==='subset-same-bytes'?'reserved':'held',JSON.stringify(result));
      if(result.state==='reserved')assert.equal(ledger.bindPreparedTorrent({attemptId:result.attemptId,candidate:input.candidate,hash,nowMs:205}).state,'prepared');
    }
    const success=mode==='subset-same-bytes';
    assert.equal(db.prepare('SELECT active FROM acquisition_target_claims WHERE attempt_id=?').get(old.attemptId).active,success?0:1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM acquisition_unsent_replacements').get().n,success?1:0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM acquisition_attempts').get().n,success?2:1);
  }finally{db.close();ledger.close();}
}));


for(const phase of ['bind','plan','dispatch'])test('Auto replacement rejects a same-clock change after its snapshot: '+phase,async()=>withLedger(async({dbPath,firstId})=>{
  const ledger=openAcquisitionLedger(dbPath),db=new DatabaseSync(dbPath);try{
    const hash='a'.repeat(40),old=ledger.reserve({requestId:firstId,candidate,episodeIds:[1001],nowMs:200});
    const plan=[{name:'01.mkv',size:10,episodeIds:[1001]}];
    if(phase!=='bind')ledger.bindPreparedTorrent({attemptId:old.attemptId,candidate,hash,nowMs:200});
    if(phase==='dispatch')ledger.recordFilePlan({attemptId:old.attemptId,hash,plannedFiles:plan,nowMs:200});
    const input={requestId:firstId,candidate:{indexerId:7,guid:'replacement'},episodeIds:[1001],preparedHash:hash,plannedFiles:plan,nowMs:200};
    input.unsentReplacements=ledger.inspectCandidateTargets(input).unsentReplacements;
    assert.equal(input.unsentReplacements.length,1);
    if(phase==='bind')ledger.bindPreparedTorrent({attemptId:old.attemptId,candidate,hash,nowMs:200});
    if(phase==='plan')ledger.recordFilePlan({attemptId:old.attemptId,hash,plannedFiles:plan,nowMs:200});
    if(phase==='dispatch')ledger.beginDispatch({attemptId:old.attemptId,nowMs:200});
    assert.equal(ledger.reserve(input).reason,'target_busy');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM acquisition_attempts').get().n,1);
    assert.equal(db.prepare('SELECT active FROM acquisition_target_claims WHERE attempt_id=?').get(old.attemptId).active,1);
  }finally{db.close();ledger.close();}
}));

test('a retained reservation cannot begin dispatch for a cancelled request', async () =>
  withLedger(async ({ dbPath, firstId }) => {
    const ledger = openAcquisitionLedger(dbPath);
    const hash = 'd'.repeat(40);
    try {
      const { attemptId } = ledger.reserve({ requestId: firstId, candidate, episodeIds: [1001], nowMs: 200 });
      ledger.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
      // Simulate an old inconsistent row rather than bypass the current cancel guard.
      const db = new DatabaseSync(dbPath);
      try { db.prepare('UPDATE requests SET cancelled_ms=? WHERE id=?').run(202, firstId); }
      finally { db.close(); }
      assert.deepEqual(ledger.beginDispatch({ attemptId, nowMs: 203 }),
        { state: 'held', reason: 'request_missing' });
      assert.equal(ledger.getAttempt(attemptId).status, 'reserved');
    } finally { ledger.close(); }
  }));

test('a second verified candidate cannot leave a stranded claim on an occupied torrent hash', async () =>
  withLedger(async ({ dbPath, firstId, secondId }) => {
    const one = openAcquisitionLedger(dbPath);
    const two = openAcquisitionLedger(dbPath);
    const hash = 'a'.repeat(40);
    const request = (requestId, episodeId, guid, preparedHash) => ({
      requestId, candidate: { indexerId: 7, guid }, episodeIds: [episodeId], preparedHash, claimPreparedTorrent: true,
      plannedFiles: [{ name: episodeId + '.mkv', size: 1000, episodeIds: [episodeId] }],
      evidencePolicy: 'first_time_permissive', nowMs: 200,
    });
    try {
      assert.equal(one.reserve(request(firstId, 1001, 'first-same-hash', hash)).state, 'reserved');
      assert.deepEqual(two.reserve(request(secondId, 1003, 'second-same-hash', hash)),
        { state: 'held', reason: 'candidate_hash_in_use' });
      assert.deepEqual(two.inspectRequestAttempts(secondId), { state: 'no_attempt' });
      assert.equal(two.reserve(request(secondId, 1003, 'second-alternative', 'b'.repeat(40))).state, 'reserved');
    } finally { one.close(); two.close(); }
  }));

test('Auto learns only from completed, available releases, using saved policy for unlabelled audio',async()=>
 withLedger(async({dbPath,firstId})=>{
  const ledger=openAcquisitionLedger(dbPath),db=new DatabaseSync(dbPath);
  try{
   for(const [i,group] of ['SubsPlease','Other'].entries()){
    const release={...candidate,guid:'new'+i,title:'['+group+'] Example - 0'+(i+1)+' (1080p) [3F8843CF].mkv'};
    const hash=String(i+1).repeat(40);
    const {attemptId}=ledger.reserve({requestId:firstId,candidate:release,episodeIds:[1001+i],nowMs:200});
    ledger.bindPreparedTorrent({attemptId,candidate:release,hash,nowMs:201});
    if(!i)assert.equal(ledger.suggestedSubscription(firstId,()=>true),null);
    db.prepare("INSERT INTO native_deliveries VALUES(?,?,'/Shoko','')").run(attemptId,hash);
    db.prepare('INSERT INTO native_completions VALUES(?,202)').run(attemptId);
    assert.equal(ledger.suggestedSubscription(firstId,()=>false),null);
    assert.deepEqual(ledger.suggestedSubscription(firstId,()=>true),i?null:{group:'SubsPlease',audio:'japanese',resolution:1080});
   }
  }finally{db.close();ledger.close();}
 }));
import {matchesSubscription} from '../src/acquisition/preferred-release.mjs';
import {releaseFacts} from '../src/web/public/release-choice-fields.mjs';
for (const mode of ['atomic','resume','case','mixed','blocked','strict','wrong','unknown','redacted']){
 test('production prepared Auto release learning '+mode,async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'negev-auto-label-'));
  const dbPath=path.join(dir,'state.sqlite'),requests=openRequestLedger(dbPath);
  let ledger=openAcquisitionLedger(dbPath);
  try {
   const {requestId}=requests.submit({requesterId:1,requestKey:'auto-prepare',nowMs:100,
    intent:{state:'ready',anidbId:42,kind:'series',monitorFuture:true,episodeIds:[1001,1002]}});
   if(['strict','wrong'].includes(mode))assert.equal(requests.updateReleasePreference(requestId,0,
     {group:'TeamA',strict:true,audio:'japanese',resolution:1080,knownEpisodeIds:[1001,1002],createdMs:105},105).state,'updated');
   for(let n=1;n<=2;n++){
    const time=n*1000,hash=String(n).repeat(40),episodeIds=[1000+n];
    const suffix=mode==='case'&&n===2?'-teama':mode==='blocked'?'-ShinCaps':mode==='unknown'?'':(mode==='wrong'||(n===2&&mode==='mixed'))?'-TeamB':'-TeamA';
    const title='Example Anime S01E0'+n+' 1080p WEB-DL [MultiSub][EN][JA]'+suffix+'.mkv'+(mode==='redacted'?' https://example.invalid/token':'');
    const input={requestId,candidate:{indexerId:5,guid:'episode-'+n,title},episodeIds,
      evidencePolicy:'first_time_permissive',nowMs:time};
    const plannedFiles=[{name:'episode'+n+'.mkv',episodeIds,size:123}];
    if(mode==='resume')assert.equal(ledger.reserve(input).state,'reserved');
    const claim=ledger.reserve({...input,claimPreparedTorrent:true,preparedHash:hash,plannedFiles,nowMs:time+1});
    if(mode==='wrong'&&claim.state==='held'){assert.equal(claim.reason,'release_choice_changed');return}
    assert.ok(claim.attemptId,JSON.stringify(claim));
    const {attemptId}=claim;
    ledger.bindPreparedTorrent({attemptId,candidate:input.candidate,hash,nowMs:time+2});
    ledger.recordFilePlan({attemptId,hash,plannedFiles,nowMs:time+3});
    const delivery={hash,savePath:'/Shoko',downloadPath:''};
    const sent=ledger.beginDispatch({attemptId,delivery,nowMs:time+4});
    if(mode==='wrong'){assert.equal(sent.reason,'release_choice_changed');return}
    assert.equal(sent.sendNow,true,JSON.stringify(sent));
    ledger.recordTorrent({attemptId,hash,nowMs:time+5});
    ledger.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:time+6});
    assert.equal(ledger.recordNativeCompletion(attemptId,delivery,time+7).state,'download_complete');
   }
   ledger.close();ledger=openAcquisitionLedger(dbPath);
   assert.equal(ledger.suggestedSubscription(requestId,()=>false),null);
   const profile=ledger.suggestedSubscription(requestId,()=>true);
   assert.deepEqual(profile,['mixed','blocked','unknown','redacted'].includes(mode)?null:{group:'TeamA',audio:'japanese',resolution:1080});
   if(mode==='redacted'){
    const db=new DatabaseSync(dbPath);try{assert.equal(db.prepare('SELECT count(*) n FROM acquisition_release_labels').get().n,0)}finally{db.close()}
   }
  }finally{ledger.close();requests.close();await rm(dir,{recursive:true,force:true})}
 });
}

test('technical fields cannot supply a subscription group',()=>{
 for(const tag of ['MultiSub','EAC3','AMZN WEB-DL','E-AC-3','EAC3 2.0','Multi-Subs','CR','3F8843CF','ADN WEBRip','JPN AAC2.0','MultiSub][EN][JA','10-bit','JP','Multiple Subtitles','Subbed','Dolby Atmos','VOSTFR','EN-US','JA']){
  const title='Example Anime S01E03 1080p WEB-DL ['+tag+']';
  assert.equal(releaseFacts(title).group,null,tag);
  assert.equal(releaseFacts(title+'-TeamA.mkv').group,'TeamA',tag);
  assert.equal(releaseFacts('[SubsPlease] '+title).group,'SubsPlease');
  assert.equal(matchesSubscription({title:title+'-TeamC.mkv'},{strict:true,group:tag,resolution:1080}),false);
 }
});
