import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { buildUserApp } from '../src/web/user-app.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openPendingTitleLedger } from '../src/requests/pending-title-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';

const origin = 'http://localhost:3000';
const owner = { id: 7, username: 'Owner', role: 'admin',
  sessionVersion: 1, adultAllowed: true };
const accounts = (user = owner) => ({
  authenticate: async () => user,
  getSessionUser: ({ userId, version }) => userId === user.id &&
    version === user.sessionVersion ? user : null,
  registerInvite: async () => null, createInvite: () => null,
  revokeSessions: () => false,
});

for (const phase of ['selecting', 'proposal', 'chosen', 'consumed', 'expired', 'cancelled', 'no_targets', 'foreign_owner']) {
  test(`resolved preparation replay recovers only a live owned review: ${phase}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-resolved-review-')), dbPath = path.join(root, 'state.sqlite');
    const requests = openRequestLedger(dbPath), pending = openPendingTitleLedger(dbPath);
    let nowMs = 1000, submissions = 0;
    const prep = pending.enqueue({ requesterId: 7, anidbId: 4158, title: 'Pale Cocoon', requestKey: 'cold-one', releaseMode: 'auto_review', nowMs });
    const claim = pending.claimDue({ nowMs, leaseMs: 5000 });
    const saved = requests.submit({ requesterId: phase === 'foreign_owner' ? 8 : 7, requestKey: 'cold-one',
      commandKey: JSON.stringify([4158, 'installment', null]), releaseMode: 'auto_review', nowMs,
      intent: { state: 'ready', anidbId: 4158, kind: 'series', monitorFuture: true, episodeIds: phase === 'no_targets' ? [] : [88] } });
    assert.equal(pending.finish({ intentId: prep.intentId, version: claim.version,
      normalRequestId: saved.requestId, nowMs: 1001 }).state, 'resolved');
    if (['proposal', 'chosen', 'consumed'].includes(phase)) {
      const control = requests.getReleaseControl(saved.requestId, nowMs);
      const selection = { candidate: { indexerId: 7, guid: 'registered', title: 'Pale Cocoon BD 720p', size: 100 },
        preview: { torrentHash: 'a'.repeat(40), episodeIds: [88], files: [{ name: 'Film.mkv', size: 100, episodeIds: [88] }] } };
      const next = phase === 'proposal' ? { mode: 'auto', phase, expiresMs: nowMs + 300000,
        proposal: { registered: selection, better: { ...selection, candidate: { ...selection.candidate, guid: 'better' } } } }
        : { mode: 'auto', phase, ...(phase === 'chosen' ? { selection } : {}) };
      assert.equal(requests.updateReleaseControl(saved.requestId, control.revision, next, nowMs).state, 'updated');
    }
    if (phase === 'expired') nowMs += 300001;
    if (phase === 'cancelled') requests.cancelRequest({ requesterId: 7, requestId: saved.requestId, nowMs });
    const app = await buildUserApp({ accounts: accounts(), sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
      now: () => nowMs, readRequest: id => requests.getRequest(id), readPendingTitleByKey: input => pending.getByKey(input),
      submitRequest: async () => { submissions++; return {}; }, releaseSelection: { snapshot: id => requests.getReleaseControl(id, nowMs) } });
    t.after(async () => { await app.close(); pending.close(); requests.close(); await rm(root, { recursive: true, force: true }); });
    const headers = await signedIn(app);
    const response = await app.inject({ method: 'POST', url: '/api/requests', headers,
      payload: { anidbId: 4158, scope: 'installment', requestKey: 'cold-one', releaseMode: 'auto_review' } });
    if (['cancelled', 'foreign_owner'].includes(phase)) assert.equal(response.statusCode, 409, response.body);
    else {
      assert.equal(response.statusCode, 202, response.body);
      assert.equal(response.json().requestId, saved.requestId);
      assert.equal(response.json().autoReviewPending, ['selecting', 'proposal'].includes(phase));
      assert.equal(response.json().created, false);
    }
    assert.equal(submissions, 0); assert.equal(requests.countRequests(), 1);
  });
}

async function signedIn(app) {
  const login = await app.inject({ method: 'POST', url: '/api/login',
    headers: { origin }, payload: { username: 'Owner',
      password: 'long-owner-passphrase' } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = login.headers['set-cookie'].split(';')[0];
  const session = await app.inject({ method: 'GET', url: '/api/session',
    headers: { cookie } });
  return { cookie, origin, 'x-negev-csrf': session.json().csrfToken };
}

test('film interest stays available as catalogue metadata gains a trailer and a future main entry', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-upcoming-film-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath), pending = openPendingTitleLedger(dbPath);
  const now = () => Date.UTC(2026, 11, 5);
  const catalogue = { state:'details', anidbId:4158, title:'Future film', kind:'movie',
    page:1, complete:true, nextPage:null, total:0, episodeCount:1, restricted:false,
    airDate:'2026-12-06', endDate:null, episodes:[] };
  const loadDetail = async () => catalogue;
  const submitRequest = createHeldRequestSubmitter({ loadDetail, ledger:requests,
    now, today:()=>'2026-12-05', confirmKnownTitle:()=>true,
    authorizeRequester:()=>({active:true,adultAllowed:true}) });
  const app = await buildUserApp({ accounts:accounts(), sessionKey:randomBytes(32),
    publicOrigin:origin, secureCookies:false, now, loadDetail, submitRequest,
    readRequest:id=>requests.getRequest(id), confirmKnownTitle:()=>true,
    queuePendingTitle:input=>pending.enqueue({ ...input, title:catalogue.title, nowMs:now() }) });
  t.after(async () => { await app.close(); pending.close(); requests.close(); await rm(root, { recursive:true, force:true }); });
  const headers = await signedIn(app);
  const trailer = { id:201, number:1, type:'Trailer', title:'Trailer', airDate:'2026-12-01' };
  const main = { id:101, number:1, type:'Episode', title:'Main film', airDate:'2026-12-06' };
  const snapshots = [[], [trailer], [trailer, main],
    [trailer, main, { ...main, id: 102, number: 2, title: 'Alternate cut' }]];
  for (let index=0; index<snapshots.length; index++) {
    catalogue.episodes=snapshots[index];
    catalogue.total=catalogue.episodes.length;
    const key='film-'+index;
    const saved=await app.inject({ method:'POST', url:'/api/requests', headers,
      payload:{ anidbId:4158, scope:'installment', requestKey:key } });
    assert.equal(saved.statusCode,202,saved.body);
    assert.equal(saved.json().state,'pending');
    assert.equal(pending.getByKey({ requesterId:owner.id, requestKey:key }).state,'pending');
    assert.equal(requests.countRequests(),0);
    assert.equal(pending.cancel({ requesterId:owner.id, intentId:saved.json().intentId, nowMs:now() }).state,
      'cancelled');
  }
});

test('a member can request the missing film in an otherwise playable collection once', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-film-collection-'));
  const requests = openRequestLedger(path.join(root, 'state.sqlite'));
  const now = () => Date.UTC(2026, 11, 5);
  const catalogue = { state: 'details', anidbId: 4158, title: 'Film collection', kind: 'movie',
    page: 1, complete: true, nextPage: null, total: 2, episodeCount: 2, restricted: false,
    airDate: '2026-12-01', episodes: [
      { id: 101, type: 'Episode', number: 1, title: 'Original', airDate: '2026-12-01' },
      { id: 102, type: 'Episode', number: 2, title: 'Follow-up', airDate: '2026-12-02' },
    ],
  };
  const loadDetail = async () => catalogue;
  const member = { ...owner, role: 'member' };
  const submitRequest = createHeldRequestSubmitter({ loadDetail, ledger: requests,
    now, today: () => '2026-12-05', confirmKnownTitle: () => true,
    authorizeRequester: () => ({ active: true, adultAllowed: true }),
    recentlyAvailable: ({ episodeId }) => episodeId === 101,
  });
  const app = await buildUserApp({ accounts: accounts(member), sessionKey: randomBytes(32),
    publicOrigin: origin, secureCookies: false, now, loadDetail, submitRequest,
    readRequest: id => requests.getRequest(id), confirmKnownTitle: () => true });
  t.after(async () => { await app.close(); requests.close(); await rm(root, { recursive: true, force: true }); });
  const headers = await signedIn(app);
  const save = (episodeId, requestKey) => app.inject({ method: 'POST', url: '/api/requests', headers,
    payload: { anidbId: 4158, scope: 'episodes', episodeIds: [episodeId], requestKey } });
  const owned = await save(101, 'film-owned');
  assert.equal(owned.statusCode, 409, owned.body);
  assert.equal(owned.json().reason, 'already_available');
  const first = await save(102, 'film-upper');
  const second = await save(102, 'film-lower');
  assert.equal(first.statusCode, 202, first.body);
  assert.equal(second.statusCode, 202, second.body);
  const { requestId } = first.json();
  assert.equal(second.json().requestId, requestId);
  assert.equal(second.json().created, false);
  assert.equal(requests.countRequests(), 1);
});

test('cold installment saves a preparation without client-supplied title or target',
  async () => {
    const calls = [];
    const app = await buildUserApp({ accounts: accounts(),
      sessionKey: randomBytes(32), publicOrigin: origin,
      secureCookies: false, readRequest: () => null,
      confirmKnownTitle: async () => true,
      submitRequest: async () => ({ state: 'held', reason: 'detail_pending' }),
      queuePendingTitle: (input) => { calls.push(input); return {
        state: 'pending', intentId: 12, created: true }; },
    });
    try {
      const headers = await signedIn(app);
      const body = { anidbId: 4158, scope: 'installment',
        requestKey: 'cold-one' };
      const forbidden = await app.inject({ method: 'POST',
        url: '/api/requests', headers: { cookie: headers.cookie, origin },
        payload: body });
      assert.equal(forbidden.statusCode, 403);
      const saved = await app.inject({ method: 'POST', url: '/api/requests',
        headers, payload: body });
      assert.equal(saved.statusCode, 202, saved.body);
      assert.deepEqual(saved.json(), { state: 'pending', intentId: 12,
        created: true });
      assert.equal(typeof calls[0].authorizeCommit,'function');
      assert.equal(calls[0].authorizeCommit(),null,'a current initiating session permits the durable queue write');
      assert.deepEqual(calls.map(({authorizeCommit,...input})=>input), [{ requesterId: 7,
        anidbId: 4158, requestKey: 'cold-one',
        initialReason: 'detail_pending' }]);
      const selected = await app.inject({ method: 'POST', url: '/api/requests',
        headers, payload: { ...body, scope: 'episodes', episodeIds: [88],
          requestKey: 'selected' } });
      assert.equal(selected.statusCode, 409);
      assert.equal(calls.length, 1);
    } finally { await app.close(); }
  });

test('an installment with no trustworthy release date saves a pending watch', async () => {
  const calls = [];
  const app = await buildUserApp({ accounts: accounts(),
    sessionKey: randomBytes(32), publicOrigin: origin,
    secureCookies: false, readRequest: () => null,
    confirmKnownTitle: async () => true,
    submitRequest: async () => ({ state: 'held', reason: 'release_state_unknown' }),
    queuePendingTitle: (input) => { calls.push(input); return {
      state: 'pending', intentId: 14, created: true }; },
  });
  try {
    const headers = await signedIn(app);
    const saved = await app.inject({ method: 'POST', url: '/api/requests',
      headers, payload: { anidbId: 4158, scope: 'installment',
        requestKey: 'unknown-date' } });
    assert.equal(saved.statusCode, 202, saved.body);
    assert.equal(saved.json().state, 'pending');
    assert.equal(saved.json().waitingFor, 'release_schedule');
    assert.equal(calls[0].initialReason, 'release_state_unknown');
  } finally { await app.close(); }
});

test('a film without an exact AniDB entry saves only a pending intent', async () => {
  let queued = 0;
  const app = await buildUserApp({ accounts: accounts(),
    sessionKey: randomBytes(32), publicOrigin: origin,
    secureCookies: false, readRequest: () => null,
    confirmKnownTitle: async () => true,
    submitRequest: async () => ({ state: 'held', reason: 'detail_incomplete' }),
    queuePendingTitle: () => { queued++; return {
      state: 'pending', intentId: 31, created: true }; },
  });
  try {
    const headers = await signedIn(app);
    const saved = await app.inject({ method: 'POST', url: '/api/requests',
      headers, payload: { anidbId: 20291, scope: 'installment',
        requestKey: 'unlisted-film' } });
    assert.equal(saved.statusCode, 202, saved.body);
    assert.deepEqual(saved.json(), { state: 'pending', intentId: 31,
      created: true });
    assert.equal(queued, 1);
  } finally { await app.close(); }
});

test('a restricted account cannot save an unknown-age pending title',
  async () => {
    let queued = 0;
    const app = await buildUserApp({ accounts: accounts({ ...owner,
      adultAllowed: false }), sessionKey: randomBytes(32),
      publicOrigin: origin, secureCookies: false, readRequest: () => null,
      confirmKnownTitle: async () => true,
      loadDetail: async ({ anidbId }) => ({ state: 'detail_pending', anidbId }),
      submitRequest: async () => ({ state: 'held', reason: 'detail_pending' }),
      queuePendingTitle: () => { queued++; return { state: 'pending' }; },
    });
    try {
      const headers = await signedIn(app);
      const response = await app.inject({ method: 'POST',
        url: '/api/requests', headers, payload: { anidbId: 4158,
          scope: 'installment', requestKey: 'restricted' } });
      assert.equal(response.statusCode, 403);
      assert.equal(queued, 0);
    } finally { await app.close(); }
  });

test('a fresh key cannot duplicate an active pending title', async () => {
  let submissions = 0;
  const app = await buildUserApp({ accounts: accounts(),
    sessionKey: randomBytes(32), publicOrigin: origin,
    secureCookies: false, readRequest: () => null,
    confirmKnownTitle: async () => true,
    submitRequest: async () => { submissions++;
      return { state: 'held', requestId: 99 }; },
    readActivePendingTitle: () => ({ id: 12, requesterId: 7,
      anidbId: 4158, state: 'pending' }),
  });
  try {
    const headers = await signedIn(app);
    const response = await app.inject({ method: 'POST',
      url: '/api/requests', headers, payload: { anidbId: 4158,
        scope: 'installment', requestKey: 'another-key' } });
    assert.equal(response.statusCode, 202, response.body);
    assert.equal(response.json().intentId, 12);
    assert.equal(submissions, 0);
  } finally { await app.close(); }
});

test('a pending key is checked before exact submitter can claim it for another title',
  async () => {
    let submissions = 0;
    const app = await buildUserApp({ accounts: accounts(),
      sessionKey: randomBytes(32), publicOrigin: origin,
      secureCookies: false, readRequest: () => null,
      confirmKnownTitle: async () => true,
      submitRequest: async () => { submissions++;
        return { state: 'held', requestId: 77 }; },
      readPendingTitleByKey: () => ({ id: 12, requesterId: 7,
        anidbId: 4158, state: 'pending' }),
    });
    try {
      const headers = await signedIn(app);
      const same = await app.inject({ method: 'POST', url: '/api/requests',
        headers, payload: { anidbId: 4158, scope: 'installment',
          requestKey: 'cold-one' } });
      assert.equal(same.statusCode, 202, same.body);
      assert.equal(same.json().intentId, 12);
      const conflict = await app.inject({ method: 'POST', url: '/api/requests',
        headers, payload: { anidbId: 4159, scope: 'installment',
          requestKey: 'cold-one' } });
      assert.equal(conflict.statusCode, 409, conflict.body);
      assert.equal(conflict.json().reason, 'idempotency_key_conflict');
      const otherScope = await app.inject({ method: 'POST', url: '/api/requests',
        headers, payload: { anidbId: 4158, scope: 'episodes',
          episodeIds: [88], requestKey: 'cold-one' } });
      assert.equal(otherScope.statusCode, 409, otherScope.body);
      assert.equal(otherScope.json().reason, 'idempotency_key_conflict');
      assert.equal(submissions, 0);
    } finally { await app.close(); }
  });

test('pending history and cancellation are owner scoped and CSRF guarded',
  async () => {
    const calls = [];
    const app = await buildUserApp({ accounts: accounts(),
      sessionKey: randomBytes(32), publicOrigin: origin,
      secureCookies: false, readRequest: () => null,
      confirmKnownTitle: async () => true,
      submitRequest: async () => ({ state: 'held',
        reason: 'detail_pending' }),
      listPendingTitles: ({ requesterId }) => ({ items: [{ id: 12,
        requesterId, anidbId: 4158, title: 'Pale Cocoon',
        state: 'pending', reason: 'detail_pending' }], nextBeforeId: null }),
      readPendingTitle: (id) => ({ id,
        requesterId: id === 13 ? 8 : 7 }),
      cancelPendingTitle: (input) => { calls.push(input);
        return input.intentId === 14
          ? { state: 'held', reason: 'resolution_in_progress' }
          : { state: 'cancelled', intentId: input.intentId }; },
    });
    try {
      const anonymous = await app.inject({ method: 'GET',
        url: '/api/request-preparations' });
      assert.equal(anonymous.statusCode, 401);
      const headers = await signedIn(app);
      const listed = await app.inject({ method: 'GET',
        url: '/api/request-preparations', headers: { cookie: headers.cookie } });
      assert.equal(listed.statusCode, 200, listed.body);
      assert.deepEqual(listed.json().items.map((row) => row.id), [12]);
      assert.equal(listed.json().items[0].requesterName, 'Owner');
      assert.equal((await app.inject({ method: 'POST',
        url: '/api/request-preparations/12/cancel',
        headers: { cookie: headers.cookie, origin },
        payload: {} })).statusCode, 403);
      assert.equal((await app.inject({ method: 'POST',
        url: '/api/request-preparations/13/cancel', headers,
        payload: {} })).statusCode, 404);
      const cancelled = await app.inject({ method: 'POST',
        url: '/api/request-preparations/12/cancel', headers, payload: {} });
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      assert.equal(cancelled.json().state, 'cancelled');
      const resolving = await app.inject({ method: 'POST',
        url: '/api/request-preparations/14/cancel', headers, payload: {} });
      assert.equal(resolving.statusCode, 409);
      assert.match(resolving.json().error, /being finalized/);
      assert.deepEqual(calls.map((input) => [input.requesterId,
        input.intentId]), [[7, 12], [7, 14]]);
    } finally { await app.close(); }
  });

for(const state of ['cancelled','resolved']) test('cancelled preparation replay is definitive after '+state,async()=>{
 let submitted=0;
 const app=await buildUserApp({accounts:accounts(),sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,
  confirmKnownTitle:async()=>true,submitRequest:async()=>{submitted++;return{}},
  readPendingTitleByKey:()=>({id:12,requesterId:7,anidbId:4158,state,reason:state==='cancelled'?'cancelled':null,normalRequestId:state==='resolved'?99:null}),
  readRequest:()=>({id:99,requesterId:7,anidbId:4158,status:'cancelled'})});
 try{const headers=await signedIn(app);for(const url of ['/api/requests','/api/release-previews']){
  const result=await app.inject({method:'POST',url,headers,payload:{anidbId:4158,scope:'installment',requestKey:'cold-one'}});
  assert.equal(result.statusCode,409,result.body);assert.equal(result.json().reason,'request_cancelled');
 }assert.equal(submitted,0);}finally{await app.close()}
});

test('busy season receipt survives server restart, scope conflicts and cancellation without another intake',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'negev-receipt-')),db=path.join(root,'state.sqlite');
 const sessionKey=randomBytes(32);
 let requests,pending,app,writes=0;
 const start=async()=>{
  requests=openRequestLedger(db);pending=openPendingTitleLedger(db);
  app=await buildUserApp({accounts:accounts(),sessionKey,publicOrigin:origin,secureCookies:false,now:()=>1000,
   readRequest:id=>requests.getRequest(id),findSubmission:requests.findSubmission,readPendingTitleByKey:input=>pending.getByKey(input),
   releaseSelection:{snapshot:()=>null},submitRequest:async()=>{writes++;return {state:'busy'}},
   queuePendingTitle:input=>pending.enqueue({...input,title:'Series',nowMs:1000})});
 };
 const close=async()=>{await app.close();pending.close();requests.close()};
 await start();t.after(async()=>{await close();await rm(root,{recursive:true,force:true})});
 const headers=await signedIn(app);
 const send=async(confirmOnly=true,overrides={})=>{
  const reply=await app.inject({url:'/api/requests/seasons',method:'POST',headers,
    payload:{confirmOnly,seasons:[{anidbId:42,requestKey:'original',releaseMode:'auto_review',...overrides}]}});
  assert.equal(reply.statusCode,200,reply.body);return reply.json().items[0];
 };
 const first=await send(false);
 assert.equal(first.result.state,'pending',JSON.stringify(first));
 await close();await start();
 const replay=await send();
 assert.equal(replay.result.intentId,first.result.intentId);
 assert.equal(replay.result.created,false);
 assert.equal((await send(true,{releaseMode:'manual'})).status,409);
 assert.equal((await send(true,{anidbId:43})).status,409);
 assert.equal((await send(true,{requestKey:'other'})).status,404);
 pending.cancel({requesterId:7,intentId:first.result.intentId,nowMs:1001});
 assert.equal((await send()).result.reason,'request_cancelled');
 assert.equal(writes,1);assert.equal(requests.countRequests(),0);
});
