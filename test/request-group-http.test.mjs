import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createReleaseSelection } from '../src/acquisition/release-selection.mjs';
import { createStoryExtrasReader } from '../src/requests/story-extras.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { createStoryExtrasService } from '../src/web/story-extras-service.mjs';
import { buildUserApp } from '../src/web/user-app.mjs';

const origin = 'http://localhost:3000';
const password = 'synthetic-request-group-passphrase';
const episode = (id, type = 'Episode', airDate = '2020-01-01') =>
  ({ id, type, number: id, title: `Entry ${id}`, airDate });
const record = (anidbId, format, episodes, restricted = false) => ({
  state: 'details', anidbId, title: `Title ${anidbId}`,
  kind: format === 'Movie' ? 'movie' : 'series', format, episodes, restricted,
  page: 1, complete: true, total: episodes.length, nextPage: null, episodeCount: 1,
  airDate: '2020-01-01', endDate: '2020-01-01',
});
const catalogue = new Map([
  [100, record(100, 'TV', [episode(1), episode(21, 'Special'), episode(22, 'Special', '2026-12-22'), episode(31, 'Credit')])],
  [200, record(200, 'OVA', [episode(2)])],
  [300, record(300, 'Movie', [episode(3), episode(4)], true)],
]);
const payload = {
  anidbId: 100, includeSeason: true, requestKey: 'selected-extras', releaseMode: 'auto',
  residualMode: 'auto', extras: [{ anidbId: 100, episodeId: 21 }, { anidbId: 200, episodeId: 2 }],
};

async function fixture(t, { state={},pauseOnRelated, owned = null, seasonState,
  titles = catalogue, alreadyAvailable = [] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-request-group-'));
  const dbPath = path.join(dir, 'negev.sqlite');
  const accounts = openAccountLedger(dbPath);
  const requests = openRequestLedger(dbPath);
  await accounts.bootstrapAdmin({ username: 'Owner', password });
  const today = () => '2026-12-03';
  const now = () => Date.parse(today());
  const known = ({ anidbId }) => titles.has(anidbId);
  const available = new Set([...alreadyAvailable, ...(seasonState === 'airing' ? [1] : [])]);
  const loadDetail = async ({ anidbId }) => {
    const detail = titles.get(anidbId);
    if (anidbId !== 100 || !seasonState) return detail;
    if (seasonState === 'airing') return { ...detail, endDate: null, episodeCount: 2 };
    const airDate = '2026-12-18';
    return { ...detail, airDate, endDate: null, episodes: detail.episodes.map(entry => ({ ...entry, airDate })) };
  };
  const recentlyAvailable = ({ episodeId }) => available.has(episodeId);
  const prepareRequest = createHeldRequestSubmitter({ now, today, loadDetail:input=>state.busy?{state:"busy"}:loadDetail(input), recentlyAvailable,
    confirmKnownTitle: known, ledger: { ...requests, submit: submission => ({ state: 'prepared', submission }) },
    authorizeRequester: ({ requesterId }) => ({
      active: Boolean(accounts.getActiveUser({ userId: requesterId })),
      adultAllowed: accounts.getActiveUser({ userId: requesterId })?.adultAllowed === true,
    }),
  });
  const readExtras = createStoryExtrasReader({ loadPage: loadDetail, today, recentlyAvailable,
    readRelations: async ({ anidbId }) => {
      await pauseOnRelated?.();
      return { state: 'related_titles', anidbId, items: [
        { anidbId: 200, relation: 'SideStory' }, { anidbId: 300, relation: 'SideStory' },
      ] };
    },
  });
  const wakeups = [];
  const storyExtras = createStoryExtrasService({ requests, readExtras, confirmKnownTitle: known,
    prepareRequest, ensurePublicScope: () => {}, recentlyAvailable,
    getAcquisitionReady: () => true, allowedAnidbIds: null,
    ownershipGate: owned === null ? null : {
      refresh: async () => ({ state: 'ready' }), status: id => id === owned ? 'owned' : 'eligible',
    },
    wakeRequest: id => wakeups.push(id), onNewParent: () => {}, now, today,
  });
  const releaseSelection = createReleaseSelection({ requests, now, today, loadDetail,
    discoverCandidates: () => assert.fail('a watch without current episodes does not search for a release') });
  const app = await buildUserApp({ accounts, sessionKey: randomBytes(32), publicOrigin: origin, releaseSelection,
    secureCookies: false, loadDetail, readTitleClassification: loadDetail, confirmKnownTitle: known,
    hydrateTitle:async()=>({state:"busy"}),findSubmission:requests.findSubmission,queuePendingTitle:async input=>{state.pending=input;return {state:"pending",intentId:4}},
    readRequestKind: input => state.busy?null:titles.get(input.anidbId)?.kind,
    storyExtras, submitRequest: async input => {
      if(state.denied)return {state:"busy"};
      const prepared=await prepareRequest(input);
      return prepared.state==='prepared' ? requests.submit(prepared.submission) : prepared;
    }, readRequest: id => requests.getRequest(id) });
  t.after(async () => {
    await app.close();
    requests.close();
    accounts.close();
    await rm(dir, { recursive: true, force: true });
  });
  const login = await app.inject({ method: 'POST', url: '/api/login',
    headers: { origin }, payload: { username: 'Owner', password } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = login.headers['set-cookie'].split(';')[0];
  const session = await app.inject({ url: '/api/session', headers: { cookie } });
  const headers = { cookie, origin, 'x-negev-csrf': session.json().csrfToken };
  const submit = (input = payload) =>
    app.inject({ method: 'POST', url: '/api/request-groups', headers, payload: input });
  return { app, headers, submit, accounts, requests, available, wakeups, now, dbPath };
}

for (const mode of ['auto', 'manual']) {
  test(`HTTP saves a whole linked mini-series in ${mode} mode and rejects an oversized partial selection`, async t => {
    const episodes = Array.from({ length: 24 }, (_, i) => ({ ...episode(2001 + i), number: i + 1 }));
    const titles = new Map(catalogue).set(200, { ...record(200, 'Web', episodes), episodeCount: 24 });
    const { submit, requests, wakeups } = await fixture(t, { titles, alreadyAvailable: [1, 2001] });
    const extras = episodes.map(({ id }) => ({ anidbId: 200, episodeId: id }));
    const command = { ...payload, includeSeason: false, releaseMode: mode, residualMode: mode, extras };
    const unsafe = await submit({ ...command, extras: extras.slice(1) });
    assert.equal(unsafe.statusCode, 409, unsafe.body);
    assert.equal(unsafe.json().reason, 'extra_selection_changed');
    assert.equal(requests.listRequestGroups({ ownerUserId: 1 }).items.length, 0);

    const saved = await submit(command);
    assert.equal(saved.statusCode, 202, saved.body);
    const { group } = saved.json();
    assert.equal(group.parentRequestId, null);
    assert.deepEqual(group.extras.map(row => row.episodeId), episodes.map(row => row.id));
    assert.equal(group.extras[0].status, 'available');
    assert.equal(group.extras[0].requestId, null);
    assert.ok(group.extras.slice(1).every(row => row.mode === mode && row.requestId));
    const requestIds = [...new Set(group.extras.slice(1).map(row => row.requestId))];
    assert.equal(requestIds.length, 1);
    assert.deepEqual(requests.getRequest(requestIds[0]).episodeIds, episodes.slice(1).map(row => row.id));
    assert.deepEqual(wakeups, mode === 'auto' ? requestIds : []);
    assert.equal((await submit(command)).json().group.id, group.id);
  });

  test(`HTTP groups one numbered catalogue OVA in ${mode} mode`, async t => {
    const entries = [
      { ...episode(1001, 'Special'), number: 6, title: 'Moonlight Stories OVA 1' },
      { ...episode(1002, 'Special'), number: 10, title: 'Moonlight Stories OVA 2' },
      { ...episode(1003, 'Special'), number: 11, title: 'Moonlight Stories OVA 3' },
      { ...episode(1004, 'Special'), number: 12, title: 'Unrelated Holiday OVA 1' },
      { ...episode(1005, 'Special'), number: 13, title: 'Unrelated Holiday OVA 3' },
    ];
    const titles = new Map(catalogue).set(100, record(100, 'TV', [episode(1), ...entries]));
    const { app, headers, submit, requests } = await fixture(t, { titles, alreadyAvailable: [1001] });
    const options = await app.inject({ url: '/api/catalogue/100/extras', headers });
    assert.equal(options.statusCode, 200, options.body);
    const specials = options.json().options.filter(row => row.anidbId === 100);
    assert.deepEqual(specials.map(row => row.work?.title ?? null), [
      'Moonlight Stories', 'Moonlight Stories', 'Moonlight Stories', null, null,
    ]);
    const result = await submit({ ...payload, includeSeason: false, releaseMode: mode, residualMode: mode,
      extras: entries.map(row => ({ anidbId: 100, episodeId: row.id })) });
    assert.equal(result.statusCode, 202, result.body);
    const extras = result.json().group.extras;
    assert.equal(extras[0].requestId, null);
    assert.equal(new Set(extras.slice(1).map(row => row.requestId)).size, 3);
    assert.equal(extras[1].requestId, extras[2].requestId);
    const request = requests.getRequest(extras[1].requestId);
    assert.deepEqual(request.episodeIds, [1002, 1003]);
    assert.equal(request.linkedExtraWork, true);
    assert.equal(requests.getReleaseControl(request.id).mode, mode);
  });
}

for (const [seasonState, residualMode] of [['upcoming', 'manual'], ['airing', 'auto']]) {
  test(`HTTP keeps the ${seasonState} watch Manual with a separate ${residualMode} extra`, async t => {
    const { app, headers, requests, submit, now } = await fixture(t, { seasonState });
    const saved = await submit({ ...payload, releaseMode: 'manual', residualMode,
      extras: [{ anidbId: 200, episodeId: 2 }] });
    assert.equal(saved.statusCode, 202, saved.body);
    const { group } = saved.json();
    assert.ok(group.parentRequestId);
    assert.equal(requests.findActiveWatch({ requesterId: 1, anidbId: 100 }), group.parentRequestId);
    assert.deepEqual(requests.getRequest(group.parentRequestId).episodeIds, []);
    assert.equal(requests.getReleaseControl(group.parentRequestId, now()).mode, 'manual');
    assert.equal(group.parentNeedsReleaseChoice, false);
    assert.equal(group.parentFutureMode, 'manual');
    assert.equal(group.packState, 'fallback');
    assert.equal(group.extras[0].status, residualMode === 'manual' ? 'manual_required' : 'queued');
    assert.equal(requests.getReleaseControl(group.extras[0].requestId, now()).mode, residualMode);
    const updated = await app.inject({ method: 'POST', url: `/api/requests/${group.parentRequestId}/release-choice`,
      headers, payload: { action: 'future-auto', revision: 1 } });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().control.mode, 'auto');
    const replay = await app.inject({ url: `/api/request-groups/${group.id}`, headers });
    assert.equal(replay.json().group.parentFutureMode, 'auto');
    assert.equal(replay.json().group.extras[0].mode, residualMode);
  });
}

test('HTTP queues the season and the exact extras independently and replays without duplicates', async t => {
  const { app, headers, requests, submit, available, wakeups, now, dbPath } = await fixture(t);
  const options = await app.inject({ url: '/api/catalogue/100/extras', headers });
  assert.equal(options.statusCode, 200, options.body);
  assert.deepEqual(options.json().options.map(row => row.episodeId), [21, 22, 2, 3, 4]);
  assert(!Object.hasOwn(options.json(), 'details'));
  const first = await submit();
  assert.equal(first.statusCode, 202, first.body);
  const { group } = first.json();
  assert.deepEqual(group.extras.map(extra => extra.status), ['queued', 'queued']);
  const queue = openAcquisitionRequestQueue(dbPath);

  const extra = (() => {
    try { return queue.claimNext({ nowMs: now(), priorityRequestId: group.extras[0].requestId }); }
    finally { queue.close(); }
  })();
  assert.equal(extra.requestId, group.extras[0].requestId);
  assert.equal(group.extras.length, 2);
  assert.equal(requests.countRequests(), 3);
  assert.deepEqual(requests.getRequest(group.parentRequestId).episodeIds, [1]);
  assert.deepEqual(requests.getRequest(group.extras[0].requestId).episodeIds, [21]);
  assert.deepEqual(requests.getRequest(group.extras[1].requestId).episodeIds, [2]);
  assert.equal(requests.getReleaseControl(group.parentRequestId, now()).mode, 'auto');
  assert.equal(Object.hasOwn(group, 'ownerUserId'), false);
  assert.equal(Object.hasOwn(group, 'commandHash'), false);
  assert.equal(wakeups.length, 3);
  available.add(2);
  const replay = await submit({ ...payload, extras: [...payload.extras].reverse() });
  assert.equal(replay.statusCode, 202, replay.body);
  assert.equal(replay.json().group.id, group.id);
  assert.equal(replay.json().group.extras[1].status, 'available');
  assert.equal(requests.countRequests(), 3);
  assert.equal(wakeups.length, 3);
  assert.equal((await submit({ ...payload, includeSeason: false })).json().reason, 'idempotency_key_conflict');
});

test('HTTP validates related extras, keeps dated exact children, and requires Manual for the remainder', async t => {
  const { app, headers, requests, submit, now } = await fixture(t);
  const command = { ...payload, includeSeason: false, releaseMode: 'manual', residualMode: 'manual',
    extras: [{ anidbId: 100, episodeId: 21 }, { anidbId: 100, episodeId: 22 }] };
  const saved = await submit(command);
  assert.equal(saved.statusCode, 202, saved.body);
  const { group } = saved.json();
  assert.equal(group.parentRequestId, null);
  assert.deepEqual(group.extras.map(row => row.status), ['manual_required', 'upcoming']);
  assert.equal(requests.getReleaseControl(group.extras[0].requestId, now()).mode, 'manual');
  assert.equal(group.extras[1].eligibleAfterMs, Date.parse('2026-12-22'));
  assert.equal((await submit({ ...command, requestKey: 'credit',
    extras: [{ anidbId: 100, episodeId: 31 }] })).json().reason, 'extra_selection_changed');
  assert.equal((await submit({ ...command, requestKey: 'editions', extras: [
    { anidbId: 300, episodeId: 3 }, { anidbId: 300, episodeId: 4 },
  ] })).json().reason, 'ambiguous_movie_scope');
  assert.equal(requests.countRequests(), 2);
  const page = await app.inject({ url: '/api/request-groups?limit=1', headers });
  assert.deepEqual(page.json(), { items: [group], nextBeforeId: null });
});

test('HTTP ownership gate can hold a related item before the group or its season is saved', async t => {
  const { requests, submit } = await fixture(t, { owned: 200 });
  const result = await submit();
  assert.equal(result.statusCode, 409, result.body);
  assert.equal(result.json().reason, 'title_sonarr_owned');
  assert.equal(requests.countRequests(), 0);
});

test('an older client can still request separate Auto extras alongside a Manual season', async t => {
  const { requests, submit, now } = await fixture(t);
  const result = await submit({ ...payload, releaseMode: 'manual', residualMode: 'auto' });
  assert.equal(result.statusCode, 202, result.body);
  const { group } = result.json();
  assert.equal(group.packState, 'fallback');
  assert.equal(requests.getReleaseControl(group.parentRequestId, now()).mode, 'manual');
  assert.deepEqual(group.extras.map(row => row.status), ['queued', 'queued']);
});

test('HTTP signing out during related evidence prevents the whole group from committing', async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { app, headers, requests, submit } = await fixture(t, {
    pauseOnRelated: () => { entered.resolve(); return resume.promise; },
  });
  const pending = submit().then(result => result);
  await entered.promise;
  const logout = await app.inject({ method: 'POST', url: '/api/logout', headers, payload: {} });
  assert.equal(logout.statusCode, 204);
  resume.resolve();
  assert.equal((await pending).statusCode, 401);
  assert.equal(requests.countRequests(), 0);
  assert.deepEqual(requests.listRequestGroups({ ownerUserId: 1 }).items, []);
});

test('HTTP applies access on options and durable receipt reads', async t => {
  const { app, headers, submit } = await fixture(t);
  const accepted = await submit({ ...payload, extras: [{ anidbId: 300, episodeId: 3 }] });
  assert.equal(accepted.statusCode, 202, accepted.body);
  const groupId = accepted.json().group.id;
  const filtered = await app.inject({ url: `/api/request-groups/${groupId}?hideAdult=true`, headers });
  assert.equal(filtered.statusCode, 200, filtered.body);
  assert.deepEqual(filtered.json().group.extras, []);
  assert.equal((await app.inject({ url: `/api/request-groups/${groupId}` })).statusCode, 401);
});

for (const selected of [[2001, 2002, 2003, 2004], [2002, 2004]]) {
  test(`HTTP submits the selected ${selected.length} OVA episodes on one independent request`, async t => {
    const episodes = [2001, 2002, 2003, 2004].map((id, index) => ({ ...episode(id), number: index + 1 }));
    const titles = new Map(catalogue).set(200, { ...record(200, 'OVA', episodes), episodeCount: 4 });
    const { submit, requests } = await fixture(t, { titles });
    const saved = await submit({ ...payload, extras: selected.map(episodeId => ({ anidbId: 200, episodeId })) });
    assert.equal(saved.statusCode, 202, saved.body);
    const { group } = saved.json();
    assert.ok(group.parentRequestId);
    assert.ok(group.extras.every(extra => extra.status === 'queued'));
    const requestIds = [...new Set(group.extras.map(extra => extra.requestId))];
    assert.equal(requestIds.length, 1);
    assert.notEqual(requestIds[0], group.parentRequestId);
    assert.deepEqual(requests.getRequest(requestIds[0]).episodeIds, selected);
  });
}

for (const mode of ['auto', 'manual']) {
  test(`HTTP keeps the selected embedded work together in ${mode} mode`, async t => {
    const episodes = [273428, 273429, 273430].map((id, index) =>
      ({ ...episode(id, 'Special'), number: index + 1 }));
    const titles = new Map(catalogue).set(17617, record(17617, 'TV', [episode(1), ...episodes]));
    const { submit, requests } = await fixture(t, { titles, alreadyAvailable: [273428] });
    const saved = await submit({ anidbId: 17617, includeSeason: false,
      releaseMode: mode, residualMode: mode, requestKey: 'embedded-selection',
      extras: episodes.map(e => ({ anidbId: 17617, episodeId: e.id })) });
    assert.equal(saved.statusCode, 202, saved.body);
    const extras = saved.json().group.extras;
    assert.equal(extras[0].requestId, null);
    assert.equal(extras[1].requestId, extras[2].requestId);
    const request = requests.getRequest(extras[1].requestId);
    assert.equal(request.linkedExtraWork, true);
    assert.deepEqual(request.episodeIds, [273429, 273430]);
    assert.equal(requests.getReleaseControl(request.id).mode, mode);
  });
}

test('cancelled group replay has an explicit outcome and never requeues',async t=>{
 const {submit,requests,now}=await fixture(t);
 const body={...payload,includeSeason:false,extras:payload.extras.slice(0,1)};
 const original=(await submit(body)).json();
 const requestId=original.group.extras[0].requestId;
 assert.equal(requests.cancelRequest({requesterId:1,requestId,nowMs:now()+1}).state,'cancelled');
 const replay=(await submit(body)).json();
 assert.equal(replay.group.outcome,'cancelled');assert.equal(replay.group.extras[0].requestId,requestId);
});
test('authenticated overlapping final-episode submissions reuse the active closed watch',async t=>{
  const detail={...record(100,'TV',[episode(1),episode(2),episode(3)]),episodeCount:3};
  const {app,headers,requests,now}=await fixture(t,{titles:new Map([[100,detail]]),alreadyAvailable:[1]});
  const {requestId}=requests.submit({requesterId:1,requestKey:'watch-three',nowMs:10,
    intent:{state:'ready',anidbId:100,kind:'series',monitorFuture:true,episodeIds:[1]}});
  requests.advanceAiring({requestId,detail,releaseState:'completed',today:'2026-12-03'});
  assert.equal(requests.getRequest(requestId).watchClosed,true);
  const submit=(key,episodeIds,releaseMode='auto')=>app.inject({method:'POST',url:'/api/requests',headers,
    payload:{requestKey:key,scope:'episodes',anidbId:100,episodeIds,releaseMode}});
  const responses=await Promise.all([submit('one',[3]),submit('two',[2,3]),submit('three',[3,2],'auto_review'),
    submit('four',[2,3],'manual')]);
  for(const result of responses) {
    assert.equal(result.statusCode,202,result.body);
    assert.equal(result.json().requestId,requestId);
    assert.equal(result.json().created,false);
  }
  const season=await app.inject({method:'POST',url:'/api/requests/seasons',headers,
    payload:{seasons:[{requestKey:'season',anidbId:100,releaseMode:'auto_review'}]}});
  assert.equal(season.json().items[0].result.requestId,requestId,season.body);
  assert.equal(requests.getReleaseControl(requestId).mode,'auto');
  assert.equal(requests.cancelRequest({requesterId:1,requestId,nowMs:now()}).state,'cancelled');
  const retry=await submit('fresh',[2,3]);
  assert.equal(retry.json().created,true,retry.body);
  assert.notEqual(retry.json().requestId,requestId);
});

test('a series receipt survives a lost reply and a busy catalogue without changing mode',async t=>{
 const state={busy:false};
 const {app,headers}=await fixture(t,{state});
 const post=async (releaseMode='auto')=>(await app.inject({method:'POST',url:'/api/requests/seasons',headers,
   payload:{seasons:[{anidbId:100,requestKey:'stable',releaseMode}]}})).json().items[0];
 const first=await post();
 assert.equal(first.status,202);
 state.busy=true;
 const retry=await post();
 assert.equal(retry.status,202);
 assert.equal(retry.result.requestId,first.result.requestId);
 assert.equal(retry.result.created,false);
 assert.equal((await post('manual')).status,409);
});
test('a busy season intake preserves the series constraint',async t=>{
 const state={busy:true};
 const {app,headers}=await fixture(t,{state});
 const post=async ()=>(await app.inject({method:'POST',url:'/api/requests/seasons',headers,
   payload:{seasons:[{anidbId:100,requestKey:'busy',releaseMode:'auto_review'}]}})).json().items[0];
 const result=await post();
 assert.equal(result.status,202);
 assert.equal(result.result.state,'pending');
 assert.equal(state.pending.expectedKind,'series');
 assert.equal(state.pending.releaseMode,'auto_review');
});

test('concurrent season replies keep the first scope and require current access',async t=>{
 const titles=new Map(catalogue);
 const {app,headers,dbPath}=await fixture(t,{titles});
 const post=(anidbId=100)=>app.inject({method:'POST',url:'/api/requests/seasons',headers,
   payload:{seasons:[{anidbId,requestKey:'concurrent'}]}});
 const [a,b]=await Promise.all([post(),post()]);
 const results=[a,b].map(r=>r.json().items[0].result);
 assert.equal(results.filter(r=>r.created).length,1);
 assert.equal(results[0].requestId,results[1].requestId);
 assert.equal((await post(200)).json().items[0].status,409);
 const changed=await app.inject({method:'POST',url:'/api/requests',headers,payload:{anidbId:100,scope:'episodes',episodeIds:[1],requestKey:'concurrent'}});
 assert.equal(changed.statusCode,409);
 const db=new DatabaseSync(dbPath);
 try{
   titles.set(100,{...titles.get(100),restricted:true});
   db.exec('UPDATE users SET adult_allowed=0');
   assert.equal((await post()).json().items[0].status,403);
   db.exec('UPDATE users SET session_version=session_version+1');
   assert.equal((await post()).statusCode,401);
 }finally{db.close()}
});

test('hydration and season submission have different busy receipts',async t=>{
 const state={denied:true};
 const {app,headers}=await fixture(t,{state});
 const hydrate=await app.inject({method:'POST',url:'/api/catalogue/100/load-detail',headers,payload:{}});
 assert.equal(hydrate.statusCode,503);
 const post=await app.inject({method:'POST',url:'/api/requests/seasons',headers,payload:{seasons:[{anidbId:100,requestKey:'denied'}]}});
 assert.equal(post.json().items[0].status,202);
 assert.equal(state.pending.expectedKind,'series');
});
test('legacy Auto season receipt replays only an existing series under the original owner',async t=>{
 const state={busy:true};
 const {app,headers,requests}=await fixture(t,{state});
 const saved=requests.submit({requesterId:1,requestKey:'legacy',nowMs:100,commandKey:JSON.stringify([100,'installment',null]),
   intent:{state:'ready',kind:'series',anidbId:100,episodeIds:[1],monitorFuture:false}});
 const post=async releaseMode=>(await app.inject({method:'POST',url:'/api/requests/seasons',headers,payload:{seasons:[{anidbId:100,requestKey:'legacy',releaseMode}]}})).json().items[0];
 assert.equal((await post('auto')).result.requestId,saved.requestId);
 const replay=await post('auto_review');
 assert.equal(replay.status,202);
 assert.equal(replay.result.requestId,saved.requestId);
 assert.equal(replay.result.created,false);
 assert.equal(replay.result.autoReviewPending,false);
 assert.equal((await post('manual')).status,409);
 assert.equal(state.pending,undefined);
});

for(const mode of ['auto_review','manual'])test('legacy UI retry respects saved '+mode+' control',async t=>{
 const {app,headers,requests}=await fixture(t,{state:{busy:true}});
 const saved=requests.submit({requesterId:1,requestKey:'old',nowMs:Date.now(),releaseMode:mode,
   commandKey:JSON.stringify([100,'installment',null]),
   intent:{state:'ready',kind:'series',anidbId:100,episodeIds:[1],monitorFuture:false}});
 const retry=(await app.inject({method:'POST',url:'/api/requests/seasons',headers,
   payload:{seasons:[{anidbId:100,requestKey:'old',releaseMode:'auto_review'}]}})).json().items[0];
 assert.equal(retry.status,mode==='manual'?409:202);
 if(mode==='auto_review')assert.equal(retry.result.requestId,saved.requestId);
});

test('season confirmation only reads exact committed scopes, with no new intent for a missing key',async t=>{
 const state={busy:false};
 const {app,headers}=await fixture(t,{state});
 const post=async (key,confirmOnly=true,releaseMode='auto_review')=>(await app.inject({method:'POST',url:'/api/requests/seasons',headers,
   payload:{confirmOnly,seasons:[{anidbId:100,requestKey:key,releaseMode}]}})).json().items[0];
 const first=await post('saved',false);
 assert.equal(first.status,202);
 state.busy=true;
 const saved=await post('saved');
 assert.equal(saved.result.requestId,first.result.requestId);assert.equal(saved.result.created,false);
 assert.equal((await post('absent')).result.reason,'request_receipt_unconfirmed');
 assert.equal(state.pending,undefined);
 assert.equal((await post('saved',true,'manual')).status,409);
});

test('season confirmations have a separate bounded account quota even after five saves',async t=>{
 const {app,headers,requests}=await fixture(t,{state:{busy:false}});
 const post=(n,confirmOnly)=>app.inject({method:'POST',url:'/api/requests/seasons',headers,
   payload:{confirmOnly,seasons:[{anidbId:100,requestKey:'batch'+n,releaseMode:'auto_review'}]}});
 for(let n=0;n<5;n++)assert.equal((await post(n,true)).json().items[0].status,404);
 assert.equal((await post(5,true)).statusCode,429);
 assert.equal(requests.countRequests(),0);
 for(let n=0;n<5;n++)assert.equal((await post(n,false)).statusCode,200);
 assert.equal((await post(5,false)).statusCode,429);
});
