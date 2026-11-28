import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openPendingTitleLedger } from '../src/requests/pending-title-ledger.mjs';
import { createPendingTitleWorker } from '../src/requests/pending-title-worker.mjs';
import { createUserService } from '../src/web/user-service.mjs';

for (const scenario of ['promoted', 'later_duplicate', 'different_key', 'wrong_owner', 'wrong_title']) {
  test(`public date preserves the original submission across restart: ${scenario}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'negev-request-origin-'));
    const dbPath = path.join(dir, 'negev.sqlite'), origin = 'http://localhost:3000';
    let clock = 1000, service;
    const accounts = openAccountLedger(dbPath, { now: () => clock });
    const owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
    accounts.close();
    const requests = openRequestLedger(dbPath), pending = openPendingTitleLedger(dbPath);
    let requestId;
    try {
      const intent = { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: true, episodeIds: [1001], title: 'Example' };
      if (scenario !== 'promoted') requestId = requests.submit({ requesterId: owner.id,
        requestKey: 'original-key', intent, nowMs: clock }).requestId;
      if (scenario === 'later_duplicate') clock = 5000;
      if (['different_key', 'wrong_owner', 'wrong_title'].includes(scenario)) clock = 500;
      pending.enqueue({ requesterId: scenario === 'wrong_owner' ? owner.id + 1 : owner.id,
        anidbId: scenario === 'wrong_title' ? 43 : 42, title: 'Example',
        requestKey: ['later_duplicate', 'different_key'].includes(scenario) ? 'other-key' : 'original-key', nowMs: clock });
      clock = 31_000;
      const worker = createPendingTitleWorker({ ledger: pending, now: () => clock,
        authorize: async () => true, submitRequest: async input => scenario === 'promoted'
          ? requests.submit({ ...input, intent, nowMs: clock })
          : { state: 'held', requestId } });
      const result = await worker.runOnce();
      assert.equal(result.state, 'resolved'); requestId = result.requestId;
      assert.equal(requests.getRequest(requestId).createdMs, scenario === 'promoted' ? 31_000 : 1000);
      assert.deepEqual(pending.listForUser({ requesterId: owner.id }).items, []);
    } finally { pending.close(); requests.close(); }
    try {
      service = await createUserService({ dbPath, shokoBaseUrl: 'http://shoko.internal:8111',
        shokoApiKey: 'synthetic', sessionKey: randomBytes(32), publicOrigin: origin,
        secureCookies: false, now: () => clock, fetchImpl: async () => Response.json({}, { status: 503 }) });
      const login = await service.app.inject({ method: 'POST', url: '/api/login',
        headers: { origin }, payload: { username: 'Owner', password: 'long-owner-passphrase' } });
      assert.equal(login.statusCode, 200);
      const cookie = login.headers['set-cookie'].split(';')[0];
      const history = await service.app.inject({ url: '/api/requests?view=all', headers: { cookie } });
      assert.equal(history.statusCode, 200);
      const item = history.json().items.find(item => item.id === requestId);
      assert.ok(item);
      assert.equal(item.createdMs, 1000, 'public Requested time is the original command, not promotion or unrelated preparations');
      const raw = openRequestLedger(dbPath);
      try { assert.equal(raw.getRequest(requestId).createdMs, scenario === 'promoted' ? 31_000 : 1000,
        'the operational creation clock must remain intact'); } finally { raw.close(); }
    } finally { await service?.close(); await rm(dir, { recursive: true, force: true }); }
  });
}
