import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { bindSelectedGroupPack } from '../src/requests/request-group-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { deleteAccount } from '../src/auth/delete-account.mjs';

async function withPath(run) {
  const base = path.resolve(tmpdir());
  const directory = await mkdtemp(path.join(base, 'negev-request-group-'));
  try { await run(path.join(directory, 'requests.sqlite')); }
  finally {
    assert.equal(path.dirname(directory), base);
    await rm(directory, { recursive: true, force: true });
  }
}

const intent = (anidbId, episodeId) => ({ state: 'ready', anidbId, kind: 'series',
  episodeIds: [episodeId], monitorFuture: false, restricted: false });
const extra = (overrides = {}) => ({ key: '43-301', anidbId: 43, episodeId: 301,
  title: 'Side Story', label: 'Main episode', kind: 'ova', targetKind: 'series',
  availability: 'missing', request: { intent: intent(43, 301) }, ...overrides });
const group = (overrides = {}) => ({ ownerUserId: 7, requestKey: 'season-extras',
  commandKey: 'season-and-side-story', anidbId: 42, nowMs: 1_000, residualMode: 'auto',
  parent: { intent: intent(42, 201) }, extras: [extra()], ...overrides });

test('an exact group reopens with an owner-only receipt and replays the same command', async () =>
  withPath(async dbPath => {
    const first = openRequestLedger(dbPath);
    let saved;
    try {
      saved = first.submitGroup(group());
      assert.equal(saved.state, 'submitted');
      assert.equal(saved.created, true);
      assert.equal(saved.group.packState, 'searching');
      assert.equal(first.countRequests(), 2);
    } finally { first.close(); }
    const ledger = openRequestLedger(dbPath);
    try {
      const receipt = ledger.getRequestGroup(7, saved.group.id);
      assert.deepEqual(receipt, ledger.findRequestGroup(7, 'season-extras'));
      assert.deepEqual(ledger.listRequestGroups({ ownerUserId: 7 }).items, [receipt]);
      assert.equal(ledger.getRequestGroup(8, saved.group.id), null);
      assert.equal(ledger.findRequestGroup(8, 'season-extras'), null);
      const replayed = ledger.submitGroup(group({ parent: null,
        extras: [extra({ availability: 'available', request: null })] }));
      assert.equal(replayed.created, false);
      assert.deepEqual(replayed.group, receipt);
      assert.equal(ledger.submitGroup(group({ commandKey: 'different-selection' })).reason,
        'idempotency_key_conflict');
      assert.equal(ledger.countRequests(), 2);
    } finally { ledger.close(); }
  }));

test('a conflicting child request rolls back the new parent and group', async () =>
  withPath(async dbPath => {
    const ledger = openRequestLedger(dbPath);
    try {
      ledger.submit({ requesterId: 7, requestKey: 'child-conflict', intent: intent(51, 441), nowMs: 2 });
      const saved = ledger.submitGroup(group({ extras: [extra({
        request: { requestKey: 'child-conflict', intent: intent(43, 301) },
      })] }));
      assert.equal(saved.reason, 'idempotency_key_conflict');
      assert.equal(ledger.findRequestGroup(7, 'season-extras'), null);
      assert.equal(ledger.countRequests(), 1);
      assert.equal(ledger.countTargets(), 1);
    } finally { ledger.close(); }
  }));

test('group fallback releases an Auto child but keeps a future child held until its date', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const queue = openAcquisitionRequestQueue(dbPath);
    try {
      const saved = requests.submitGroup(group({ extras: [extra(), extra({
        key: '44-401', anidbId: 44, episodeId: 401, title: 'Later',
        availability: 'upcoming', eligibleAfterMs: 10_000,
        request: { intent: intent(44, 401) },
      })] })).group;
      const [current, future] = saved.extras;
      const candidate = { indexerId: 5, guid: 'fixture' };
      const reserve = (requestId, episodeId, nowMs) =>
        acquisitions.reserve({ requestId, candidate, episodeIds: [episodeId], nowMs });
      assert.equal(reserve(current.requestId, 301, 2_000).reason, 'selected_extra_waiting');
      assert.equal(queue.claimNext({ nowMs: 2_000, priorityRequestId: current.requestId }).requestId,
        saved.parentRequestId);
      assert.deepEqual(acquisitions.getRequestGroupPack(saved.parentRequestId, 2_000)
        .extras.map(extra => extra.episodeId), [301]);
      assert.equal(acquisitions.fallbackRequestGroupPack({ requestId: saved.parentRequestId,
        groupId: saved.id, nowMs: 2_100 }).state, 'fallback');
      assert.equal(queue.claimNext({ nowMs: 2_100, priorityRequestId: current.requestId }).requestId,
        current.requestId);
      assert.equal(reserve(future.requestId, 401, 9_999).reason, 'selected_extra_waiting');
      assert.equal(queue.claimNext({ nowMs: 9_999, priorityRequestId: future.requestId }).state,
        'pass_complete');
      assert.equal(queue.claimNext({ nowMs: 10_000, priorityRequestId: future.requestId }).requestId,
        future.requestId);
    } finally { queue.close(); acquisitions.close(); requests.close(); }
  }));

test('an extra with a prior owned request shares the existing work', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    try {
      const ordinary = requests.submit({ requesterId: 7, requestKey: 'prior',
        intent: intent(43, 301), nowMs: 500 });
      const saved = requests.submitGroup(group({ extras: [extra({
        availability: 'in_progress', existingOnly: true, request: null,
      })] })).group;
      assert.equal(saved.extras[0].requestId, ordinary.requestId);
      assert.equal(saved.extras[0].packEligible, false);
      assert.equal(saved.extras[0].availability, 'in_progress');
      assert.equal(saved.packState, 'fallback');
      assert.equal(requests.countRequests(), 2);
    } finally { requests.close(); }
  }));

for (const mode of ['auto', 'manual']) test('reusing a single idle extra switches to ' + mode, async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const priorMode = mode === 'auto' ? 'manual' : 'auto';
    try {
      const prior = requests.submitGroup(group({ parent: null, allowPack: false, residualMode: priorMode })).group.extras[0];
      const next = requests.submitGroup(group({ parent: null, allowPack: false, residualMode: mode,
        requestKey: 'reuse-extra', commandKey: 'change-mode' })).group.extras[0];
      assert.equal(next.requestId, prior.requestId);
      assert.equal(next.mode, mode);
      assert.equal(requests.getReleaseControl(next.requestId, 2_000).mode, mode);
      assert.equal(requests.getReleaseControl(next.requestId, 2_000).phase, mode === 'auto' ? 'consumed' : 'selecting');
      assert.equal(requests.countRequests(), 1);
    } finally { requests.close(); }
  }));

test('a normal exact repeat shares a queued group child and retains its own retry key', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const other = openRequestLedger(dbPath);
    try {
      const saved = requests.submitGroup(group()).group;
      const childId = saved.extras[0].requestId;
      const repeat = { requesterId: 7, requestKey: 'ordinary-retry', commandKey: 'one-extra',
        intent: intent(43, 301), nowMs: 2_000 };
      assert.equal(other.submit(repeat).requestId, childId);
      assert.equal(other.submit(repeat).created, false);
      assert.equal(requests.findSubmission(repeat).requestId, childId);
      assert.equal(requests.findSubmission({ ...repeat, commandKey: 'different' }).reason,
        'idempotency_key_conflict');
      assert.equal(requests.countRequests(), 2);
    } finally { other.close(); requests.close(); }
  }));

test('a Manual draft cannot silently reuse an Auto group child and discard its chosen release', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    try {
      const childId = requests.submitGroup(group()).group.extras[0].requestId;
      const draft = { requesterId: 7, requestKey: 'explicit-manual-pick', commandKey: 'one-extra',
        intent: intent(43, 301), nowMs: 2_000, releaseMode: 'manual' };
      const initialReleaseControl = { mode: 'manual', phase: 'chosen',
        selection: { candidate: { guid: 'chosen', indexerId: 1 },
          preview: { torrentHash: 'a'.repeat(40), episodeIds: [301],
            files: [{ name: 'Exact OVA.mkv', size: 100, episodeIds: [301] }] } } };
      assert.deepEqual(requests.submit({ ...draft, initialReleaseControl }),
        { state: 'held', reason: 'request_exists_open_saved' });
      assert.equal(requests.findSubmission(draft), null);
      assert.equal(requests.getReleaseControl(childId, 2_000).mode, 'auto');
      assert.equal(requests.countRequests(), 2);
    } finally { requests.close(); }
  }));

test('a season already requested by the same user is linked without a competing anchor', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    try {
      const prior = requests.submit({ requesterId: 7, requestKey: 'ordinary-season',
        intent: intent(42, 201), nowMs: 900 });
      const saved = requests.submitGroup(group()).group;
      assert.equal(saved.parentRequestId, prior.requestId);
      assert.equal(saved.packAnchor, false);
      assert.equal(saved.packState, 'fallback');
      assert.equal(requests.countRequests(), 2);
    } finally { requests.close(); }
  }));

test('an extra awaiting a trusted release date has its own queue path and stays out of pack scope', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const queue = openAcquisitionRequestQueue(dbPath);
    try {
      const saved = requests.submitGroup(group({ extras: [extra(), extra({
        key: '44-401', anidbId: 44, episodeId: 401, title: 'Date unknown',
        availability: 'pending_verification', request: { intent: intent(44, 401) },
      })] })).group;
      const pendingId = saved.extras[1].requestId;
      assert.equal(acquisitions.isSelectedPackAnchor(saved.parentRequestId), true);
      assert.equal(acquisitions.isSelectedPackAnchor(pendingId), false);
      assert.deepEqual(acquisitions.getRequestGroupPack(saved.parentRequestId, 2_000)
        .extras.map(item => item.episodeId), [301]);
      assert.equal(queue.claimNext({ nowMs: 2_000, priorityRequestId: pendingId }).requestId, pendingId);
      assert.deepEqual(acquisitions.getSelectedExtraTargets({ requestId: pendingId }),
        [{ anidbId: 44, episodeId: 401 }]);
    } finally { queue.close(); acquisitions.close(); requests.close(); }
  }));

test('account deletion removes the former member’s group receipt and child requests', async () =>
  withPath(async dbPath => {
    const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
    const requests = openRequestLedger(dbPath);
    try {
      const admin = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
      const { code } = accounts.createInvite({ adminUserId: admin.id, expiresMs: 900_000 });
      const member = await accounts.registerInvite({ code, username: 'Member',
        password: 'long-member-passphrase' });
      const saved = requests.submitGroup(group({ ownerUserId: member.id })).group;
      accounts.setDisabled({ adminUserId: admin.id, userId: member.id, disabled: true });
      assert.equal(deleteAccount(dbPath, { adminUserId: admin.id, userId: member.id }).state, 'deleted');
      assert.equal(requests.getRequestGroup(member.id, saved.id), null);
      assert.equal(requests.getRequest(saved.parentRequestId), null);
      assert.equal(requests.getRequest(saved.extras[0].requestId), null);
    } finally { requests.close(); accounts.close(); }
  }));

const candidate = { indexerId: 5, guid: 'group-pack' };
const hash = 'a'.repeat(40);
const selectedFile = { name: 'Extras/Side Story.mkv', size: 200, anidbId: 43,
  episodeIds: [301], kind: 'ova', evidence: 'shoko_filename_prediction' };
function reserveGroupPack(acquisitions, saved) {
  const reserved = acquisitions.reserve({ requestId: saved.parentRequestId, candidate,
    episodeIds: [201], preparedHash: hash,
    plannedFiles: [{ name: 'Main.mkv', size: 100, episodeIds: [201] }], nowMs: 1_100 });
  assert.equal(reserved.state, 'reserved');
  acquisitions.bindPreparedTorrent({ attemptId: reserved.attemptId, candidate, hash, nowMs: 1_102 });
  acquisitions.recordFilePlan({ attemptId: reserved.attemptId, hash,
    plannedFiles: [{ name: 'Main.mkv', size: 100, episodeIds: [201] }], nowMs: 1_105 });
  const planned = acquisitions.recordBonusPlan({ attemptId: reserved.attemptId, hash,
    files: [selectedFile], nowMs: 1_110 });
  assert.equal(planned.state, 'planned', planned.reason);
  return reserved.attemptId;
}

test('account deletion removes a released unlisted pack receipt for a demonstrably unsent attempt', async () =>
  withPath(async dbPath => {
    const accounts = openAccountLedger(dbPath, { now: () => 1_000 });
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const admin = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
      const { code } = accounts.createInvite({ adminUserId: admin.id, expiresMs: 900_000 });
      const member = await accounts.registerInvite({ code, username: 'Member',
        password: 'long-member-passphrase' });
      const saved = requests.submitGroup(group({ ownerUserId: member.id })).group;
      const attemptId = reserveGroupPack(acquisitions, saved);
      const bound = acquisitions.recordTorrentSelection({ attemptId, hash, nowMs: 1_120,
        files: [{ name: 'Main.mkv', size: 100 }, selectedFile],
        groupPack: { groupId: saved.id, requestId: saved.parentRequestId,
          bonusFiles: [selectedFile], requiredExtras: [], excludableVideoNames: [selectedFile.name],
          expectedKeys: ['43-301'] } });
      assert.equal(bound.state, 'selection_recorded');
      assert.ok(acquisitions.recoverUnlistedRequestGroupPack({ requestId: saved.parentRequestId,
        candidates: [{ ...candidate, guid: 'alternate' }], nowMs: 1_130 }));
      assert.ok(db.prepare('SELECT 1 FROM acquisition_unlisted_pack_releases WHERE attempt_id=?').get(attemptId));
      accounts.setDisabled({ adminUserId: admin.id, userId: member.id, disabled: true });
      assert.equal(deleteAccount(dbPath, { adminUserId: admin.id, userId: member.id }).state, 'deleted');
      assert.equal(acquisitions.getAttempt(attemptId), null);
      assert.equal(db.prepare('SELECT 1 FROM acquisition_unlisted_pack_releases WHERE attempt_id=?').get(attemptId), undefined);
      assert.equal(requests.getRequestGroup(member.id, saved.id), null);
    } finally { db.close(); acquisitions.close(); requests.close(); accounts.close(); }
  }));

test('pack binding rejects a canceled child even when its bonus prediction is already recorded', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const saved = requests.submitGroup(group()).group;
      const attemptId = reserveGroupPack(acquisitions, saved);
      requests.cancelRequest({ requesterId: 7, requestId: saved.extras[0].requestId, nowMs: 1_120 });
      db.exec('BEGIN IMMEDIATE');
      const bound = bindSelectedGroupPack(db, { requestId: saved.parentRequestId,
        groupId: saved.id, attemptId, bonusFiles: [selectedFile], expectedKeys: ['43-301'], nowMs: 1_130 });
      db.exec('ROLLBACK');
      assert.equal(bound.reason, 'selected_extra_group_changed');
      assert.equal(requests.getRequestGroup(7, saved.id).extras[0].packAttemptId, null);
    } finally { db.close(); acquisitions.close(); requests.close(); }
  }));

test('a manual anchor keeps its separately Auto residual parked while awaiting a choice', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const queue = openAcquisitionRequestQueue(dbPath);
    try {
      const saved = requests.submitGroup(group({ parentMode: 'manual' })).group;
      const childId = saved.extras[0].requestId;
      assert.equal(queue.claimNext({ nowMs: 601_001, priorityRequestId: childId }).requestId,
        saved.parentRequestId);
      assert.equal(acquisitions.getRequestGroupPack(saved.parentRequestId, 601_001).packState, 'searching');
      assert.equal(requests.getRequestGroup(7, saved.id).packState, 'searching');
      assert.equal(acquisitions.reserve({ requestId: childId, candidate,
        episodeIds: [301], nowMs: 601_001 }).reason, 'selected_extra_waiting');
    } finally { queue.close(); acquisitions.close(); requests.close(); }
  }));

test('a bound selected bonus survives restart and retains physical ownership after review age', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    let acquisitions = openAcquisitionLedger(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const saved = requests.submitGroup(group()).group;
      const attemptId = reserveGroupPack(acquisitions, saved);
      db.exec('BEGIN IMMEDIATE');
      const bound = bindSelectedGroupPack(db, { requestId: saved.parentRequestId, groupId: saved.id,
        attemptId, bonusFiles: [selectedFile], expectedKeys: ['43-301'], nowMs: 1_120 });
      assert.deepEqual(bound, { state: 'pack_bound', coveredCount: 1 });
      db.exec('COMMIT');
      acquisitions.close();
      acquisitions = openAcquisitionLedger(dbPath);
      assert.equal(acquisitions.getRequestGroupPack(saved.parentRequestId, 1_130), null);
      assert.equal(acquisitions.getBoundRequestGroupPack(saved.parentRequestId, candidate).attemptId, attemptId);
      assert.equal(acquisitions.getBoundRequestGroupPack(saved.parentRequestId,
        { ...candidate, guid: 'other-pack' }), null);
      assert.deepEqual(acquisitions.inspectCandidateTargets({ requestId: saved.parentRequestId,
        candidate: { ...candidate, guid: 'partial-pack' }, episodeIds: [201] }), { state: 'skip_active' });
      const childId = saved.extras[0].requestId;
      assert.deepEqual(acquisitions.getSelectedExtraTargets({ requestId: childId }),
        [{ anidbId: 43, episodeId: 301 }]);
      assert.deepEqual(acquisitions.getSelectedExtraTargets({ requestId: saved.parentRequestId, attemptId }),
        [{ anidbId: 43, episodeId: 301 }]);
      assert.deepEqual(acquisitions.getSelectedExtraTargets({ requestId: saved.parentRequestId }), []);
      assert.equal(requests.getRequest(childId).canCancel, false);
      assert.equal(requests.cancelRequest({ requesterId: 7, requestId: childId, nowMs: 1_125 }).reason,
        'acquisition_started');
      assert.equal(acquisitions.recordBonusProgress({ attemptId, name: selectedFile.name,
        status: 'published', nowMs: 1_130 }).state, 'published');
      const review = acquisitions.releaseBonusClaimForReview({ attemptId, name: selectedFile.name,
        publishedMs: 1_130, nowMs: 901_130, reason: 'bonus_awaiting_shoko' });
      assert.deepEqual(review, { state: 'attention', releasedMs: null });
      const other = requests.submit({ requesterId: 8, requestKey: 'other-owner',
        intent: intent(43, 301), nowMs: 901_131 });
      assert.equal(acquisitions.reserve({ requestId: other.requestId, candidate: { ...candidate, guid: 'other-pack' },
        episodeIds: [301], nowMs: 901_131 }).reason, 'target_busy');
      assert.equal(requests.getRequestGroup(7, saved.id).extras[0].availability, 'pending_verification');
      assert.equal(acquisitions.recordBonusProgress({ attemptId, name: selectedFile.name,
        status: 'identified', nowMs: 901_132, fileId: 77 }).state, 'identified');
      assert.equal(acquisitions.recordBonusProgress({ attemptId, name: selectedFile.name,
        status: 'playable', nowMs: 901_133, fileId: 77 }).state, 'playable');
      assert.equal(requests.getRequestGroup(7, saved.id).extras[0].availability, 'available');
    } finally { db.close(); acquisitions.close(); requests.close(); }
  }));

for (const kind of ['ordinary request', 'request group']) {
  test(`a fresh ${kind} can replace a previously playable extra whose copy is gone`, async () =>
    withPath(async dbPath => {
      const requests = openRequestLedger(dbPath);
      const acquisitions = openAcquisitionLedger(dbPath);
      const db = new DatabaseSync(dbPath);
      try {
        const saved = requests.submitGroup(group()).group;
        const oldChildId = saved.extras[0].requestId;
        const attemptId = reserveGroupPack(acquisitions, saved);
        db.exec('BEGIN IMMEDIATE');
        const bound = bindSelectedGroupPack(db, { requestId: saved.parentRequestId, groupId: saved.id,
          attemptId, bonusFiles: [selectedFile], expectedKeys: ['43-301'], nowMs: 1_120 });
        assert.deepEqual(bound, { state: 'pack_bound', coveredCount: 1 });
        db.exec('COMMIT');
        const aliased = { requesterId: 7, requestKey: 'existing-ordinary-alias', commandKey: 'one-extra',
          intent: intent(43, 301), nowMs: 1_121 };
        assert.equal(requests.submit(aliased).requestId, oldChildId);
        for (const [status, nowMs, fileId] of [['published', 1_130], ['identified', 1_131, 77],
          ['playable', 1_132, 77]]) {
          assert.equal(acquisitions.recordBonusProgress({ attemptId, name: selectedFile.name,
            status, nowMs, fileId }).state, status);
        }

        // A new command reaches the ledger only after a fresh missing observation.
        const freshKey = 'replace-missing-copy';
        const newChildId = kind === 'ordinary request'
          ? requests.submit({ ...aliased, requestKey: freshKey, nowMs: 2_000 }).requestId
          : requests.submitGroup(group({ parent: null, requestKey: freshKey, nowMs: 2_000 }))
            .group.extras[0].requestId;
        assert.notEqual(newChildId, oldChildId);
        assert.equal(requests.submit(aliased).requestId, oldChildId);
        assert.equal(requests.submitGroup(group()).group.extras[0].requestId, oldChildId);
        assert.equal(acquisitions.reserve({ requestId: oldChildId, episodeIds: [301], nowMs: 2_010,
          candidate: { ...candidate, guid: 'old-retry' } }).reason, 'selected_extra_waiting');
        assert.equal(acquisitions.reserve({ requestId: newChildId, episodeIds: [301], nowMs: 2_010,
          candidate: { ...candidate, guid: 'new-copy' } }).state, 'reserved');
      } finally { db.close(); acquisitions.close(); requests.close(); }
    }));
}

test('a deliberate pre-start bonus exclusion releases its child and preserves the other mode', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const queue = openAcquisitionRequestQueue(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const saved = requests.submitGroup(group({ extras: [extra(),
        extra({ key: '44-401', anidbId: 44, episodeId: 401, title: 'Manual Film',
          mode: 'manual', request: { intent: intent(44, 401) } }),
      ] })).group;
      const attemptId = reserveGroupPack(acquisitions, saved);
      db.exec('BEGIN IMMEDIATE');
      const bound = bindSelectedGroupPack(db, { requestId: saved.parentRequestId, groupId: saved.id,
        attemptId, bonusFiles: [selectedFile], expectedKeys: ['43-301', '44-401'], nowMs: 1_120 });
      assert.equal(bound.coveredCount, 1);
      db.exec('COMMIT');
      const [auto, manual] = saved.extras;
      const held = acquisitions.reserve({ requestId: auto.requestId, candidate: { ...candidate, guid: 'auto-child' },
        episodeIds: [301], nowMs: 1_121 });
      assert.equal(held.reason, 'selected_extra_waiting');
      assert.equal(acquisitions.excludeUnstartedBonuses({ attemptId, names: [selectedFile.name],
        nowMs: 1_130 }).state, 'excluded');
      assert.equal(queue.claimNext({ nowMs: 1_140, priorityRequestId: auto.requestId }).requestId,
        auto.requestId);
      assert.equal(requests.getReleaseControl(manual.requestId, 1_140).mode, 'manual');
      assert.equal(acquisitions.reserve({ requestId: manual.requestId, candidate: { ...candidate, guid: 'manual-child' },
        episodeIds: [401], nowMs: 1_141 }).reason, 'selected_extra_waiting');
      const childCandidate = { ...candidate, guid: 'auto-child' };
      const child = acquisitions.reserve({ requestId: auto.requestId, candidate: childCandidate,
        episodeIds: [301], nowMs: 1_142 });
      assert.equal(child.state, 'reserved');
      const readChild = () => requests.getRequestGroup(7, saved.id).extras[0];
      assert.equal(readChild().packEligible, true);
      assert.equal(readChild().childAcquisitionStarted, false);
      acquisitions.bindPreparedTorrent({ attemptId: child.attemptId, candidate: childCandidate,
        hash: 'b'.repeat(40), nowMs: 1_143 });
      assert.equal(acquisitions.beginDispatch({ attemptId: child.attemptId, nowMs: 1_144 }).state, 'dispatch_unknown');
      assert.equal(readChild().childAcquisitionStarted, true);
    } finally { db.close(); queue.close(); acquisitions.close(); requests.close(); }
  }));

test('a partially covered OVA keeps one request and reserves only its uncovered episode', async () =>
  withPath(async dbPath => {
    const requests = openRequestLedger(dbPath);
    const acquisitions = openAcquisitionLedger(dbPath);
    const raw = new DatabaseSync(dbPath);
    try {
      const workKey = 'title:43';
      const saved = requests.submitGroup(group({ extras: [extra({ workKey }),
        extra({ workKey, key: '43-302', episodeId: 302, request: { intent: intent(43, 302) } })] })).group;
      const requestId = saved.extras[0].requestId;
      assert.equal(saved.extras[1].requestId, requestId);
      const choice = { mode: 'auto', phase: 'chosen', selection: {
        candidate: { ...candidate, guid: 'linked-work-fallback' },
        preview: { torrentHash: 'f'.repeat(40), episodeIds: [301, 302], packOwnedEpisodeIds: [],
          files: [301, 302].map(episodeId => ({ name: episodeId + '.mkv', size: 5, episodeIds: [episodeId] })) },
      } };
      assert.equal(requests.updateReleaseControl(requestId, 0, choice, 1_100).state, 'updated');
      const attemptId = reserveGroupPack(acquisitions, saved);
      raw.exec('BEGIN IMMEDIATE');
      const result = bindSelectedGroupPack(raw, { requestId: saved.parentRequestId, groupId: saved.id,
        attemptId, bonusFiles: [selectedFile], expectedKeys: ['43-301', '43-302'], nowMs: 1_120 });
      assert.deepEqual(result, { state: 'pack_bound', coveredCount: 1 });
      raw.exec('COMMIT');
      assert.deepEqual(requests.getRequestGroup(7, saved.id).extras.map(row => row.packAttemptId), [attemptId, null]);
      assert.deepEqual(requests.getRequest(requestId).packOwnedEpisodeIds, [301]);
      const control = requests.getReleaseControl(requestId, 1_125);
      assert.equal(control.phase, 'consumed');
      assert.equal(requests.updateReleaseControl(requestId, control.revision, choice, 1_125).reason,
        'stale_release_selection');
      const reserve = episodeIds => acquisitions.reserve({
        requestId, episodeIds, candidate: { ...candidate, guid: 'linked-work-fallback' }, nowMs: 1_130,
      });
      assert.equal(reserve([301, 302]).reason, 'selected_extra_waiting');
      assert.equal(reserve([302]).state, 'reserved');
    } finally { raw.close(); acquisitions.close(); requests.close(); }
  }));

test('upgrading a saved Manual season releases its queued Auto extra without replacing either request', async () =>
  withPath(async dbPath => {
    const legacy = openRequestLedger(dbPath);
    let saved, seasonChoice;
    try {
      saved = legacy.submitGroup(group({ parentMode: 'manual' })).group;
      assert.equal(saved.packState, 'searching');
      const choice = { mode: 'manual', phase: 'chosen', selection: {
        candidate: { ...candidate, guid: 'exact-season', title: 'Season pack' },
        preview: { torrentHash: '1'.repeat(40), episodeIds: [201],
          files: [{ name: 'Season - 01.mkv', size: 1000, episodeIds: [201] }] } } };
      assert.equal(legacy.updateReleaseControl(saved.parentRequestId, 1, choice, 1_001).state, 'updated');
      seasonChoice = legacy.getReleaseControl(saved.parentRequestId, 1_002);
    } finally { legacy.close(); }
    for (let restart = 0; restart < 2; restart++) {
      const requests = openRequestLedger(dbPath, { independentExtraRequests: true });
      const acquisition = openAcquisitionLedger(dbPath);
      const queue = openAcquisitionRequestQueue(dbPath);
      try {
        const childId = saved.extras[0].requestId;
        const extra = queue.claimNext({ nowMs: 1_002 + restart, priorityRequestId: childId });
        if (restart === 0) assert.equal(extra.requestId, childId);
        assert.equal(requests.countRequests(), 2);
        assert.deepEqual(requests.getReleaseControl(saved.parentRequestId, 1_004), seasonChoice);
        assert.equal(requests.getRequestGroup(7, saved.id).extras[0].requestId, childId);
        assert.deepEqual(requests.getRequest(childId).episodeIds, [301]);
      } finally { queue.close(); acquisition.close(); requests.close(); }
    }
  }));
