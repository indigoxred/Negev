import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestController } from '../src/web/public/request-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { element } from './helpers/controller-dom.mjs';

function fixture() {
  const nodes = new Map();
  const calls = [];
  const state = { user: { id: 7, role: 'member' }, requestScope: 'mine',
    routePage: 'requests', nextBeforeId: {} };
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const makeElement = (...args) => {
    const node = element(...args);
    const append = node.append.bind(node);
    node.append = (...children) => {
      for (const child of children) {
        if (child?.parentNode) child.parentNode.children = child.parentNode.children.filter(entry => entry !== child);
      }
      append(...children);
    };
    Object.defineProperty(node, 'childElementCount', { get: () => node.children.length });
    Object.defineProperty(node, 'parentElement', { get: () => node.parentNode });
    node.closest = selector => {
      for (let current = node; current; current = current.parentNode) {
        if (current.classList.contains(selector.slice(1))) return current;
      }
      return null;
    };
    return node;
  };
  const controller = createRequestController({ byId, element: makeElement, state,
    api: url => new Promise((resolve, reject) => calls.push({ url, resolve, reject })),
    sessionResponses: createResponseEpoch(),
    requestResponses: Object.fromEntries(['history', 'watching', 'preparing']
      .map(view => [view, createResponseEpoch()])),
    posterImage: () => element('img'), titleLabel: item => element('strong', item.title),
    restoreRoutePosition() {}, message() {}, document: { hidden: false, querySelectorAll: () => [] } });
  return { byId, calls, controller, state };
}

function requestItem(id, title, overrides = {}) {
  return { id, title, requesterId: 7, anidbId: 42, createdMs: 1000,
    status: 'held', kind: 'series', episodeIds: [1001],
    progress: { state: 'saved', targetCount: 1, publicAvailability: 'unverified' },
    ...overrides };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const page = (items, nextBeforeId = null) => ({ items, nextBeforeId });

for (const view of ['watching', 'preparing']) {
  test(`a ${view} poll commits the whole loaded window and retains it on a later-page failure`, async () => {
    const f = fixture();
    const watch = view === 'watching';
    const list = f.byId(watch ? 'watch-list' : 'preparing-list');
    const item = (id, label) => requestItem(id, label, { state: 'pending', monitorFuture: watch });
    const load = (append = false) => watch
      ? f.controller.loadRequestView(view, append)
      : f.controller.loadPreparations(false, append);
    let pending = load();
    f.calls.shift().resolve(page([item(30, 'Latest item')], 30)); await pending;
    pending = load(true);
    assert.match(f.calls[0].url, /beforeId=30/);
    f.calls.shift().resolve(page([item(20, 'Older item')], 20)); await pending;
    const initial = list.textContent;
    assert.match(initial, /Latest item.*Older item/);

    const finishPoll = async (succeed) => {
      f.controller.refreshVisibleRequests();
      const find = name => f.calls.splice(f.calls.findIndex(call => call.url.includes(name)), 1)[0];
      const target = watch ? 'view=watching' : 'request-preparations';
      find(watch ? 'request-preparations' : 'view=watching').resolve(page([]));
      find('view=history').resolve(page([]));
      find(target).resolve(page([item(31, 'New item')], 31));
      await settle();
      const later = find(target);
      assert.match(later.url, /beforeId=31/);
      if (succeed) {
        later.resolve(page([item(30, 'Latest item')], 30));
        await settle();
        const oldest = find(target);
        assert.match(oldest.url, /beforeId=30/);
        oldest.resolve(page([item(20, 'Older item')], 20));
      } else later.reject(new Error('offline'));
      await settle();
    };
    await finishPoll(false);
    assert.equal(list.textContent, initial);
    assert.equal(f.state.nextBeforeId[view], 20);
    await finishPoll(true);
    assert.match(list.textContent, /New item.*Latest item.*Older item/);
    assert.equal(f.state.nextBeforeId[view], 20);
  });
}

test('a background refresh does not invalidate Show more in progress', async () => {
  const f = fixture();
  let pending = f.controller.loadRequestView('watching');
  f.calls.shift().resolve(page([requestItem(30, 'Latest item')], 30)); await pending;
  pending = f.controller.loadRequestView('watching', true);
  f.controller.refreshVisibleRequests();
  assert.equal(f.calls.filter(call => call.url.includes('view=watching')).length, 1);
  f.calls.shift().resolve(page([requestItem(20, 'Older item')])); await pending;
  for (const call of f.calls) call.resolve(page([]));
  await settle();
  assert.match(f.byId('watch-list').textContent, /Latest item.*Older item/);
});

test('ready requests link to the configured Plex app and hidden or unconfirmed requests do not', async () => {
  const f = fixture();
  f.state.plexWebUrl = 'https://plex.example.test/web/';
  const load = async () => {
    const pending = f.controller.loadRequestView('history');
    const progress = { state: 'saved', targetCount: 1, publicVerifiedTargets: 1,
      publicAvailability: 'verified_recently' };
    f.calls.shift().resolve(page([
      requestItem(3, 'Verified', { progress }),
      requestItem(2, 'Hidden', { progress, metadataHidden: true }),
      requestItem(1, 'Waiting'),
    ]));
    await pending;
    return f.byId('request-list').querySelectorAll('a').filter(link => link.textContent === 'Open in Plex');
  };
  const links = await load();
  assert.equal(links.length, 1);
  assert.equal(links[0].href, f.state.plexWebUrl);
  assert.equal(links[0].rel, 'noopener noreferrer');
  f.state.plexWebUrl = null;
  assert.equal((await load()).length, 0);
});

test('expanded history adds and removes the Plex link as playback verification changes', async () => {
  const f = fixture();
  f.state.plexWebUrl = 'https://plex.example.test/web/';
  const ready = { state: 'saved', targetCount: 1, publicVerifiedTargets: 1,
    publicAvailability: 'verified_recently' };
  const entries = Array.from({ length: 21 }, (_, offset) => requestItem(21 - offset, 'Title ' + offset));
  const link = () => f.byId('request-list').querySelectorAll('a').find(a => a.textContent === 'Open in Plex');
  let pending = f.controller.loadRequestView('history');
  f.calls.shift().resolve(page(entries.slice(0, 20), 2)); await pending;
  pending = f.controller.loadRequestView('history', true);
  f.calls.shift().resolve(page(entries.slice(20))); await pending;
  assert.equal(f.state.requestHistoryExpanded, true);
  assert.equal(link(), undefined);

  pending = f.controller.refreshExpandedHistory();
  f.calls.shift().resolve(page([{ ...entries[0], progress: ready }, ...entries.slice(1)])); await pending;
  assert.equal(link()?.href, f.state.plexWebUrl);

  pending = f.controller.refreshExpandedHistory();
  f.calls.shift().resolve(page(entries)); await pending;
  assert.equal(link(), undefined);
});
