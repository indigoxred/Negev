import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { fixture, NOW, release } from './helpers/season-workflow.mjs';
import { seriesFixture, settle } from './helpers/series-controller-fixture.mjs';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { buildUserApp } from '../src/web/user-app.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';
import { createAcquisitionPageWorker, openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';

async function saveSeason({ dbPath, requests, detail, available }) {
  const origin = 'http://localhost:3000';
  const accounts = openAccountLedger(dbPath, { now: () => NOW });
  try {
    const owner = await accounts.bootstrapAdmin({ username: 'Owner', password: 'synthetic-owner-password' });
    assert.equal(owner.id, 1);
    const submitRequest = createHeldRequestSubmitter({
      ledger: requests, confirmKnownTitle: async () => true, loadDetail: async () => detail,
      authorizeRequester: ({ requesterId }) => {
        const account = accounts.getActiveUser({ userId: requesterId });
        return { active: Boolean(account), adultAllowed: account?.adultAllowed === true };
      },
      recentlyAvailable: ({ episodeId }) => available.has(episodeId),
      now: () => NOW, today: () => '2026-11-23',
    });
    const app = await buildUserApp({ accounts, submitRequest, readRequest: id => requests.getRequest(id),
      readRequestKind: () => detail.kind,
      confirmKnownTitle: async () => true, readTitleClassification: async () => ({ restricted: false }),
      now: () => NOW, publicOrigin: origin, secureCookies: false, sessionKey: randomBytes(32) });
    try {
      const login = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
        payload: { username: 'Owner', password: 'synthetic-owner-password' } });
      assert.equal(login.statusCode, 200, login.body);
      const cookie = login.headers['set-cookie'].split(';')[0];
      const session = await app.inject({ url: '/api/session', headers: { cookie } });
      assert.equal(session.statusCode, 200, session.body);
      const { csrfToken } = session.json();
      const receipts = [];
      const browser = seriesFixture({ data: { ...detail,
        regularSeason: { total: detail.episodeCount, verified: available.size } },
        api: async (url, options) => {
          const sent = await app.inject({ url, method: options.method,
            headers: { cookie, origin, 'x-negev-csrf': csrfToken }, payload: JSON.parse(options.body) });
          assert.equal(sent.statusCode, 200, sent.body);
          const data = sent.json();
          receipts.push(data.items[0].result);
          return data;
        },
      });
      browser.view.state.user = owner;
      await browser.selectAll();
      const dialog = browser.find('dialog');
      const action = text => dialog.querySelectorAll('button').find(button => button.textContent === text);
      const request = action('Request episodes');
      assert.ok(request, browser.panel.textContent);
      await request.click();
      assert.ok(action('Confirm request'), dialog.textContent);
      await action('Confirm request').click();
      await settle();
      assert.equal(receipts.length, 1);
      assert.ok(Number.isSafeInteger(receipts[0].requestId), JSON.stringify(receipts));
      assert.match(browser.panel.textContent, /season requested/);
      return receipts[0];
    } finally {
      await app.close();
    }
  } finally {
    accounts.close();
  }
}

for (const completed of [true, false]) {
  test('title chooser to authenticated API, durable queue and guarded downloader: ' +
    (completed ? 'completed season' : 'airing catch-up'), async t => {
    const media = await fixture(t, { completed, episodes: 3, owned: [1], registered: true,
      items: [release('three-episodes', '[G] Example Complete Batch 1080p', [1, 2, 3])],
      saveThrough: saveSeason,
    });
    const saved = media.requests.getRequest(media.requestId);
    assert.equal(saved.monitorFuture, !completed);
    assert.deepEqual(saved.episodeIds, [1002, 1003]);
    media.reopen();
    const queue = openAcquisitionRequestQueue(media.dbPath);
    const worker = createAcquisitionPageWorker({ queue, now: () => NOW, processRequest: media.run });
    try {
      const dispatched = await worker.runOnce({ priorityRequestId: saved.id });
      assert.equal(dispatched.results?.[0]?.state, 'stopped_observed', JSON.stringify(dispatched));
      assert.deepEqual(media.added, ['three-episodes']);
      const attempt = media.acquisitions.getAttempt(dispatched.results[0].attemptId);
      assert.deepEqual(attempt.episodeIds, [1002, 1003]);
      media.reopen();
      assert.equal((await media.runStart(attempt.id)).state, 'start_unknown');
      assert.deepEqual(media.started, ['three-episodes']);
      assert.deepEqual(media.startPriorities[0].map(file => file.priority), [0, 1, 1]);
      await media.runStart(attempt.id);
      assert.equal(media.started.length, 1);
    } finally {
      queue.close();
    }
  });
}
