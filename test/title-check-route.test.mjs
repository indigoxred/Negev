import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { buildUserApp } from '../src/web/user-app.mjs';

test('one authenticated title action is CSRF guarded and returns shared progress', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-title-route-'));
  const accounts = openAccountLedger(path.join(dir, 'accounts.sqlite'),
    { now: () => 100 });
  await accounts.bootstrapAdmin({ username: 'Owner',
    password: 'long-owner-passphrase' });
  const invite = accounts.createInvite({ adminUserId:1, expiresMs:90_000 });
  await accounts.registerInvite({ code:invite.code, username:'Member', password:'long-member-passphrase' });
  let starts = 0;
  let liveReads = 0;
  let progressResult = { state: 'checking', generation: 1,
    totalCount: 12, checkedCount: 3, recentAvailableCount: 2 };
  const app = await buildUserApp({ accounts, sessionKey: randomBytes(32),
    publicOrigin: 'http://localhost:3000', secureCookies: false,
    submitRequest: async () => ({ state: 'held' }),
    readRequest: () => null,
    titleRegistry: { isKnownTitle: ({ anidbId }) => anidbId === 42 },
    readTitleClassification: async () => ({ restricted:false }),
    observePublicTarget: async () => { liveReads++; return { state:'available' }; },
    readCachedPublicTarget: target => ({ state:target.episodeId === 51 ? 'available' : 'unknown' }),
    startTitleCheck: () => ({ state: starts++ ? 'shared' : 'queued',
      generation: 1 }),
    getTitleCheck: () => progressResult,
  });
  try {
    const url = '/api/catalogue/42/title-check';
    const memberLogin = await app.inject({method:'POST',url:'/api/login',
      headers:{origin:'http://localhost:3000'},
      payload:{username:'Member',password:'long-member-passphrase'}});
    const memberCookie = memberLogin.headers['set-cookie'].split(';')[0];
    const memberSession = await app.inject({url:'/api/session',headers:{cookie:memberCookie}});
    assert.equal((await app.inject({method:'POST',url,headers:{cookie:memberCookie,
      origin:'http://localhost:3000','x-negev-csrf':memberSession.json().csrfToken},payload:{}})).statusCode,403);
    assert.equal((await app.inject({url:'/api/admin/availability',
      headers:{cookie:memberCookie}})).statusCode,403);
    assert.equal((await app.inject({url:'/api/admin/missing-media',headers:{cookie:memberCookie}})).statusCode,403);
    assert.equal((await app.inject({url:'/api/admin/missing-media'})).statusCode,401);
    const episodePath = episodeId => '/api/catalogue/42/episodes/' + episodeId + '/availability?kind=series';
    assert.equal((await app.inject({url:episodePath(51),
      headers:{cookie:memberCookie}})).json().state,'available');
    assert.equal((await app.inject({url:episodePath(52),
      headers:{cookie:memberCookie}})).json().state,'unknown');
    assert.equal(liveReads,0);
    assert.equal((await app.inject({ method: 'POST', url,
      payload: {} })).statusCode, 403);
    const login = await app.inject({ method: 'POST', url: '/api/login',
      headers: { origin: 'http://localhost:3000' },
      payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    assert.equal((await app.inject({url:episodePath(51),headers:{cookie}})).json().state,'available');
    assert.equal(liveReads,1);
    const session = await app.inject({ method: 'GET', url: '/api/session',
      headers: { cookie } });
    const headers = { cookie, origin: 'http://localhost:3000',
      'x-negev-csrf': session.json().csrfToken };
    assert.equal((await app.inject({ method: 'POST', url,
      headers: { cookie, origin: 'http://localhost:3000' },
      payload: {} })).statusCode, 403);
    assert.deepEqual((await app.inject({ method: 'POST', url,
      headers, payload: {} })).json(),
    { state: 'queued', generation: 1 });
    assert.deepEqual((await app.inject({ method: 'POST', url,
      headers, payload: {} })).json(),
    { state: 'shared', generation: 1 });
    assert.deepEqual((await app.inject({ method: 'GET', url,
      headers: { cookie } })).json(),
    { state: 'checking', generation: 1, totalCount: 12,
      checkedCount: 3, recentAvailableCount: 2 });
    progressResult = { state: 'loading', generation: 2,
      totalCount: null, checkedCount: 0, recentAvailableCount: 1,
      lastVerifiedAvailableCount: 1 };
    const retained = await app.inject({ method: 'GET', url,
      headers: { cookie } });
    assert.equal(retained.statusCode, 200);
    assert.deepEqual(retained.json(), progressResult);
    progressResult = { state: 'done', generation: 1, totalCount: 12,
      checkedCount: 12, recentAvailableCount: 2, unscopedEntries: 12 };
    assert.deepEqual((await app.inject({ url, headers: { cookie } })).json(), progressResult);
    assert.equal(starts, 2);
    assert.equal((await app.inject({ method: 'POST', url,
      headers, payload: { episodeIds: [1] } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST',
      url: '/api/catalogue/99/title-check', headers,
      payload: {} })).statusCode, 404);
  } finally {
    await app.close(); accounts.close();
    await rm(dir, { recursive: true, force: true });
  }
});
