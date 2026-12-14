import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestController } from '../src/web/public/request-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { element } from './helpers/controller-dom.mjs';

function fixture(item) {
  const nodes = new Map(), byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const controller = createRequestController({ byId, element:(...args)=>{
      const node=element(...args);
      Object.defineProperty(node,'childElementCount',{get:()=>node.children.length});
      return node;
    },
    state: { user: { id: 7, role: 'member' }, requestScope: 'mine', nextBeforeId: {} },
    sessionResponses: createResponseEpoch(),
    requestResponses: Object.fromEntries(['history', 'watching', 'preparing'].map(v => [v, createResponseEpoch()])),
    posterImage: () => element('img'), titleLabel: item => element('span', item.title),
    restoreRoutePosition() {}, message() {},
    api: async () => ({ items: [item], nextBeforeId: null }) });
  return { controller, byId };
}

const createdMs = Date.parse('2026-11-28T22:07:00Z');
const saved = { id: 12, anidbId: 42, title: 'Example', requesterId: 7,
  kind: 'series', status: 'held', episodeIds: [1], monitorFuture: false,
  createdMs, updatedMs: createdMs + 86_400_000,
  progress: { state: 'saved', targetCount: 1, publicAvailability: 'unverified' } };

for (const view of ['history', 'watching', 'preparing']) test(`${view} renders the original request date and local time with timezone`, async () => {
  const item = view === 'preparing' ? { ...saved, state: 'pending' } : { ...saved, monitorFuture: view === 'watching' };
  const f = fixture(item);
  const load = () => view === 'preparing' ? f.controller.loadPreparations() : f.controller.loadRequestView(view);
  await load();
  const list = f.byId(view === 'history' ? 'request-list' : view === 'watching' ? 'watch-list' : 'preparing-list');
  const stamp = list.querySelector('time.request-date');
  assert.ok(stamp, 'date/time must be visible without opening Details');
  assert.equal(stamp.dateTime, '2026-11-28T22:07:00.000Z');
  const expected = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short',
    day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(new Date(createdMs));
  assert.equal(stamp.textContent, `Requested ${expected}`);
  await load();
  assert.equal(list.querySelector('time.request-date').textContent, stamp.textContent, 'refresh must not replace creation time with now/updated time');
});

test('legacy preparation creation time remains usable', async () => {
  const { createdMs: _created, ...legacy } = saved;
  const f = fixture({ ...legacy, nowMs: createdMs, state: 'pending' });
  await f.controller.loadPreparations();
  assert.equal(f.byId('preparing-list').querySelector('time.request-date')?.dateTime, '2026-11-28T22:07:00.000Z');
});

for (const value of [undefined, null, -1, NaN, Infinity, 9_000_000_000_000_000, '2026-11-28']) test(`missing/invalid request date is not invented: ${value}`, async () => {
  const f = fixture({ ...saved, createdMs: value });
  await f.controller.loadRequestView('history');
  const list = f.byId('request-list');
  assert.equal(list.querySelector('time.request-date'), null);
  assert.match(list.textContent, /Request date unavailable/);
});

test('epoch zero is a real creation timestamp', async () => {
  const f = fixture({ ...saved, createdMs: 0 });
  await f.controller.loadRequestView('history');
  assert.equal(f.byId('request-list').querySelector('time.request-date')?.dateTime, '1970-01-01T00:00:00.000Z');
});

test('a saved request keeps its date visible and moves check timestamps into details',async()=>{
  const f=fixture({...saved,episodeIds:[1,2],playableIds:[1],directIds:[],
    episodeLabels:{1:'Episode 1',2:'Episode 2'},episodeNames:{2:'Homecoming'},
    timing:{checked:createdMs,stage:'Download verification'}});
  await f.controller.loadRequestView('history');
  const list=f.byId('request-list');
  assert.match(list.querySelector('.request-details').textContent,/Last checked/);
  assert.match(list.querySelector('.request-details').textContent,/Episode 2 · Homecoming/);
  assert.doesNotMatch(list.querySelector('.request-heading').textContent,/Last checked/);
  assert.match(list.querySelector('.request-heading').textContent,/1\/2 requested episodes playable/);
  assert.equal(list.querySelector('.request-plex-link'),null);
});
