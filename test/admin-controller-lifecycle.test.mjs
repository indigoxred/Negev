import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminController } from '../src/web/public/admin-controller.mjs';
import { createApiClient } from '../src/web/public/api-client.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { createSessionController } from '../src/web/public/session-controller.mjs';
import { createAuthController } from '../src/web/public/auth-controller.mjs';

function node(tag, text = '', className='') {
  return { tag, className, textContent: text, dataset: {}, children: [], hidden: false,
    listeners: {}, classList: { add() {} }, setAttribute() {}, focus() {}, select() {}, reset() {},
    addEventListener(event, listener) { this.listeners[event] = listener; },
    querySelector(selector){return this.querySelectorAll(selector)[0]??null},
    querySelectorAll(selector) { return this.children.flatMap(child =>
      [...((selector === child.tag || selector.startsWith('.')&&child.className.split(' ').includes(selector.slice(1))) ? [child] : []), ...child.querySelectorAll(selector)]); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; } };
}
const text = item => [item.textContent, ...item.children.map(text)].join(' ');
const button = (item, label) => item.tag === 'button' && item.textContent === label ? item :
  item.children.map(child => button(child, label)).find(Boolean);
function fixture({ pendingLink, renderRoute } = {}) {
  const nodes = new Map(), pending = [], messages = [], epoch = createResponseEpoch();
  const state = { user: { id: 1, username: 'First', role: 'admin', adultAllowed: true },
    csrf: 'first-csrf', searchItems: new Map(), detailHydrationQueued: new Set(), searchToken: 0 };
  const byId = id => {
    if (!nodes.has(id)) {
      const item = node('div');
      item.classList.toggle = () => {};
      item.elements = { code: {}, username: { focus() {} }, password: { focus() {} } };
      nodes.set(id, item);
    }
    return nodes.get(id);
  };
  const document={title:'Negev · Private title'};
  let session,capabilityRefreshes=0;
  const { api } = createApiClient({ state, sessionResponses: epoch,
    clearWorkspace: options => session.clearWorkspace(options),
    fetch: (url, options) => new Promise(resolve => pending.push({ url, options,
      finish: (data, status = 200) => resolve(Response.json(data, { status })) })) });
  const controller = createAdminController({ api, byId, state, sessionResponses: epoch,
    reviewResponses: createResponseEpoch(), element: node, message: value => messages.push(value),
    location: { origin: 'https://negev.test' }, window: { confirm: () => true },
    titleLabel: item => node('span', item.title) });
  const noop = () => {};
  const location = { hash: pendingLink ? `#${pendingLink}=${'a'.repeat(64)}` : '', pathname: '/', search: '' };
  const history = { replaceState: (_state, _title, target) => {
    location.hash = new URL(target, 'https://negev.test').hash;
  } };
  const auth = createAuthController({ api, byId, state, sessionResponses: epoch,
    clearWorkspace: options => session.clearWorkspace(options),
    message: value => messages.push(value), history, location });
  const sessionArgs = { document,api, state, byId, element: node, sessionResponses: epoch,
    admin: controller, auth, applyPendingLinkCode: auth.applyPendingLinkCode,
    message: value => messages.push(value), tracking: { resetTracking: noop }, browse: { setAiringFilters: noop },
    detail: { invalidate: noop,refreshCapabilities:()=>capabilityRefreshes++ }, displayCache: new Map(),
    genreSelections: { airing: new Set(), season: new Set() },
    ensureTrackingPreferences: async () => {}, readAdultPreference: () => true,
    readChinesePreference: () => true, readEnglishTitlePreference: () => false,
    currentAcquisitionNotice: () => '' };
  for (const name of ['airingResponses', 'airingSeasonResponses', 'libraryResponses', 'reviewResponses', 'seasonalResponses']) sessionArgs[name] = createResponseEpoch();
  for (const name of ['resetRoutePosition', 'stopLibraryPageObserver', 'stopBrowsePageObserver',
    'invalidateRequestResponses', 'dismissRequestDialogs', 'applyAdultVisibility', 'applyTitlePreference',
    'renderRoute', 'renderTrackedTitles', 'updateRequestScopeButtons']) sessionArgs[name] = noop;
  if (renderRoute) sessionArgs.renderRoute = () => renderRoute(messages);
  session = createSessionController(sessionArgs);
  const switchSession = () => {
    session.clearWorkspace();
    session.showSession({ user: { id: 2, username: 'Second', role: 'admin', adultAllowed: true }, csrfToken: 'second-csrf' });
    messages.length = 0;
  };
  return { auth, api, controller, byId, state, pending, messages, switchSession,
    epoch, session, document, location, get capabilityRefreshes(){return capabilityRefreshes} };
}
const users = name => ({ items: [{ id: 3, username: name, role: 'member', disabled: false, adultAllowed: true }] });
const invites = name => ({ items: [{ id: 7, status: 'used', usedBy: name, usedMs: 1, createdMs: 1 }] });

for (const link of ['invite', 'reset']) {
  test(`startup route rendering leaves the active-session ${link} notice visible until sign-out`, async () => {
    const f = fixture({ pendingLink: link, renderRoute: messages => messages.push('') });
    f.session.showSession({ user: f.state.user });
    assert.equal(f.location.hash, '');
    assert.match(f.messages.at(-1), /while signed in.*Sign out first/);
    const form = f.byId(link === 'invite' ? 'register-form' : 'reset-form');
    assert.ok(!form.elements.code.value);
    const outgoing = f.auth.signOut(false);
    f.pending[0].finish({}); await outgoing;
    assert.equal(form.elements.code.value, 'a'.repeat(64));
    assert.equal(f.auth.pendingLink, null);
    assert.match(f.messages.at(-1), /Invitation found|Choose a new password/);
  });

  test(`an in-page ${link} fragment keeps the route and opens only after sign-out`, async () => {
    const f = fixture({ renderRoute: messages => messages.push('') });
    f.session.showSession({ user: f.state.user });
    f.location.hash = `#${link}=${'b'.repeat(64)}`;
    assert.equal(f.auth.handleLink('#/requests'), true);
    assert.equal(f.location.hash, '#/requests');
    assert.match(f.messages.at(-1), /while signed in.*Sign out first/);
    assert.equal(f.auth.handleLink('#/requests'), false);
    const form = f.byId(link === 'invite' ? 'register-form' : 'reset-form');
    assert.ok(!form.elements.code.value);
    const outgoing = f.auth.signOut(false);
    f.pending[0].finish({}, 401); await outgoing;
    assert.equal(form.elements.code.value, 'b'.repeat(64));
    assert.equal(f.auth.pendingLink, null);
    f.session.showSession({ user: { ...f.state.user, id: 2, username: 'Member' } });
    assert.equal(form.elements.code.value, '');
  });
}

for (const [link, path] of [['invite', '/api/logout'], ['reset', '/api/requests'], ['reset', '/api/session']]) {
  test(`expired ${path} session opens the pending ${link} once`, async () => {
    const f = fixture({ pendingLink: link });
    const pending = path === '/api/logout' ? f.auth.signOut(false)
      : path === '/api/session' ? f.session.refreshSession()
      : f.api(path).catch(error => assert.equal(error.status, 401));
    assert.equal(f.auth.pendingLink.kind, link);
    f.pending[0].finish({}, 401);
    await pending;
    assert.equal(f.state.user, null);
    assert.equal(f.auth.pendingLink, null);
    const form = f.byId(link === 'invite' ? 'register-form' : 'reset-form');
    assert.equal(form.elements.code.value, 'a'.repeat(64));
    assert.equal(form.hidden, false);
    assert.match(f.messages.at(-1), /Invitation found|Choose a new password/);
  });
}

test('Admin Show more retains loaded rows and retries the same cursor after failure', async () => {
  const f = fixture();
  let pending = f.controller.loadOperationalReview();
  const row = (id, title) => ({ attemptId: id, requestId: id, anidbId: id, title,
    stage: 'import_hold', reason: 'shoko_unavailable' });
  f.pending[0].finish({ items: [row(30, 'First page')], nextAfterAttemptId: 30 });
  await pending;
  pending = f.controller.loadOperationalReview(true);
  f.pending[1].finish({}, 503); await pending;
  assert.match(text(f.byId('review-list')), /First page/);
  assert.match(f.byId('review-page-error').textContent, /try again/);
  assert.equal(f.byId('more-review').hidden, false);
  pending = f.controller.loadOperationalReview(true);
  assert.equal(f.pending[1].url, '/api/admin/review?afterAttemptId=30');
  assert.equal(f.pending[2].url, f.pending[1].url);
  f.pending[2].finish({ items: [row(20, 'Second page')], nextAfterAttemptId: null });
  await pending;
  assert.match(text(f.byId('review-list')), /First page.*Second page/);
  assert.equal(f.byId('review-page-error').hidden, true);
  assert.equal(f.byId('more-review').hidden, true);
});

for (const [method, id, page] of [['loadUsers', 'admin-users', users], ['loadInvites', 'admin-invites', invites]]) {
  test(`${method} ignores an earlier session response through the real API client`, async () => {
    const f = fixture(), old = f.controller[method]();
    f.switchSession();
    f.byId(id).replaceChildren(node('p', 'Current session'));
    f.pending[0].finish(page('Earlier session'));
    await old;
    assert.match(text(f.byId(id)), /Current session/);
    assert.doesNotMatch(text(f.byId(id)), /Earlier session/);
    assert.equal(f.state.usersLoaded, false);
  });
  for (const failed of [false, true]) test(`${method} ignores an older ${failed ? 'failed' : 'successful'} refresh`, async () => {
    const f = fixture(), old = f.controller[method](), latest = f.controller[method]();
    f.pending[1].finish(page('Latest snapshot')); await latest;
    f.pending[0].finish(failed ? { error: 'Old failure' } : page('Old snapshot'), failed ? 503 : 200);
    await old;
    assert.match(text(f.byId(id)), /Latest snapshot/);
    assert.doesNotMatch(text(f.byId(id)), /Old snapshot|unavailable/);
  });
}

test('a delayed invitation link does not reappear after sign-out and another admin signs in', async () => {
  const f = fixture(), old = f.controller.createInviteLink();
  f.switchSession();
  f.pending[0].finish({ code: 'a'.repeat(64) }); await old;
  assert.equal(f.byId('invite-code').hidden, true);
  assert.equal(f.pending.length, 1);
  assert.deepEqual(f.messages, []);
});

for (const failed of [false, true]) test(`a delayed password-reset ${failed ? 'failure' : 'link'} cannot affect another session`, async () => {
  const f = fixture(), load = f.controller.loadUsers();
  f.pending[0].finish(users('Member')); await load;
  const old = button(f.byId('admin-users'), 'Reset password').listeners.click();
  f.switchSession();
  f.pending[1].finish(failed ? { error: 'Earlier reset failed' } : { username: 'Member', code: 'b'.repeat(64) }, failed ? 503 : 200);
  await old;
  assert.equal(f.byId('invite-code').hidden, true);
  assert.deepEqual(f.messages, []);
  assert.equal(f.pending.length, 2);
});

for (const [kind, label, reply] of [
  ['users', '18+ allowed', { adultAllowed: false }],
  ['users', 'Disable account', { disabled: true }],
  ['users', 'Delete account', { username: 'Member', deletedRequests: 1 }],
  ['invites', 'Revoke', { state: 'revoked' }],
  ['review', 'Retry now', { state: 'scheduled' }],
  ['removal', 'Check removal', { state: 'removal_confirmed' }],
]) for (const failed of [false, true]) test(`old ${label} ${failed ? 'failure' : 'success'} cannot publish into another session`, async () => {
  const f = fixture();
  const method = kind === 'users' ? 'loadUsers' : kind === 'invites' ? 'loadInvites' : 'loadOperationalReview';
  const id = kind === 'users' ? 'admin-users' : kind === 'invites' ? 'admin-invites' : 'review-list';
  const page = kind === 'users' ? users('Member') : kind === 'invites'
    ? { items: [{ id: 7, status: 'active', expiresMs: 1, createdMs: 1 }] }
    : { items: [{ attemptId: 8, requestId: 9, anidbId: 10, title: 'Title', stage: kind === 'removal' ? 'removal_hold' : 'start_hold', reason: 'retry' }], nextAfterAttemptId: null };
  if (label === 'Delete account') page.items[0].disabled = true;
  const load = f.controller[method](); f.pending[0].finish(page); await load;
  const previousConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  let old;
  try { old = button(f.byId(id), label).listeners.click(); }
  finally { globalThis.confirm = previousConfirm; }
  f.switchSession();
  f.pending[1].finish(failed ? { error: 'Earlier mutation failed' } : reply, failed ? 503 : 200);
  await old;
  assert.deepEqual(f.messages, []);
  assert.equal(f.pending.length, 2, 'an old mutation must not start reads in the new session');
});

test('current admin reset and invitation links remain usable', async () => {
  const f = fixture(), load = f.controller.loadUsers();
  f.pending[0].finish(users('Member')); await load;
  const reset = button(f.byId('admin-users'), 'Reset password').listeners.click();
  f.pending[1].finish({ username: 'Member', code: 'b'.repeat(64) }); await reset;
  assert.equal(f.byId('invite-code').hidden, false);
  assert.equal(f.byId('invite-code').children[1].children[0].value,
    'https://negev.test/#reset=' + 'b'.repeat(64));
  const invite = f.controller.createInviteLink();
  f.pending[2].finish({ code: 'a'.repeat(64) }); await invite;
  assert.equal(f.byId('invite-code').children[1].children[0].value,
    'https://negev.test/#invite=' + 'a'.repeat(64));
});

test('current admin account mutations update their controls', async () => {
  const f = fixture(), load = f.controller.loadUsers();
  f.pending[0].finish(users('Member')); await load;
  const adult = button(f.byId('admin-users'), '18+ allowed');
  const changeAdult = adult.listeners.click();
  f.pending[1].finish({ adultAllowed: false }); await changeAdult;
  assert.equal(adult.textContent, '18+ blocked');
  assert.equal(adult.disabled, false);
  const access = button(f.byId('admin-users'), 'Disable account');
  const previousConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  let changeAccess;
  try { changeAccess = access.listeners.click(); }
  finally { globalThis.confirm = previousConfirm; }
  f.pending[2].finish({ disabled: true }); await changeAccess;
  assert.equal(access.textContent, 'Enable account');
  assert.equal(adult.disabled, true);
  assert.equal(button(f.byId('admin-users'), 'Delete account').hidden, false);
});

test('background capabilities refresh updates the existing detail controls in place',async()=>{
 const f=fixture(),pending=f.session.refreshSession({background:true});
 f.pending[0].finish({user:{...f.state.user},csrfToken:'new',capabilities:{releaseSearch:true}});await pending;
 assert.equal(f.state.releaseSearch,true);assert.equal(f.capabilityRefreshes,1);
});

test('clearing a session also clears the title from the browser tab',()=>{
 const f=fixture();f.session.clearWorkspace();assert.equal(f.document.title,'Negev');
});

test('admin review request reference has its own readable line without a leading separator',async()=>{
 const f=fixture(),read=f.controller.loadOperationalReview();f.pending[0].finish({items:[{attemptId:8,requestId:9,anidbId:10,title:'Long title',stage:'start_hold',reason:'retry'}],nextAfterAttemptId:null});await read;
 const ref=f.byId('review-list').querySelector('.request-number');assert.ok(ref);assert.equal(ref.textContent,'Request #9');
});

test('invitation dates use the same readable local date, time and zone as requests',async()=>{
 const f=fixture(),read=f.controller.loadInvites();const createdMs=Date.UTC(2026,10,29,1,2),expiresMs=createdMs+86400000;
 f.pending[0].finish({items:[{id:7,status:'active',createdMs,expiresMs,createdBy:'Owner'}]});await read;
 const format=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'short'});
 const copy=text(f.byId('admin-invites'));assert.ok(copy.includes(format.format(new Date(createdMs))));assert.ok(copy.includes(format.format(new Date(expiresMs))));assert.doesNotMatch(copy,/Invalid Date/);
});
test('account rows keep matching action columns without self-disable or self-delete controls',async()=>{
 const f=fixture(),read=f.controller.loadUsers();f.pending[0].finish({items:[{id:1,username:'Owner',role:'admin',adultAllowed:true,disabled:false},{id:3,username:'Member',role:'member',adultAllowed:true,disabled:false}]});await read;
 const rows=f.byId('admin-users').children;for(const row of rows){assert.equal(row.className,'user-setting account-row');assert.equal(row.children.length,4);assert.equal(row.children[2].textContent,'Reset password');assert.equal(row.children[3].className,'account-access-actions');}
 assert.equal(rows[0].children[3].children.length,0);assert.equal(button(rows[0],'Disable account'),undefined);assert.equal(button(rows[0],'Delete account'),undefined);
 assert.ok(button(rows[1],'Disable account'));assert.equal(button(rows[1],'Delete account').hidden,true);
});

test('incomplete invitation receipt never displays a share link',async()=>{
 const f=fixture(),invite=f.controller.createInviteLink();
 f.pending[0].finish({});await invite;
 assert.equal(f.byId('invite-code').children.length,0);
});
