import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { buildUserApp } from '../src/web/user-app.mjs';
import { createUserService } from '../src/web/user-service.mjs';
import { multipartServiceFixture } from './helpers/handover-multipart-fixture.mjs';

const origin = 'http://localhost:3000';
const password = 'long-owner-passphrase';
const cataloguePath = '/api/catalogue/42/episodes/1001/availability?kind=series';
const cardPath = '/library/metadata/500';
const episodePath = '/api/v3/Episode/AniDB/1001/Episode';
const filePath = '/api/v3/File/52';
const identityPath = '/identity';

async function signIn(app) {
  const login = await app.inject({ method: 'POST', url: '/api/login',
    headers: { origin }, payload: { username: 'Owner', password } });
  assert.equal(login.statusCode, 200, login.body);
  return { cookie: login.headers['set-cookie'].split(';')[0] };
}

async function logout(app, headers) {
  const session = await app.inject({ url: '/api/session', headers });
  assert.equal(session.statusCode, 200, session.body);
  const result = await app.inject({ method: 'POST', url: '/api/logout',
    headers: { ...headers, origin, 'x-negev-csrf': session.json().csrfToken },
    payload: { everywhere: false } });
  assert.equal(result.statusCode, 204, result.body);
}

function pause() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return {
    async hold() { entered.resolve(); await release.promise; },
    wait: pending => Promise.race([entered.promise,
      pending.then(response => assert.fail('HTTP request completed before the gate: ' + response.body))]),
    release: release.resolve,
  };
}

async function fixture(t, { guidProbe = true } = {}) {
  const x = await multipartServiceFixture();
  const { dbPath, shokoBaseUrl, plexBaseUrl, publicSections, shokoMount, plexMount } = x.config;
  const accounts = openAccountLedger(dbPath);
  let service, db;
  t.after(async () => {
    db?.close();
    await service?.close();
    accounts.close();
    await rm(x.root, { recursive: true, force: true });
  });
  const owner = await accounts.bootstrapAdmin({ username: 'Owner', password });
  let clock = 500, restricted = false, machine = 'synthetic-a';
  let intercept;
  const providerCalls = [];
  service = await createUserService({ dbPath, shokoBaseUrl, shokoApiKey: 'synthetic',
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    titleCheck: true, fileBackfill: true, shokoInventoryHints: true,
    fileProofLifetimeMs: 1_800_000, now: () => clock,
    plex: { guidProbe, plexBaseUrl, plexToken: 'synthetic', publicSections,
      shokoMount, plexMounts: [plexMount] },
    fetchImpl: async (url, init) => {
      const pathname = url.pathname;
      if (url.hostname === 'plex' || (url.hostname === 'shoko' &&
          (pathname === episodePath || pathname.startsWith('/api/v3/File/')))) {
        providerCalls.push(pathname);
      }
      let response = pathname === identityPath
        ? Response.json({ MediaContainer: { machineIdentifier: machine } })
        : await x.config.fetchImpl(url, init);
      if (url.hostname === 'shoko' && pathname === '/api/v3/Series/AniDB/42') {
        response = Response.json({ ...await response.json(), Restricted: restricted });
      }
      return intercept?.(pathname, response) ?? response;
    } });
  assert.equal((await service.ensurePublicAvailabilityScope()).state, 'ready');
  const { app } = service;
  const headers = await signIn(app);
  const search = await app.inject({ url: '/api/catalogue/search?q=Example', headers });
  assert.equal(search.statusCode, 200, search.body);
  db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
  providerCalls.length = 0;
  return { x, app, service, headers, providerCalls, rows,
    read: (url = cataloguePath) => app.inject({ url, headers }),
    logout: () => logout(app, headers),
    downgrade: () => assert.equal(accounts.setAdultAllowed({ adminUserId: owner.id,
      userId: owner.id, allowed: false }).state, 'updated'),
    restrict: () => { restricted = true; },
    clock: ms => { clock = ms; },
    changeMachine: () => { machine = 'synthetic-b'; },
    pauseAt(pathname, transform = response => response) {
      const gate = pause();
      intercept = async (current, response) => {
        if (current !== pathname) return response;
        intercept = undefined;
        await gate.hold();
        return transform(response);
      };
      return gate;
    },
    saveRequest() {
      const requests = openRequestLedger(dbPath);
      try {
        const saved = requests.submit({ requesterId: owner.id, requestKey: 'saved',
          nowMs: clock, intent: { state: 'ready', anidbId: 42, kind: 'series',
            monitorFuture: true, episodeIds: [1001] } });
        assert.ok(saved.requestId);
        return '/api/requests/' + saved.requestId + '/episodes/1001/availability';
      } finally { requests.close(); }
    },
  };
}

for (const route of ['catalogue', 'saved request']) {
  test('restricted ' + route + ' availability denies before an observer call', async t => {
    const f = await fixture(t);
    const url = route === 'catalogue' ? cataloguePath : f.saveRequest();
    f.restrict();
    f.downgrade();
    const response = await f.read(url);
    assert.equal(response.statusCode, 403, response.body);
    assert.deepEqual(f.providerCalls, []);
    assert.deepEqual(f.rows('direct_availability_targets'), []);
  });
}

test('device logout during known-title lookup stops availability before observer work', async t => {
  const x = await multipartServiceFixture();
  const accounts = openAccountLedger(x.config.dbPath);
  let app;
  const gate = pause();
  t.after(async () => {
    gate.release();
    await app?.close();
    accounts.close();
    await rm(x.root, { recursive: true, force: true });
  });
  await accounts.bootstrapAdmin({ username: 'Owner', password });
  let calls = 0;
  app = await buildUserApp({ accounts, sessionKey: randomBytes(32), publicOrigin: origin,
    secureCookies: false, submitRequest: async () => null, readRequest: () => null,
    confirmKnownTitle: async () => { await gate.hold(); return true; },
    observePublicTarget: async () => { calls++; return { state: 'unknown' }; } });
  const headers = await signIn(app);
  const pending = app.inject({ url: cataloguePath, headers });
  try {
    await gate.wait(pending);
    await logout(app, headers);
  } finally { gate.release(); }
  const response = await pending;
  assert.equal(response.statusCode, 401, response.body);
  assert.equal(calls, 0);
});

for (const boundary of ['logout', 'downgrade', 'allowed']) {
  const title = boundary === 'allowed' ? 'authorized multipart availability indexes and queues a recheck'
    : 'multipart availability leaves the index and queue untouched after ' + boundary;
  test(title, async t => {
    const f = await fixture(t);
    const url = boundary === 'downgrade' ? f.saveRequest() : cataloguePath;
    f.restrict();
    const gate = f.pauseAt(filePath);
    const pending = f.read(url);
    try {
      await gate.wait(pending);
      if (boundary === 'logout') await f.logout();
      if (boundary === 'downgrade') f.downgrade();
    } finally { gate.release(); }
    const response = await pending;
    const allowed = boundary === 'allowed';
    assert.equal(response.statusCode, allowed ? 200 : boundary === 'logout' ? 401 : 403,
      response.body);
    if (allowed) assert.deepEqual(response.json(), { state: 'available' });
    assert.deepEqual(f.rows('direct_availability_targets').map(({ anidb_id, episode_id, state }) =>
      [anidb_id, episode_id, state]), allowed ? [[42, 1001, 'pending']] : []);
    assert.deepEqual(f.rows('plex_card_observations').map(row => row.rating_key),
      allowed ? [500] : []);
  });
}

test('authorized scalar availability verifies playback without scheduling multipart work', async t => {
  const f = await fixture(t);
  f.x.files.splice(1);
  f.x.card.Media[0].Part.splice(1);
  f.x.files[0].Release.CrossReferences[0].PercentageEnd = 100;
  const response = await f.read();
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { state: 'available' });
  assert.deepEqual(f.rows('direct_availability_targets'), []);
  assert.deepEqual(f.rows('plex_card_observations').map(row => row.rating_key), [500]);
});

for (const boundary of ['logout', 'downgrade', 'allowed']) {
  const title = boundary === 'allowed' ? 'an authorized read withdraws contradicted file proof'
    : 'a file metadata contradiction preserves existing proof after ' + boundary;
  test(title, async t => {
    const f = await fixture(t, { guidProbe: false });
    for (const fileId of [51, 52]) {
      assert.equal((await f.service.refreshShokoFile(fileId)).state, 'recorded_file');
    }
    f.clock(600);
    assert.equal((await f.service.tickPublicPlexPage({ libraryId: 102, kind: 'episode' })).state,
      'page_indexed');
    for (let i = 0; i < 6; i++) await f.service.tickFileBackfill();
    const beforeProof = f.rows('file_availability_proofs');
    const beforeQueue = f.rows('direct_availability_targets');
    assert.deepEqual(beforeProof.map(row => row.episode_id), [1001]);

    f.clock(700);
    f.restrict();
    const gate = f.pauseAt(filePath, async response => {
      const file = await response.json();
      file.Release.CrossReferences[0].PercentageStart = 60;
      return Response.json(file);
    });
    const pending = f.read();
    try {
      await gate.wait(pending);
      if (boundary === 'logout') await f.logout();
      if (boundary === 'downgrade') f.downgrade();
    } finally { gate.release(); }
    const response = await pending;
    assert.equal(response.statusCode, boundary === 'allowed' ? 200
      : boundary === 'logout' ? 401 : 403, response.body);
    const after = f.rows('file_availability_proofs');
    if (boundary === 'allowed') {
      assert.equal(response.json().state, 'unknown');
      assert.deepEqual(after, []);
    } else {
      assert.deepEqual(after, beforeProof);
      assert.deepEqual(f.rows('direct_availability_targets'), beforeQueue);
    }
  });
}

test('an indexed Plex card is not forgotten after its requesting device logs out', async t => {
  const f = await fixture(t, { guidProbe: false });
  assert.equal((await f.service.tickPublicPlexPage({ libraryId: 102, kind: 'episode' })).state,
    'page_indexed');
  const before = f.rows('plex_card_observations');
  assert.deepEqual(before.map(row => row.rating_key), [500]);
  f.clock(600);
  const gate = f.pauseAt(cardPath, () => new Response(null, { status: 404 }));
  const pending = f.read();
  try { await gate.wait(pending); await f.logout(); }
  finally { gate.release(); }
  const response = await pending;
  assert.equal(response.statusCode, 401, response.body);
  assert.deepEqual(f.rows('plex_card_observations'), before);
  assert.deepEqual(f.rows('plex_card_removals'), []);
});

for (const trustedWaiter of [false, true]) {
  test('expired scope renewal with revoked availability caller and trusted waiter=' +
      trustedWaiter, async t => {
    const f = await fixture(t);
    assert.equal((await f.service.tickPublicPlexPage({ libraryId: 102, kind: 'episode' })).state,
      'page_indexed');
    const before = f.rows('availability_scope');
    assert.deepEqual(before.map(row => row.generation), [1]);
    f.clock(300_501);
    f.changeMachine();
    const gate = f.pauseAt(identityPath);
    const pending = f.read();
    let trusted;
    try {
      await gate.wait(pending);
      if (trustedWaiter) trusted = f.service.ensurePublicAvailabilityScope();
      await f.logout();
    } finally { gate.release(); }
    const response = await pending;
    assert.equal(response.statusCode, 401, response.body);
    if (trusted) assert.equal((await trusted).state, 'ready');
    assert.deepEqual(f.providerCalls.filter(call => call === identityPath), [identityPath]);
    assert.deepEqual(f.rows('availability_scope').map(row => row.generation),
      trustedWaiter ? [2] : [1]);
    if (!trustedWaiter) assert.deepEqual(f.rows('availability_scope'), before);
    assert.deepEqual(f.rows('plex_card_observations').map(row => row.rating_key),
      trustedWaiter ? [] : [500]);
    assert.equal(f.providerCalls.includes(episodePath), false);
  });
}
