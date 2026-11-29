import assert from 'node:assert/strict';
import test from 'node:test';
import { createQbittorrentSessionGate } from
  '../src/acquisition/qbittorrent-session-gate.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';

for (const [status, reason] of [[401, 'authentication_failed'], [403, 'authentication_forbidden'], [200, 'authentication_failed']]) {
  test(`real login rejection ${status} latches once until operator restart`, async t => {
    let calls = 0, healthy = false, time = 1000;
    const server = createServer((request, response) => {
      calls++;
      assert.equal(request.url, '/api/v2/auth/login');
      assert.equal(request.method, 'POST');
      if (healthy) { response.writeHead(204, { 'set-cookie': 'QBT_SID_8080=fresh_sid; Path=/; HttpOnly' }); response.end(); }
      else { response.writeHead(status); response.end(status === 200 ? 'Fails.' : 'Rejected'); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => new Promise((resolve, reject) => {
      server.closeAllConnections(); server.close(error => error ? reject(error) : resolve());
    }));
    const config = { baseUrl: `http://127.0.0.1:${server.address().port}/`, username: 'synthetic',
      password: 'synthetic', now: () => time };
    const gate = createQbittorrentSessionGate(config);
    assert.deepEqual(await Promise.all([gate.get(), gate.get()]), [
      { state: 'held', reason }, { state: 'held', reason }]);
    assert.equal(calls, 1);
    healthy = true; time += 86400_000;
    assert.deepEqual(await gate.get(), { state: 'held', reason });
    assert.equal(calls, 1, 'credentials/ban rejection must not become an automatic login loop');
    assert.equal(gate.getStatus().retryAtMs, null);
    const restarted = createQbittorrentSessionGate(config);
    assert.deepEqual(await restarted.get(), { state: 'authenticated', sessionId: 'QBT_SID_8080=fresh_sid' });
    assert.equal(calls, 2);
  });
}

test('bad credentials are attempted once and remain held until restart', async () => {
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => { calls++; return { state: 'held', reason: 'authentication_failed' }; },
    now: () => 1_000,
  });
  assert.deepEqual(await gate.get(), { state: 'held', reason: 'authentication_failed' });
  assert.deepEqual(await gate.get(), { state: 'held', reason: 'authentication_failed' });
  assert.equal(calls, 1);
  assert.deepEqual(gate.getStatus(), { state: 'credentials_rejected', retryAtMs: null });
});

test('transient login failure backs off without a retry loop', async () => {
  let time = 1_000;
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => ++calls === 1
      ? { state: 'held', reason: 'authentication_unavailable' }
      : { state: 'authenticated', sessionId: 'sid_123' },
    now: () => time, retryDelayMs: 30_000,
  });
  assert.equal((await gate.get()).reason, 'authentication_unavailable');
  time = 30_999;
  assert.deepEqual(await gate.get(), { state: 'held', reason: 'authentication_backoff' });
  assert.equal(calls, 1);
  time = 31_000;
  assert.deepEqual(await gate.get(), { state: 'authenticated', sessionId: 'sid_123' });
  assert.equal(calls, 2);
});

test('concurrent workers share one login and a cached session', async () => {
  let calls = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => { calls++; await pending;
      return { state: 'authenticated', sessionId: 'sid_123' }; },
    now: () => 1_000,
  });
  const first = gate.get();
  const second = gate.get();
  release();
  assert.deepEqual(await Promise.all([first, second]), [
    { state: 'authenticated', sessionId: 'sid_123' },
    { state: 'authenticated', sessionId: 'sid_123' },
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(await gate.get(), { state: 'authenticated', sessionId: 'sid_123' });
  assert.equal(calls, 1);
});

test('an expired session reauthenticates once immediately for concurrent workers', async () => {
  let time = 1_000;
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => { calls++;
      return { state: 'authenticated', sessionId: `sid_${calls}` }; },
    now: () => time, retryDelayMs: 30_000,
  });
  assert.equal((await gate.get()).sessionId, 'sid_1');
  assert.deepEqual(gate.invalidate('sid_other'), { state: 'held', reason: 'session_mismatch' });
  assert.equal((await gate.get()).sessionId, 'sid_1');
  assert.deepEqual(gate.invalidate('sid_1'), { state: 'invalidated' });
  const renewed = await Promise.all([gate.get(), gate.get()]);
  assert.deepEqual(renewed, [
    { state: 'authenticated', sessionId: 'sid_2' },
    { state: 'authenticated', sessionId: 'sid_2' },
  ]);
  assert.equal(calls, 2);
});

test('two rejected sessions in quick succession pause reauthentication', async () => {
  let time = 1_000;
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => ({ state: 'authenticated', sessionId: `sid_${++calls}` }),
    now: () => time, retryDelayMs: 30_000,
  });
  assert.equal((await gate.get()).sessionId, 'sid_1');
  gate.invalidate('sid_1');
  assert.equal((await gate.get()).sessionId, 'sid_2');
  time += 1_000;
  gate.invalidate('sid_2');
  assert.equal((await gate.get()).reason, 'authentication_backoff');
  assert.equal((await gate.renew('sid_2')).reason, 'authentication_backoff');
  assert.equal(calls, 2);
  time += 30_000;
  assert.equal((await gate.get()).sessionId, 'sid_3');
});

test('renewing an established session before a long hash final check logs in once', async () => {
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => ({ state: 'authenticated', sessionId: `sid_${++calls}` }),
    now: () => 1_000,
  });
  assert.equal((await gate.get()).sessionId, 'sid_1');
  assert.deepEqual(await gate.renew('sid_1'),
    { state: 'authenticated', sessionId: 'sid_2' });
  assert.equal((await gate.get()).sessionId, 'sid_2');
  assert.deepEqual(await gate.renew('sid_1'),
    { state: 'authenticated', sessionId: 'sid_2' });
  assert.equal(calls, 2);
});

test('a cached login is renewed before the observed short WebUI lifetime', async () => {
  let time = 1_000;
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => ({ state: 'authenticated', sessionId: `sid_${++calls}` }),
    now: () => time,
  });
  assert.equal((await gate.get()).sessionId, 'sid_1');
  time += 59_000;
  assert.equal((await gate.get()).sessionId, 'sid_1');
  time += 1_000;
  assert.equal((await gate.get()).sessionId, 'sid_2');
  assert.equal((await gate.get()).sessionId, 'sid_2');
  assert.equal(calls, 2);
});

test('a failed age renewal never falls back to the old session or loops', async () => {
  let time = 1_000;
  let calls = 0;
  const gate = createQbittorrentSessionGate({
    baseUrl: 'http://qbit.internal:8080/', username: 'negev', password: 'secret',
    login: async () => ++calls === 1
      ? { state: 'authenticated', sessionId: 'sid_1' }
      : { state: 'held', reason: 'authentication_unavailable' },
    now: () => time,
  });
  assert.equal((await gate.get()).sessionId, 'sid_1');
  time += 30 * 60_000;
  assert.deepEqual(await gate.get(),
    { state: 'held', reason: 'authentication_unavailable' });
  assert.deepEqual(await gate.get(),
    { state: 'held', reason: 'authentication_backoff' });
  assert.equal(calls, 2);
});
