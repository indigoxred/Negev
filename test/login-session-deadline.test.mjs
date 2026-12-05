import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiClient } from '../src/web/public/api-client.mjs';
import { createSessionController } from '../src/web/public/session-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { element } from './helpers/controller-dom.mjs';

function fixture(fetch) {
  const nodes = new Map();
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  byId('auth').hidden = byId('workspace').hidden = true;
  byId('session-retry').hidden = true;
  byId('search-form').reset = () => {};
  const state = { user: null, detailHydrationQueued: new Set(), searchItems: new Map() };
  const sessionResponses = createResponseEpoch();
  const client = createApiClient({ state, sessionResponses, fetch });
  const args = { state, sessionResponses, byId, element, api: client.api,
    document: {}, displayCache: new Map(),
    genreSelections: { airing: new Set(), season: new Set() },
    admin: { resetReview() {} }, detail: { invalidate() {} },
    tracking: { resetTracking() {} }, browse: { setAiringFilters() {} } };
  for (const key of ['airingResponses', 'airingSeasonResponses', 'libraryResponses',
    'reviewResponses', 'seasonalResponses']) args[key] = createResponseEpoch();
  for (const key of ['resetRoutePosition', 'stopLibraryPageObserver',
    'stopBrowsePageObserver', 'invalidateRequestResponses', 'dismissRequestDialogs',
    'message', 'applyPendingLinkCode']) args[key] = () => {};
  return { ...args, client, controller: createSessionController(args) };
}

for (const phase of ['headers', 'body']) test(`session ${phase} stall reaches retry and a fresh check reveals sign-in`, async t => {
  let deadlineMs, signal, reads = 0;
  let deadline;
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlineMs = ms; deadline = new AbortController(); return deadline.signal;
  });
  const f = fixture(async (_url, options) => {
    reads++;
    if (reads > 1) return { ok: false, status: 401, json: async () => ({}) };
    signal = options.signal;
    const hang = () => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return phase === 'headers' ? hang() : { ok: true, status: 200, json: hang };
  });
  const pending = f.controller.refreshSession();
  await Promise.resolve();
  assert.equal(deadlineMs, 15_000, 'session checking must have a finite deadline');
  assert.ok(signal);
  deadline.abort(new DOMException('Session check timed out', 'TimeoutError'));
  assert.equal(await pending, false);
  assert.equal(f.byId('session-retry').hidden, false);
  assert.equal(f.byId('auth').hidden, true, 'timeout is not proof of sign-out');
  assert.equal(f.byId('workspace').hidden, true);
  assert.equal(f.state.user, null);
  assert.equal(reads, 1, 'a stalled session must not cause automatic retries');
  assert.equal(await f.controller.refreshSession(), false);
  assert.equal(reads, 2);
  assert.equal(f.byId('auth').hidden, false, 'a fresh 401 reveals the sign-in form');
});

test('a caller signal preserves cancellation without removing the session deadline', async t => {
  let deadlineMs, signal;
  const deadline = new AbortController(), caller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => { deadlineMs = ms; return deadline.signal; });
  const f = fixture(async (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort',
      () => reject(signal.reason), { once: true }));
  });
  const read = f.client.api('/api/session', { signal: caller.signal });
  const rejected = assert.rejects(read, /caller cancelled/);
  assert.equal(deadlineMs, 15_000);
  caller.abort(new Error('caller cancelled'));
  await rejected;
  assert.equal(signal.aborted, true);
});

test('session deadlines do not add a deadline or retry to a mutation', async t => {
  t.mock.method(AbortSignal, 'timeout', () => assert.fail('session-only deadline'));
  let calls = 0;
  const f = fixture(async (_url, options) => {
    calls++;
    assert.equal(options.signal, undefined);
    return { ok: true, status: 200, json: async () => ({ state: 'held', requestId: 12 }) };
  });
  assert.deepEqual(await f.client.api('/api/requests', { method: 'POST', body: '{}' }), { state: 'held', requestId: 12 });
  assert.equal(calls, 1);
});

test('the session deadline still fires while an explicit caller signal remains active', async t => {
  const deadline = new AbortController(), caller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const f = fixture(async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const read = f.client.api('/api/session', { signal: caller.signal });
  const rejected = assert.rejects(read, /deadline elapsed/);
  deadline.abort(new Error('deadline elapsed'));
  await rejected;
  assert.equal(caller.signal.aborted, false);
});
