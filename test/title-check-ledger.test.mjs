import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { openTitleCheckLedger } from '../src/availability/title-check-ledger.mjs';

const cleanup = [];
afterEach(async () => Promise.all(cleanup.splice(0).map((dir) => rm(dir,
  { recursive: true, force: true }))));
async function ledger() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-title-check-'));
  cleanup.push(dir);
  const dbPath = path.join(dir, 'negev.sqlite');
  return { dbPath, job: openTitleCheckLedger(dbPath) };
}
const detail = ({ page = 1, ids = [1001, 1002], total = ids.length,
  nextPage = null } = {}) => ({ state: 'details', anidbId: 42,
  kind: 'series', page, total, nextPage,
  episodes: ids.map((id) => ({ id })) });

test('two users share one durable title check and a restart resumes it', async () => {
  const { dbPath, job } = await ledger();
  assert.deepEqual(job.start({ anidbId: 42, nowMs: 1 }),
    { state: 'queued', generation: 1 });
  assert.deepEqual(job.start({ anidbId: 42, nowMs: 2 }),
    { state: 'shared', generation: 1 });
  const page = job.claimNext({ nowMs: 3 });
  assert.deepEqual({ state: page.state, page: page.page },
    { state: 'claimed_page', page: 1 });
  assert.deepEqual(job.recordPage({ claim: page, detail: detail(),
    checkedMs: 4 }), { state: 'recorded_page' });
  job.close();
  const reopened = openTitleCheckLedger(dbPath);
  const target = reopened.claimNext({ nowMs: 5 });
  assert.deepEqual({ state: target.state, episodeId: target.episodeId },
    { state: 'claimed_target', episodeId: 1001 });
  assert.deepEqual(reopened.recordTarget({ claim: target,
    status: 'available', checkedMs: 6 }), { state: 'recorded_target' });
  assert.equal(reopened.getProgress({ anidbId: 42,
    nowMs: 7 }).checkedCount, 1);
  reopened.close();
});

test('a crashed claim is retried after its lease; stale result is rejected', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const stale = job.claimNext({ nowMs: 2 });
  assert.deepEqual(job.claimNext({ nowMs: 3 }), { state: 'idle' });
  const current = job.claimNext({ nowMs: 2 + 10 * 60_000 });
  assert.equal(current.state, 'claimed_page');
  assert.deepEqual(job.recordPage({ claim: stale, detail: detail(),
    checkedMs: 2 + 10 * 60_000 }),
  { state: 'held', reason: 'stale_claim' });
  assert.deepEqual(job.recordPage({ claim: current, detail: detail(),
    checkedMs: 2 + 10 * 60_000 + 1 }), { state: 'recorded_page' });
  job.close();
});

test('invalidation during a claimed target rejects its old positive and rechecks', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const stale = job.claimNext({ nowMs: 4 });
  assert.deepEqual(job.invalidateTarget({ anidbId: 42, episodeId: 1001,
    observedMs: 5 }), { state: 'queued' });
  assert.deepEqual(job.recordTarget({ claim: stale, status: 'available',
    checkedMs: 6 }), { state: 'held', reason: 'stale_claim' });
  assert.deepEqual(job.getTargetStatus({ anidbId: 42, episodeId: 1001,
    nowMs: 7 }), { state: 'unknown' });
  const fresh = job.claimNext({ nowMs: 8 });
  assert.equal(fresh.episodeId, 1001);
  assert.notEqual(fresh.version, stale.version);
  assert.deepEqual(job.recordTarget({ claim: fresh, status: 'available',
    checkedMs: 9 }), { state: 'recorded_target' });
  job.close();
});

test('page identity and total must remain stable across catalogue pages', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const first = job.claimNext({ nowMs: 2 });
  assert.deepEqual(job.recordPage({ claim: first,
    detail: detail({ ids: [1001], total: 2, nextPage: 2 }),
    checkedMs: 3 }), { state: 'recorded_page' });
  const second = job.claimNext({ nowMs: 4 });
  assert.equal(second.page, 2);
  assert.deepEqual(job.recordPage({ claim: second,
    detail: detail({ page: 2, ids: [1001], total: 2 }),
    checkedMs: 5 }), { state: 'held', reason: 'catalogue_changed' });
  assert.equal(job.getProgress({ anidbId: 42, nowMs: 6 }).state, 'held');
  job.close();
});

test('finished positive results expire without turning Unknown into Missing', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const target = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: target, status: 'available', checkedMs: 5 });
  assert.deepEqual(job.getProgress({ anidbId: 42, nowMs: 6 }),
    { state: 'done', generation: 1, totalCount: 1, checkedCount: 1,
      recentAvailableCount: 1, lastVerifiedAvailableCount: 1, runAvailableCount:1, reusedCount:0 });
  assert.deepEqual(job.getTargetStatus({ anidbId: 42,
    episodeId: 1001, nowMs: 6 }), { state: 'available' });
  assert.deepEqual(job.getRecentAvailableIds({ anidbId: 42,
    nowMs: 6 }), [1001]);
  assert.equal(job.getProgress({ anidbId: 42,
    nowMs: 30 * 60_000 + 6 }).recentAvailableCount, 0);
  assert.deepEqual(job.getTargetStatus({ anidbId: 42,
    episodeId: 1001, nowMs: 30 * 60_000 + 6 }),
  { state: 'previously_available' });
  assert.deepEqual(job.getRecentAvailableIds({ anidbId: 42,
    nowMs: 30 * 60_000 + 6 }), []);
  assert.deepEqual(job.start({ anidbId: 42, nowMs: 30 * 60_000 + 7 }),
    { state: 'queued', generation: 2 });
  job.close();
});

test('a long healthy title retains honest last-verified coverage after early proofs age', async () => {
  const { job } = await ledger();
  const ids = Array.from({ length: 31 }, (_, index) => 1001 + index);
  job.start({ anidbId: 42, nowMs: 0 });
  const page = job.claimNext({ nowMs: 1 });
  job.recordPage({ claim: page, detail: detail({ ids }), checkedMs: 2 });
  for (let index = 0; index < ids.length; index++) {
    const checkedMs = (index + 1) * 60_000;
    const claim = job.claimNext({ nowMs: checkedMs });
    assert.equal(claim.episodeId, ids[index]);
    job.recordTarget({ claim, status: 'available', checkedMs });
  }
  const progress = job.getProgress({ anidbId: 42, nowMs: 31 * 60_000 });
  assert.equal(progress.state, 'done');
  assert.equal(progress.checkedCount, 31);
  assert.equal(progress.recentAvailableCount, 30);
  assert.equal(progress.lastVerifiedAvailableCount, 31);
  assert.deepEqual(job.getTargetStatus({ anidbId: 42,
    episodeId: ids[0], nowMs: 31 * 60_000 }),
  { state: 'previously_available' });
  job.close();
});

test('rechecking a title preserves fresh proof until a new result replaces it', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const firstPage = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: firstPage, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const firstTarget = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: firstTarget, status: 'available', checkedMs: 5 });
  assert.deepEqual(job.start({ anidbId: 42, nowMs: 6 }),
    { state: 'queued', generation: 2 });
  assert.deepEqual(job.getTargetStatus({ anidbId: 42,
    episodeId: 1001, nowMs: 7 }), { state: 'available' });
  assert.deepEqual(job.getRecentAvailableIds({ anidbId: 42, nowMs: 7 }), [1001]);
  const nextPage = job.claimNext({ nowMs: 8 });
  job.recordPage({ claim: nextPage, detail: detail({ ids: [1001] }), checkedMs: 9 });
  const nextTarget = job.claimNext({ nowMs: 10 });
  job.recordTarget({ claim: nextTarget, status: 'unknown', checkedMs: 11 });
  assert.deepEqual(job.getTargetStatus({ anidbId: 42,
    episodeId: 1001, nowMs: 12 }), { state: 'unknown' });
  job.close();
});

test('a file change withdraws proof even while the next title page is loading', async () => {
  const { dbPath, job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const target = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: target, status: 'available', checkedMs: 5 });
  job.start({ anidbId: 42, nowMs: 6 });
  job.close();
  const reopened = openTitleCheckLedger(dbPath);
  assert.deepEqual(reopened.getTargetStatus({ anidbId: 42,
    episodeId: 1001, nowMs: 7 }), { state: 'available' });
  assert.deepEqual(reopened.invalidateTarget({ anidbId: 42,
    episodeId: 1001, observedMs: 8 }), { state: 'queued' });
  assert.deepEqual(reopened.getRecentAvailableIds({ anidbId: 42,
    nowMs: 9 }), []);
  reopened.close();
});

test('changed catalogue drops proof for an episode absent from its next page set', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const target = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: target, status: 'available', checkedMs: 5 });
  job.start({ anidbId: 42, nowMs: 6 });
  const replacement = job.claimNext({ nowMs: 7 });
  job.recordPage({ claim: replacement, detail: detail({ ids: [1002] }), checkedMs: 8 });
  assert.deepEqual(job.getRecentAvailableIds({ anidbId: 42, nowMs: 9 }), []);
  job.close();
});

test('malformed or oversized catalogue page becomes held without partial targets', async () => {
  for (const invalid of [null, { state: 'unavailable' },
    detail({ ids: [1001], total: 10_001 }),
    detail({ ids: [0] }),
    detail({ ids: [], total: 1, nextPage: 2 })]) {
    const { job } = await ledger();
    job.start({ anidbId: 42, nowMs: 1 });
    const page = job.claimNext({ nowMs: 2 });
    assert.deepEqual(job.recordPage({ claim: page, detail: invalid,
      checkedMs: 3 }), { state: 'held', reason: 'catalogue_changed' });
    assert.equal(job.getProgress({ anidbId: 42, nowMs: 4 }).checkedCount, 0);
    job.close();
  }
});

test('a result from an earlier generation cannot overwrite a restarted title', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const old = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: old, status: 'unknown', checkedMs: 5 });
  job.start({ anidbId: 42, nowMs: 6 });
  assert.deepEqual(job.recordTarget({ claim: old,
    status: 'available', checkedMs: 7 }),
  { state: 'held', reason: 'stale_claim' });
  assert.equal(job.getProgress({ anidbId: 42, nowMs: 8 }).generation, 2);
  job.close();
});

test('a Shoko file change withdraws its recent positive and rechecks it', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const target = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: target, status: 'available', checkedMs: 5 });
  assert.deepEqual(job.invalidateTarget({ anidbId: 42,
    episodeId: 1001, observedMs: 4 }), { state: 'unchanged' });
  assert.deepEqual(job.invalidateTarget({ anidbId: 42,
    episodeId: 1001, observedMs: 6 }), { state: 'queued' });
  assert.deepEqual(job.getProgress({ anidbId: 42, nowMs: 7 }),
    { state: 'checking', generation: 1, totalCount: 1,
      checkedCount: 0, recentAvailableCount: 0,
      lastVerifiedAvailableCount: 0, runAvailableCount:0, reusedCount:0 });
  assert.equal(job.claimNext({ nowMs: 7 }).episodeId, 1001);
  job.close();
});

test('a change in the same clock millisecond cannot leave a positive visible', async () => {
  const { job } = await ledger();
  job.start({ anidbId: 42, nowMs: 1 });
  const page = job.claimNext({ nowMs: 2 });
  job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 });
  const target = job.claimNext({ nowMs: 4 });
  job.recordTarget({ claim: target, status: 'available', checkedMs: 5 });
  assert.deepEqual(job.invalidateTarget({ anidbId: 42,
    episodeId: 1001, observedMs: 5 }), { state: 'queued' });
  assert.deepEqual(job.getTargetStatus({ anidbId: 42,
    episodeId: 1001, nowMs: 5 }), { state: 'unknown' });
  job.close();
});

test('forcing a pending ordinary run replaces its cache policy and fences the earlier claim', async () => {
  const { dbPath, job } = await ledger();
  try {
    job.start({ anidbId: 42, nowMs: 1 });
    const old = job.claimNext({ nowMs: 2 });
    assert.deepEqual(job.start({ anidbId: 42, force: true, nowMs: 3 }),
      { state: 'queued', generation: 2 });
    assert.deepEqual(job.recordPage({ claim: old, detail: detail(), checkedMs: 4 }),
      { state: 'held', reason: 'stale_claim' });
    assert.equal(job.start({ anidbId: 42, force: true, nowMs: 5 }).state, 'shared');
  } finally { job.close(); }
  const reopened = openTitleCheckLedger(dbPath, { cachedAvailable: () => true });
  try {
    const fresh = reopened.claimNext({ nowMs: 6 });
    reopened.recordPage({ claim: fresh, detail: detail(), checkedMs: 7 });
    assert.equal(reopened.claimNext({ nowMs: 8 }).state, 'claimed_target');
    assert.equal(reopened.getProgress({ anidbId: 42, nowMs: 8 }).reusedCount, 0);
  } finally { reopened.close(); }
});

test('a waiting title gets a turn after the oldest title loads one page, including across restart', async () => {
  const { dbPath, job } = await ledger();
  try {
    job.start({ anidbId: 42, nowMs: 1, force: true });
    job.start({ anidbId: 43, nowMs: 2, force: true });
    const first = job.claimNext({ nowMs: 3 });
    assert.equal(first.anidbId, 42);
    job.recordPage({ claim: first, detail: detail({ total: 3, nextPage: 2 }), checkedMs: 4 });
  } finally { job.close(); }
  const reopened = openTitleCheckLedger(dbPath);
  try {
    assert.equal(reopened.claimNext({ nowMs: 5 }).anidbId, 43);
  } finally { reopened.close(); }
});

test('historical checks with no saved scope do not count unclassified misses as missing episodes', async () => {
  const { dbPath, job } = await ledger();
  try {
    job.start({ anidbId: 42, nowMs: 1 });
    const page = job.claimNext({ nowMs: 2 });
    assert.equal(job.recordPage({ claim: page, detail: detail({ ids: [1001] }), checkedMs: 3 }).state,
      'recorded_page');
    const target = job.claimNext({ nowMs: 4 });
    job.recordTarget({ claim: target, status: 'unknown', checkedMs: 5 });
    assert.equal(job.listWork(5)[0].withoutProof, 1);
    const old = new DatabaseSync(dbPath);
    try { old.exec('ALTER TABLE title_check_targets DROP COLUMN scope_known'); }
    finally { old.close(); }
  } finally { job.close(); }
  const reopened = openTitleCheckLedger(dbPath);
  try {
    const [summary] = reopened.listWork(6);
    assert.equal(summary.unscopedEntries, 1);
    assert.equal(summary.withoutProof, 0);
    assert.equal(reopened.getProgress({ anidbId: 42, nowMs: 6 }).unscopedEntries, 1);
  } finally { reopened.close(); }
});

test('admin separates regular checks from Specials, excludes credits and dates the run', async () => {
  const {job}=await ledger();
  try {
    job.start({anidbId:42,nowMs:100});
    const page=job.claimNext({nowMs:101});
    const roster=detail({ids:[1001,1002,1003]});
    roster.episodes.forEach((e,i)=>{e.type=['Episode','Special','Credits'][i];});
    job.recordPage({claim:page,detail:roster,checkedMs:102});
    const claim=job.claimNext({nowMs:103});
    job.recordTarget({claim,status:'unknown',checkedMs:104});
    const [view]=job.listWork(105);
    assert.deepEqual([view.requestedMs,view.totalCount,view.regularTotal,view.specialTotal,
      view.specialChecked,view.regularChecked,view.specialMisses,view.regularMisses],[100,2,1,1,1,0,1,0]);
  } finally { job.close(); }
});

test('Admin distinguishes a historical check from current episode coverage', async()=>{
  const {checkSummary}=await import('../src/web/public/admin-controller.mjs');
  const record={state:'complete',totalCount:53,regularTotal:28,regularChecked:28,
    specialTotal:25,specialChecked:25,specialMisses:25,regularMisses:0};
  assert.equal(checkSummary(record),'Episodes 28/28 checked · Specials 25/25 checked (25 without a match)');
  assert.match(checkSummary({...record,unscopedEntries:53}),/separate episode and Special counts unavailable/);
});
