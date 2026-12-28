import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { buildUserApp } from '../src/web/user-app.mjs';
import { seriesFixture, settle } from './helpers/series-controller-fixture.mjs';

for (const scenario of ['selecting', 'proposal', 'chosen', 'consumed', 'expired', 'expired_proposal', 'no_targets', 'old_session']) {
  test(`lost whole season acknowledgement recovers only current due reviews: ${scenario}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-season-ack-'));
    const accounts = openAccountLedger(path.join(root, 'accounts.sqlite'));
    const owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'long-owner-passphrase' });
    const ledger = openRequestLedger(path.join(root, 'requests.sqlite'));
    let nowMs = 1000;
    const detail = ({ anidbId }) => ({ state: 'details', anidbId, title: 'Title ' + anidbId,
      kind: 'series', restricted: false, complete: true, page: 1, total: 1, nextPage: null,
      airDate: scenario === 'no_targets' ? '2027-01-01' : '2020-01-01', endDate: scenario === 'no_targets' ? null : '2020-02-01', episodeCount: 1,
      episodes: [{ id: anidbId * 10, number: 1, type: 'Episode', title: 'First', airDate: scenario === 'no_targets' ? '2027-01-01' : '2020-01-01' }] });
    const submit = createHeldRequestSubmitter({ ledger,
      authorizeRequester: () => ({ active: true, adultAllowed: true }),
      confirmKnownTitle: async () => true, loadDetail: async input => detail(input),
      recentlyAvailable: () => scenario === 'no_targets', now: () => nowMs, today: () => '2026-11-29' });
    const origin = 'http://localhost:3000';
    const app = await buildUserApp({ accounts, submitRequest: submit, findSubmission:ledger.findSubmission, readRequest: id => ledger.getRequest(id), loadDetail: async input => detail(input),
      readRequestKind: () => 'series',
      releaseSelection: { snapshot: id => ledger.getReleaseControl(id, nowMs) },
      sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false, now: () => nowMs });
    t.after(async () => { await app.close(); ledger.close(); accounts.close(); await rm(root, { recursive: true, force: true }); });
    const login = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
      payload: { username: 'Owner', password: 'long-owner-passphrase' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    const session = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    const headers = { cookie, origin, 'x-negev-csrf': session.json().csrfToken };
    const resume = Promise.withResolvers();
    let calls = 0;
    const replies = [], keys = [], finished = [Promise.withResolvers(), Promise.withResolvers()];
    const x = seriesFixture({ entries: [42, 43], releaseSearch: true, api: async (url, options) => {
      const turn = calls++;
      try {
      const payload = JSON.parse(options.body);
      keys.push(payload.seasons.map(row => row.requestKey));
      if(turn===1){assert.equal(payload.confirmOnly,true);await resume.promise;}
      const response = await app.inject({ method: 'POST', url, headers, payload });
      assert.equal(response.statusCode, 200, response.body);
      replies.push(response.json());
      if (turn === 0) throw new Error('transport lost after SQLite commit');
      if (scenario === 'old_session') { x.view.sessionResponses.invalidate(); x.view.state.user = null; }
      return response.json();
      } finally { finished[turn].resolve(); }
    } });
    x.view.state.user.id = owner.id;
    x.view.requestKeys.pending = ({ anidbId }) => 'stable-key-' + anidbId;
    await settle(); await x.selectAll(); await x.button('Auto-Pick').click(); await finished[0].promise; await settle();
    assert.equal(ledger.countRequests(), 2, JSON.stringify(replies));
    assert.equal(x.opened.length, 0);
    const ids = replies[0].items.map(row => row.result.requestId);
    if (['proposal', 'expired_proposal', 'chosen'].includes(scenario)) for (const id of ids) {
      const control = ledger.getReleaseControl(id, nowMs), episodeIds = ledger.getRequest(id).episodeIds;
      const registered = { candidate: { indexerId: 7, guid: 'registered-' + id, title: 'Example BD 720p', size: 100 },
        preview: { torrentHash: 'a'.repeat(40), episodeIds, files: [{ name: 'Example.mkv', size: 100, episodeIds }] } };
      assert.equal(ledger.updateReleaseControl(id, control.revision, scenario === 'chosen'
        ? { mode: 'auto', phase: 'chosen', selection: registered }
        : { mode: 'auto', phase: 'proposal', expiresMs: nowMs + 300_000, proposal: { registered,
          better: { ...registered, candidate: { ...registered.candidate, guid: 'better-' + id } } } }, nowMs).state, 'updated');
    }
    if (scenario === 'consumed') for (const id of ids) {
      const control = ledger.getReleaseControl(id, nowMs);
      assert.equal(ledger.updateReleaseControl(id, control.revision, { mode: 'auto', phase: 'consumed' }, nowMs).state, 'updated');
    }
    if (['expired', 'expired_proposal'].includes(scenario)) nowMs += 300001;
    resume.resolve(); await finished[1].promise; await settle();
    assert.equal(ledger.countRequests(), 2, 'retry must not create additional requests');
    assert.deepEqual(keys[1], keys[0]);
    assert.deepEqual(replies[1].items.map(row => row.result.requestId), ids);
    assert.ok(replies[1].items.every(row => row.result.created === false));
    if (['selecting', 'proposal'].includes(scenario)) {
      assert.equal(x.opened.length, 1, 'recover the still-due reviews after exact replay');
      assert.deepEqual(x.opened[0].jobs.map(job => job.requestId), ids);
      x.controller.refreshCapabilities(); await settle();
      assert.equal(x.opened.length, 1, 'deliver the recovered review batch only once');
    } else assert.equal(x.opened.length, 0, 'do not reopen finished, empty, expired or stale-session reviews');
  });
}
