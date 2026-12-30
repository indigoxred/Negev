import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import { checkDirectStoryRelease } from '../src/requests/story-extras.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { requestCanAutoPickFutureEpisodes } from '../src/web/public/request-progress-text.mjs';
import { fixture, release, seedLegacyBoundPack, NOW } from './helpers/season-workflow.mjs';

const TODAY = '2026-11-23';
const AFTER = '2026-11-25';
const LATER = NOW + 2 * 86_400_000;

async function switchToFuture(worker) {
  const { requests, requestId, detail, available } = worker;
  const current = requests.getReleaseControl(requestId);
  assert.equal(requests.updateReleaseControl(requestId, current.revision,
    { mode: 'manual', phase: 'selecting' }, NOW).state, 'updated');
  const selection = createReleaseSelection({ requests, now: () => NOW, today: () => TODAY,
    loadDetail: async () => detail,
    readPublicCoverage: async request => ({ targetCount: request.episodeIds.length,
      verifiedTargets: request.episodeIds.length,
      availableEpisodeIds: request.episodeIds.filter(id => available.has(id)) }) });
  const saved = await selection.autoPickFuture(requestId, requests.getReleaseControl(requestId).revision);
  assert.equal(saved.state, 'updated', JSON.stringify(saved));
  return saved.control;
}

function advance(worker) {
  return worker.requests.advanceAiring({ requestId: worker.requestId, detail: worker.detail,
    releaseState: 'airing', today: AFTER });
}

for (const variant of ['discovered backlog', 'corrected backlog', 'clarified future']) {
  test(`Future Auto-Pick handles ${variant} across reopen`, async t => {
    const worker = await fixture(t, { owned: [1], registered: true,
      items: [release('two', '[G] Example - 02 1080p', [2])] });
    const second = worker.detail.episodes[1];
    if (variant === 'discovered backlog') {
      worker.detail.episodes.pop();
      worker.detail.total--;
    } else second.airDate = variant === 'clarified future' ? null : '2026-11-24';
    await switchToFuture(worker);
    if (variant === 'discovered backlog') {
      worker.detail.episodes.push(second);
      worker.detail.total++;
    }
    second.airDate = variant === 'clarified future' ? '2026-11-24' : '2026-11-22';
    advance(worker);
    worker.reopen();
    worker.setClock(LATER);
    const result = await worker.run();
    if (variant === 'clarified future') {
      assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
      assert.equal((await worker.runStart(result.attemptId)).state, 'start_unknown');
      assert.deepEqual(worker.added, ['two']);
      assert.deepEqual(worker.started, ['two']);
    } else {
      assert.equal(result.state, 'held');
      assert.deepEqual(worker.added, []);
      assert.deepEqual(worker.started, []);
    }
  });
}

test('an episode date corrected after preflight blocks Add', async t => {
  let second;
  const worker = await fixture(t, { owned: [1], registered: true,
    items: [release('two', '[G] Example - 02 1080p', [2])],
    readVersion: () => { second.airDate = '2026-11-22'; return new Response('v5.3.0'); } });
  second = worker.detail.episodes[1];
  second.airDate = '2026-11-24';
  await switchToFuture(worker);
  advance(worker);
  worker.setClock(LATER);
  const result = await worker.run();
  assert.equal(result.state, 'held');
  assert.deepEqual(worker.added, []);
  assert.equal(worker.acquisitions.getAttempt(1)?.status, 'reserved');
});

test('an episode date corrected while stopped blocks Start after reopen', async t => {
  const worker = await fixture(t, { owned: [1], registered: true,
    items: [release('two', '[G] Example - 02 1080p', [2])] });
  const second = worker.detail.episodes[1];
  second.airDate = '2026-11-24';
  await switchToFuture(worker);
  advance(worker);
  worker.setClock(LATER);
  const result = await worker.run();
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  second.airDate = '2026-11-22';
  worker.reopen();
  assert.equal((await worker.runStart(result.attemptId)).state, 'held');
  assert.deepEqual(worker.started, []);
  assert.equal(worker.acquisitions.getStart(result.attemptId), null);
});

test('v361 future-only control with no stored date or exclusions cannot authorize an old episode', async t => {
  const worker = await fixture(t, { wholeShow: true, episodes: 1, owned: [1], registered: true,
    items: [release('old', '[G] Example - 01 1080p')] });
  assert.deepEqual(worker.requests.getRequest(worker.requestId).episodeIds, []);
  const db = new DatabaseSync(worker.dbPath);
  try {
    // This is the control saved by v361 after selecting Future Auto-Pick on a caught-up watch.
    db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(
      JSON.stringify({ mode: 'auto', phase: 'consumed', futureOnlyExcludedEpisodeIds: [], revision: 2 }),
      worker.requestId);
  } finally { db.close(); }
  worker.reopen();
  worker.available.delete(1001);
  advance(worker);
  worker.setClock(LATER);
  assert.equal((await worker.run()).state, 'held');
  assert.deepEqual(worker.added, []);
});

test('a caught-up legacy Future Auto-Pick watch can reconfirm after a missing episode was linked', async t => {
  const worker = await fixture(t, { registered: true, requested: [1],
    items: [release('two', '[G] Example - 02 1080p', [2])] });
  worker.detail.episodes[1].airDate = '2026-11-24';
  const db = new DatabaseSync(worker.dbPath);
  try {
    db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(
      JSON.stringify({ mode: 'auto', phase: 'consumed', futureOnlyExcludedEpisodeIds: [], revision: 2 }),
      worker.requestId);
  } finally { db.close(); }
  worker.reopen();
  const watch = worker.requests.getRequest(worker.requestId);
  assert.equal(requestCanAutoPickFutureEpisodes({ ...watch, progress: { targetCount: 1 },
    releaseSelection: { mode: 'auto', phase: 'consumed', futureOnlyReconfirmation: true } }), true);
  const selector = createReleaseSelection({ requests: worker.requests, now: () => NOW, today: () => TODAY,
    loadDetail: async () => worker.detail,
    readPublicCoverage: async () => ({ targetCount: 1, verifiedTargets: 0, availableEpisodeIds: [] }) });
  const saved = await selector.autoPickFuture(worker.requestId, 2);
  assert.equal(saved.state, 'updated', JSON.stringify(saved));
  assert.equal(saved.control.futureOnlyOptedInOn, TODAY);
  assert.deepEqual(saved.control.futureOnlyExcludedEpisodeIds, [1001]);
  advance(worker);
  worker.setClock(LATER);
  assert.equal((await worker.run()).state, 'stopped_observed');
  assert.deepEqual(worker.added, ['two']);
});

function paginatedSeries(count, statedCount) {
  const episodes = Array.from({ length: count }, (_, i) => ({ id: i + 1, type: 'Episode',
    number: i + 1, title: 'Episode ' + (i + 1), airDate: i === 0 ? null : '2026-01-02' }));
  const loadPage = async ({ page }) => ({ state: 'details', kind: 'series',
    anidbId: 42, title: 'Example', restricted: false, airDate: '2026-01-01',
    endDate: '2026-02-01', episodeCount: statedCount, total: count,
    episodes: episodes.slice((page - 1) * 100, page * 100), page, complete: count <= 100,
    nextPage: page * 100 < count ? page + 1 : null });
  return { loadPage, episodes };
}

for (const count of [119, 120]) {
  test(`submission and dispatch agree on an undated regular episode in a ${count}/120 roster`, async () => {
    const { loadPage } = paginatedSeries(count, 120);
    const pages = [];
    const load = async args => { pages.push(args.page); return loadPage(args); };
    const submit = createHeldRequestSubmitter({ confirmKnownTitle: async () => true,
      authorizeRequester: () => ({ active: true, adultAllowed: true }),
      ledger: { findSubmission: () => null, submit: ({ intent }) => intent },
      now: () => NOW, today: () => TODAY, loadDetail: load });
    const submitted = await submit({ requesterId: 1, requestKey: 'episode-one',
      anidbId: 42, scope: 'episodes', episodeIds: [1] });
    pages.length = 0;
    const sent = await checkDirectStoryRelease({ detail: await loadPage({ page: 1 }),
      loadPage: load, episodeIds: [1], today: TODAY });
    if (count === 119) {
      assert.equal(submitted.reason, 'episode_not_aired');
      assert.equal(sent?.reason, 'episode_not_aired');
    } else {
      assert.equal(submitted.state, 'ready');
      assert.equal(sent, null);
    }
    assert.deepEqual(pages, [2]);
  });
}

test('a dated late-page target keeps its narrow exact lookup', async () => {
  const { loadPage, episodes } = paginatedSeries(119, 120);
  const seen = [];
  const sent = await checkDirectStoryRelease({ detail: await loadPage({ page: 1 }),
    loadPage: () => assert.fail('pages were read after an exact dated target was found'),
    readEpisode: async ({ episodeId }) => { seen.push(episodeId); return episodes[episodeId - 1]; },
    episodeIds: [119], today: TODAY });
  assert.equal(sent, null);
  assert.deepEqual(seen, [119]);
});

test('a second requester stays locked until the owner cancels a proven-unsent reservation', async t => {
  let listing = 'old';
  const worker = await fixture(t, { items: [release('old', '[G] Example - 01 1080p'),
    release('other-episode', '[G] Example - 02 1080p', [2])],
  visibleCandidate: item => item.guid === listing,
  readVersion: () => { throw new TypeError('synthetic connection failure'); } });
  assert.equal((await worker.run()).state, 'held');
  assert.equal(worker.acquisitions.getAttempt(1).status, 'reserved');
  listing = 'other-episode';
  worker.reopen();
  worker.setClock(NOW + 300_000);
  await worker.run({ pass: 2 });
  const second = worker.requests.submit({ requesterId: 2, requestKey: 'different-member', nowMs: NOW + 300_001,
    intent: { state: 'ready', kind: 'series', anidbId: 42, monitorFuture: false, episodeIds: [1001] } });
  const reserve = guid => worker.acquisitions.reserve({ requestId: second.requestId, episodeIds: [1001],
    candidate: { indexerId: 3, guid }, nowMs: NOW + 300_010 });
  assert.equal(reserve('different-release').reason, 'target_busy');
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, true);
  assert.equal(worker.requests.listRequests({ requesterId: 1 }).items[0].canCancel, true);
  assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId,
    nowMs: NOW + 300_002 }).state, 'cancelled');
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');
  assert.equal(reserve('old').state, 'reserved');
  assert.deepEqual(worker.added, []);
});

test('an owner can choose an eligible alternative while retaining the old claim until the new attempt', async t => {
  let listing = 'old', connected = false;
  const worker = await fixture(t, { items: [release('old', '[G] Example - 01 1080p'),
    { ...release('replacement', '[G] Example - 01 1080p'), names: ['Example S01E01.mkv'] }],
  visibleCandidate: item => item.guid === listing,
  readVersion: () => {
    if (!connected) throw new TypeError('synthetic connection failure');
    return new Response('v5.3.0');
  } });
  await worker.run();
  assert.equal(worker.acquisitions.getAttempt(1).status, 'reserved');
  listing = 'replacement';
  worker.reopen();
  worker.setClock(NOW + 300_000);
  const found = await worker.selection.search(worker.requestId);
  const picked = found.items.find(item => item.title.includes('Example'));
  const control = worker.requests.getReleaseControl(worker.requestId);
  const chosen = await worker.selection.choose(worker.requestId, picked.token, control.revision);
  assert.equal(chosen.state, 'updated', JSON.stringify(chosen));
  assert.equal(worker.acquisitions.getAttempt(1).status, 'reserved');
  connected = true;
  const result = await worker.run();
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.notEqual(result.attemptId, 1);
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');
  assert.deepEqual(worker.added, ['replacement']);
});

test('a dispatch intent defeats cancellation and reselection even when Add was never observed', async t => {
  const worker = await fixture(t, { items: [release('old', '[G] Example - 01 1080p')],
    readVersion: () => { throw new TypeError('synthetic connection failure'); } });
  await worker.run();
  assert.equal(worker.acquisitions.beginDispatch({ attemptId: 1, nowMs: NOW + 1 }).sendNow, true);
  worker.reopen();
  assert.equal(worker.requests.getRequest(worker.requestId).canCancel, false);
  assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId,
    nowMs: NOW + 2 }).reason, 'acquisition_started');
  const control = worker.requests.getReleaseControl(worker.requestId);
  assert.equal(worker.selection.begin(worker.requestId, 'manual', control.revision).reason,
    'release_already_processing');
  assert.equal(worker.acquisitions.getAttempt(1).status, 'dispatch_unknown');
  assert.deepEqual(worker.added, []);
});

test('same-release reselection requires a new exact reservation check before Add', async t => {
  let connected = false;
  const worker = await fixture(t, { items: [release('old', '[G] Example - 01 1080p')],
    readVersion: () => {
      if (!connected) throw new TypeError('synthetic connection failure');
      return new Response('v5.3.0');
    } });
  const choose = async () => {
    const found = await worker.selection.search(worker.requestId);
    const control = worker.requests.getReleaseControl(worker.requestId);
    const result = await worker.selection.choose(worker.requestId, found.items[0].token, control.revision);
    assert.equal(result.state, 'updated', JSON.stringify(result));
  };
  await choose();
  assert.equal((await worker.run()).reason, 'provider_unavailable');
  worker.reopen();
  await choose();
  assert.equal(worker.acquisitions.beginDispatch({ attemptId: 1, nowMs: NOW }).reason, 'release_choice_changed');
  connected = true;
  const result = await worker.run();
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.equal(result.attemptId, 1);
  assert.deepEqual(worker.added, ['old']);
});

test('cancelling after reservation and during a provider read prevents Add', async t => {
  let worker;
  worker = await fixture(t, { items: [release('old', '[G] Example - 01 1080p')],
    readVersion: () => {
      assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId,
        nowMs: NOW }).state, 'cancelled');
      return new Response('v5.3.0');
    } });
  assert.equal((await worker.run()).state, 'held');
  assert.equal(worker.requests.getRequest(worker.requestId).status, 'cancelled');
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');
  assert.deepEqual(worker.added, []);
});

test('a legacy reserved row without dispatch journals cannot prove cancellation is safe', async t => {
  const worker = await fixture(t, { items: [] });
  const db = new DatabaseSync(worker.dbPath);
  try {
    db.exec('DROP TABLE acquisition_starts');
    db.prepare(`INSERT INTO acquisition_attempts
      (id,request_id,anidb_id,indexer_id,candidate_digest,status,evidence_policy,created_ms,updated_ms)
      VALUES (1,?,42,3,?,'reserved','strict',?,?)`).run(worker.requestId, 'c'.repeat(64), NOW, NOW);
    assert.equal(worker.requests.getRequest(worker.requestId).canCancel, false);
    assert.equal(worker.requests.listRequests({ requesterId: 1 }).items[0].canCancel, false);
    assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId,
      nowMs: NOW }).reason, 'acquisition_started');
  } finally { db.close(); }
});

test('History batches cancellation evidence for twenty reserved requests', async t => {
  const worker = await fixture(t, { items: [] });
  for (let i = 0; i < 20; i++) {
    const episodeId = 1001 + i;
    const { requestId } = i === 0 ? worker : worker.requests.submit({
      requesterId: 1, requestKey: 'history-' + i, nowMs: NOW,
      intent: { state: 'ready', kind: 'series', anidbId: 42, monitorFuture: false, episodeIds: [episodeId] },
    });
    assert.equal(worker.acquisitions.reserve({ requestId, episodeIds: [episodeId], nowMs: NOW,
      candidate: { indexerId: 3, guid: 'history-' + i } }).state, 'reserved');
  }
  const nativePrepare = DatabaseSync.prototype.prepare;
  const read = limit => {
    let prepared = 0;
    DatabaseSync.prototype.prepare = function (sql) {
      prepared++;
      return nativePrepare.call(this, sql);
    };
    try {
      const page = worker.requests.listRequests({ requesterId: 1, limit });
      assert.equal(page.items.length, limit);
      assert.ok(page.items.every(item => item.canCancel));
      return prepared;
    } finally { DatabaseSync.prototype.prepare = nativePrepare; }
  };
  assert.equal(read(20), read(1));
});

for (const alreadySkipped of [false, true]) test(`cancelling a proven-unsent selected pack detaches the child (already skipped: ${alreadySkipped})`, async t => {
  const worker = await fixture(t, { completed: true, registered: true,
    requested: [1, 2], specials: [21], groupSpecials: [21],
    items: [{ ...release('season', '[G] Example Complete Batch 1080p', [1, 2]),
      names: ['Example S01E01.mkv', 'Example S01E02.mkv', 'Example S00E21.mkv'] }] });
  const { files, hash } = worker.records[0].metadata;
  const plannedFiles = files.slice(0, 2).map((file, index) => ({ ...file, episodeIds: [1001 + index] }));
  const bonusFiles = [{ ...files[2], anidbId: 42, episodeIds: [2021], kind: 'special', evidence: 'shoko_filename_prediction' }];
  seedLegacyBoundPack(worker, { candidate: { indexerId: 3, guid: 'season' }, hash, files, plannedFiles,
    bonusFiles, excludableVideoNames: [files[2].name] });
  worker.reopen(true);
  const bound = worker.requests.getRequestGroup(1, worker.group.id);
  assert.equal(bound.packState, 'bound');
  assert.equal(bound.extras[0].packAttemptId, 1);
  if (alreadySkipped) {
    assert.equal(worker.acquisitions.excludeUnstartedBonuses({ attemptId: 1, requireReserved: true,
      nowMs: NOW + 1, names: ['Example S00E21.mkv'] }).state, 'excluded');
  }
  assert.equal(worker.requests.cancelRequest({ requesterId: 1, requestId: worker.requestId,
    nowMs: NOW + 2 }).state, 'cancelled');
  const reopened = worker.requests.getRequestGroup(1, worker.group.id);
  assert.equal(reopened.packState, 'fallback');
  assert.equal(reopened.extras[0].packAttemptId, null);
  assert.equal(worker.acquisitions.getAttempt(1).status, 'released_pre_dispatch');
  assert.equal(worker.acquisitions.reserve({ requestId: reopened.extras[0].requestId,
    episodeIds: [2021], nowMs: NOW + 3, candidate: { indexerId: 3, guid: 'child' } }).state, 'reserved');
  assert.deepEqual(worker.added, []);
});

test('strict UHD watch repair preserves group and future-only consent across restart',async t=>{
  const worker=await fixture(t,{native:true,owned:[1],registered:true,items:[
    {...release('uhd','[Snowdrop] Example - 02 2160p',[2],60),names:['[Snowdrop] Example - 02 [2160p].mkv']},
    {...release('other','[Other] Example - 02 1080p',[2],80),names:['[Other] Example - 02 [1080p].mkv']},
    release('hd','[Snowdrop] Example - 02 1080p',[2],7)]});
  worker.detail.episodes[1].airDate='2026-11-24';
  const {requests,requestId}=worker;
  const prior={strict:true,group:'Snowdrop',resolution:2160,audio:'japanese',createdMs:NOW,knownEpisodeIds:[1001]};
  const current=requests.getReleaseControl(requestId);
  const saved=requests.updateReleaseControl(requestId,current.revision,{mode:'manual',phase:'selecting',preference:prior},NOW);
  const s=createReleaseSelection({requests,now:()=>NOW,today:()=>TODAY,
    loadDetail:async()=>worker.detail,
    readPublicCoverage:async()=>({targetCount:1,verifiedTargets:1,availableEpisodeIds:[1001]})});
  const rev=saved.control.revision;
  const blocked=await s.autoPickFuture(requestId,rev);
  assert.equal(blocked.reason,'future_resolution_unsupported');
  const repaired=await s.setPreference(requestId,'Snowdrop',rev,'japanese',undefined,1080);
  assert.equal(repaired.state,'updated',JSON.stringify(repaired));
  assert.equal((await s.autoPickFuture(requestId,repaired.control.revision)).state,'updated');
  advance(worker);
  worker.reopen();
  worker.setClock(LATER);
  const r=await worker.run();
  assert.equal(r.state,'stopped_observed',JSON.stringify([blocked.reason,r.reason,worker.inspected]));
  assert.deepEqual(worker.added,['hd']);
});
