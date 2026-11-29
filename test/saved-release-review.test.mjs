import test from 'node:test';
import assert from 'node:assert/strict';
import { element, descendants } from './helpers/controller-dom.mjs';
import { createReleaseController } from '../src/web/public/release-controller.mjs';
import { createReleaseDialog } from '../src/web/public/release-dialog.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const selection = { registration: 'confirmed', candidate: { title: 'Example 01 BD 720p', source: 'BD', resolution: 720, seeders: 2 },
  preview: { episodeIds: [1001], files: [{ name: 'Example 01.mkv', size: 100 }] } };
function savedControl(scenario) {
  const phase = scenario.startsWith('expired_') ? scenario.slice(8) : scenario;
  return { mode: 'auto', phase, revision: 4,
    expiresMs: scenario.startsWith('expired_') ? Date.now() - 1 : Date.now() + 60_000,
    ...(phase === 'chosen' || scenario === 'consumed_selection' ? { selection } : {}),
    ...(phase === 'proposal' ? { proposal: { better: { ...selection, registration: 'unknown' }, registered: selection, benefit: 'Better quality' } } : {}),
    ...(scenario === 'consumed_selection' ? { phase: 'consumed' } : {}) };
}

for (const scenario of ['selecting', 'proposal', 'chosen', 'consumed', 'consumed_selection', 'expired_selecting', 'expired_proposal']) {
  test(`opening a saved review never starts a new release selection: ${scenario}`, async () => {
    const original = globalThis.document;
    const doc = { body: element('body'), createElement: element };
    globalThis.document = doc;
    const actions = [], reads = [];
    let control = savedControl(scenario);
    const api = async (url, options) => {
      if (!options?.method) { reads.push(url); return { control }; }
      const body = JSON.parse(options.body); actions.push(body.action);
      if (body.action === 'begin') control = { mode: 'auto', phase: 'selecting', revision: 5 };
      return { state: 'held', control };
    };
    const controller = createReleaseController({ api, element, state: { user: { id: 7 }, releaseSearch: true },
      sessionResponses: { current: () => 1, isCurrent: () => true }, location: { hash: '#/title/42' }, document: doc,
      preferredDisplayTitle: item => item.title, loadRequests() {}, refreshTrackingAfterRequest() {}, message() {} });
    try {
      await controller.openSavedReleaseRequests([{ requestId: 42, title: 'First' }, { requestId: 43, title: 'Second' }], 'auto');
      await flush();
      assert.deepEqual(actions, [], 'opening existing work is not an explicit new Auto-Pick command');
      const next = descendants(doc.body).find(node => node.tag === 'button' && node.textContent === 'Next selected installment');
      assert.ok(next); await next.click(); await flush();
      assert.deepEqual(actions, [], 'batch navigation cannot restart an expired or consumed selection either');
      assert.ok(reads.some(url => url.startsWith('/api/requests/43/release-choice')));
    } finally { controller.releaseDialog.close(); globalThis.document = original; }
  });
}

test('an explicit fresh Auto-Pick opening can still begin and compare releases', async () => {
  const original = globalThis.document; globalThis.document = { body: element('body'), createElement: element };
  const actions = []; let control = { mode: 'auto', phase: 'consumed', revision: 1 };
  const dialog = createReleaseDialog({ element, api: async (_url, options) => {
    if (options?.method) { const body = JSON.parse(options.body); actions.push(body.action);
      control = { mode: 'auto', phase: body.action === 'begin' ? 'selecting' : 'consumed', revision: control.revision + 1 }; }
    return { state: 'held', control };
  } });
  try { await dialog.open({ requestId: 42, title: 'Explicit new selection', mode: 'auto' }); assert.deepEqual(actions, ['begin', 'auto']); }
  finally { dialog.close(); globalThis.document = original; }
});
