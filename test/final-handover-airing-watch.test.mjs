import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pollAiringWatches } from '../src/requests/airing-watch-poll.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import {openAcquisitionLedger} from '../src/acquisition/acquisition-ledger.mjs';
import {openPureMoveLedger} from './helpers/historical-pure-move-ledger.mjs';
import {openRequestProgress} from '../src/requests/request-progress.mjs';
import {openAcquisitionRequestQueue} from '../src/acquisition/acquisition-request-queue.mjs';
import {requestPresentation} from '../src/web/public/request-progress-text.mjs';

const date = '2026-12-10';
const nowMs = Date.parse(date);
const episode = (number, options = {}) => ({ id: 1000 + number, type: 'Episode',
  title: 'Episode ' + number, number, airDate: '2026-12-01', ...options });
const detail = (episodes, options = {}) => ({ state: 'details', anidbId: 42,
  title: 'Example', kind: 'series', restricted: false, airDate: '2026-11-01',
  endDate: null, episodeCount: 122, page: 1, total: episodes.length,
  nextPage: null, complete: true, episodes, ...options });
const watch = episodeIds => ({ state: 'ready', anidbId: 42,
  kind: 'series', monitorFuture: true, episodeIds });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'negev-handover-watch-'));
  const file = join(root, 'requests.sqlite');
  let ledger = openRequestLedger(file);
  t.after(async () => { ledger.close(); await rm(root, { recursive: true, force: true }); });
  return { file, root, get ledger() { return ledger; },
    reopen() { ledger.close(); ledger = openRequestLedger(file); } };
}

for(const paused of [false,true])test('eleven aired, three held and a new episode after restart, paused='+paused,async t=>{
  const x=await fixture(t);
  const roster=Array.from({length:12},(_,i)=>episode(i+1));
  const original=roster.slice(0,11).map(e=>e.id);
  const {requestId}=x.ledger.submit({requesterId:1,requestKey:'late-watch',nowMs:100,intent:watch(original)});
  const a=openAcquisitionLedger(x.file);
  try{
    for(const number of [5,6,7]){
      const hash=String(number).repeat(40),candidate={indexerId:7,guid:'fixture-'+number};
      const episodeIds=[1000+number];
      const {attemptId}=a.reserve({requestId,candidate,episodeIds,nowMs:110});
      a.bindPreparedTorrent({attemptId,candidate,hash,nowMs:111});
      const delivery={hash,savePath:'/Shoko',downloadPath:''};
      const file={name:'Example - '+number+'.mkv',size:1000,episodeIds};
      assert.equal(a.recordFilePlan({attemptId,hash,plannedFiles:[file],nowMs:111}).state,'planned');
      a.beginDispatch({attemptId,delivery,nowMs:112});
      a.recordTorrent({attemptId,hash,nowMs:113});
      a.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:114});
      const query={file,anidbId:42,torrentHash:hash,at:114};
      assert.equal(a.nativeSearchOwner(query),false);
      assert.equal(a.recordNativeCompletion(attemptId,delivery,115).state,'download_complete');
      assert.equal(a.nativeSearchOwner(query),true);
      const receipt={id:number,location:50+number,name:file.name,size:file.size,at:114,end:120};
      a.rememberSearchMiss(receipt);
      const reopened=openAcquisitionLedger(x.file);
      try{
        assert.equal(reopened.searchMisses(query,130)[0].location,receipt.location);
        assert.equal(reopened.searchMisses(query,31*86400000).length,0);
        reopened.forgetSearchMiss(number);
        assert.deepEqual(a.searchMisses(query,140),[]);
      }finally{reopened.close();}
      assert.equal(a.nativeSearchOwner({...query,torrentHash:'f'.repeat(40)}),false);
      assert.equal(a.nativeSearchOwner({...query,file:{...file,episodeIds:[9999]}}),false);
    }
  }finally{a.close();}
  if(paused)x.ledger.setMonitoring({requestId,requesterId:1,revision:x.ledger.monitoring(requestId).revision,action:'pause',today:date});
  x.reopen();
  const read=async()=>detail(roster,{episodeCount:12});
  await pollAiringWatches({ledger:x.ledger,today:date,nowMs,intervalMs:0,loadPage:read,loadDetail:read});
  const targets=x.ledger.ownTargets(1,42);
  assert.equal(targets.length,paused?11:12);
  const p=openRequestProgress(x.file,{native:true});
  try{
    const states=p.episodeStates(targets.filter(t=>![1004,1011].includes(t.episodeId)));
    assert.deepEqual([...states].filter(([,s])=>s.state==='identifying').map(([id])=>id).sort(),[1005,1006,1007]);
    for(const id of [1001,1002,1003,1008,1009,1010])assert.equal(states.get(id).state,'saved');
    assert.equal(states.has(1012),!paused);
    assert.equal(p.episodeStates(x.ledger.ownTargets(2,42)).size,0);
    assert.equal(p.read(requestId,{availableEpisodeIds:targets.map(t=>t.episodeId)}).reviewRequired,false);
  }finally{p.close();}
});

test('a completed shared selection waits for the library without exposing another member', async t => {
  let a, queue;
  t.after(() => { queue?.close(); a?.close(); });
  const { file, ledger } = await fixture(t);
  a = openAcquisitionLedger(file);
  queue = openAcquisitionRequestQueue(file);
  const save = (member, ids) => ledger.submit({
    requesterId: member, requestKey: 'same-' + member, nowMs: 100,
    intent: { ...watch(ids), monitorFuture: false },
  }).requestId;
  const original = save(1, [1001, 1002]);
  const shared = save(2, [1001, 1002]);
  const wider = save(3, [1001, 1002, 1003]);
  const hash = '4'.repeat(40);
  const candidate = { indexerId: 1, guid: 'one-season' };
  const { attemptId } = a.reserve({ requestId: original, candidate, episodeIds: [1001, 1002], nowMs: 110 });
  const delivery = { hash, savePath: '/Shoko', downloadPath: '' };
  a.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 111 });
  a.recordFilePlan({ attemptId, hash, nowMs: 112, plannedFiles: [1, 2].map(i =>
    ({ name: 'Test S01E0' + i + '.mkv', size: 1000, episodeIds: [1000 + i] })) });
  a.beginDispatch({ attemptId, delivery, nowMs: 113 });
  a.recordTorrent({ attemptId, hash, nowMs: 114 });
  a.beginStart({ attemptId, hash, manifestDigest: 'd'.repeat(64), nowMs: 115 });
  for (const requestId of [shared, wider]) {
    const claim = queue.claimNext({ nowMs: 120, priorityRequestId: requestId });
    assert.equal(claim.requestId, requestId);
    queue.recordResult({ requestId, pass: claim.pass, state: 'held',
      reason: 'awaiting_availability_evidence', checkedMs: 121 });
  }
  const read = (id, availableEpisodeIds = []) => {
    const p = openRequestProgress(file, { native: true, now: () => 200 });
    try { return p.read(id, { availableEpisodeIds }); } finally { p.close(); }
  };
  assert.equal(read(shared).awaitingLibrary, undefined, 'an old reason cannot prove delivery');
  assert.equal(a.recordNativeCompletion(attemptId, delivery, 150).state, 'download_complete');
  const result = read(shared);
  assert.equal(requestPresentation(result, 'series').stage, 'Waiting for library confirmation');
  assert.deepEqual(result, { state: 'saved', activeAttempts: 0, privateVerifiedTargets: 0,
    reviewRequired: false, targetCount: 2, publicAvailability: 'unverified', awaitingLibrary: true });
  assert.equal(read(wider).awaitingLibrary, undefined, 'a new episode has no claim');
  assert.equal(read(shared, [1001, 1002]).awaitingLibrary, undefined);
  assert.equal(read(original).state, 'identifying');
  const partial = requestPresentation({ ...read(wider, [1003]), publicAvailability: 'verified_recently',
    publicVerifiedTargets: 1 }, 'series');
  assert.equal(partial.stage, 'Partly available');
  assert.equal(partial.note, 'Waiting for library confirmation');
  a.recordTerminalRejection({ attemptId, hash, reason: 'file_wrong_identity', nowMs: 160 });
  assert.equal(read(shared).awaitingLibrary, undefined, 'no promise for a rejected transfer');
});

test('an Airing poll advances a later-page regular episode beyond 2,000 catalogue rows', async t => {
  const x = await fixture(t);
  const previous = Array.from({ length: 120 }, (_, i) => episode(i + 1));
  const trailers = Array.from({ length: 1880 }, (_, i) =>
    ({ id: 20_000 + i, number: i + 1, type: 'Trailer', title: 'Trailer', airDate: null }));
  const rows = [...previous, ...trailers, episode(121)];
  const { requestId } = x.ledger.submit({ requesterId: 1, requestKey: 'long-watch',
    nowMs: nowMs - 1, intent: watch(previous.map(row => row.id)) });
  x.reopen();
  const calls = [];
  const poll = ms => pollAiringWatches({ ledger: x.ledger, today: date, nowMs: ms,
    intervalMs: 0, loadPage: async ({ page }) => {
      calls.push(page);
      return detail(rows.slice((page - 1) * 100, page * 100), { page, total: rows.length,
        nextPage: page * 100 < rows.length ? page + 1 : null, complete: false });
    }, loadDetail: async () => detail(rows) });
  const found = await poll(nowMs);
  assert.equal(found.results[0].state, 'advanced');
  assert.deepEqual(found.results[0].addedEpisodeIds, [1121]);
  assert.deepEqual(calls, Array.from({ length: 21 }, (_, n) => n + 1));
  assert.equal(x.ledger.getRequest(requestId).episodeIds.length, 121);
  assert.equal(x.ledger.getRequest(requestId).watchClosed, false);
  x.reopen();
  assert.deepEqual((await poll(nowMs + 1)).results, []);
  assert.equal(calls.length, 21, 'restart preserves successful poll cadence');
});

test('a stale detail cannot recreate a completed watch after refresh or restart', async t => {
  const x = await fixture(t);
  const first = episode(1);
  const second = episode(2);
  const { requestId } = x.ledger.submit({ requesterId: 7, requestKey: 'initial', nowMs: nowMs - 1,
    intent: watch([first.id]) });
  const ended = detail([first, second], { episodeCount: 2, endDate: '2026-12-02' });
  assert.equal(x.ledger.advanceAiring({ requestId, detail: ended, releaseState: 'completed', today: date }).watchClosed, true);

  // This earlier roster no longer classifies the finale as a regular episode.
  let current = { ...ended, episodes: [first, { ...second, type: 'Other' }] };
  const submit = requestKey => createHeldRequestSubmitter({ ledger: x.ledger,
    confirmKnownTitle: () => true, loadDetail: async () => current,
    now: () => nowMs, today: () => date, authorizeRequester: () => ({ active: true, adultAllowed: false }),
  })({ requesterId: 7, anidbId: 42, scope: 'installment', requestKey });
  for (const key of ['back', 'refresh', 'restart']) {
    if (key === 'restart') x.reopen();
    const result = await submit(key);
    assert.equal(result.reason, 'watch_already_completed');
    assert.equal(result.requestId, requestId);
    assert.equal(result.created, false);
    assert.equal(x.ledger.countRequests(), 1);
    assert.equal(x.ledger.findActiveWatch({ requesterId: 7, anidbId: 42 }), null);
  }
  current = detail([first, second, episode(3)], { episodeCount: 4 });
  const newWork = await submit('new-episode');
  assert.equal(newWork.created, true, JSON.stringify(newWork));
  assert.ok(x.ledger.getRequest(newWork.requestId).episodeIds.includes(1003));
});
