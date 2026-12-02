import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { buildUserApp } from '../src/web/user-app.mjs';

const origin = 'http://localhost:3000';
const password = 'long-owner-passphrase';

async function withApp(run, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-session-http-'));
  const clock = { time: 1_000_000 };
  const accounts = openAccountLedger(path.join(dir, 'accounts.sqlite'),
    { now: () => clock.time });
  await accounts.bootstrapAdmin({ username: 'Owner', password });
  const app = await buildUserApp({ accounts, sessionKey: randomBytes(32),
    publicOrigin: origin, secureCookies: false, now: () => clock.time,
    submitRequest: async () => null, readRequest: () => null, ...options });
  try { await run({ app, accounts, clock }); }
  finally {
    await app.close();
    accounts.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const cookieOf = (response) => {
  const header = response.headers['set-cookie'];
  const first = Array.isArray(header) ? header[0] : header;
  return first?.split(';')[0];
};

async function signIn(app) {
  const login = await app.inject({ method: 'POST', url: '/api/login',
    headers: { origin }, payload: { username: 'Owner', password } });
  assert.equal(login.statusCode, 200, login.body);
  let cookie = cookieOf(login);
  const session = await app.inject({ method: 'GET', url: '/api/session',
    headers: { cookie } });
  assert.equal(session.statusCode, 200, session.body);
  cookie = cookieOf(session) ?? cookie;
  return { cookie, csrf: session.json().csrfToken };
}

const sessionStatus = async (app, cookie) => (await app.inject({ method: 'GET',
  url: '/api/session', headers: { cookie } })).statusCode;

const signOut = (app, { cookie, csrf }, payload = {}) => app.inject({
  method: 'POST', url: '/api/logout',
  headers: { cookie, origin, 'x-negev-csrf': csrf }, payload });

test('authenticated sessions expose only an explicitly configured Plex web destination', () =>
  withApp(async ({ app }) => {
    assert.equal((await app.inject('/api/session')).statusCode, 401);
    const { cookie } = await signIn(app);
    const session = await app.inject({ url: '/api/session', headers: { cookie } });
    assert.equal(session.json().capabilities.plexWebUrl, 'https://plex.example.test/web/');
  }, { plexWebUrl: 'https://plex.example.test/web/' }));

test('signing out ends only this device', () => withApp(async ({ app }) => {
  const phone = await signIn(app);
  const laptop = await signIn(app);
  assert.equal((await signOut(app, phone)).statusCode, 204);
  assert.equal(await sessionStatus(app, phone.cookie), 401);
  assert.equal(await sessionStatus(app, laptop.cookie), 200);
}));

test('signing out everywhere ends every device', () => withApp(async ({ app }) => {
  const phone = await signIn(app);
  const laptop = await signIn(app);
  assert.equal((await signOut(app, phone, { everywhere: true })).statusCode, 204);
  assert.equal(await sessionStatus(app, phone.cookie), 401);
  assert.equal(await sessionStatus(app, laptop.cookie), 401);
}));

test('logout rejects unexpected body fields and non-boolean everywhere', () =>
  withApp(async ({ app }) => {
    const device = await signIn(app);
    assert.equal((await signOut(app, device, { everywhere: 'yes' })).statusCode, 400);
    assert.equal((await signOut(app, device, { other: true })).statusCode, 400);
    assert.equal(await sessionStatus(app, device.cookie), 200);
  }));

test('signing in again on the same browser replaces its old session', () =>
  withApp(async ({ app }) => {
    const first = await signIn(app);
    const again = await app.inject({ method: 'POST', url: '/api/login',
      headers: { origin, cookie: first.cookie },
      payload: { username: 'Owner', password } });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(await sessionStatus(app, first.cookie), 401);
    assert.equal(await sessionStatus(app, cookieOf(again)), 200);
  }));

test('the session endpoint renews the cookie even after another read recorded activity', () =>
  withApp(async ({ app, clock }) => {
    const { cookie } = await signIn(app);
    clock.time += 60_000;
    const quiet = await app.inject({ method: 'GET', url: '/api/session',
      headers: { cookie } });
    assert.equal(quiet.statusCode, 200);
    assert.equal(quiet.headers['set-cookie'], undefined);
    clock.time += 5 * 60_000;
    const ordinary = await app.inject({ url: '/api/catalogue/search?q=test',
      headers: { cookie } });
    assert.equal(ordinary.statusCode, 200, ordinary.body);
    assert.equal(ordinary.headers['set-cookie'], undefined);
    const touched = await app.inject({ method: 'GET', url: '/api/session',
      headers: { cookie } });
    assert.equal(touched.statusCode, 200);
    assert.match(String(touched.headers['set-cookie']), /Max-Age=604800/);
  }, { titleRegistry: { observe: () => true },
    searchTitles: async () => ({ state: 'results', page: 1, total: 0, items: [] }) }));

test('a valid pre-upgrade device cookie receives its first renewal on the session endpoint', () =>
  withApp(async ({ app }) => {
    const { cookie } = await signIn(app);
    const split = cookie.indexOf('=');
    const legacy = app.decodeSecureSession(decodeURIComponent(cookie.slice(split + 1)));
    legacy.set('renewedMs', undefined);
    const oldCookie = cookie.slice(0, split + 1) + encodeURIComponent(app.encodeSecureSession(legacy));
    const upgraded = await app.inject({ url: '/api/session', headers: { cookie: oldCookie } });
    assert.equal(upgraded.statusCode, 200, upgraded.body);
    const upgradedCookie = cookieOf(upgraded);
    assert.ok(upgradedCookie);
    const quiet = await app.inject({ url: '/api/session', headers: { cookie: upgradedCookie } });
    assert.equal(quiet.statusCode, 200, quiet.body);
    assert.equal(quiet.headers['set-cookie'], undefined);
  }));

test('a late protected response cannot replace the cookie after logout and sign-in', () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return withApp(async ({ app, clock }) => {
    const first = await signIn(app);
    clock.time += 5 * 60_000 + 1;
    const pending = app.inject({ url: '/api/catalogue/search?q=test',
      headers: { cookie: first.cookie } });
    try {
      await entered.promise;
      assert.equal((await signOut(app, first)).statusCode, 204);
      const next = await signIn(app);
      release.resolve();
      const late = await pending;
      assert.equal(late.statusCode, 401, late.body);
      assert.equal(late.headers['set-cookie'], undefined);
      assert.equal(await sessionStatus(app, next.cookie), 200);
    } finally {
      release.resolve();
      await pending;
    }
  }, { titleRegistry: { observe: () => true }, searchTitles: async () => {
    entered.resolve();
    await release.promise;
    return { state: 'results', page: 1, total: 0, items: [] };
  } });
});

test('an idle session is rejected after seven days', () =>
  withApp(async ({ app, clock }) => {
    const { cookie } = await signIn(app);
    clock.time += 7 * 24 * 60 * 60_000 + 1;
    assert.equal(await sessionStatus(app, cookie), 401);
  }));

async function addMember(app, accounts) {
  const admin = accounts.getActiveUser({ userId: 1 });
  const { code } = accounts.createInvite({ adminUserId: admin.id, expiresMs: 9_000_000 });
  const member = await accounts.registerInvite({ code, username: 'Friend',
    password: 'long-member-passphrase' });
  const login = await app.inject({ method: 'POST', url: '/api/login',
    headers: { origin }, payload: { username: 'Friend', password: 'long-member-passphrase' } });
  assert.equal(login.statusCode, 200, login.body);
  return { member, cookie: cookieOf(login) };
}

const setDisabled = (app, admin, userId, disabled) => app.inject({
  method: 'PATCH', url: `/api/admin/users/${userId}/disabled`,
  headers: { cookie: admin.cookie, origin, 'x-negev-csrf': admin.csrf },
  payload: { disabled } });

test('an admin can disable an account, which signs it out and blocks sign-in', () =>
  withApp(async ({ app, accounts }) => {
    const admin = await signIn(app);
    const { member, cookie } = await addMember(app, accounts);
    assert.equal(await sessionStatus(app, cookie), 200);
    const disabled = await setDisabled(app, admin, member.id, true);
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.deepEqual(disabled.json(), { state: 'updated', userId: member.id, disabled: true });
    assert.equal(await sessionStatus(app, cookie), 401);
    const blocked = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
      payload: { username: 'Friend', password: 'long-member-passphrase' } });
    assert.equal(blocked.statusCode, 401);
    const users = await app.inject({ method: 'GET', url: '/api/admin/users',
      headers: { cookie: admin.cookie } });
    assert.equal(users.json().items.find((user) => user.id === member.id).disabled, true);
    assert.equal((await setDisabled(app, admin, member.id, false)).statusCode, 200);
    const back = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
      payload: { username: 'Friend', password: 'long-member-passphrase' } });
    assert.equal(back.statusCode, 200, back.body);
  }));

test('admins cannot disable themselves and members cannot disable anyone', () =>
  withApp(async ({ app, accounts }) => {
    const admin = await signIn(app);
    const self = await setDisabled(app, admin, 1, true);
    assert.equal(self.statusCode, 409);
    assert.equal(self.json().reason, 'cannot_disable_self');
    assert.equal(await sessionStatus(app, admin.cookie), 200);
    assert.equal((await setDisabled(app, admin, 999, true)).statusCode, 404);
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/admin/users/1/disabled',
      headers: { cookie: admin.cookie, origin, 'x-negev-csrf': admin.csrf },
      payload: { disabled: 'yes' } })).statusCode, 400);
    const { cookie } = await addMember(app, accounts);
    const memberSession = await app.inject({ method: 'GET', url: '/api/session',
      headers: { cookie } });
    const memberCsrf = memberSession.json().csrfToken;
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/admin/users/1/disabled',
      headers: { cookie, origin, 'x-negev-csrf': memberCsrf },
      payload: { disabled: true } })).statusCode, 403);
  }));

test('a failing handler is logged with its route and error', async () => {
  const lines = [];
  const stream = new Writable({ write(chunk, _encoding, done) {
    lines.push(...String(chunk).trim().split('\n').map((line) => JSON.parse(line)));
    done();
  } });
  await withApp(async ({ app }) => {
    const { cookie } = await signIn(app);
    const failed = await app.inject({ method: 'GET', url: '/api/library',
      headers: { cookie } });
    assert.equal(failed.statusCode, 503);
  }, { logger: { level: 'warn', stream },
    listLibraryTitles: async () => { throw new Error('synthetic library failure'); } });
  const entry = lines.find((line) => line.msg === 'Negev request failed');
  assert.ok(entry, JSON.stringify(lines));
  assert.equal(entry.route, '/api/library');
  assert.equal(entry.status, 503);
  assert.match(entry.err.message, /synthetic library failure/);
  assert.equal(JSON.stringify(lines).includes('negev-local-session='), false);
});
