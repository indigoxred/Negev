import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTitleCheckLedger } from '../src/availability/title-check-ledger.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { createFileProofInvalidator } from '../src/availability/file-proof-invalidator.mjs';
import { openAvailabilityScope } from '../src/availability/availability-scope.mjs';
import { setup } from './helpers/handover-multipart-harness.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'negev-reused-title-check-'));
  const path = join(dir, 'negev.sqlite');
  const db = new DatabaseSync(path);
  const files = openFileProofLedger(path, { positiveLifetimeMs: 60_000, now: () => 10 });
  const jobs = openTitleCheckLedger(path, {
    cachedAvailable: (target) => files.getCurrent(target).state === 'available',
  });
  const scope = openAvailabilityScope(path);
  t.after(async () => { scope.close(); jobs.close(); files.close(); db.close();
    await rm(dir, { recursive: true, force: true }); });
  const source = (serverIdentity) => ({
    serverIdentity, episodeLibraryIds: [102], movieLibraryIds: [],
    shokoMount: { appRoot: '/shoko', localRoot: dir },
    plexMounts: [{ appRoot: '/plex', localRoot: dir }], observedMs: 1,
  });
  scope.reconcile(source('before'));
  const title = { anidbId: 42 };
  const seed = (episodeId, fileId, ratingKey, partId, checkedMs = 1) => {
    assert.equal(files.observe({ ...title, episodeId, checkedMs,
      proof: { fileId, libraryId: 102, ratingKey, partId } }).state, 'recorded');
  };
  const start = () => {
    jobs.start({ ...title, nowMs: 3 });
    const claim = jobs.claimNext({ nowMs: 4 });
    assert.equal(jobs.recordPage({ claim, detail: { ...title, state: 'details',
      kind: 'series', page: 1, total: 3, nextPage: null, episodes: [
        { id: 1001, type: 'Episode' }, { id: 1002, type: 'Special' }, { id: 1003, type: 'Credit' },
      ] }, checkedMs: 5 }).state, 'recorded_page');
    assert.equal(progress().reusedCount, 2);
  };
  const progress = () => jobs.getProgress({ ...title, nowMs: 7 });
  return { db, jobs, files, seed, start, progress, title, scope, source };
}

for (const [label, invalidate] of [
  ['Shoko file', (proofs) => proofs.invalidateFile(51)],
  ['one episode of a shared Shoko file', (proofs, title) =>
    proofs.invalidateEpisodeFile({ ...title, episodeId: 1001 }, 51)],
  ['Plex card', (proofs) => proofs.invalidateCard(102, 987)],
  ['one Plex card part', (proofs) => proofs.reconcileCardParts(102, 987, [772], 'previous', 'fresh')],
]) {
  test(`a withdrawn ${label} reopens a reused title-check entry without disturbing other proof`, async (t) => {
    const { db, jobs, files, seed, start, progress, title } = await fixture(t);
    seed(1001, 51, 987, 772);
    seed(1002, 51, 987, 773);
    seed(1002, 52, 988, 774, 2);
    start();
    db.exec('BEGIN IMMEDIATE');
    try {
      invalidate(createFileProofInvalidator(db), title);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    assert.equal(files.getCurrent({ ...title, episodeId: 1001 }).state, 'unknown');
    assert.equal(files.getCurrent({ ...title, episodeId: 1002 }).state, 'available');
    // Inventory's after-commit notification also invalidates title-check
    // results for affected episodes, even when a separate file survives.
    jobs.invalidateTarget({ ...title, episodeId: 1002, observedMs: 7 });
    assert.equal(progress().state, 'checking');
    assert.equal(progress().reusedCount, 1);
    assert.equal(progress().runAvailableCount, 1);
    const claim = jobs.claimNext({ nowMs: 8 });
    assert.equal(claim.episodeId, 1001);
    assert.equal(jobs.recordTarget({ claim, status: 'unknown', checkedMs: 9 }).state,
      'recorded_target');
    assert.equal(progress().state, 'done');
    assert.equal(progress().checkedCount, 2);
    assert.equal(progress().reusedCount, 1);
  });
}

test('changing the verified Library scope clears reuse and keeps credits outside a title check', async (t) => {
  const { db, seed, start, progress, jobs, scope, source } = await fixture(t);
  seed(1001, 51, 987, 772);
  seed(1002, 52, 988, 774);
  start();
  scope.reconcile(source('after'));
  assert.equal(progress().state, 'checking');
  assert.equal(progress().checkedCount, 0);
  assert.equal(progress().reusedCount, 0);
  assert.equal(db.prepare('SELECT state FROM title_check_targets WHERE episode_id=1003').get().state, 'unknown');
  assert.equal(jobs.claimNext({ nowMs: 8 }).episodeId, 1002);
});

test('an authenticated coverage contradiction rechecks a cached multipart entry after restart', async (t) => {
  const harness = await setup();
  t.after(() => harness.finish());
  const titleRoute = '/api/catalogue/42/title-check';
  for (const fileId of [51, 52]) await harness.s.refreshShokoFile(fileId);
  harness.clock(600);
  await harness.s.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
  for (let turn = 0; turn < 6; turn++) await harness.s.tickFileBackfill();
  assert.equal((await harness.counts()).library, 1);
  const session = await harness.s.app.inject({ url: '/api/session', headers: harness.headers });
  const start = await harness.s.app.inject({ method: 'POST', url: titleRoute, payload: {},
    headers: { ...harness.headers, origin: 'http://localhost:3000',
      'x-negev-csrf': session.json().csrfToken } });
  assert.equal(start.statusCode, 202, start.body);
  assert.equal((await harness.s.tickTitleCheck()).state, 'page_loaded');
  assert.equal((await harness.s.tickTitleCheck()).state, 'idle');
  const progress = async () => {
    const response = await harness.s.app.inject({ url: titleRoute, headers: harness.headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  assert.equal((await progress()).reusedCount, 1);
  const originalStart = harness.x.files[1].Release.CrossReferences[0].PercentageStart;
  harness.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
  harness.clock(700);
  assert.equal((await harness.api()).state, 'unknown');
  await harness.reopen();
  assert.equal((await harness.counts()).library, 0);
  const waiting = await progress();
  assert.equal(waiting.state, 'checking');
  assert.equal(waiting.reusedCount, 0);
  // The coverage gap keeps the old result withdrawn. Incomplete provider
  // evidence still defers the retry rather than inventing a final result.
  assert.equal((await harness.s.tickTitleCheck()).state, 'deferred');
  assert.equal((await progress()).runAvailableCount, 0);
  harness.x.files[1].Release.CrossReferences[0].PercentageStart = originalStart;
  harness.clock(301_000);
  assert.equal((await harness.s.tickTitleCheck()).state, 'target_checked');
  assert.equal((await progress()).runAvailableCount, 1);
  assert.equal((await harness.counts()).library, 1);
});

test('a successful forced title check renews durable multipart Library proof before its old deadline', async t => {
  const harness = await setup();
  t.after(() => harness.finish());
  const route = '/api/catalogue/42/title-check';
  for (const fileId of [51, 52]) await harness.s.refreshShokoFile(fileId);
  harness.clock(600);
  await harness.s.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
  for (let turn = 0; turn < 6; turn++) await harness.s.tickFileBackfill();
  assert.equal((await harness.counts()).library, 1);

  harness.clock(10_000);
  const session = await harness.s.app.inject({ url: '/api/session', headers: harness.headers });
  const start = await harness.s.app.inject({ method: 'POST', url: route,
    payload: { force: true }, headers: { ...harness.headers, origin: 'http://localhost:3000',
      'x-negev-csrf': session.json().csrfToken } });
  assert.equal(start.statusCode, 202, start.body);
  assert.equal((await harness.s.tickTitleCheck()).state, 'page_loaded');
  const result = await harness.s.tickTitleCheck();
  assert.equal(result.state, 'target_checked', JSON.stringify(result));
  harness.clock(1_800_601);
  assert.equal((await harness.counts()).library, 1);
  assert.equal((await harness.counts()).detail, 1);
});
