import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fixture, release, NOW } from './helpers/season-workflow.mjs';
import { createAcquisitionPageWorker, openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { multiTorrentQbit } from './helpers/multi-torrent-qbit.mjs';
import { openRequestProgress } from '../src/requests/request-progress.mjs';
import { requestNeedsReleaseChoice, requestPresentation } from '../src/web/public/request-progress-text.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { processPureCompletedAttempt } from '../src/acquisition/process-pure-completed-attempt.mjs';
import { publishPureMove } from '../src/acquisition/publish-pure-move.mjs';
import { publishedFileName } from '../src/acquisition/published-file-name.mjs';
import { openShokoRescanLedger } from '../src/acquisition/shoko-rescan-ledger.mjs';
import { processShokoRescan } from '../src/acquisition/process-shoko-rescan.mjs';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';
import { ed2kBuffer } from '../src/identity/ed2k.mjs';

const files = ['[G] Example - 01 [DC0184CB].mkv', '[G] Example - SP02 [D4555A22].mkv',
  '[G] Example - SP05 [AB1877B0].mkv', '[G] Example - ED01 [A7779D35].mkv'];
const ids = [2005, 2002];
const thirdFile = '[G] Example - SP08 [AB1877B3].mkv';
const registered = async ({ file }) => file.episodeIds.length === 1 && file.size === 1000
  ? file.episodeIds[0] === ids[0] && file.name.endsWith(files[2]) ? 'A'.repeat(32)
  : file.episodeIds[0] === ids[1] && file.name.endsWith(files[1]) ? 'B'.repeat(32) :
    file.episodeIds[0] === 2008 && file.name.endsWith(thirdFile) ? 'C'.repeat(32) : null : null;

async function setup(t, { shared = true, readVersion, visibleCandidate, changedPrediction = false,
  makeSiblingManual = false, bothManual = false, separateReceipts = false, separateAuto = false, isOfflineUnavailable = () => false, onGroupBonusRead, third = false } = {}) {
  let group;
  const workflow = await fixture(t, { completed:true, pureMode:true, requested:[], legacySeasonPacks:false,
    specials:third?[5,2,8]:[5,2], prediction: filename => {
      if (filename.includes('D4555A22') && isOfflineUnavailable()) return {status:503};
      const episodeId=filename === thirdFile ? 2008 : filename.includes('D4555A22')&&!changedPrediction?ids[1]:ids[0];
      return {status:200,release:{ID:'offline://42-'+episodeId,ProviderName:'Offline Importer',OriginalFilename:filename,
        IsCorrupted:false,CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:episodeId,PercentageStart:0,PercentageEnd:100}]}};
    }, registered:true, readRegisteredIdentity:registered, readVersion, visibleCandidate, onGroupBonusRead,
    items:[{ ...release('one-descriptor','[G] Example BD Specials [1080p]',[],20), names:separateAuto ? [...files,thirdFile] : files }],
    saveThrough:({ requests }) => {
      if (separateReceipts || separateAuto) {
        const groups = (separateAuto ? [...ids,2008] : ids).map(episodeId => requests.submitGroup({
          ownerUserId: 1, requestKey: 'special-' + episodeId, commandKey: 'exact-' + episodeId,
          anidbId: 42, nowMs: NOW, residualMode: separateAuto ? 'auto' : 'manual',
          extras: [{ key: 'x' + episodeId, anidbId: 42, episodeId, title: 'Example',
            label: 'Story ' + episodeId, kind: 'special', availability: 'missing',
            request: { intent: { state: 'ready', anidbId: 42, title: 'Example',
              kind: 'series', monitorFuture: false, episodeIds: [episodeId] } } }],
        }).group);
        group = { extras: groups.flatMap(receipt => receipt.extras) };
        return { requestId: group.extras[0].requestId, group };
      }
      const result=requests.submitGroup({ ownerUserId:1, requestKey:'two-stories',
        commandKey:'same-account-distinct-specials', anidbId:42, nowMs:NOW,
        extras:(third?[...ids,2008]:shared?ids:[ids[0]]).map(episodeId=>({
          key:'x'+episodeId, anidbId:42, episodeId, title:'Example', label:'Story '+episodeId,
          kind:'special', availability:'missing', mode: bothManual || makeSiblingManual && episodeId===ids[1] ? 'manual' : 'auto',
          request:{intent:{state:'ready',anidbId:42,title:'Example',kind:'series',monitorFuture:false,episodeIds:[episodeId]}}
        })) });
      assert.equal(result.state,'submitted',JSON.stringify(result));
      group=result.group;
      if (!shared) {
        const unrelated=requests.submitGroup({ ownerUserId:2, requestKey:'someone-elses-story',
          commandKey:'independent-other-account', anidbId:42, nowMs:NOW, extras:[{
            key:'cross-account',anidbId:42,episodeId:ids[1],title:'Example',label:'Private request',
            kind:'special',availability:'missing',request:{intent:{state:'ready',anidbId:42,title:'Example',
              kind:'series',monitorFuture:false,episodeIds:[ids[1]]}}
          }] });
        assert.equal(unrelated.state,'submitted');
      }
      return {requestId:group.extras[0].requestId,group};
    }
  });
  return {workflow, group};
}

async function dispatch(workflow, requestId) {
  let outcome;
  for(let pass=1;pass<=5;pass++) {
    outcome=await workflow.run({ requestId, pass });
    if (outcome.state === 'stopped_observed' ||
        ['candidate_hash_in_use', 'compatible_transfer_pending'].includes(outcome.reason)) break;
  }
  return outcome;
}

test('a shared registered descriptor serves two separate Auto requests in one stopped transfer', async t => {
  const {workflow:f,group}=await setup(t);
  const [first,second]=group.extras.map(row=>row.requestId);
  assert.notEqual(first,second);
  const one=await dispatch(f,first);
  assert.equal(one.state,'stopped_observed',JSON.stringify({one,previews:f.previews}));
  f.reopen();
  assert.deepEqual(f.requests.getRequest(first).episodeIds,[ids[0]]);
  assert.deepEqual(f.requests.getRequest(second).episodeIds,[ids[1]]);
  assert.deepEqual(f.acquisitions.getBonusPlan(one.attemptId).map(row=>row.episodeIds),[[ids[1]]]);
  assert.equal(f.acquisitions.getBonusPlan(one.attemptId)[0].registeredEd2k,'B'.repeat(32));
  await dispatch(f,second);
  assert.deepEqual(f.added,['one-descriptor']);
  assert.equal((await f.runStart(one.attemptId)).state,'start_unknown');
  assert.deepEqual(f.startPriorities[0].map(file=>file.priority),[0,1,1,0]);
  f.reopen();
  await f.runStart(one.attemptId);
  assert.deepEqual(f.started,['one-descriptor']);
});

test('the shared journal resumes before its first send across a database reopen', async t => {
  let unavailable = true;
  const {workflow:f, group}=await setup(t,{readVersion:()=>unavailable?new Response(null,{status:503}):new Response('v5.3.0')});
  const [first,second]=group.extras.map(row=>row.requestId);
  const held=await f.run({requestId:first});
  assert.equal(held.state,'held');
  assert.deepEqual(f.added,[]);
  assert.equal(f.requests.getRequest(second).canCancel,false);
  f.reopen();
  unavailable=false;
  const result=await dispatch(f,first);
  assert.equal(result.state,'stopped_observed',JSON.stringify({result,previews:f.previews}));
  assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId).map(row=>row.episodeIds),[[ids[1]]]);
  assert.deepEqual(f.added,['one-descriptor']);
});

test('a disappeared shared listing releases an unsent claim and restores independent fallback', async t => {
  let visible = true;
  const {workflow:f,group}=await setup(t,{readVersion:()=>new Response(null,{status:503}),visibleCandidate:()=>visible});
  const [first,second]=group.extras.map(row=>row.requestId);
  assert.equal((await f.run({requestId:first})).state,'held');
  assert.equal(f.requests.getRequest(second).canCancel,false);
  f.reopen();
  visible=false;
  f.setClock(NOW+60_000);
  assert.equal((await f.run({requestId:first})).reason,'no_release_candidates');
  assert.equal(f.requests.getRequest(second).canCancel,true);
  assert.deepEqual(f.added,[]);
});

test('unsent recovery also releases an absent descriptor after its final sibling was excluded', async t => {
  let visible=true;
  const {workflow:f,group}=await setup(t,{readVersion:()=>new Response(null,{status:503}),visibleCandidate:()=>visible});
  const requestId=group.extras[0].requestId;
  assert.equal((await f.run({requestId})).state,'held');
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  try {
    const attemptId=db.prepare('SELECT id FROM acquisition_attempts WHERE request_id=?').get(requestId).id;
    assert.equal(f.acquisitions.excludeUnstartedBonuses({attemptId,nowMs:NOW+1,
      names:f.acquisitions.getBonusPlan(attemptId).map(file=>file.name)}).state,'excluded');
    f.reopen();
    visible=false;
    f.setClock(NOW+60_000);
    assert.equal((await f.run({requestId})).reason,'no_release_candidates');
    assert.ok(db.prepare('SELECT 1 FROM acquisition_releases WHERE attempt_id=?').get(attemptId));
    assert.deepEqual(f.added,[]);
  } finally {db.close();}
});

for (const scenario of ['Manual choice','conflicting prediction']) {
  test(`a sibling with a ${scenario} keeps its own fallback outside a shared transfer`, async t => {
    const {workflow:f,group}=await setup(t,{makeSiblingManual:scenario==='Manual choice',
      changedPrediction:scenario==='conflicting prediction'});
    const [first,second]=group.extras.map(row=>row.requestId);
    const result=await dispatch(f,first);
    assert.equal(result.state,'stopped_observed');
    assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId),[]);
    assert.equal(f.requests.getRequest(second).canCancel,true);
    assert.deepEqual(f.added,['one-descriptor']);
  });
}

test('a proven pair shares the descriptor while an absent third file remains independent', async t => {
  const {workflow:f,group}=await setup(t,{third:true});
  const [first,second,third]=group.extras.map(row=>row.requestId);
  const result=await dispatch(f,first);
  assert.equal(result.state,'stopped_observed');
  assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId).map(row=>row.episodeIds),[[ids[1]]]);
  assert.equal(f.requests.getRequest(second).canCancel,false);
  assert.equal(f.requests.getRequest(third).canCancel,true);
});

test('an unavailable sibling prediction cannot spend the only shared descriptor', async t => {
  let unavailable=true;
  const {workflow:f,group}=await setup(t,{isOfflineUnavailable:()=>unavailable});
  const requestId=group.extras[0].requestId;
  assert.equal((await f.run({requestId})).state,'held');
  assert.deepEqual(f.added,[]);
  unavailable=false;
  f.reopen();
  const result=await dispatch(f,requestId);
  assert.equal(result.state,'stopped_observed');
  assert.equal(f.acquisitions.getBonusPlan(result.attemptId).length,1);
  assert.deepEqual(f.added,['one-descriptor']);
});

test('a sibling ownership outage before start keeps its bound files for retry', async t => {
  let unavailable=false;
  const {workflow:f,group}=await setup(t,{onGroupBonusRead:({episodeId})=>{
    if(unavailable&&episodeId===ids[1])throw Error('temporary Shoko failure');
  }});
  const result=await dispatch(f,group.extras[0].requestId);
  assert.equal(result.state,'stopped_observed');
  unavailable=true;
  assert.equal((await f.runStart(result.attemptId)).reason,'provider_unavailable');
  assert.equal(f.acquisitions.getBonusPlan(result.attemptId).length,1);
  assert.deepEqual(f.started,[]);
  unavailable=false;
  f.reopen();
  assert.equal((await f.runStart(result.attemptId)).state,'start_unknown');
  assert.deepEqual(f.startPriorities[0].map(file=>file.priority),[0,1,1,0]);
});

test('a separate account cannot join a transfer for the same title and descriptor', async t => {
  const {workflow:f,group}=await setup(t,{shared:false});
  const result=await dispatch(f,group.extras[0].requestId);
  assert.equal(result.state,'stopped_observed');
  assert.deepEqual(f.acquisitions.getBonusPlan(result.attemptId),[]);
  assert.deepEqual(f.added,['one-descriptor']);
});

test('concurrent eligible workers on the same descriptor issue a single add', async t => {
  const {workflow:f,group}=await setup(t);
  const results=await Promise.all(group.extras.map(row=>f.run({requestId:row.requestId})));
  assert.equal(results.filter(result=>result.state==='stopped_observed').length,1,JSON.stringify(results));
  assert.deepEqual(f.added,['one-descriptor']);
  const [successful]=results.filter(result=>result.state==='stopped_observed');
  assert.equal(f.acquisitions.getBonusPlan(successful.attemptId).length,1);
});

for (const separateReceipts of [false, true]) test(`independently saved Manual choices share a registered descriptor, separate actions ${separateReceipts}`, async t => {
  const { workflow, group } = await setup(t, { bothManual: true, separateReceipts });
  const [first, second] = group.extras.map(row => row.requestId);
  await chooseSharedManual(workflow, [first, second]);
  workflow.reopen();
  const result = await dispatch(workflow, first);
  assert.equal(result.state, 'stopped_observed');
  assert.deepEqual(workflow.acquisitions.getBonusPlan(result.attemptId).map(row => row.episodeIds), [[ids[1]]]);
  await dispatch(workflow, second);
  assert.deepEqual(workflow.added, ['one-descriptor']);
  workflow.reopen();
  assert.equal((await workflow.runStart(result.attemptId)).state, 'start_unknown');
  assert.deepEqual(workflow.startPriorities[0].map(row => row.priority), [0, 1, 1, 0]);
});

async function chooseSharedManual(workflow, ids) {
  for (const requestId of ids) {
    const releases = await workflow.selection.search(requestId);
    const picked = releases.items[0];
    assert.ok(picked?.token);
    const choice = await workflow.selection.choose(requestId, picked.token,
      workflow.selection.snapshot(requestId).revision);
    assert.equal(choice.state, 'updated', JSON.stringify(choice));
  }
}

test('cancelling a separate Manual request before binding keeps its file out of the shared torrent', async t => {
  const { workflow, group } = await setup(t, { bothManual: true, separateReceipts: true });
  const [first, second] = group.extras.map(row => row.requestId);
  await chooseSharedManual(workflow, [first, second]);
  assert.equal(workflow.requests.cancelRequest({ requesterId: 1, requestId: second, nowMs: NOW }).state, 'cancelled');
  workflow.reopen();
  const result = await dispatch(workflow, first);
  assert.equal(result.state, 'stopped_observed');
  assert.deepEqual(workflow.acquisitions.getBonusPlan(result.attemptId), []);
  assert.equal((await workflow.runStart(result.attemptId)).state, 'start_unknown');
  assert.deepEqual(workflow.startPriorities[0].map(row => row.priority), [0, 0, 1, 0]);
  assert.deepEqual(workflow.added, ['one-descriptor']);
});

test('concurrent Manual choices from separate picker saves issue one stopped add', async t => {
  const { workflow, group } = await setup(t, { bothManual: true, separateReceipts: true });
  const requestIds = group.extras.map(row => row.requestId);
  await chooseSharedManual(workflow, requestIds);
  const results = await Promise.all(requestIds.map(requestId => workflow.run({ requestId })));
  const winners = results.filter(result => result.state === 'stopped_observed');
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.equal(workflow.acquisitions.getBonusPlan(winners[0].attemptId).length, 1);
  assert.deepEqual(workflow.added, ['one-descriptor']);
});

test('bound Manual consent survives reads and cannot change before the shared transfer is sent', async t => {
  const { workflow, group } = await setup(t, { bothManual: true, separateReceipts: true,
    readVersion: () => new Response(null, { status: 503 }) });
  const [first, second] = group.extras.map(row => row.requestId);
  await chooseSharedManual(workflow, [first, second]);
  const choice = workflow.requests.getReleaseControl(second, NOW);
  assert.equal((await workflow.run({ requestId: first })).state, 'held');
  assert.deepEqual(workflow.added, []);
  workflow.reopen();
  assert.deepEqual(workflow.requests.getReleaseControl(second, NOW), choice);
  assert.equal(workflow.requests.updateReleaseControl(second, choice.revision,
    { mode: 'auto', phase: 'consumed' }, NOW).reason, 'release_already_processing');
});

test('cancelling a bound but provably unsent Manual child leaves the other request actionable', async t => {
  let ready = false;
  const { workflow, group } = await setup(t, { bothManual: true, separateReceipts: true,
    readVersion: () => ready ? new Response('v5.3.0') : new Response(null, { status: 503 }) });
  const [first, second] = group.extras.map(row => row.requestId);
  await chooseSharedManual(workflow, [first, second]);
  assert.equal((await workflow.run({ requestId: first })).state, 'held');
  assert.deepEqual(workflow.added, []);
  workflow.reopen();
  assert.equal(workflow.requests.getRequest(second).canCancel, true);
  assert.equal(workflow.requests.cancelRequest({ requesterId: 1, requestId: second, nowMs: NOW }).state, 'cancelled');
  assert.equal(workflow.requests.getReleaseControl(first, NOW).phase, 'chosen');
  ready = true;
  const result = await dispatch(workflow, first);
  assert.equal(result.state, 'stopped_observed');
  assert.deepEqual(workflow.acquisitions.getBonusPlan(result.attemptId), []);
  assert.deepEqual(workflow.added, ['one-descriptor']);
});

test('a later Manual choice cannot expand an already dispatched manifest', async t => {
  const { workflow, group } = await setup(t, { bothManual: true, separateReceipts: true });
  const [first, second] = group.extras.map(row => row.requestId);
  await chooseSharedManual(workflow, [first]);
  const sent = await dispatch(workflow, first);
  assert.equal(sent.state, 'stopped_observed');
  await chooseSharedManual(workflow, [second]);
  workflow.reopen();
  const retry = await dispatch(workflow, second);
  assert.equal(retry.reason, 'compatible_transfer_pending', JSON.stringify(retry));
  const control = workflow.requests.getReleaseControl(second, NOW);
  assert.equal(control.phase, 'chosen');
  assert.equal(requestNeedsReleaseChoice({ status: 'held', releaseSelection: control,
    progress: { state: 'saved', targetCount: 1, waitingForCompatibleTransfer: true } }), true);
  assert.equal(workflow.requests.getRequest(second).canCancel, true);
  assert.deepEqual(workflow.acquisitions.getBonusPlan(sent.attemptId), []);
  assert.deepEqual(workflow.added, ['one-descriptor']);
  assert.equal((await workflow.runStart(sent.attemptId)).state, 'start_unknown');
  assert.deepEqual(workflow.startPriorities[0].map(row => row.priority), [0, 0, 1, 0]);
});

for (const followup of ['alternate', 'same pack after absence', 'cancel']) test(`an eligible extra selected by a second member waits without changing the active pack (${followup})`, async t => {
  const cancel = followup === 'cancel', reuse = followup === 'same pack after absence';
  let alternatePublished = false;
  const names = files;
  const workflow = await fixture(t, { completed: true, pureMode: true, requested: [], legacySeasonPacks: false,
    specials: [5, 2], registered: true,
    readRegisteredIdentity: async input => await registered(input)
      ? ed2kBuffer(episodeBytes(input.file.episodeIds[0])) : null,
    visibleCandidate: release => release.guid === 'pack' || alternatePublished,
    prediction: filename => {
      const episodeId = filename.includes('D4555A22') ? ids[1] : ids[0];
      return { status: 200, release: { ID: 'offline://42-' + episodeId, ProviderName: 'Offline Importer',
        OriginalFilename: filename, IsCorrupted: false, CrossReferences: [{ AnidbAnimeID: 42,
          AnidbEpisodeID: episodeId, PercentageStart: 0, PercentageEnd: 100 }] } };
    },
    items: [
      { ...release('pack', '[G] Example BD Specials [1080p]', [], 20), names },
      { ...release('alternate', '[G] Example SP02 BD [1080p]', [], 12), names: [names[1]] },
    ],
    saveThrough: ({ requests }) => requests.submitGroup({ ownerUserId: 1, requestKey: 'first-member',
      commandKey: 'first-choice', anidbId: 42, nowMs: NOW,
      extras: [exactStoryExtra(ids[0])] }).group.extras[0],
  });
  const qbit = multiTorrentQbit({ allowRestartAfterRemoval: reuse });
  const [pack, alternate] = workflow.records.map(({ metadata, bytes }) => {
    qbit.register({ hash: metadata.hash, files: metadata.files, bytes });
    return metadata.hash;
  });
  const queue = openAcquisitionRequestQueue(workflow.dbPath);
  const moves = openPureMoveLedger(workflow.dbPath);
  const rescans = openShokoRescanLedger(workflow.dbPath);
  const progress = openRequestProgress(workflow.dbPath, { pureMode: true });
  workflow.cleanup(() => { progress.close(); queue.close(); rescans.close(); moves.close(); });
  let clock = NOW;
  const worker = createAcquisitionPageWorker({ queue, limit: 1, now: () => clock,
    processRequest: input => workflow.run({ ...input, fetchImpl: qbit.fetch }) });
  const first = workflow.requestId;
  const started = await worker.runOnce({ priorityRequestId: first });
  const attemptId = started.results[0]?.attemptId;
  assert.equal(started.results[0]?.state, 'stopped_observed', JSON.stringify(started));
  assert.equal((await workflow.runStart(attemptId, qbit.fetch)).state, 'start_unknown');

  clock += 1_000;
  workflow.setClock(clock);
  const second = workflow.requests.submitGroup({ ownerUserId: 2, requestKey: 'second-member',
    commandKey: 'later-choice', anidbId: 42, nowMs: clock,
    extras: [exactStoryExtra(ids[1])] }).group.extras[0].requestId;
  assert.equal(workflow.requests.getRequest(second).requesterId, 2);
  const waiting = await worker.runOnce({ priorityRequestId: second });
  assert.equal(waiting.results[0]?.reason, 'compatible_transfer_pending', JSON.stringify(waiting));
  assert.equal(queue.getResult(second).nextDueMs, clock + 60_000);
  assert.equal(requestPresentation(progress.read(second), 'series').stage, 'Download queued');
  assert.deepEqual(qbit.adds, [pack]);
  assert.deepEqual(qbit.observed.get(pack).files.map(file => file.priority), [0, 0, 1, 0]);
  assert.equal(workflow.requests.getRequest(second).canCancel, true);

  if (cancel) assert.equal(workflow.requests.cancelRequest({ requesterId: 2, requestId: second, nowMs: clock + 1 }).state, 'cancelled');
  if (reuse) {
    await publishExactStory({ workflow, moves, rescans, qbit, attemptId, hash: pack,
      episodeId: ids[0], name: names[2], nowMs: clock + 1 });
    assert.equal(qbit.observed.get(pack).torrent.state, 'stoppedUP');
    qbit.observed.delete(pack);
    clock += 301_001;
  } else alternatePublished = true;
  workflow.reopen();
  workflow.setClock(clock += 60_000);
  // One turn can advance the bounded cursor from the occupied candidate to
  // the new listing, which is immediately due on the next ordinary turn.
  for (let turn = 0; turn < 3; turn++) {
    await worker.runOnce({ priorityRequestId: second });
    if (queue.getResult(second).nextDueMs > clock) break;
  }
  let secondAttempt;
  const secondHash = reuse ? pack : alternate;
  if (!cancel) {
    const saved = queue.getResult(second);
    assert.equal(saved.state, 'stopped_observed', JSON.stringify(saved));
    secondAttempt = saved.attemptId;
    assert.equal((await workflow.runStart(saved.attemptId, qbit.fetch)).state, 'start_unknown');
    assert.deepEqual(qbit.observed.get(secondHash).files.map(file => file.priority), reuse ? [0, 1, 0, 0] : [1]);
  }
  assert.deepEqual(qbit.adds, cancel ? [pack] : [pack, secondHash]);
  assert.deepEqual(qbit.starts, cancel ? [pack] : [pack, secondHash]);
  if (!reuse) assert.deepEqual(qbit.observed.get(pack).files.map(file => file.priority), [0, 0, 1, 0]);
  assert.deepEqual(workflow.acquisitions.getAttempt(attemptId).episodeIds, [ids[0]]);
  assert.equal(workflow.requests.getRequest(first).status, 'held');
  if (!reuse) await publishExactStory({ workflow, moves, rescans, qbit, attemptId, hash: pack,
    episodeId: ids[0], name: names[2], nowMs: clock + 1 });
  if (!cancel) await publishExactStory({ workflow, moves, rescans, qbit, attemptId: secondAttempt,
    hash: secondHash, episodeId: ids[1], name: names[1], nowMs: clock + 2 });
  assert.deepEqual([...workflow.available], cancel ? [ids[0]] : ids);
  for (const requestId of cancel ? [first] : [first, second]) {
    assert.equal(requestPresentation({ ...progress.read(requestId, { availableEpisodeIds: [...workflow.available] }),
      publicAvailability: 'verified_recently', publicVerifiedTargets: 1 }, 'series').stage, 'Ready to watch');
  }
});

function exactStoryExtra(episodeId) {
  return { key: 'x' + episodeId, anidbId: 42, episodeId, title: 'Example', label: 'Story ' + episodeId,
    kind: 'special', availability: 'missing', request: { intent: { state: 'ready', anidbId: 42,
      title: 'Example', kind: 'series', monitorFuture: false, episodeIds: [episodeId] } } };
}

const episodeBytes = episodeId => Buffer.alloc(1000, episodeId % 256);

async function publishExactStory({ workflow, moves, rescans, qbit, attemptId, hash, episodeId, name, nowMs }) {
  const stagingHostPath = path.join(workflow.root, 'stage');
  const leaf = path.join(stagingHostPath, hash);
  const holdingRoot = path.join(workflow.root, 'holding');
  const importRoot = path.join(workflow.root, 'import');
  await Promise.all([leaf, holdingRoot, importRoot].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(path.join(leaf, name), episodeBytes(episodeId));
  const download = qbit.observed.get(hash);
  Object.assign(download.torrent, { progress: 1, amount_left: 0, state: 'uploading' });
  for (const file of download.files) file.progress = Number(file.priority > 0);
  download.files[0].is_seed = true;
  const prepared = await processPureCompletedAttempt({ requests: workflow.requests,
    acquisitions: workflow.acquisitions, pureMoves: moves, attemptId, nowMs,
    stagingHostPath, qbitStagingRoot: '/Downloads/negev', holdingRoot, importRoot,
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'syntheticSID' }, fetchImpl: qbit.fetch,
    verifyStagingRoot: async () => ({ state: 'verified_staging_root' }),
    verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }) });
  assert.equal(prepared.state, 'handoff_prepared', JSON.stringify(prepared));
  const manifest = moves.getIntent(attemptId).manifest;
  assert.deepEqual(manifest.files.map(file => [file.name, file.episodeIds]), [[name, [episodeId]]]);
  const published = await publishPureMove({ attemptId, ledger: moves, holdingRoot, importRoot, nowMs });
  assert.equal(published.state, 'published_observed', JSON.stringify(published));
  const relative = path.posix.join(path.basename(manifest.holdingPath), publishedFileName(manifest.files[0]));
  assert.deepEqual(await readFile(path.join(importRoot, relative)), episodeBytes(episodeId));
  const observed = await observeKnownCardAvailability({
    target: { anidbId: 42, kind: 'series', episodeId }, publicLibraryIds: [102],
    shokoMount: { appRoot: '/shoko', localRoot: importRoot },
    plexMount: { appRoot: '/plex', localRoot: importRoot },
    shoko: { state: 'ok', complete: true, shokoEpisodeId: episodeId, shokoSeriesId: 99,
      files: [{ fileId: episodeId, anidbId: 42, anidbFileId: episodeId, size: 1000, episodeIds: [episodeId],
        coverage: [{ episodeId, start: 0, end: 100 }], sourcePaths: ['/shoko/' + relative] }] },
    plex: { state: 'ok', complete: true, parts: [{ cardType: 'episode',
      itemGuid: 'tv.plex.agents.custom.shoko://episode/e' + episodeId,
      showGuid: 'tv.plex.agents.custom.shoko://show/99', libraryId: 102, ratingKey: episodeId,
      partId: episodeId, mediaId: episodeId, partIndex: 0, partCount: 1, size: 1000,
      plexPath: '/plex/' + relative, confirmedAccessible: true }] },
  });
  assert.equal(observed.state, 'available', JSON.stringify(observed));
  const observedMs = nowMs + 301_000;
  const item = rescans.listDue({ nowMs: observedMs }).find(item => item.attemptId === attemptId);
  const linked = await processShokoRescan({ item, ledger: rescans, importRoot,
    shokoMount: { appRoot: '/shoko', localRoot: importRoot }, nowMs: observedMs,
    readQueue: async () => ({ state: 'queue_idle_unverified' }),
    readFile: async ({ sourcePath }) => [{ ID: episodeId, Size: 1000,
      Locations: [{ AbsolutePath: sourcePath, IsAccessible: true }],
      SeriesIDs: [{ SeriesID: { ID: 99, AniDB: 42 }, EpisodeIDs: [{ AniDB: episodeId }] }] }],
    verifyPlex: async () => observed, rescan: async () => assert.fail('the fixture is already linked'),
  });
  assert.equal(linked.state, 'linked', JSON.stringify(linked));
  workflow.available.add(episodeId);
}

for (const [memberIndex, stage] of [
  [0, 'unsent'], [1, 'unsent'], [0, 'uncertain'], [1, 'uncertain'], [0, 'started'], [1, 'started'],
]) test(`an independently saved ${memberIndex === 0 ? 'carrier' : 'Auto sibling'} may cancel only while unsent (${stage})`, async t => {
  let downloaderAvailable = stage === 'started';
  const { workflow, group } = await setup(t, { separateAuto: true, third: true,
    readVersion: () => downloaderAvailable ? new Response('v5.3.0') : new Response(null, { status: 503 }) });
  const ids = group.extras.map(extra => extra.requestId);
  const carrier = ids[0], cancelling = ids[memberIndex];
  const resultBeforeCancel = await workflow.run({ requestId: carrier });
  assert.equal(resultBeforeCancel.state, stage === 'started' ? 'stopped_observed' : 'held');
  assert.deepEqual(workflow.added, stage === 'started' ? ['one-descriptor'] : []);
  const db = new DatabaseSync(workflow.dbPath, { readOnly: true });
  try {
    const attempt = db.prepare('SELECT id FROM acquisition_attempts WHERE request_id=?').get(carrier).id;
    assert.equal(db.prepare('SELECT COUNT(DISTINCT group_id) count FROM request_group_extras WHERE pack_attempt_id=?')
      .get(attempt).count, 2);
    if (stage === 'uncertain') assert.equal(workflow.acquisitions.beginDispatch({ attemptId: attempt, nowMs: NOW + 1 }).sendNow, true);
    if (stage === 'started') assert.equal((await workflow.runStart(attempt)).state, 'start_unknown');
    workflow.reopen();
    assert.equal(workflow.requests.getRequest(cancelling).canCancel, stage === 'unsent');
    const result = workflow.requests.cancelRequest({ requesterId: 1, requestId: cancelling, nowMs: NOW + 2 });
    if (stage !== 'unsent') {
      assert.equal(result.reason, 'acquisition_started');
      assert.equal(workflow.acquisitions.getAttempt(attempt).status,
        stage === 'uncertain' ? 'dispatch_unknown' : 'torrent_observed');
      assert.deepEqual(workflow.added, stage === 'uncertain' ? [] : ['one-descriptor']);
    } else {
      assert.equal(result.state, 'cancelled');
      assert.equal(db.prepare('SELECT COUNT(*) count FROM request_group_extras WHERE pack_attempt_id=?')
        .get(attempt).count, 0);
      const surviving = ids.filter(id => id !== cancelling);
      for (const id of surviving) assert.equal(workflow.requests.getRequest(id).canCancel, true);
      assert.deepEqual(workflow.added, []);
      downloaderAvailable = true;
      workflow.setClock(NOW + 1_000);
      workflow.reopen();
      const resumed = await dispatch(workflow, surviving[0]);
      assert.equal(resumed.state, 'stopped_observed', JSON.stringify(resumed));
      assert.deepEqual(db.prepare('SELECT request_id FROM request_group_extras WHERE pack_attempt_id=?')
        .all(resumed.attemptId).map(row => row.request_id), [surviving[1]]);
      assert.deepEqual(workflow.added, ['one-descriptor']);
      assert.equal((await workflow.runStart(resumed.attemptId)).state, 'start_unknown');
      assert.deepEqual(workflow.startPriorities[0].map(file => file.priority),
        memberIndex === 0 ? [0, 1, 0, 0, 1] : [0, 0, 1, 0, 1]);
    }
  } finally { db.close(); }
});
for (const carrierIndex of [0, 2]) {
  test('separate same-owner Auto receipts share exact selections before Add (carrier ' + carrierIndex + ')', async t => {
    const { workflow: f, group } = await setup(t, { separateAuto: true, third: true });
    const carrier = group.extras[carrierIndex].requestId;
    const outcome = await dispatch(f, carrier);
    assert.equal(outcome.state, 'stopped_observed', JSON.stringify(outcome));
    const linked = group.extras.filter(extra => extra.requestId !== carrier);
    const journal = f.acquisitions.getTorrentSelection(outcome.attemptId);
    assert.deepEqual(journal.excludedFileNames, [files[0],files[3]].sort());
    const db = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT request_id FROM request_group_extras WHERE pack_attempt_id=? ORDER BY request_id')
        .all(outcome.attemptId).map(row=>row.request_id), linked.map(row=>row.requestId).sort((a,b)=>a-b));
    } finally { db.close(); }
    f.reopen();
    assert.equal((await f.runStart(outcome.attemptId)).state, 'start_unknown');
    assert.deepEqual(f.added, ['one-descriptor']);
  });
}

import { openCompletionQueue } from '../src/acquisition/completion-queue.mjs';
test('three independent requests display one shared transfer without claiming per-file progress', async t => {
  const {workflow:f,group}=await setup(t,{separateAuto:true,third:true});
  const {attemptId}=await dispatch(f,group.extras[0].requestId);
  await f.runStart(attemptId);
  assert.deepEqual(f.startPriorities[0].map(file=>file.priority),[0,1,1,0,1]);
  f.reopen();
  const moves=openPureMoveLedger(f.dbPath);
  const q=openCompletionQueue(f.dbPath,{pureMode:true});
  const p=openRequestProgress(f.dbPath,{pureMode:true,now:()=>NOW+600000});
  try {
    const claim=q.claimNext({nowMs:NOW+590000});
    q.recordResult({...claim,state:'held',reason:'incomplete',checkedMs:NOW+591000,
      transfer:{progressBasisPoints:1700,transferState:'stalled',speedBytesPerSecond:0,etaSeconds:null}});
    for (const {requestId,episodeId} of group.extras){
      const progress=p.read(requestId);
      const display=requestPresentation(progress,'series',{nowMs:NOW+600000});
      assert.equal(display.stage,'Waiting for peers');
      assert.equal(display.progressPercent,17);
      assert.match(display.detail,/shared/i);
      assert.equal(p.episodeStates([{requestId,episodeId}]).get(episodeId)?.state,'waiting_peers');
      assert.equal(f.requests.getRequest(requestId).canCancel,false);
      assert.equal(p.read(requestId,{availableEpisodeIds:[episodeId]}).transfer,undefined);
    }
  } finally { p.close();q.close();moves.close(); }
});
