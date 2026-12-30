import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { deleteAccount } from '../src/auth/delete-account.mjs';
import { openPureMoveLedger } from './helpers/historical-pure-move-ledger.mjs';
import { openShokoRescanLedger } from './helpers/historical-shoko-rescan-ledger.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { reserveMissingTargets } from '../src/acquisition/reserve-missing-targets.mjs';
import { collectUnimportedTargets } from '../src/acquisition/collect-unimported-targets.mjs';

const candidate = { indexerId: 7, guid: 'candidate-for-two-episodes' };
const file = { fileId: 91, anidbId: 42, episodeIds: [1001],
  coverage: [{ episodeId: 1001, start: 0, end: 100 }], storageKey: 'same-video' };
const part = { storageKey: 'same-video', libraryId: 102, readable: true };

async function withLedgers(run, kind = 'series', withMember = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-missing-'));
  const dbPath = path.join(dir, 'state.sqlite');
  let requests, acquisitions;
  async function runFixture({admin, member, removeMember} = {}) {
    requests = openRequestLedger(dbPath);
    const saved = requests.submit({ requesterId: admin?.id ?? 1, requestKey: 'missing-gate', nowMs: 10,
      intent: { state: 'ready', anidbId: 42, kind, monitorFuture: false, episodeIds: [1001, 1002] } });
    acquisitions = openAcquisitionLedger(dbPath);
    await run({ request: requests.getRequest(saved.requestId), acquisitions, requests, dbPath,
      account: member, removeMember });
  }
  try {
    if (withMember) await withReplacementMember(dbPath, runFixture);
    else await runFixture();
  } finally {
    acquisitions?.close();
    requests?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function evidence(overrides = {}) {
  const episodeIds = overrides.episodeIds ?? [1001, 1002];
  return { anidbId: 42, episodeIds, observedAtMs: 100,
    importFence: { state: 'settled', anidbId: 42, episodeIds,
      beforeObservedAtMs: 99, afterObservedAtMs: 100 },
    shoko: { state: 'ok', complete: true, files: [] },
    plex: { state: 'ok', complete: true, sourceVerified: true,
      libraryIds: [102], parts: [] }, ...overrides };
}

test('reserves only when all selected episodes are absent in one fresh complete observation', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate, episodeIds: [1001, 1002],
      readEvidence: async () => evidence(), publicLibraryIds: [102],
      ledger: acquisitions, now: () => 101 });
    assert.equal(result.state, 'reserved');
    assert.deepEqual(acquisitions.getAttempt(result.attemptId).episodeIds, [1001, 1002]);
  }));

test('target-scoped recheck authorizes missing targets despite unrelated import activity', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001, 1002],
      readEvidence: async () => evidence({ importFence: {
        state: 'target_rechecked', anidbId: 42,
        episodeIds: [1001, 1002],
        beforeObservedAtMs: 99, afterObservedAtMs: 100,
      } }), publicLibraryIds: [102], ledger: acquisitions,
      now: () => 101 });
    assert.equal(result.state, 'reserved');
  }));

test('an exact already observed torrent is busy without a second absence observation', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const input = { requestId: request.id, candidate,
      episodeIds: [1001, 1002] };
    const reserved = acquisitions.reserve({ ...input, nowMs: 200 });
    const hash = 'a'.repeat(40);
    acquisitions.bindPreparedTorrent({ attemptId: reserved.attemptId,
      candidate, hash, nowMs: 201 });
    acquisitions.beginDispatch({ attemptId: reserved.attemptId, nowMs: 202 });
    acquisitions.recordTorrent({ attemptId: reserved.attemptId,
      hash, nowMs: 203 });
    let reads = 0;
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001, 1002], readEvidence: async () => {
        reads++;
        throw new Error('Import observer unavailable');
      }, publicLibraryIds: [102], ledger: acquisitions, now: () => 204 });
    assert.deepEqual(result, { state: 'existing',
      attemptId: reserved.attemptId, status: 'torrent_observed' });
    assert.equal(reads, 0);
  }));

test('an empty Shoko and Plex snapshot without a settled import fence cannot reserve', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001], readEvidence: async () => evidence({ episodeIds: [1001],
        importFence: null }),
      publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held', reason: 'import_activity_unverified' });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('a regular target with no complete public source proof cannot reserve', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001], readEvidence: async () => evidence({
        episodeIds: [1001], plex: { state: 'ok', complete: true,
          libraryIds: [102], parts: [] } }),
      publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held',
      reason: 'target_not_proven_missing', episodeId: 1001 });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('an observed quiet window authorizes only the explicit one-attempt first-time policy', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const snapshot = evidence({ episodeIds: [1001], observedAtMs: 120_100,
      shoko: { state: 'unimported_targets', anidbId: 42, episodeIds: [1001] },
      plex: { state: 'healthy_unconfirmed', libraryIds: [102], parts: [],
        complete: false, probeCoverage: 'health_only', sourceVerified: true },
      importFence: { state: 'quiet_window_observed', anidbId: 42,
        episodeIds: [1001], beforeObservedAtMs: 100,
        afterObservedAtMs: 120_100 } });
    const input = { request, candidate, episodeIds: [1001],
      readEvidence: async () => snapshot, publicLibraryIds: [102],
      ledger: acquisitions, now: () => 120_101 };
    assert.deepEqual(await reserveMissingTargets(input),
      { state: 'held', reason: 'target_not_proven_missing', episodeId: 1001 });
    const allowed = await reserveMissingTargets({ ...input,
      firstTimePolicy: 'single_uncertain_attempt' });
    assert.equal(allowed.state, 'reserved');
    assert.equal(acquisitions.getAttempt(allowed.attemptId).evidencePolicy,
      'first_time_permissive');
  }));

test('queue idleness, wrong-target and out-of-order import fences do not prove absence', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    for (const importFence of [
      { state: 'queue_idle_unverified', anidbId: 42,
        episodeIds: [1001], beforeObservedAtMs: 99, afterObservedAtMs: 100 },
      { state: 'settled', anidbId: 99,
        episodeIds: [1001], beforeObservedAtMs: 99, afterObservedAtMs: 100 },
      { state: 'settled', anidbId: 42,
        episodeIds: [1001], beforeObservedAtMs: 101, afterObservedAtMs: 102 },
    ]) {
      const result = await reserveMissingTargets({ request, candidate,
        episodeIds: [1001], readEvidence: async () => evidence({
          episodeIds: [1001], importFence }),
        publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
      assert.deepEqual(result, { state: 'held', reason: 'import_activity_unverified' });
    }
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('an already playable episode blocks the entire candidate before any claim', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const blocked = await reserveMissingTargets({ request, candidate, episodeIds: [1001, 1002],
      readEvidence: async () => evidence({ shoko: { state: 'ok', complete: true, files: [file] },
        plex: { state: 'ok', complete: true, parts: [part] } }),
      publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(blocked, { state: 'held', reason: 'target_already_available', episodeId: 1001 });
    const next = acquisitions.reserve({ requestId: request.id, candidate,
      episodeIds: [1001], nowMs: 102 });
    assert.equal(next.state, 'reserved');
  }));

test('a generic Shoko 404 never proves its requested episode absent', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001], readEvidence: async () => evidence({
        episodeIds: [1001], shoko: { state: 'not_imported' },
      }), publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held',
      reason: 'target_not_proven_missing', episodeId: 1001 });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('exact catalogue-verified first-time targets can reserve only with complete Plex and settled import evidence', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001, 1002], readEvidence: async () => evidence({
        shoko: await collectUnimportedTargets({ anidbId: 42,
          episodeIds: [1001, 1002], readEpisode: async (target) =>
            ({ state: 'not_imported', ...target }) }),
        plex: { state: 'ok', complete: true, sourceVerified: true,
          libraryIds: [102], parts: [] },
      }), publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.equal(result.state, 'reserved');
    assert.deepEqual(acquisitions.getAttempt(result.attemptId).episodeIds,
      [1001, 1002]);
  }));

test('first-time evidence for a different episode or an unverified public section remains held', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    for (const override of [
      { shoko: { state: 'unimported_targets', anidbId: 42,
        episodeIds: [1001] } },
      { shoko: { state: 'unimported_targets', anidbId: 99,
        episodeIds: [1001, 1002] } },
      { shoko: { state: 'unimported_targets', anidbId: 42,
        episodeIds: [1001, 1002] }, plex: { state: 'unavailable' } },
      { shoko: { state: 'unimported_targets', anidbId: 42,
        episodeIds: [1001, 1002] }, plex: { state: 'ok', complete: true,
        libraryIds: [103], parts: [] } },
      { shoko: { state: 'unimported_targets', anidbId: 42,
        episodeIds: [1001, 1002] }, plex: { state: 'ok', complete: true,
        libraryIds: [102], parts: [part] } },
    ]) {
      const result = await reserveMissingTargets({ request, candidate,
        episodeIds: [1001, 1002], readEvidence: async () => evidence(override),
        publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
      assert.equal(result.state, 'held');
    }
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('an AniDB movie target uses the same first-time gate', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    let observedKind;
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001], readEvidence: async (scope) => {
        observedKind = scope.kind;
        return evidence({
          episodeIds: [1001], shoko: { state: 'unimported_targets',
            anidbId: 42, episodeIds: [1001] },
          plex: { state: 'ok', complete: true, sourceVerified: true,
            libraryIds: [102, 123], parts: [] },
        });
      }, publicLibraryIds: [102, 123], ledger: acquisitions,
      now: () => 101 });
    assert.equal(result.state, 'reserved');
    assert.equal(observedKind, 'movie');
  }, 'movie'));

test('a complete-looking first-time Plex snapshot without source verification cannot reserve', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001], readEvidence: async () => evidence({
        episodeIds: [1001], shoko: { state: 'unimported_targets',
          anidbId: 42, episodeIds: [1001] },
        plex: { state: 'ok', complete: true,
          libraryIds: [102], parts: [] },
      }), publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held',
      reason: 'target_not_proven_missing', episodeId: 1001 });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('explicit first-time uncertainty policy permits one bounded target attempt with healthy but non-exhaustive Plex', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const snapshot = evidence({ episodeIds: [1001],
      shoko: { state: 'unimported_targets', anidbId: 42,
        episodeIds: [1001] },
      plex: { state: 'healthy_unconfirmed', libraryIds: [102],
        parts: [], complete: false, probeCoverage: 'health_only',
        sourceVerified: true } });
    const input = { request, episodeIds: [1001],
      readEvidence: async () => snapshot, publicLibraryIds: [102],
      ledger: acquisitions, now: () => 101,
      firstTimePolicy: 'single_uncertain_attempt' };
    const first = await reserveMissingTargets({ ...input, candidate });
    assert.equal(first.state, 'reserved');
    assert.equal(acquisitions.getAttempt(first.attemptId).evidencePolicy,
      'first_time_permissive');
    assert.deepEqual(acquisitions.releaseReserved({ attemptId: first.attemptId,
      nowMs: 102 }), { state: 'released_pre_dispatch' });
    const second = await reserveMissingTargets({ ...input,
      candidate: { indexerId: 7, guid: 'second-uncertain-release' } });
    assert.equal(second.state, 'reserved');
    assert.deepEqual(await reserveMissingTargets({ ...input,
      candidate: { indexerId: 7, guid: 'third-uncertain-release' } }),
    { state: 'held', reason: 'uncertain_attempt_exhausted' });
  }));

test('first-time uncertainty never treats a Plex outage, visible part, or missing fence as acquisition permission', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const base = evidence({ episodeIds: [1001],
      shoko: { state: 'unimported_targets', anidbId: 42,
        episodeIds: [1001] },
      plex: { state: 'healthy_unconfirmed', libraryIds: [102],
        parts: [], complete: false, probeCoverage: 'health_only',
        sourceVerified: true } });
    for (const override of [
      { plex: { state: 'unavailable' } },
      { plex: { state: 'healthy_unconfirmed', libraryIds: [103],
        parts: [] } },
      { plex: { state: 'healthy_unconfirmed', libraryIds: [102],
        parts: [part] } },
      { plex: { state: 'healthy_unconfirmed', libraryIds: [102],
        parts: [], complete: false } },
      { importFence: null },
    ]) {
      const result = await reserveMissingTargets({ request, candidate,
        episodeIds: [1001], readEvidence: async () => ({ ...base,
          ...override }), publicLibraryIds: [102], ledger: acquisitions,
        firstTimePolicy: 'single_uncertain_attempt', now: () => 101 });
      assert.equal(result.state, 'held');
    }
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('incomplete, stale, or unrelated observations never authorize a grab', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    for (const snapshot of [
      evidence({ shoko: { state: 'unavailable' } }),
      evidence({ observedAtMs: 0 }),
      evidence({ episodeIds: [1001] }),
      evidence({ shoko: { state: 'ok', complete: true, files: [file] } }),
    ]) {
      const result = await reserveMissingTargets({ request, candidate, episodeIds: [1001, 1002],
        readEvidence: async () => snapshot, publicLibraryIds: [102],
        ledger: acquisitions, now: () => snapshot.observedAtMs === 0 ? 31_000 : 101 });
      assert.equal(result.state, 'held');
    }
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('a Plex part without a Shoko identity blocks acquisition as a possible pending import', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001, 1002], readEvidence: async () => evidence({
        plex: { state: 'ok', complete: true, parts: [part] },
      }), publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held', reason: 'unattributed_plex_part' });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('an unrelated Shoko file cannot hide an unattributed public Plex part', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001, 1002], readEvidence: async () => evidence({
        shoko: { state: 'ok', complete: true, files: [{ ...file,
          anidbId: 99, episodeIds: [9001],
          coverage: [{ episodeId: 9001, start: 0, end: 100 }] }] },
        plex: { state: 'ok', complete: true, parts: [{ ...part,
          storageKey: 'unidentified-video' }] },
      }), publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held', reason: 'unattributed_plex_part' });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('a public part backed by a wrong-show Shoko identity cannot authorize a duplicate', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    const result = await reserveMissingTargets({ request, candidate,
      episodeIds: [1001], readEvidence: async () => evidence({ episodeIds: [1001],
        shoko: { state: 'ok', complete: true, files: [{ ...file,
          anidbId: 99, episodeIds: [9001],
          coverage: [{ episodeId: 9001, start: 0, end: 100 }] }] },
        plex: { state: 'ok', complete: true, parts: [part] },
      }), publicLibraryIds: [102], ledger: acquisitions, now: () => 101 });
    assert.deepEqual(result, { state: 'held', reason: 'unattributed_plex_part' });
    assert.equal(acquisitions.getAttempt(1), null);
  }));

test('freshness clock is read after the observer finishes', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    let observed = false;
    const result = await reserveMissingTargets({ request, candidate, episodeIds: [1001],
      readEvidence: async () => { observed = true; return evidence({ episodeIds: [1001] }); },
      publicLibraryIds: [102], ledger: acquisitions,
      now: () => { assert.equal(observed, true); return 101; } });
    assert.equal(result.state, 'reserved');
  }));

test('reservation time follows the absence observation and the awaited final preflight', async () =>
  withLedgers(async ({ request, acquisitions }) => {
    let clock = 101;
    const result = await reserveMissingTargets({ request, candidate, episodeIds: [1001, 1002],
      readEvidence: async () => evidence(), publicLibraryIds: [102],
      ledger: acquisitions, now: () => clock,
      beforeReserve: async () => { clock = 103; return { state: 'ready' }; },
    });
    assert.equal(result.state, 'reserved');
    const check = { requestId: request.id, searchedEpisodeIds: [1001, 1002], nowMs: 105 };
    assert.equal(acquisitions.releaseUnlistedRequestReservations({
      ...check, searchStartedMs: 102, emptyQuerySinceMs: 102,
    }), 0);
    assert.equal(acquisitions.getAttempt(result.attemptId).status, 'reserved');
    assert.equal(acquisitions.releaseUnlistedRequestReservations({
      ...check, searchStartedMs: 104, emptyQuerySinceMs: 104,
    }), 1);
  }));
async function withReplacementMember(dbPath, run) {
  const accounts = openAccountLedger(dbPath, { now: () => 100 });
  try {
    const admin = await accounts.bootstrapAdmin({ username: 'ReviewAdmin', password: 'local-admin-fixture-pass' });
    const invite = accounts.createInvite({ adminUserId: admin.id, expiresMs: 100_000 });
    const member = await accounts.registerInvite({ code: invite.code, username: 'ReviewMember',
      password: 'local-member-fixture-pass' });
    await run({ admin, member, removeMember() {
      assert.equal(accounts.setDisabled({ adminUserId: admin.id, userId: member.id, disabled: true }).state, 'updated');
      assert.equal(deleteAccount(dbPath, { adminUserId: admin.id, userId: member.id }).state, 'deleted');
    } });
  } finally { accounts.close(); }
}

const authorizeReplacement = async () => ({ state: 'authorized', restricted: false });

for (const refused of [false, true])
test(`a settled published claim keeps its withdrawal when the replacement member is deleted (refused=${refused})`, async () =>
  withLedgers(async ({ request, acquisitions, requests, dbPath, account, removeMember }) => {
    const originalHash = 'a'.repeat(40);
    const otherHash = 'b'.repeat(40);
    const scope = [1001, 1002];
    const second = requests.submit({ requesterId: account.id, requestKey: 'redownload', nowMs: 12,
      intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds: [1001] } });
    const old = acquisitions.reserve({ requestId: request.id, candidate, episodeIds: scope, nowMs: 20, restricted: false });
    assert.equal(old.state, 'reserved', JSON.stringify(old));
    openPureMoveLedger(dbPath).close();
    openShokoRescanLedger(dbPath).close();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE acquisition_attempts SET status='torrent_observed',expected_hash=?,torrent_hash=? WHERE id=?")
      .run(originalHash, originalHash, old.attemptId);
    db.prepare("INSERT INTO acquisition_starts (attempt_id,torrent_hash,manifest_digest,status,created_ms,updated_ms) VALUES (?,?,?,'started_observed',21,22)")
      .run(old.attemptId, originalHash, 'c'.repeat(64));
    db.prepare("INSERT INTO pure_move_intents VALUES (?,?,?,?, 'published_observed', 23,24)")
      .run(old.attemptId, originalHash, 'd'.repeat(64), '{}');
    db.prepare("INSERT INTO shoko_rescan_attempts VALUES (?,'pending',25,25)").run(old.attemptId);
    const ledger = openAcquisitionLedger(dbPath);
    const alternate = { indexerId: 7, guid: 'different-file-descriptor' };
    const member = requests.getRequest(second.requestId);
    const episodeIds = [1001];
    const inspect = () => ledger.inspectCandidateTargets({ requestId: member.id, candidate: alternate, episodeIds });
    const attempt = readEvidence => reserveMissingTargets({ request: member, candidate: alternate,
      episodeIds, readEvidence, publicLibraryIds: [102], ledger, now: () => 101, authorizeRequest: authorizeReplacement,
      beforeReserve: async () => ({ state: 'ready', absentTorrentHash: otherHash,
        absentPredecessorHashes: [originalHash], observedAtMs: 101 }),
      preparedHash: otherHash, claimPreparedTorrent: true,
      plannedFiles: [{ name: 'Example - 01.mkv', size: 1024, episodeIds }] });
    try {
      assert.equal(inspect().state, 'skip_active');
      db.prepare("UPDATE shoko_rescan_attempts SET status='done' WHERE attempt_id=?").run(old.attemptId);
      assert.equal(inspect().state, 'eligible');
      const unknown = await attempt(async () => evidence({ episodeIds, plex: { state: 'unavailable' } }));
      assert.equal(unknown.reason, 'target_not_proven_missing');
      const exists = await attempt(async () => evidence({ episodeIds,
        shoko: { state: 'ok', complete: true, files: [file] },
        plex: { state: 'ok', complete: true, sourceVerified: true, libraryIds: [102], parts: [part] } }));
      assert.equal(exists.reason, 'target_already_available');
      const saved = await attempt(async () => evidence({ episodeIds }));
      assert.equal(saved.state, 'reserved');
      if (refused) {
        assert.equal(ledger.beginDispatch({ attemptId: saved.attemptId, nowMs: 102, restricted: false }).sendNow, true);
        assert.equal(ledger.rejectDispatch({ attemptId: saved.attemptId, candidate: alternate, hash: otherHash,
          nowMs: 103, httpStatus: 403 }).state, 'dispatch_rejected');
      }
      removeMember();
      const reopened = openAcquisitionLedger(dbPath);
      try {
        assert.equal(reopened.getAttempt(saved.attemptId), null);
        assert.equal(requests.getRequest(member.id), null);
        assert.deepEqual(db.prepare('SELECT episode_id,active FROM acquisition_target_claims WHERE attempt_id=? ORDER BY episode_id')
          .all(old.attemptId).map(row => [row.episode_id, row.active]), [[1001, 0], [1002, 1]]);
        const receipt = db.prepare('SELECT * FROM acquisition_published_claim_replacements WHERE previous_attempt_id=?').get(old.attemptId);
        assert.deepEqual({ ...receipt }, { previous_attempt_id: old.attemptId, episode_id: 1001,
          replacement_attempt_id: null, confirmed_missing_ms: 100 });
      } finally { reopened.close(); }
      assert.equal(ledger.getAttempt(old.attemptId).status, 'torrent_observed');
    } finally { ledger.close(); db.close(); }
  }, 'series', true));
for (const throughMirror of [false, true])
  test(`a completed hash can serve only a proven unselected subset after downloader absence (mirror=${throughMirror})`, async () =>
  withLedgers(async ({ request, acquisitions, requests, dbPath, account, removeMember }) => {
    const hash = 'a'.repeat(40);
    const first = { name: 'Pack/E01.mkv', size: 1024, episodeIds: [1001] };
    const second = { name: 'Pack/E02.mkv', size: 2048, episodeIds: [1002] };
    const original = acquisitions.reserve({ requestId: request.id, candidate, episodeIds: [1001], nowMs: 20, restricted: false });
    assert.equal(original.state, 'reserved', JSON.stringify(original));
    const old = original.attemptId;
    assert.equal(acquisitions.bindPreparedTorrent({ attemptId: old, candidate, hash, nowMs: 21 }).state, 'prepared');
    acquisitions.recordFilePlan({ attemptId: old, hash, plannedFiles: [first], nowMs: 22 });
    acquisitions.recordTorrentSelection({ attemptId: old, hash, files: [first, second], excludedFileNames: [second.name], nowMs: 23 });
    acquisitions.beginDispatch({ attemptId: old, nowMs: 24, restricted: false });
    acquisitions.recordTorrent({ attemptId: old, hash, nowMs: 25 });
    const next = requests.submit({ requesterId: account.id, requestKey: 'remaining-pack', nowMs: 26,
      intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false, episodeIds: [1002] } });
    const member = requests.getRequest(next.requestId);
    openPureMoveLedger(dbPath).close();
    openShokoRescanLedger(dbPath).close();
    const db = new DatabaseSync(dbPath);
    const successor = throughMirror ? { indexerId: 9, guid: 'mirror' } : candidate;
    const input = { request: member, candidate: successor, episodeIds: [1002], preparedHash: hash,
      plannedFiles: [second], claimPreparedTorrent: true, readEvidence: async () => evidence({ episodeIds: [1002] }),
      publicLibraryIds: [102], ledger: acquisitions, now: () => 101, authorizeRequest: authorizeReplacement };
    try {
      const absent = async () => ({ state: 'ready', absentTorrentHash: hash, observedAtMs: 100 });
      assert.equal((await reserveMissingTargets({ ...input, beforeReserve: absent })).state, 'held');
      db.prepare("INSERT INTO acquisition_starts (attempt_id,torrent_hash,manifest_digest,status,created_ms,updated_ms) VALUES (?,?,?,'started_observed',27,28)")
        .run(old, hash, 'c'.repeat(64));
      db.prepare("INSERT INTO pure_move_intents VALUES (?,?,?,?, 'published_observed', 29,30)")
        .run(old, hash, 'd'.repeat(64), '{}');
      db.prepare("INSERT INTO shoko_rescan_attempts VALUES (?,'done',31,31)").run(old);
      assert.equal((await reserveMissingTargets({ ...input, beforeReserve: async () => ({ state: 'ready' }) })).state, 'held');
      assert.equal((await reserveMissingTargets({ ...input, beforeReserve: absent,
        plannedFiles: [{ ...first, episodeIds: [1002] }] })).state, 'held');
      const reopened = openAcquisitionLedger(dbPath);
      try {
        const result = await reserveMissingTargets({ ...input, ledger: reopened, beforeReserve: absent });
        assert.equal(result.state, 'reserved', JSON.stringify(result));
        assert.equal(reopened.bindPreparedTorrent({ attemptId: result.attemptId, candidate: successor, hash, nowMs: 102 }).state, 'prepared');
        assert.equal((await reserveMissingTargets({ ...input, ledger: reopened,
          candidate: throughMirror ? candidate : { indexerId: 9, guid: 'mirror' }, beforeReserve: absent })).state, 'held');
        assert.deepEqual(reopened.getAttempt(old).episodeIds, [1001]);
        assert.deepEqual(reopened.getAttempt(result.attemptId).episodeIds, [1002]);
        assert.equal(reopened.beginDispatch({ attemptId: result.attemptId, nowMs: 103, restricted: false }).sendNow, true);
        assert.equal(reopened.rejectDispatch({ attemptId: result.attemptId, candidate: successor, hash,
          nowMs: 104, httpStatus: 403 }).state, 'dispatch_rejected');
        const afterRefusal = openAcquisitionLedger(dbPath);
        try {
          const retried = await reserveMissingTargets({ ...input, ledger: afterRefusal,
            beforeReserve: async () => ({ state: 'ready', absentTorrentHash: hash, observedAtMs: 106 }),
            now: () => 107 });
          assert.equal(retried.state, 'reserved', JSON.stringify(retried));
          assert.notEqual(retried.attemptId, result.attemptId);
          assert.equal(afterRefusal.bindPreparedTorrent({ attemptId: retried.attemptId,
            candidate: successor, hash, nowMs: 108 }).state, 'prepared');
          if (throughMirror) {
            assert.equal(afterRefusal.beginDispatch({ attemptId: retried.attemptId, nowMs: 109, restricted: false }).sendNow, true);
            assert.equal(afterRefusal.rejectDispatch({ attemptId: retried.attemptId, candidate: successor,
              hash, nowMs: 110, httpStatus: 403 }).state, 'dispatch_rejected');
          }
          removeMember();
          assert.equal(afterRefusal.getAttempt(result.attemptId), null);
          assert.equal(afterRefusal.getAttempt(retried.attemptId), null);
          assert.equal(requests.getRequest(member.id), null);
          assert.equal(db.prepare('SELECT COUNT(*) AS count FROM acquisition_completed_hash_reuses WHERE request_id=?')
            .get(member.id).count, 0);
          assert.deepEqual(afterRefusal.getTorrentSelection(old).excludedFileNames, [second.name]);
          assert.equal(afterRefusal.getAttempt(old).status, 'torrent_observed');
        } finally { afterRefusal.close(); }
      } finally { reopened.close(); }
    } finally { db.close(); }
  }, 'series', true));

test('a later public positive vetoes ordinary reservation before any claim',async () =>
  withLedgers(async ({request, acquisitions, dbPath})=>{
    let at=101;
    for(const ids of [[1001],[1002],[1001,1002]]){
      const result=await reserveMissingTargets({ request,candidate,episodeIds:[1001,1002],
        readEvidence:async()=>evidence(),publicLibraryIds:[102],
        readPublicCoverage:async()=>({targetCount:2,verifiedTargets:ids.length,availableEpisodeIds:ids}),
        ledger:acquisitions,now:()=>101 });
      let queue=openAcquisitionRequestQueue(dbPath);
      try {
        const claim=queue.claimNext({nowMs:at});
        assert.equal(claim.requestId,request.id);
        queue.recordResult({...result,requestId:request.id,pass:claim.pass,checkedMs:at});
        queue.close();
        queue=openAcquisitionRequestQueue(dbPath);
        assert.equal(queue.getResult(request.id).nextDueMs,at+60000);
        assert.notEqual(queue.claimNext({nowMs:at+59999}).requestId,request.id);
      } finally { queue.close(); }
      at+=60000;
      assert.deepEqual(result,{state:'held',reason:'availability_evidence_stale',episodeId:ids[0]});
      assert.ok(!acquisitions.getAttempt(1));
    }
  }));

for(const scenario of ['success','refusal','rollback','late availability','cancelled','archived','renew reservation','renew stopped'])
test('native wrong-season recovery requires complete proof and a scoped, current approval: '+scenario,async()=>{
 await withLedgers(async ({request,acquisitions:l,dbPath,requests})=>{
  const hash='a'.repeat(40), next='b'.repeat(40), owner=request.id;
  const episodeIds=[1001,1002], delivery={hash,savePath:'/Shoko',downloadPath:''};
  const {attemptId:id}=l.reserve({requestId:owner,candidate,episodeIds,nowMs:20});
  const files=episodeIds.map((episode,i)=>({name:'Example S01E0'+(i+1)+'.mkv',size:300+i,episodeIds:[episode]}));
  l.bindPreparedTorrent({attemptId:id,candidate,hash,nowMs:21});
  l.recordFilePlan({attemptId:id,hash,plannedFiles:files,nowMs:22});
  l.beginDispatch({attemptId:id,delivery,nowMs:23});
  l.recordTorrent({attemptId:id,hash,nowMs:24});
  l.beginStart({attemptId:id,hash,manifestDigest:'e'.repeat(64),nowMs:25});
  assert.equal(l.recordNativeCompletion(id,delivery,26).state,'download_complete');
  const db=new DatabaseSync(dbPath);
  const members=files.map((file,i)=>({fileId:51+i,locationId:81+i,actualAnimeId:41,ratingKey:251+i,partId:351+i,episodeId:1001+i,actualEpisodeId:901+i,size:file.size}));
  for(const [i,m] of members.entries()) db.prepare('INSERT INTO native_search_misses VALUES(?,?,?,?,?,?)').run(
    m.fileId,m.locationId,id,files[i].name,27,28);
  const plan=[{name:'Example S02E01 [ABCD1234].mkv',size:600,episodeIds:[1001],registeredEd2k:'B'.repeat(32)}];
  const {openShokoInventoryLedger}=await import('../src/availability/shoko-inventory-worker.mjs');
  const {openFileProofLedger}=await import('../src/availability/file-proof-ledger.mjs');
  const inventory=openShokoInventoryLedger(dbPath);
  const proofs=openFileProofLedger(dbPath,{positiveLifetimeMs:30000,now:()=>100});
  for(const {fileId,actualEpisodeId:episodeId} of members){
   inventory.recordFileObservation({item:{fileId,updated:'2026-01-01T01:00:00Z',state:'linked',
    pairs:[{anidbId:41,episodeId}]},observedMs:45});
   proofs.observe({anidbId:41,episodeId,checkedMs:46,proof:{fileId,libraryId:102,ratingKey:fileId+200,partId:fileId+300}});
  }
  inventory.close();proofs.close();
  const grant={actorId:1,sessionVersion:1,requesterId:1,publicLibraryId:102,requestId:owner,attemptId:id,anidbId:42,episodeId:1001,originalHash:hash,
    actualAnimeId:41,members,replacementHash:next,plannedFile:plan[0],approvedMs:50,expiresMs:1000};
  const proof={publicLibraryId:102,requestId:owner,attemptId:id,episodeId:1001,plannedFile:plan[0],state:'confirmed_wrong_season',observedMs:99,originalHash:hash,anidbId:42,actualAnimeId:41,
    members,prequelVerified:true,complete:true,registration:'absent',requested:'absent',
    replacementHash:next,replacementEpisodeId:1001,replacementRegistered:true,registeredEd2k:'B'.repeat(32)};
  let observed=proof, approved=grant,clock=101;
  const archive={state:'verified_delivery',originalHash:hash,requestId:owner,attemptId:id,anidbId:42,
    capturedMs:30,members:members.map((m,i)=>({...m,name:files[i].name}))};
  let receipt;
  let host;
  const open=()=>openAcquisitionLedger(dbPath,{nativeRecovery:host ? {...host,now:()=>clock} : {now:()=>clock,
   readApproval:()=>approved,readDisposition:()=>observed,readDeliveryReceipt:()=>receipt}});
  const scope=a=>a.discoveryScope(owner,episodeIds,clock).owned;
  assert.deepEqual(scope(l),episodeIds);
  let a=open();
  try{
   for(const change of [{attemptId:id+1},{requestId:owner+1},{plannedFile:{...plan[0],size:601}},{plannedFile:{...plan[0],name:'Another.mkv'}},{members:members.slice(1)},{registration:'present'},{requested:'unknown'},
     {complete:false},{prequelVerified:false},{replacementRegistered:false},{observedMs:110},{actualAnimeId:42},
     {members:[members[0],members[0]]},{members:[members[0],{...members[1],actualEpisodeId:1002}]}]){
    observed={...proof,...change};assert.deepEqual(scope(a),episodeIds);
   }
   observed=proof;
   for(const change of [{actorId:2},{sessionVersion:2},{requesterId:2},{requestId:owner+1},{approvedMs:102},{expiresMs:101},
     {originalHash:next},{replacementHash:hash},{publicLibraryId:1},{members:[members[0],{...members[1],actualAnimeId:42}]}]){
    approved={...grant,...change};assert.deepEqual(scope(a),episodeIds);
   }
   approved=grant;
   assert.deepEqual(scope(a),[1002]);
   db.exec("UPDATE file_availability_proofs SET presentation='alternate_card' WHERE file_id=52");
   assert.deepEqual(scope(a),episodeIds);
   db.exec("UPDATE file_availability_proofs SET presentation='exact' WHERE file_id=52");
   db.exec('UPDATE native_search_misses SET observed_ms=10, completed_ms=11');
   assert.deepEqual(scope(a),episodeIds);
   db.exec('UPDATE native_search_misses SET observed_ms=27, completed_ms=28');
   if(scenario==='archived'){
    db.exec('DELETE FROM native_search_misses WHERE file_id=52');
    receipt=archive;
    assert.deepEqual(scope(a),episodeIds);
    db.exec('DELETE FROM native_search_misses');
    for(const change of [{capturedMs:10},{originalHash:next},{requestId:2},{members:archive.members.slice(1)},
      {members:[archive.members[0],{...archive.members[1],name:'wrong.mkv'}]}]){
     receipt={...archive,...change};assert.deepEqual(scope(a),episodeIds);
    }
    receipt=archive;
    assert.deepEqual(scope(a),[1002]);
   }
   let publish;
   if(scenario==='archived'){
    const {generateKeyPairSync,sign}=await import('node:crypto');
    const {nativeRecoverySource}=await import('../src/web/user-server-config.mjs');
    const admin=generateKeyPairSync('ed25519'), witness=generateKeyPairSync('ed25519');
    const key=pair=>pair.publicKey.export({format:'jwk'}).x;
    const config={instance:'d'.repeat(32),actorId:1,requestId:owner,attemptId:id,episodeId:1001,originalHash:hash,
      approvalKey:key(admin),witnessKey:key(witness)};
    const dir=path.join(path.dirname(dbPath),'secrets'), file=path.join(dir,'native-recovery.json');
    await mkdir(dir,{mode:0o700});
    const source=c=>nativeRecoverySource(path.dirname(dbPath),JSON.stringify(c),[102]);
    assert.throws(()=>source({...config,approvalKey:key(witness)}));
    host=source(config);
    a.close();a=open();
    assert.deepEqual(scope(a),episodeIds);
    const signed=(pair,data)=>sign(null,Buffer.from(JSON.stringify(data)),pair.privateKey).toString('base64url');
    publish=async(disposition=proof,changes={})=>{
     const body=['negev-native-v1',config.instance,grant,archive];
     await writeFile(file,JSON.stringify({grant,archive,disposition,
       approval:signed(admin,body),witness:signed(witness,[...body,disposition]),...changes}),{mode:0o600});
    };
    for(const changes of [{approval:'bad'},{witness:'bad'},{grant:{...grant,expiresMs:2000}},
      {archive:{...archive,capturedMs:29}},{disposition:{...proof,observedMs:100}}]){
      await publish(proof,changes);assert.deepEqual(scope(a),episodeIds);
    }
    await publish({...proof,registration:'present'});assert.deepEqual(scope(a),episodeIds);
    await publish();assert.deepEqual(scope(a),[1002]);
    await unlink(file);assert.deepEqual(scope(a),episodeIds);
    await writeFile(file,'{',{mode:0o600});assert.deepEqual(scope(a),episodeIds);
    await unlink(file);
   }
   const reserve=()=>reserveMissingTargets({request,candidate:{indexerId:9,guid:'new'},
    episodeIds:[1001],ledger:a,readEvidence:async()=>evidence({episodeIds:[1001]}),publicLibraryIds:[102],
    now:()=>clock,authorizeRequest:async()=>({state:'authorized',restricted:false}),
    preparedHash:next,plannedFiles:plan,claimPreparedTorrent:true,beforeReserve:async()=>({
      state:'ready',absentTorrentHash:next,absentPredecessorHashes:[hash],observedAtMs:100})});
   const {createAcquisitionRequestProcessor}=await import('../src/acquisition/acquisition-request-processor.mjs');
   const offer={indexerId:9,guid:'new',title:'Example S02E01 [1080p]',size:600,seeders:10,evidence:'unverified'};
   const worker=createAcquisitionRequestProcessor({readRequest:()=>requests.getRequest(owner),now:()=>clock,
    loadDetail:async()=>({state:'details',complete:true,anidbId:42,title:'Example',total:2,kind:'series',
      restricted:false,episodes:episodeIds.map((id,i)=>({id,type:'Episode',number:i+1}))}),
    readPublicCoverage:async()=>({targetCount:2,verifiedTargets:0,availableEpisodeIds:[]}),
    readRegisteredIdentity:async()=>plan[0].registeredEd2k,discoveryScope:a.discoveryScope,inspectCandidateTargets:a.inspectCandidateTargets,
    discoverCandidates:async()=>({state:'candidates',requestId:owner,anidbId:42,items:[offer]}),
    previewCandidate:async input=>{
      assert.deepEqual(input.registeredEpisodeIds,[1001]);
      return {state:'preflight',requestId:owner,anidbId:42,torrentHash:next,episodeIds:[1001],files:plan};
    },
    submitCandidate:async input=>{
      assert.deepEqual(input.episodeIds,[1001]);
      assert.equal(input.expectedHash,next);
      result=await reserve();
      return {state:'stopped_observed',attemptId:result.attemptId};
    }});
   let result;
   approved=null;assert.equal((await worker({requestId:owner})).reason,'awaiting_availability_evidence');
   approved=grant;await publish?.();
   const processed=await worker({requestId:owner});
   assert.equal(processed.state,'stopped_observed',JSON.stringify(processed));
   assert.equal(result.state,'reserved',JSON.stringify(result));
   const successor=result.attemptId;
   assert.deepEqual(a.getPublishedReplacementPredecessors(successor),[hash]);
   a.close();a=open();
   if(scenario==='rollback'){
    assert.throws(()=>db.prepare("UPDATE acquisition_attempts SET status='dispatch_unknown' WHERE id=?").run(successor),/requires revalidation/);
   }
   function reapprove(check){
    const priorDigest=db.prepare('SELECT approval_digest FROM native_claim_successors WHERE attempt_id=?').get(successor).approval_digest;
    const renewal={priorDigest,successorId:successor,approvedMs:50,expiresMs:1000};
    clock=1001;
    assert.equal(check(a).state,'held');
    const fresh={...grant,approvedMs:1000,expiresMs:2000};
    observed={...proof,observedMs:1001};
    for(const change of [{},{renewal:{...renewal,priorDigest:'b'.repeat(64)}},
      {renewal:{...renewal,successorId:successor+1}},{renewal:{...renewal,expiresMs:999}},
      {renewal,approvedMs:999},{renewal,plannedFile:{...plan[0],name:'wrong.mkv'}}]){
     approved={...fresh,...change};
     assert.equal(check(a).state,'held');
    }
    approved={...fresh,renewal};
    observed=proof;
    assert.equal(check(a).state,'held');
    observed={...proof,observedMs:1001};
   }
   const dispatch=x=>x.beginDispatch({attemptId:successor,delivery:{...delivery,hash:next},nowMs:clock});
   assert.equal(dispatch(l).state,'held');
   observed=null;assert.equal(dispatch(a).state,'held');
   observed=proof;
   a.recordFilePlan({attemptId:successor,hash:next,plannedFiles:plan,nowMs:clock});
   for (const bad of [undefined,{...delivery,hash:next,savePath:'/Else'},{...delivery,hash:next,downloadPath:'/temp'}])
    assert.equal(a.beginDispatch({attemptId:successor,delivery:bad,nowMs:clock}).state,'held');
   if(scenario==='renew reservation')reapprove(dispatch);
   assert.equal(dispatch(a).sendNow,true);
   if(scenario==='refusal'){
    assert.equal(a.rejectDispatch({attemptId:successor,candidate:offer,hash:next,nowMs:clock,httpStatus:403}).state,'dispatch_rejected');
    assert.equal(db.prepare('SELECT count(*) n FROM acquisition_target_claims WHERE active=1 AND attempt_id=?').get(id).n,2);
    assert.deepEqual(scope(a),episodeIds);
    return;
   }
   a.recordTorrent({attemptId:successor,hash:next,nowMs:clock});
   a.close();a=open();
   const start=x=>x.beginStart({attemptId:successor,hash:next,manifestDigest:'f'.repeat(64),nowMs:clock});
   if(scenario==='rollback'){
    assert.throws(()=>db.prepare("INSERT INTO acquisition_starts(attempt_id,torrent_hash,manifest_digest,status,created_ms,updated_ms) VALUES(?,?,?,'start_unknown',101,101)").run(successor,next,'e'.repeat(64)),/requires revalidation/);
   }
   if(scenario==='late availability'){
    db.exec("UPDATE shoko_inventory_pairs SET anidb_id=42,episode_id=1001 WHERE file_id=51");
    assert.equal(start(a).state,'held');
    return;
   }
   if(scenario==='cancelled'){
    db.prepare('UPDATE requests SET cancelled_ms=101 WHERE id=?').run(owner);
    assert.equal(start(a).state,'held');
    return;
   }
   assert.equal(start(l).state,'held');
   db.exec('UPDATE users SET session_version=2 WHERE id=1');
   assert.equal(start(a).state,'held');
   db.exec('UPDATE users SET session_version=1 WHERE id=1');
   if(scenario.startsWith('renew')){
    if(scenario==='renew stopped')reapprove(start);
    else {
     const saved=approved;
     approved={...saved,expiresMs:2001};
     assert.equal(start(a).state,'held');
     approved=saved;
    }
    assert.equal(start(a).sendNow,true);
    assert.equal(start(a).sendNow,false);
    assert.equal(db.prepare('SELECT count(*) n FROM native_claim_renewals').get().n,1);
    return;
   }
   if(publish)await unlink(path.join(path.dirname(dbPath),'secrets','native-recovery.json'));
   approved=null;assert.equal(start(a).state,'held');approved=grant;
   observed={...proof,registration:'present'};await publish?.(observed);assert.equal(start(a).state,'held');
   observed=proof;await publish?.();assert.equal(start(a).sendNow,true);assert.equal(start(a).sendNow,false);
   assert.equal(db.prepare('SELECT count(*) n FROM acquisition_target_claims WHERE active=1').get().n,2);
   assert.equal(db.prepare('SELECT count(*) n FROM native_completions').get().n,1);
   assert.equal(requests.getRequest(owner).status,'held');
  }finally{a.close();db.close();}
 },'series',true);
});
