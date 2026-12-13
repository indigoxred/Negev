import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestController } from '../src/web/public/request-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { element } from './helpers/controller-dom.mjs';

function fixture() {
  const nodes = new Map();
  const calls = [], messages = [];
  const sessionResponses = createResponseEpoch();
  const state = { user: { id: 7, role: 'member' }, requestScope: 'mine',
    routePage: 'requests', nextBeforeId: {} };
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, makeElement());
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
    node.contains = child => { for (let n=child;n;n=n.parentNode) if (n===node) return true; return false; };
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
    sessionResponses,
    requestResponses: Object.fromEntries(['history', 'watching', 'preparing']
      .map(view => [view, createResponseEpoch()])),
    posterImage: () => element('img'), titleLabel: item => element('strong', item.title),
    restoreRoutePosition() {}, message: (...args) => messages.push(args),
    document: { hidden: false, querySelectorAll: () => [] }, window:{confirm:()=>true} });
  return { byId, calls, controller, state, messages, sessionResponses };
}

function requestItem(id, title, overrides = {}) {
  return { id, title, requesterId: 7, anidbId: 42, createdMs: 1000,
    status: 'held', kind: 'series', episodeIds: [1001],
    progress: { state: 'saved', targetCount: 1, publicAvailability: 'unverified' },
    ...overrides };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const page = (items, nextBeforeId = null) => ({ items, nextBeforeId });

const historyPage = (start, end, nextBeforeId = end) => page(
  Array.from({ length: start - end + 1 }, (_, i) => requestItem(start - i, `History ${start - i}`)),
  nextBeforeId);
const historyRows = f => f.byId('request-list').querySelectorAll('.request-row');
const historyIds = f => historyRows(f).map(row => +row.dataset.requestId);

async function loadTwoHistoryPages(f) {
  let pending = f.controller.loadRequestView('history');
  f.calls.shift().resolve(historyPage(60, 41)); await pending;
  pending = f.controller.loadRequestView('history', true);
  assert.match(f.calls[0].url, /beforeId=41/);
  f.calls.shift().resolve(historyPage(40, 21)); await pending;
  assert.equal(historyRows(f).length, 40);
  assert.equal(f.state.nextBeforeId.history, 21);
}

test('Watching distinguishes an empty retained window from exhausted older watches', async () => {
  const f = fixture();
  const list = f.byId('watch-list');
  const watches = (first, last) => Array.from({ length: first - last + 1 }, (_, i) =>
    requestItem(first - i, 'Watch ' + (first - i), { monitorFuture: true }));
  let pending = f.controller.loadRequestView('watching');
  f.calls.shift().resolve(page(watches(24, 5), 5));
  await pending;
  assert.equal(list.querySelectorAll('.request-row').length, 20);

  pending = f.controller.loadRequestView('watching');
  f.calls.shift().resolve(page(watches(4, 1)));
  await pending;
  assert.equal(f.byId('more-watches').hidden, false);
  assert.match(list.textContent, /Older watches are available/);
  assert.doesNotMatch(list.textContent, /No Airing shows are being watched/);

  pending = f.controller.loadRequestView('watching', true);
  assert.match(f.calls[0].url, /beforeId=5/);
  f.calls.shift().resolve(page(watches(4, 1)));
  await pending;
  assert.equal(list.querySelectorAll('.request-row').length, 4);
  assert.equal(f.byId('more-watches').hidden, true);
  assert.doesNotMatch(list.textContent, /Older watches are available|No Airing shows are being watched/);

  pending = f.controller.loadRequestView('watching');
  f.calls.shift().resolve(page([]));
  await pending;
  assert.match(list.textContent, /No Airing shows are being watched/);
});

test('manual Refresh and returning to Requests revalidate the complete loaded history', async () => {
  const f = fixture();
  await loadTwoHistoryPages(f);
  f.state.routePage = 'library';
  for (const returning of [false, true]) {
    if (returning) f.state.routePage = 'requests';
    const pending = f.controller.loadRequestView('history');
    assert.equal(historyRows(f).length, 40, 'the loaded rows stay usable while Refresh is pending');
    f.calls.shift().resolve(historyPage(60, 41));
    await settle();
    assert.match(f.calls[0]?.url ?? '', /beforeId=41/);
    f.calls.shift().resolve(historyPage(40, 21)); await pending;
    assert.equal(historyRows(f).length, 40);
    assert.equal(f.state.nextBeforeId.history, 21);
    assert.equal(f.byId('more-requests').hidden, false);
  }
});

test('a failed manual history refresh preserves all rows and the retry cursor', async () => {
  const f = fixture();
  await loadTwoHistoryPages(f);
  const rows = historyRows(f);
  let pending = f.controller.loadRequestView('history');
  f.calls.shift().reject(new Error('History unavailable'));
  await pending;
  assert.equal(historyRows(f).length, rows.length);
  assert.ok(historyRows(f).every((row, index) => row === rows[index]));
  assert.equal(f.state.nextBeforeId.history, 21);
  assert.deepEqual(f.messages.at(-1), ['History unavailable', true]);
  pending = f.controller.loadRequestView('history');
  f.calls.shift().resolve(historyPage(60, 41)); await settle();
  assert.match(f.calls[0]?.url ?? '', /beforeId=41/);
  f.calls.shift().reject(new Error('Older history unavailable')); await pending;
  assert.equal(historyRows(f).length, rows.length);
  assert.ok(historyRows(f).every((row, index) => row === rows[index]));
  assert.equal(f.state.nextBeforeId.history, 21);
  assert.equal(f.byId('more-requests').hidden, false);
});

test('a poll reconciles changed history membership through the loaded frontier', async () => {
  const f = fixture();
  await loadTwoHistoryPages(f);
  f.controller.refreshVisibleRequests();
  const historyRead = () => f.calls.splice(f.calls.findIndex(call => call.url.includes('view=history')), 1)[0];
  const first = historyRead();
  for (const call of f.calls.splice(0)) call.resolve(page([]));
  first.resolve(page([requestItem(61, 'New history row'),
    ...historyPage(60, 41).items.filter(item => item.id !== 50)], 41));
  await settle();
  assert.equal(historyRows(f).length, 40, 'the live pages commit together');
  assert.match(f.calls[0]?.url ?? '', /beforeId=41/);
  historyRead().resolve(historyPage(40, 21)); await settle();
  assert.equal(historyRows(f).length, 40);
  assert.ok(historyIds(f).includes(61));
  assert.ok(historyIds(f).includes(21));
  assert.ok(!historyIds(f).includes(50));
  const next = f.controller.loadRequestView('history', true);
  assert.match(f.calls[0]?.url ?? '', /beforeId=21/);
  historyRead().resolve(historyPage(20, 1, null)); await next;
  assert.equal(new Set(historyIds(f)).size, 60);
  assert.equal(historyRows(f).length, 60);
});

test('front-page insertions preserve the loaded history boundary without silently loading older requests', async () => {
  const f = fixture();
  await loadTwoHistoryPages(f);
  const pending = f.controller.loadRequestView('history', false, true);
  f.calls.shift().resolve(historyPage(61, 42)); await settle();
  assert.match(f.calls[0]?.url ?? '', /beforeId=42/);
  f.calls.shift().resolve(historyPage(41, 22)); await settle();
  assert.match(f.calls[0]?.url ?? '', /beforeId=22/);
  f.calls.shift().resolve(historyPage(21, 2, null)); await pending;
  assert.equal(historyRows(f).length, 41);
  assert.equal(Math.min(...historyIds(f)), 21);
  assert.equal(f.state.nextBeforeId.history, 21);
});

test('history does not reuse a retained cursor for a different request scope or account session', async () => {
  const f = fixture();
  await loadTwoHistoryPages(f);
  f.state.requestScope = 'all';
  let pending = f.controller.loadRequestView('history');
  assert.equal(historyRows(f).length, 0);
  assert.equal(f.state.nextBeforeId.history, null);
  f.calls.shift().resolve(historyPage(100, 81)); await pending;
  assert.equal(f.calls.length, 0);
  f.sessionResponses.invalidate();
  pending = f.controller.loadRequestView('history');
  assert.equal(historyRows(f).length, 0);
  f.calls.shift().resolve(historyPage(120, 101)); await pending;
  assert.equal(f.calls.length, 0);
});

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

for (const view of ['watching', 'preparing']) {
  test(`${view} retains its oldest loaded ID when a new row shifts the page boundary`, async () => {
    const f = fixture();
    const watch = view === 'watching';
    const list = f.byId(watch ? 'watch-list' : 'preparing-list');
    const item = (id, title) => requestItem(id, title, { state: 'pending', monitorFuture: watch });
    const load = (append = false, silent = false) => watch
      ? f.controller.loadRequestView(view, append, silent)
      : f.controller.loadPreparations(silent, append);
    let pending = load();
    f.calls.shift().resolve(page([item(30, 'Latest item'), item(20, 'Loaded boundary')], 20));
    await pending;

    pending = load(false, true);
    f.calls.shift().resolve(page([item(40, 'New item'), item(30, 'Latest item')], 30));
    await settle();
    assert.match(f.calls[0]?.url ?? '', /beforeId=30/);
    f.calls.shift().resolve(page([item(20, 'Loaded boundary'), item(10, 'Unopened tail')]));
    await pending;
    assert.doesNotMatch(list.textContent, /Unopened tail/);
    assert.equal(f.state.nextBeforeId[view], 20);

    const refreshing = load(false, true);
    const first = f.calls.shift();
    await load(true);
    assert.equal(f.calls.length, 0, 'Show older waits for the current refresh');
    first.resolve(page([item(40, 'New item'), item(30, 'Latest item')], 30));
    await settle();
    f.calls.shift().resolve(page([item(20, 'Loaded boundary'), item(10, 'Unopened tail')]));
    await refreshing;
    assert.match(f.calls[0]?.url ?? '', /beforeId=20/);
    f.calls.shift().resolve(page([item(10, 'Unopened tail')]));
    await settle();
    assert.match(list.textContent, /Unopened tail/);
    assert.equal(f.state.nextBeforeId[view], null);
  });
}

test('ready requests resolve only verified Plex destinations and hidden or unconfirmed requests do not', async () => {
  const f = fixture();
  f.state.plexWebUrl = 'https://plex.example.test/web/';
  const load = async () => {
    const pending = f.controller.loadRequestView('history');
    const progress = { state: 'saved', targetCount: 1, publicVerifiedTargets: 1,
      publicAvailability: 'verified_recently' };
    f.calls.shift().resolve(page([
      requestItem(3, 'Verified', { progress, playableIds:[1001] }),
      requestItem(2, 'Hidden', { progress, metadataHidden: true }),
      requestItem(1, 'Waiting'),
    ]));
    await pending;
    return f.byId('request-list').querySelectorAll('button').filter(link => link.textContent === 'Find in Plex');
  };
  const links = await load();
  assert.equal(links.length, 1);
  const pending=links[0].click();
  const call=f.calls.shift();assert.equal(call.url,'/api/catalogue/42/play/1001');
  const target=f.state.plexWebUrl+'#!/server/abc/details?key=%2Flibrary%2Fmetadata%2F123';
  call.resolve({destinations:[[target,target+'4'],[target+'5']]});await pending;
  const parts=f.byId('request-list').querySelectorAll('a').filter(a=>a.href?.startsWith(target));
  assert.equal(parts.length,3);assert.equal(parts[0].rel,'noopener noreferrer');
});

test('expanded history adds and removes the Plex link as playback verification changes', async () => {
  const f = fixture();
  f.state.plexWebUrl = 'https://plex.example.test/web/';
  const ready = { state: 'saved', targetCount: 1, publicVerifiedTargets: 1,
    publicAvailability: 'verified_recently' };
  const entries = Array.from({ length: 21 }, (_, offset) => requestItem(21 - offset, 'Title ' + offset));
  const link = () => f.byId('request-list').querySelectorAll('button').find(a => a.textContent === 'Find in Plex');
  let pending = f.controller.loadRequestView('history');
  f.calls.shift().resolve(page(entries.slice(0, 20), 2)); await pending;
  pending = f.controller.loadRequestView('history', true);
  f.calls.shift().resolve(page(entries.slice(20))); await pending;
  assert.equal(f.state.requestHistoryExpanded, true);
  assert.equal(link(), undefined);

  pending = f.controller.loadRequestView('history', false, true);
  f.calls.shift().resolve(page([{ ...entries[0], playableIds:[1001], progress: ready }, ...entries.slice(1)])); await pending;
  assert.ok(link());

  pending = f.controller.loadRequestView('history', false, true);
  f.calls.shift().resolve(page(entries)); await pending;
  assert.equal(link(), undefined);
});

test('a cancelled row moves immediately and an older-page click waits for its refresh', async()=>{
 const f=fixture();await loadTwoHistoryPages(f);
 const row=historyRows(f)[0];
 const saving=row.querySelectorAll('button').find(n=>n.textContent==='Cancel request').click();
 assert.match(f.calls[0].url,/\/60\/cancel$/);f.calls.shift().resolve({state:'cancelled',requestId:60});await saving;
 assert.equal(f.byId('request-list').querySelector('[data-request-group="cancelled"]').querySelector('.request-row').dataset.requestId,'60');
 const history=f.calls.findIndex(call=>call.url.includes('view=history'));
 const after=f.calls.splice(history,1)[0];
 const others=f.calls.splice(0);for(const call of others)call.resolve(page([]));
 await f.controller.loadRequestView('history',true);
 assert.equal(f.calls.length,0,'no read at the stale history cursor');
 after.resolve(page([requestItem(60,'Cancelled',{status:'cancelled'}),...historyPage(59,41).items],41));
 await settle();f.calls.shift().resolve(historyPage(40,21));
 await settle();assert.match(f.calls[0]?.url??'',/beforeId=21/);
 f.calls.shift().resolve(historyPage(20,1,null));await settle();
 assert.match(f.messages.at(-1)[0],/Request cancelled/);
});

test('a clicked older page still loads from the retained cursor when its refresh fails', async () => {
  const f = fixture();
  await loadTwoHistoryPages(f);
  const refreshing = f.controller.loadRequestView('history', false, true);
  const refresh = f.calls.shift();
  await f.controller.loadRequestView('history', true);
  assert.equal(f.calls.length, 0);
  refresh.reject(new Error('Controlled refresh failure'));
  await refreshing;
  assert.match(f.calls[0].url, /beforeId=21/);
  f.calls.shift().resolve(historyPage(20, 1, null));
  await settle();
  assert.equal(historyRows(f).length, 60);
});

test('history sends filters and stops after a bounded server page',async()=>{
 const f=fixture();f.state.requestFilter={query:'needle',mode:'manual',stage:'paused'};
 const p=f.controller.loadRequestView('history');const first=f.calls.shift();
 assert.match(first.url,/query=needle/);first.resolve(page([],30));await p;
 assert.equal(f.calls.length,0);assert.equal(f.state.nextBeforeId.history,30);
});
