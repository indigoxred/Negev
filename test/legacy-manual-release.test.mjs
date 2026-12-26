import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { createAcquisitionRequestProcessor } from '../src/acquisition/acquisition-request-processor.mjs';
import { openHandoffLedger } from './helpers/historical-handoff-ledger.mjs';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openRequestProgress } from '../src/requests/request-progress.mjs';
import { requestNeedsReleaseChoice } from '../src/web/public/request-progress-text.mjs';
import { materializeHistoricalCode } from '../tools/historical-code.mjs';

const now = 1010;
const candidate = episode => ({ indexerId: 7, guid: `release-${episode}`,
  title: `[ExampleGroup] Example - 0${episode} (1080p)`, size: 1000, seeders: 10, evidence: 'unverified' });
const preview = episode => ({ state: 'preflight', anidbId: 42, torrentHash: String(episode).repeat(40),
  episodeIds: [1000 + episode], files: [{ name: `Example - 0${episode}.mkv`, size: 1000, episodeIds: [1000 + episode] }] });
const detail = { state: 'details', complete: true, total: 2, page: 1, anidbId: 42, title: 'Example',
  kind: 'series', restricted: false, episodes: [{ id: 1001, number: 1, type: 'Episode' },
    { id: 1002, number: 2, type: 'Episode' }] };

async function history(t, tag) {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-legacy-manual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = ['src/requests/request-ledger.mjs', 'src/acquisition/acquisition-ledger.mjs',
    'src/acquisition/release-selection.mjs', 'src/acquisition/acquisition-request-processor.mjs'];
  await materializeHistoricalCode({ repo: process.cwd(), output: root, tag, roots: modules });
  const [requests, acquisitions, selection, processor] = await Promise.all(modules.map(module =>
    import(pathToFileURL(path.join(root, module)))));
  return { root, requests, acquisitions, selection, processor };
}

function picker(create, requests, episode, clock) {
  return create({ requests, now: () => clock,
    discoverCandidates: async () => ({ state: 'candidates', releaseState: 'airing', items: [candidate(episode)] }),
    previewCandidate: async () => preview(episode),
    readPublicCoverage: async () => ({ availableEpisodeIds: [], uncertainEpisodeIds: [] }) });
}

function reserve(acquisitions, requestId, chosen, nowMs) {
  const { candidate, preview } = chosen;
  const hash = preview.torrentHash;
  const reserved = acquisitions.reserve({ requestId, candidate, episodeIds: preview.episodeIds,
    plannedFiles: preview.files, preparedHash: hash, nowMs });
  assert.equal(reserved.state, 'reserved', JSON.stringify(reserved));
  const { attemptId } = reserved;
  assert.equal(acquisitions.bindPreparedTorrent({ attemptId, candidate, hash, nowMs }).state, 'prepared');
  assert.equal(acquisitions.recordFilePlan({ attemptId, hash, plannedFiles: preview.files, nowMs }).state, 'planned');
  return attemptId;
}

async function oldRequest(source, scenario, { mode = 'manual', leftover, alreadyPlayable = false, bonus = false } = {}) {
  const dbPath = path.join(source.root, `${scenario}.sqlite`);
  const requests = source.requests.openRequestLedger(dbPath);
  const acquisitions = source.acquisitions.openAcquisitionLedger(dbPath);
  try {
    const { requestId } = requests.submit({ requesterId: 1, requestKey: scenario,
      intent: { state: 'ready', anidbId: 42, kind: 'series', title: 'Example',
        episodeIds: [1001, 1002], monitorFuture: false }, nowMs: 1000 });
    const release = picker(source.selection.createReleaseSelection, requests, 1, 1001);
    const selecting = release.begin(requestId, mode, 0);
    assert.equal(selecting.state, 'updated');
    const { revision } = selecting.control;
    const choice = mode === 'manual'
      ? await release.choose(requestId, (await release.search(requestId)).items[0].token, revision)
      : await release.auto(requestId, revision);
    assert.equal(choice.control.phase, 'chosen', JSON.stringify(choice));
    let originalId;
    if (alreadyPlayable) {
      const process = source.processor.createAcquisitionRequestProcessor({
        readRequest: id => requests.getRequest(id), readReleaseControl: (id, at) => requests.getReleaseControl(id, at),
        consumeReleaseChoice: (id, revision) => requests.consumeReleaseChoice(id, revision),
        loadDetail: async () => detail,
        readPublicCoverage: async () => ({ targetCount: 2, verifiedTargets: 1, availableEpisodeIds: [1001] }),
        discoverCandidates: async () => ({ state: 'candidates', requestId, anidbId: 42, items: [] }),
        previewCandidate: async () => { throw new Error('No candidate to inspect'); },
        submitCandidate: async () => { throw new Error('No candidate to submit'); }, now: () => 1002 });
      assert.equal((await process({ requestId })).reason, 'no_release_candidates');
    } else {
      originalId = reserve(acquisitions, requestId, choice.control.selection, 1002);
      assert.equal(acquisitions.beginDispatch({ attemptId: originalId, nowMs: 1003 }).sendNow, true);
      assert.equal(acquisitions.recordTorrent({ attemptId: originalId, hash: preview(1).torrentHash, nowMs: 1004 }).state,
        'torrent_observed');
      assert.equal(requests.consumeReleaseChoice(requestId, choice.control.revision), true);
    }
    const consumed = requests.getReleaseControl(requestId, 1005);
    assert.equal(consumed.mode, 'auto');
    assert.equal(consumed.phase, 'consumed');

    let leftoverId;
    if (leftover) {
      if (leftover === 'unbound') {
        const result = acquisitions.reserve({requestId,candidate:candidate(2),episodeIds:[1002],nowMs:1005});
        assert.equal(result.state,'reserved');
        return {dbPath,requestId,originalId,leftoverId:result.attemptId,consumed};
      }
      leftoverId = reserve(acquisitions, requestId, { candidate: candidate(2), preview: preview(2) }, 1005);
      if (bonus) {
        const result = acquisitions.recordBonusPlan({ attemptId: leftoverId, hash: preview(2).torrentHash, nowMs: 1005,
          files: [{ name: 'Extras/Bonus.mkv', size: 200, anidbId: 42, episodeIds: [2021],
            kind: 'special', evidence: 'shoko_filename_prediction' }] });
        assert.equal(result.state, 'planned');
      }
      if (leftover !== 'reserved') {
        assert.equal(acquisitions.beginDispatch({ attemptId: leftoverId, nowMs: 1006 }).sendNow, true);
      }
      if (['torrent_observed', 'started'].includes(leftover)) {
        assert.equal(acquisitions.recordTorrent({ attemptId: leftoverId, hash: preview(2).torrentHash, nowMs: 1007 }).state,
          'torrent_observed');
      }
      if (leftover === 'started') {
        assert.equal(acquisitions.beginStart({ attemptId: leftoverId, hash: preview(2).torrentHash,
          manifestDigest: 'a'.repeat(64), nowMs: 1008 }).sendNow, true);
      }
    }
    return { dbPath, requestId, originalId, leftoverId, consumed };
  } finally {
    acquisitions.close();
    requests.close();
  }
}

function upgrade(t, dbPath) {
  const requests = openRequestLedger(dbPath);
  const acquisitions = openAcquisitionLedger(dbPath);
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); acquisitions.close(); requests.close(); });
  return { requests, acquisitions, db };
}

test('switching saved Manual episodes releases only superseded reservations with no possible Add', async t => {
  const historical = await history(t, 'v0.0.399');
  for (const scenario of ['upgraded after replacement', 'replace after upgrade', 'ambiguous Add', 'same episode']) {
    await t.test(scenario, async () => {
      const dbPath = path.join(historical.root, scenario + '.sqlite');
      let requests = historical.requests.openRequestLedger(dbPath);
      let acquisition = historical.acquisitions.openAcquisitionLedger(dbPath);
      const { requestId } = requests.submit({ requesterId: 1, requestKey: 'original',
        intent: { state: 'ready', anidbId: 42, kind: 'series', title: 'Example',
          episodeIds: [1001, 1002], monitorFuture: false }, nowMs: 1000 });
      const choose = async (makePicker, episode) => {
        const release = picker(makePicker, requests, episode, 1008);
        const current = requests.getReleaseControl(requestId, 1008);
        const editing = release.begin(requestId, 'manual', current.revision);
        if (editing.state !== 'updated') return editing;
        return release.choose(requestId, (await release.search(requestId)).items[0].token, editing.control.revision);
      };
      const reopen = () => {
        acquisition.close();
        requests.close();
        requests = openRequestLedger(dbPath);
        acquisition = openAcquisitionLedger(dbPath);
      };
      try {
        const initial = await choose(historical.selection.createReleaseSelection, 1);
        assert.equal(initial.state, 'updated');
        const originalId = reserve(acquisition, requestId, initial.control.selection, 1008);
        if (scenario === 'ambiguous Add') {
          assert.equal(acquisition.beginDispatch({ attemptId: originalId, nowMs: 1008 }).sendNow, true);
        }
        if (scenario === 'upgraded after replacement') {
          assert.equal((await choose(historical.selection.createReleaseSelection, 2)).state, 'updated');
          assert.equal(acquisition.getAttempt(originalId).status, 'reserved');
        }
        reopen();
        if (scenario !== 'upgraded after replacement') {
          const outcome = await choose(createReleaseSelection, scenario === 'same episode' ? 1 : 2);
          if (scenario === 'ambiguous Add') {
            assert.equal(outcome.reason, 'release_already_processing');
            assert.equal(acquisition.getAttempt(originalId).status, 'dispatch_unknown');
            return;
          }
          assert.equal(outcome.state, 'updated');
        }
        if (scenario === 'same episode') {
          assert.equal(acquisition.getAttempt(originalId).status, 'reserved');
          return;
        }
        assert.equal(acquisition.getAttempt(originalId).status, 'released_pre_dispatch');
        reopen();
        assert.equal(acquisition.getAttempt(originalId).status, 'released_pre_dispatch');
        assert.equal(acquisition.beginDispatch({ attemptId: originalId, nowMs: 1020 }).sendNow, undefined);
        const member = requests.submit({ requesterId: 2, requestKey: 'other-member',
          intent: { state: 'ready', anidbId: 42, kind: 'series', title: 'Example',
            episodeIds: [1001], monitorFuture: false }, nowMs: 1021 });
        const recoveredId = reserve(acquisition, member.requestId,
          { candidate: candidate(1), preview: preview(1) }, 1022);
        assert.notEqual(recoveredId, originalId);
        assert.equal(acquisition.beginDispatch({ attemptId: recoveredId, nowMs: 1023 }).sendNow, true);
      } finally { acquisition.close(); requests.close(); }
    });
  }
});

test('v347 upgrade distinguishes a consumed filtered Manual choice from a consumed Auto choice', async t => {
  const source = await history(t, 'v0.0.347');
  for (const mode of ['manual', 'auto']) await t.test(mode, async t => {
    const { dbPath, requestId, consumed } = await oldRequest(source, mode, { mode });
    assert.equal(consumed.choiceRevision, undefined);
    assert.equal(consumed.selection.candidate.selectionPolicy?.allowUhd, mode === 'manual' ? true : undefined);
    const { requests } = upgrade(t, dbPath);
    const searches = [];
    const process = createAcquisitionRequestProcessor({ readRequest: id => requests.getRequest(id),
      readReleaseControl: (id, at) => requests.getReleaseControl(id, at),
      loadDetail: async () => detail,
      readPublicCoverage: async () => ({ targetCount: 2, verifiedTargets: 1, availableEpisodeIds: [1001] }),
      discoverCandidates: async ({ searchTargetEpisodeId }) => {
        searches.push(searchTargetEpisodeId);
        return { state: 'candidates', requestId, anidbId: 42, items: [] };
      },
      previewCandidate: async () => { throw new Error('No candidate to inspect'); },
      submitCandidate: async () => { throw new Error('No candidate to submit'); }, now: () => now });
    const outcome = await process({ requestId });
    assert.equal(requests.getReleaseControl(requestId, now).mode, mode);
    assert.equal(outcome.reason === 'release_selection_pending', mode === 'manual', JSON.stringify(outcome));
    assert.deepEqual(searches, mode === 'manual' ? [] : [1002]);
  });
});

test('a bound legacy remainder without proof for cleanup cannot dispatch after restoring Manual', async t => {
  const source = await history(t, 'v0.0.358');
  await t.test('missing the original attempt receipt', async t => {
    const { dbPath, requestId, originalId, leftoverId } = await oldRequest(source, 'stale-worker', { leftover: 'reserved' });
    const oldDb = new DatabaseSync(dbPath);
    try { oldDb.prepare('DELETE FROM acquisition_release_choices WHERE attempt_id=?').run(originalId); }
    finally { oldDb.close(); }
    const { requests, acquisitions } = upgrade(t, dbPath);
    assert.equal(requests.getReleaseControl(requestId, now).mode, 'manual');
    assert.deepEqual(acquisitions.beginDispatch({ attemptId: leftoverId, nowMs: now }),
      { state: 'held', reason: 'release_selection_pending' });
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'reserved');
  });
});

test('v358 prepared remainders allow explicit Manual or Auto while preserving the original attempt', async t => {
  const source = await history(t, 'v0.0.358');
  for (const mode of ['manual', 'auto']) await t.test(mode, async t => {
    const { dbPath, requestId, originalId, leftoverId } = await oldRequest(source, mode, { leftover: 'reserved' });
    const { requests, acquisitions, db } = upgrade(t, dbPath);
    const current = requests.getReleaseControl(requestId, now);
    assert.equal(current.mode, 'manual');
    const original = acquisitions.getAttempt(originalId);
    const originalReceipt = db.prepare('SELECT * FROM acquisition_release_choices WHERE attempt_id=?').get(originalId);
    assert.ok(originalReceipt);
    assert.equal(acquisitions.getAttempt(leftoverId).expectedHash, preview(2).torrentHash);
    assert.equal(acquisitions.getAttempt(leftoverId).torrentHash, null);
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'released_pre_dispatch');
    const handoff = openHandoffLedger(dbPath);
    const progress = openRequestProgress(dbPath);
    try {
      const item = { ...requests.getRequest(requestId), releaseSelection: current,
        progress: progress.read(requestId, { availableEpisodeIds: [1001] }) };
      assert.equal(requestNeedsReleaseChoice(item), true);
    } finally { progress.close(); handoff.close(); }

    const release = picker(createReleaseSelection, requests, 2, now);
    const selecting = release.begin(requestId, mode, current.revision);
    assert.equal(selecting.state, 'updated', JSON.stringify(selecting));
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'released_pre_dispatch');
    assert.deepEqual(acquisitions.getAttempt(originalId), original);
    assert.deepEqual(db.prepare('SELECT * FROM acquisition_release_choices WHERE attempt_id=?').get(originalId), originalReceipt);
    assert.deepEqual(acquisitions.beginDispatch({ attemptId: leftoverId, nowMs: now }),
      { state: 'held', reason: 'candidate_released' });
    const saved = mode === 'manual'
      ? await release.choose(requestId, (await release.search(requestId)).items[0].token, selecting.control.revision)
      : await release.auto(requestId, selecting.control.revision);
    assert.equal(saved.state, 'updated', JSON.stringify(saved));
    const attemptId = reserve(acquisitions, requestId, saved.control.selection, now);
    assert.notEqual(attemptId, leftoverId);
    assert.equal(acquisitions.beginDispatch({ attemptId, nowMs: now }).sendNow, true);
  });
});

test('v358 crash between reservation and binding releases the proven-unsent Manual remainder', async t => {
  const source = await history(t, 'v0.0.358');
  await t.test('unbound remainder',async t=>{
    const {dbPath,requestId,leftoverId} = await oldRequest(source,'before-bind',{leftover:'unbound'});
    const {requests,acquisitions} = upgrade(t,dbPath);
    assert.equal(acquisitions.getAttempt(leftoverId).expectedHash,null);
    assert.equal(acquisitions.getAttempt(leftoverId).status,'released_pre_dispatch');
    const release=picker(createReleaseSelection,requests,2,now);
    assert.equal(release.begin(requestId,'manual',requests.getReleaseControl(requestId,now).revision).state,'updated');
  });
});

test('v358 public playback can consume Manual before any original acquisition attempt', async t => {
  const source = await history(t, 'v0.0.358');
  for (const mode of ['manual', 'auto']) await t.test(mode, async t => {
    const { dbPath, requestId, leftoverId } = await oldRequest(source, `playable-${mode}`,
      { alreadyPlayable: true, leftover: 'reserved' });
    const { requests, acquisitions, db } = upgrade(t, dbPath);
    const current = requests.getReleaseControl(requestId, now);
    assert.equal(current.mode, 'manual');
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'released_pre_dispatch');
    assert.equal(db.prepare(`SELECT choice_attempt_id FROM acquisition_manual_continuation_releases
      WHERE attempt_id=?`).get(leftoverId).choice_attempt_id, null);
    assert.deepEqual(acquisitions.beginDispatch({ attemptId: leftoverId, nowMs: now }),
      { state: 'held', reason: 'candidate_released' });
    const release = picker(createReleaseSelection, requests, 2, now);
    const selecting = release.begin(requestId, mode, current.revision);
    assert.equal(selecting.state, 'updated', JSON.stringify(selecting));
    const saved = mode === 'manual'
      ? await release.choose(requestId, (await release.search(requestId)).items[0].token, selecting.control.revision)
      : await release.auto(requestId, selecting.control.revision);
    assert.equal(saved.state, 'updated', JSON.stringify(saved));
    const attemptId = reserve(acquisitions, requestId, saved.control.selection, now);
    assert.notEqual(attemptId, leftoverId);
    assert.equal(acquisitions.beginDispatch({ attemptId, nowMs: now }).sendNow, true);
  });
  await t.test('uncertain remainder', async t => {
    const { dbPath, requestId, leftoverId } = await oldRequest(source, 'playable-uncertain',
      { alreadyPlayable: true, leftover: 'dispatch_unknown' });
    const { requests, acquisitions } = upgrade(t, dbPath);
    assert.equal(requests.getReleaseControl(requestId, now).mode, 'manual');
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'dispatch_unknown');
    assert.deepEqual(acquisitions.beginDispatch({ attemptId: leftoverId, nowMs: now }),
      { state: 'dispatch_unknown', sendNow: false });
  });
});

test('cleanup preserves sent legacy attempts and a newer Manual reservation', async t => {
  const source = await history(t, 'v0.0.358');
  for (const scenario of ['dispatch_unknown', 'torrent_observed', 'started', 'explicit-auto', 'new-manual-choice']) await t.test(scenario, async t => {
    const { dbPath, requestId, leftoverId } = await oldRequest(source, scenario,
      scenario === 'new-manual-choice' ? undefined : scenario === 'explicit-auto'
        ? { mode: 'auto', leftover: 'reserved' } : { leftover: scenario });
    const { requests, acquisitions } = upgrade(t, dbPath);
    const release = picker(createReleaseSelection, requests, 2, now);
    let current = requests.getReleaseControl(requestId, now);
    assert.equal(current.mode, scenario === 'explicit-auto' ? 'auto' : 'manual');
    let attemptId = leftoverId;
    if (!attemptId) {
      const selecting = release.begin(requestId, 'manual', current.revision);
      const choice = await release.choose(requestId, (await release.search(requestId)).items[0].token, selecting.control.revision);
      assert.equal(choice.state, 'updated');
      current = choice.control;
      attemptId = reserve(acquisitions, requestId, current.selection, now);
      const reopened = openAcquisitionLedger(dbPath);
      try { assert.equal(reopened.getAttempt(attemptId).status, 'reserved'); }
      finally { reopened.close(); }
    }
    const attempt = acquisitions.getAttempt(attemptId);
    const start = acquisitions.getStart(attemptId);
    const readyToSend = ['new-manual-choice', 'explicit-auto'].includes(scenario);
    assert.equal(attempt.status, readyToSend ? 'reserved' :
      scenario === 'dispatch_unknown' ? 'dispatch_unknown' : 'torrent_observed');
    if (scenario === 'started') assert.equal(start.status, 'start_unknown');
    const changed = release.begin(requestId, 'auto', current.revision);
    if (scenario === 'dispatch_unknown') assert.deepEqual(changed, { state: 'held', reason: 'release_already_processing' });
    else assert.equal(changed.state, 'updated');
    assert.deepEqual(acquisitions.getAttempt(attemptId), attempt);
    assert.deepEqual(acquisitions.getStart(attemptId), start);
    const result = acquisitions.beginDispatch({ attemptId, nowMs: now });
    if (readyToSend) assert.deepEqual(result, { state: 'held', reason: 'release_selection_pending' });
    else assert.equal(result.sendNow, false);
  });
});

test('v356 upgrade releases both claims for a proven-unsent Manual remainder with a bonus', async t => {
  const source = await history(t, 'v0.0.356');
  for (const mode of ['manual', 'auto']) await t.test(mode, async t => {
    const { dbPath, requestId, originalId, leftoverId } = await oldRequest(source, mode, { leftover: 'reserved', bonus: true });
    const { requests, acquisitions, db } = upgrade(t, dbPath);
    const control = requests.getReleaseControl(requestId, now);
    assert.equal(control.mode, 'manual');
    assert.equal(acquisitions.getAttempt(originalId).status, 'torrent_observed');
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'released_pre_dispatch');
    assert.equal(db.prepare('SELECT active FROM acquisition_target_claims WHERE attempt_id=?').get(leftoverId).active, 0);
    assert.equal(db.prepare('SELECT active FROM acquisition_bonus_files WHERE attempt_id=?').get(leftoverId).active, 0);
    const release = picker(createReleaseSelection, requests, 2, now);
    assert.equal(release.begin(requestId, mode, control.revision).state, 'updated');
    assert.deepEqual(acquisitions.beginDispatch({ attemptId: leftoverId, nowMs: now }),
      { state: 'held', reason: 'candidate_released' });
  });
  await t.test('uncertain dispatch keeps both claims', async t => {
    const { dbPath, leftoverId } = await oldRequest(source, 'uncertain-bonus', { leftover: 'dispatch_unknown', bonus: true });
    const { acquisitions, db } = upgrade(t, dbPath);
    assert.equal(acquisitions.getAttempt(leftoverId).status, 'dispatch_unknown');
    assert.equal(db.prepare('SELECT active FROM acquisition_target_claims WHERE attempt_id=?').get(leftoverId).active, 1);
    assert.equal(db.prepare('SELECT active FROM acquisition_bonus_files WHERE attempt_id=?').get(leftoverId).active, 1);
  });
});
