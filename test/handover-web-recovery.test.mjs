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

test('a filtered Library outage reports partial results and only reuses fresh same-session safe evidence', async t => {
  const origin = 'http://localhost:3000';
  let now = 2000, safeProof = true, outage = false, safeRestricted = false;
  const user = { id: 1, username: 'Member', role: 'member', sessionVersion: 1, adultAllowed: true };
  const app = await buildUserApp({
    accounts: {
      authenticate: async () => user, getSessionUser: ({ userId }) => userId === user.id ? user : null,
      registerInvite: async () => null, createInvite: () => null, revokeSessions: () => false,
    },
    sessionKey: randomBytes(32), publicOrigin: origin, secureCookies: false, now: () => now,
    submitRequest: async () => null, readRequest: () => null,
    readTitleClassification: async ({ anidbId }) => {
      if (anidbId === 1 && safeRestricted) return { restricted: true };
      if (outage) throw new Error('classifier offline');
      return { restricted: anidbId === 1 ? false : anidbId === 2 ? true : null };
    },
    listLibraryTitles: async () => ({
      state: 'current_proofs',
      items: ['Safe title', 'Restricted title', 'Never classified'].flatMap((title, index) =>
        index || safeProof ? [{ anidbId: index + 1, title, verifiedEpisodeCount: 1, lastVerifiedMs: 1 }] : []),
      nextAfterAnidbId: 3,
    }),
  });
  t.after(() => app.close());
  const startSession = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
      payload: { username: user.username, password: 'fixture-only-password' } });
    assert.equal(res.statusCode, 200);
    return res.headers['set-cookie'].split(';')[0];
  };
  const cookie = await startSession();
  const read = async (usingCookie = cookie) => {
    const res = await app.inject({ url: '/api/library?hideAdult=true', headers: { cookie: usingCookie } });
    assert.equal(res.statusCode, 200, res.body);
    assert.doesNotMatch(res.body, /Restricted title|Never classified/);
    const body = res.json();
    return { ids: body.items.map(item => item.anidbId), status: body.classificationStatus };
  };
  assert.deepEqual(await read(), { ids: [1], status: 'partial' });
  outage = true;
  assert.deepEqual(await read(), { ids: [1], status: 'partial' });
  assert.deepEqual(await read(await startSession()), { ids: [], status: 'partial' });
  user.adultAllowed = false;
  assert.deepEqual(await read(), { ids: [], status: 'partial' });
  user.adultAllowed = true;
  safeProof = false;
  assert.deepEqual(await read(), { ids: [], status: 'partial' });
  safeProof = true;
  now += 5 * 60_000;
  assert.deepEqual(await read(), { ids: [], status: 'partial' });
  outage = false;
  assert.deepEqual(await read(), { ids: [1], status: 'partial' });
  safeRestricted = true;
  assert.deepEqual(await read(), { ids: [], status: 'partial' });
  safeRestricted = false;
  outage = true;
  assert.deepEqual(await read(), { ids: [], status: 'partial' });
});

test('a partial Library page shows a manual retry instead of an empty result or auto-continuation', async () => {
  const item = { anidbId: 5, title: 'Previously verified safe title', adult: false,
    verifiedEpisodeCount: 8 };
  const calls = [];
  let outage = false, cold = false;
  const f = createBrowseFixture({
    api: async url => {
      calls.push(url);
      return { items: cold ? [] : [item], nextAfterAnidbId: outage ? 10 : null,
        ...(outage ? { classificationStatus: 'partial' } : {}) };
    },
    markAdult: node => node, trackedCard: node => node,
    restoreRoutePosition() {}, titleLabel: entry => element('span', entry.title),
    posterImage: () => f.deps.element('img'),
  });
  f.deps.state.showAdult = false;
  const list = f.byId('library-list');
  const notice = f.byId('library-state');
  await f.controller.loadLibrary();
  assert.equal(list.querySelector('.badge').textContent, '8 items verified in Plex');
  outage = true;
  await f.controller.loadLibrary();
  assert.equal(list.querySelectorAll('.poster-card').length, 1);
  assert.equal(list.querySelector('.library-page-marker'), null);
  assert.equal(list.querySelector('.empty-state'), null);
  assert.match(notice.children[0].textContent, /could not be checked against your 18\+ settings/);
  assert.equal(calls.length, 2);
  outage = false;
  await notice.children.find(node => node.tag === 'button').listeners.get('click')();
  assert.equal(list.querySelectorAll('.poster-card').length, 1);
  assert.equal(notice.children.length, 0);
  assert.equal(calls.length, 3);
  f.deps.sessionResponses.invalidate();
  outage = true;
  cold = true;
  await f.controller.loadLibrary();
  assert.equal(list.querySelectorAll('.poster-card').length, 0);
  assert.equal(list.querySelector('.empty-state'), null);
  assert.equal(list.querySelector('.library-page-marker'), null);
  assert.match(notice.children[0].textContent, /could not be checked against your 18\+ settings/);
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

for (const shift of ['one position', 'beyond the refresh limit', 'removed']) {
  test(`Back revalidates search when the title has shifted ${shift}`, async () => {
    const nodes = new Map();
    const byId = id => {
      if (!nodes.has(id)) {
        const node = element('div');
        node.prepend = (...children) => {
          node.children = [...children, ...node.children];
          for (const child of children) child.parentNode = node;
        };
        nodes.set(id, node);
      }
      return nodes.get(id);
    };
    const location = { hash: '#/discover?q=example' };
    byId('query').value = 'example';
    const reads = [];
    let returning = false, restored;
    const results = byId('results');
    const controller = createSearchController({ location, byId, element,
      state: { user: { id: 1 }, searchToken: 0, searchItems: new Map(), showAdult: true },
      sessionResponses: createResponseEpoch(), message() {},
      restoreRoutePosition: () => { restored = results.querySelector('[data-anidb-id="40"]'); },
      searchResultCard: item => {
        const card = element('a', item.title);
        card.dataset.anidbId = String(item.anidbId);
        return card;
      },
      api: async url => {
        const page = Number(new URL(url, 'http://localhost').searchParams.get('page') ?? 1);
        reads.push(page);
        let ids = Array.from({ length: 140 }, (_, index) => index + 1);
        if (returning) {
          if (shift === 'removed') ids = ids.slice(0, 59).filter(id => id !== 40);
          else if (shift === 'one position') ids = [141, ...ids];
          else ids = [...Array.from({ length: 42 }, (_, i) => 141 + i), ...ids];
        }
        return { state: 'results', page, total: ids.length, catalogueSource: 'anidb_dump',
          items: ids.slice((page - 1) * 20, page * 20).map(anidbId => ({ anidbId, title: 'Title ' + anidbId })) };
      },
    });
    await controller.handleSearchSubmit({ preventDefault() {} });
    await results.querySelector('button').click();
    const saved = results.querySelector('[data-anidb-id="40"]');
    returning = true;
    await controller.refreshReturnedSearch('example', 'discover', 40);
    assert.equal(restored?.dataset.anidbId, shift === 'removed' ? undefined : '40');
    if (shift === 'beyond the refresh limit') assert.equal(restored, saved);
    assert.deepEqual(reads, shift === 'beyond the refresh limit'
      ? [1, 2, 1, 2, 3, 4] : [1, 2, 1, 2, 3]);
  });
}

test('Library Back follows a shifted title past the old page count', async t => {
  const previous = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { globalThis.IntersectionObserver = previous; });
  const reads = [];
  let returning = false, restored;
  const f = createBrowseFixture({ location: { hash: '#/library' },
    api: async url => {
      const after = Number(new URL(url, 'http://localhost').searchParams.get('afterAnidbId') ?? 0);
      reads.push(after);
      const [anidbId, more] = (returning ? [1, 2, 4, 6] : [2, 4, 6]).filter(id => id > after);
      return { items: [{ anidbId, title: 'Title ' + anidbId, verifiedEpisodeCount: 1 }],
        nextAfterAnidbId: more ? anidbId : null };
    },
    markAdult: node => node, posterImage: () => f.deps.element('img'),
    titleLabel: item => f.deps.element('span', item.title), trackedCard: node => node,
    restoreRoutePosition() {
      restored = f.byId('library-list').querySelectorAll('.poster-card').find(card => card.href === '#/title/4');
    },
  });
  const list = f.byId('library-list');
  await f.controller.loadLibrary();
  await f.controller.loadLibrary(true, { marker: list.querySelector('.library-page-marker') });
  returning = true;
  await f.controller.loadLibrary(false, null, { fromTitle: true, originId: 4 });
  assert.equal(restored?.href, '#/title/4');
  assert.deepEqual(reads, [0, 2, 0, 1, 2]);
});

test('a Library continuation follows the in-flight Back revalidation', async t => {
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
    assert.equal(list.querySelectorAll('.poster-card').length, 2);
  } finally {
    finish(page(1));
    await refresh;
  }
  await tick();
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

for (const delayed of [false, true]) {
  test(`Airing labels the fallback and reapplies the saved weekly scope after preferences recover (delayed=${delayed})`, async () => {
    let finishFallback, reads = 0, prefs = 0;
    const fallback = { state: 'ready', week: '2026-W49', preferencesUnavailable: true, items: [] };
    const pendingFallback = new Promise(resolve => { finishFallback = resolve; });
    const f = createBrowseFixture({ location: { hash: '#/airing' }, restoreRoutePosition() {},
      ensureTrackingPreferences: async () => {
        if (++prefs === 1) throw Error('Temporary preferences failure');
        return { mode: 'custom', trackedAnidbIds: [42] };
      },
      renderTrackedTitles() {},
      api: async url => {
        if (url !== '/api/airing') return { state: 'ready', items: [], availableTags: [], nextAfter: null };
        if (++reads === 1) return delayed ? pendingFallback : fallback;
        return { state: 'ready', week: '2026-W49', items: [] };
      },
    });
    f.byId('airing-form').querySelector = () => f.deps.element();
    const loading = f.controller.loadAiring();
    await tick();
    const notice = f.byId('airing-state');
    if (!delayed) assert.match(notice.children[0]?.textContent ?? notice.textContent, /all airing titles/i);
    const retry = f.byId('airing-season-state').children.find(node => node.tag === 'button');
    retry.listeners.get('click')();
    finishFallback(fallback);
    await loading;
    await tick();
    assert.equal(reads, 2);
    assert.equal(f.byId('airing-view-mode').value, 'custom');
    assert.match(notice.textContent, /2026-W49/);
    assert.doesNotMatch(notice.textContent, /all airing titles/i);
  });
}
