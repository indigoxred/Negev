import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { buildUserApp } from '../src/web/user-app.mjs';
import { createSearchController } from '../src/web/public/search-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { createBrowseFixture } from './helpers/browse-controller-fixture.mjs';
import { element } from './helpers/controller-dom.mjs';

const tick = () => new Promise(setImmediate);

test('Library omits 18+ and unverified cards before they can load artwork', async t => {
  const origin = 'http://localhost:3000';
  const user = { id: 1, username: 'Member', role: 'member', sessionVersion: 1, adultAllowed: true };
  const app = await buildUserApp({
    accounts: {
      authenticate: async () => user, getSessionUser: () => user,
      registerInvite: async () => null, createInvite: () => null, revokeSessions: () => false,
    },
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false,
    submitRequest: async () => null, readRequest: () => null,
    readTitleClassification: async ({ anidbId }) => ({ restricted: [false, true, null][anidbId - 1] }),
    listLibraryTitles: async ({ afterAnidbId }) => ({
      state: 'current_proofs',
      items: afterAnidbId ? [] : ['Safe title', 'Restricted title', 'Unverified title'].map((title, index) =>
        ({ anidbId: index + 1, title, verifiedEpisodeCount: 1, lastVerifiedMs: 1 })),
      nextAfterAnidbId: afterAnidbId ? null : 3,
    }),
  });
  t.after(() => app.close());
  const login = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
    payload: { username: user.username, password: 'fixture-only-password' } });
  assert.equal(login.statusCode, 200);
  const cookie = login.cookies.map(value => value.name + '=' + value.value).join('; ');
  const read = async url => {
    const res = await app.inject({ url, headers: { cookie } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  assert.deepEqual((await read('/api/library')).items.map(item => item.anidbId), [1, 2, 3]);
  const art = [];
  const previous = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { globalThis.IntersectionObserver = previous; });
  const f = createBrowseFixture({ api: read, markAdult: node => node, trackedCard: node => node,
    restoreRoutePosition() {}, titleLabel: item => element('span', item.title),
    posterImage: item => { art.push(item.anidbId); return f.deps.element('img'); } });
  f.deps.state.user = user;
  f.deps.state.showAdult = false;
  await f.controller.loadLibrary();
  assert.deepEqual(art, [1]);
  assert.equal(f.deps.state.libraryAfter, 3);
  assert.equal(f.byId('library-list').querySelectorAll('.poster-card').length, 1);
  user.adultAllowed = false;
  assert.deepEqual((await read('/api/library')).items.map(item => item.anidbId), [1]);
});

for (const route of ['discover', 'library']) for (const failed of [false, true]) {
  test(`returning to ${route} search preserves loaded cards and continuation during ${failed ? 'failed' : 'successful'} revalidation`, async () => {
    const nodes = new Map();
    const byId = id => {
      if (!nodes.has(id)) nodes.set(id, element('div'));
      return nodes.get(id);
    };
    const hash = `#/${route}?q=example`;
    const location = { hash };
    byId('query').value = 'example';
    const results = byId(route === 'library' ? 'library-search-results' : 'results');
    results.prepend = node => results.insertBefore(node, results.children[0]);
    let returning = false, restored = null;
    const reads = [];
    const state = { user: { id: 1 }, searchToken: 0, searchItems: new Map(), showAdult: true };
    const controller = createSearchController({ state, location, byId, element,
      sessionResponses: createResponseEpoch(), message() {},
      restoreRoutePosition: () => { restored = results.querySelector('[data-anidb-id="21"]'); },
      searchResultCard: item => {
        const link = element('a', item.title);
        link.dataset.anidbId = String(item.anidbId);
        return link;
      },
      api: async url => {
        const page = Number(new URL(url, 'http://localhost').searchParams.get('page') ?? 1);
        reads.push(page);
        if (returning && failed && page === 2 && reads.length === 4) throw Error('Temporary refresh failure');
        const items = page === 1 ? Array.from({ length: 20 }, (_, index) =>
          ({ anidbId: index + 1, title: 'First page title ' + (index + 1) }))
          : [{ anidbId: page + 19, title: (returning && page === 2 ? 'Refreshed' : 'Saved') + ' title ' + (page + 19) }];
        return { state: 'results', page, total: 22, items, catalogueSource: 'anidb_dump' };
      },
    });
    const submit = () => controller.handleSearchSubmit({ preventDefault() {} });
    await submit();
    await results.querySelector('button').click();
    const original = results.querySelector('[data-anidb-id="21"]');
    assert.ok(original);
    location.hash = '#/title/21';
    controller.invalidate();
    location.hash = hash;
    controller.invalidate();
    returning = true;
    await (controller.refreshReturnedSearch?.('example', route) ?? submit());
    assert.equal(results.querySelectorAll('a').length, 21);
    assert.equal(restored?.dataset.anidbId, '21');
    assert.equal(restored.textContent, failed ? 'Saved title 21' : 'Refreshed title 21');
    if (failed) assert.equal(restored, original);
    await results.querySelector('button').click();
    assert.ok(results.querySelector('[data-anidb-id="22"]'));
    assert.deepEqual(reads, [1, 2, 1, 2, 3]);
  });
}

for (const failed of [false, true]) test(`Library Back retains deep results after a ${failed ? 'failed' : 'successful'} refresh`, async t => {
  const previous = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { globalThis.IntersectionObserver = previous; });
  const reads = [];
  let returning = false, restored = null;
  const f = createBrowseFixture({ location: { hash: '#/library' },
    api: async url => {
      const after = Number(new URL(url, 'http://localhost').searchParams.get('afterAnidbId') ?? 0);
      reads.push(after);
      if (returning && failed && after === 1 && reads.length === 4) throw Error('Page unavailable');
      const anidbId = after + 1;
      return { items: [{ anidbId, title: (returning ? 'Refreshed ' : 'Saved ') + anidbId,
        verifiedEpisodeCount: 1 }], nextAfterAnidbId: anidbId < 3 ? anidbId : null };
    },
    markAdult: node => node, posterImage: () => f.deps.element('img'),
    titleLabel: item => f.deps.element('span', item.title), trackedCard: node => node,
    restoreRoutePosition() { restored = f.byId('library-list').querySelectorAll('.poster-card')[1]; },
  });
  const list = f.byId('library-list');
  await f.controller.loadLibrary();
  await f.controller.loadLibrary(true, { marker: list.querySelector('.library-page-marker') });
  const original = list.querySelectorAll('.poster-card')[1];
  f.deps.location.hash = '#/title/2';
  f.controller.stopLibraryPageObserver();
  f.deps.location.hash = '#/library';
  returning = true;
  await f.controller.loadLibrary(false, null, { fromTitle: true });
  assert.equal(list.querySelectorAll('.poster-card').length, 2);
  assert.equal(restored?.href, '#/title/2');
  assert.equal(restored.children[1].children[0].textContent, failed ? 'Saved 2' : 'Refreshed 2');
  if (failed) assert.equal(restored, original);
  const marker = list.querySelector('.library-page-marker');
  marker.children.find(node => node.textContent === 'Load more titles').listeners.get('click')();
  await tick();
  assert.equal(list.querySelectorAll('.poster-card').length, 3);
  assert.deepEqual(reads, [0, 1, 0, 1, 2]);
});

test('a Library continuation takes priority over an in-flight Back revalidation', async t => {
  const previous = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { globalThis.IntersectionObserver = previous; });
  const page = anidbId => ({ items: [{ anidbId, title: 'Title ' + anidbId,
    verifiedEpisodeCount: 1 }], nextAfterAnidbId: anidbId < 3 ? anidbId : null });
  let finish, returning = false;
  const revalidation = new Promise(resolve => { finish = resolve; });
  const f = createBrowseFixture({ location: { hash: '#/library' },
    api: async url => {
      const after = Number(new URL(url, 'http://localhost').searchParams.get('afterAnidbId') ?? 0);
      return returning && after === 0 ? revalidation : page(after + 1);
    },
    markAdult: node => node, posterImage: () => f.deps.element('img'),
    titleLabel: item => f.deps.element('span', item.title), trackedCard: node => node,
    restoreRoutePosition() {},
  });
  const list = f.byId('library-list');
  await f.controller.loadLibrary();
  await f.controller.loadLibrary(true, { marker: list.querySelector('.library-page-marker') });
  f.controller.stopLibraryPageObserver();
  returning = true;
  const refresh = f.controller.loadLibrary(false, null, { fromTitle: true });
  try {
    const more = list.querySelector('.library-page-marker')?.children.find(node => node.tag === 'button');
    assert.ok(more, 'the loaded window keeps its continuation while revalidation is pending');
    more.listeners.get('click')();
    await tick();
    assert.equal(list.querySelectorAll('.poster-card').length, 3);
  } finally {
    finish(page(1));
    await refresh;
  }
  assert.equal(list.querySelectorAll('.poster-card').length, 3);
});

test('Airing renders this week when preferences fail and retries the ongoing list in place', async () => {
  let finishPreferences, preferences = 0;
  const firstPreferences = new Promise((_, reject) => { finishPreferences = reject; });
  const reads = [];
  const f = createBrowseFixture({ location: { hash: '#/airing' }, restoreRoutePosition() {},
    ensureTrackingPreferences: () => ++preferences === 1 ? firstPreferences
      : Promise.resolve({ mode: 'all', trackedAnidbIds: [] }),
    renderTrackedTitles() {},
    api: async url => {
      reads.push(url);
      return url === '/api/airing' ? { state: 'ready', week: '2026-W49', items: [] }
        : { state: 'ready', items: [], availableTags: [], nextAfter: null };
    },
  });
  f.byId('airing-form').querySelector = () => f.deps.element();
  const loading = f.controller.loadAiring();
  await tick();
  const beforeFailure = [...reads];
  const schedule = f.byId('airing-state').textContent;
  finishPreferences(Error('Temporary preferences failure'));
  await loading;
  assert.deepEqual(beforeFailure, ['/api/airing']);
  assert.match(schedule, /2026-W49/);
  const retry = f.byId('airing-season-state').children.find(node => node.tag === 'button');
  assert.ok(retry);
  retry.listeners.get('click')();
  await tick();
  assert.equal(preferences, 2);
  assert.equal(reads.length, 2);
  assert.match(reads[1], /^\/api\/seasons\?/);
  assert.match(f.byId('airing-state').textContent, /2026-W49/);
});
