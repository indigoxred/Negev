import assert from 'node:assert/strict';
import test from 'node:test';
import { createDetailController } from '../src/web/public/detail-controller.mjs';
import { createAniDbDisplayReader } from '../src/catalogue/anidb-display-reader.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
class Node {
  constructor(tag, text, cls) { Object.assign(this, { tag, textContent: text, cls, children: [], dataset: {}, listeners: {} }); const classes = new Set((cls ?? '').split(' ')); this.classList = { add: value => classes.add(value), contains: value => classes.has(value), toggle(value, force = !classes.has(value)) { if (!force) { classes.delete(value); return false; } classes.add(value); return true; } }; }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  querySelector(selector) { return this.children.flatMap(child => [child, ...child.descendants()]).find(node => selector.startsWith('.') && node.classList.contains(selector.slice(1))) ?? null; }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  closest() { return null; }
  replaceWith(node) { const parent = this.parentNode; if (parent) { parent.children[parent.children.indexOf(this)] = node; node.parentNode = parent; } }
  remove() { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; }
  insertBefore(node, before) { const index = this.children.indexOf(before); node.parentNode = this; this.children.splice(index < 0 ? this.children.length : index, 0, node); }
  querySelectorAll() { return []; }
  contains(node) { return this.children.includes(node); }
  get isConnected() { return this.root === true ||
    Boolean(this.parentNode?.isConnected && this.parentNode.children.includes(this)); }
  setAttribute() {}
  addEventListener(name, listener) { this.listeners[name] = listener; }
}
function fixture(options = {}) {
  const panel = new Node('section'), reads = new Map(), nodes = [],document={createElement:tag=>new Node(tag),title:'Negev · Title'};
  panel.root = true;
  const state = { user: null, showAdult: true, searchItems: new Map(), detailHydrationQueued: new Set() };
  const controller = createDetailController({ state, byId: () => panel, displayCache: new Map(),
    element: (...args) => { const node = new Node(...args); nodes.push(node); return node; }, posterImage: () => new Node('img'),
    titleLabel: (item,{className}={}) => new Node('h1', state.preferEnglish&&item.englishTitle||item.title,className),
    preferredDisplayTitle:item=>state.preferEnglish&&item.englishTitle||item.title, makeTrackButton: () => new Node('button'),
    updateTrackControls() {}, requestAnimationFrame() {},
    document,
    setTimeout, clearTimeout, applyAdultVisibility() {},
    api: url => { const read = deferred(); reads.set(url, read); return read.promise; },
    ...options });
  return { controller, panel, reads, state, nodes,document };
}
test('invalidating detail work prevents both metadata and episode replies from replacing the page', async () => {
  const x = fixture(), pending = x.controller.showDetail({ anidbId: 1, title: 'Old' });
  const snapshot = [...x.panel.children];
  x.controller.invalidate();
  x.reads.get('/api/catalogue/1/display').resolve({ state: 'display', restricted: false, description: 'Late metadata' });
  x.reads.get('/api/catalogue/1').resolve({ restricted: false });
  await pending;
  assert.deepEqual(x.panel.children, snapshot);
  assert.equal(x.state.searchItems.size, 0);
});
for (const kind of ['series', 'movie']) test(`the detail graph builds ${kind} request and episode controls`, async t => {
  const observer = class { observe() {} unobserve() {} disconnect() {} };
  const originals = { IntersectionObserver: globalThis.IntersectionObserver, ResizeObserver: globalThis.ResizeObserver };
  Object.assign(globalThis, { IntersectionObserver: observer, ResizeObserver: observer });
  t.after(() => Object.assign(globalThis, originals));
  const x = fixture(), pending = x.controller.showDetail({ anidbId: 1, title: 'Title' });
  x.reads.get('/api/catalogue/1/display').resolve(null);
  x.reads.get('/api/catalogue/1').resolve({ state: 'details', anidbId: 1, title: 'Title', kind,
    restricted: false, releaseState: 'released', requestsOpen: true, total: 1, page: 1, pageSize: 50, nextPage: null,
    episodes: [{ id: 11, type: 'Episode', number: 1, title: 'Episode 1', availability: 'missing' }] });
  await pending;
  assert.equal(x.nodes.some(node => node.textContent === 'Try again'), false, 'the graph must not fall into detail error recovery');
  assert.ok(x.nodes.some(node => node.cls === 'availability-check'));
  assert.ok(x.nodes.some(node => kind === 'series'
    ? node.cls === 'primary season-request-trigger' : node.textContent === 'Request this installment'));
});
test('detail metadata renders facts and lets the synopsis expand without waiting for episode details', async () => {
  const x = fixture(), pending = x.controller.showDetail({ anidbId: 1, title: 'Title' });
  x.reads.get('/api/catalogue/1/display').resolve({ state: 'display', restricted: false,
    type: 'TV', startYear: 2026, releaseStatus: 'CURRENTLY_AIRING', description: 'The town`s adventure. '.repeat(30) });
  await new Promise(resolve => setImmediate(resolve));
  const description = x.nodes.find(node => node.cls === 'detail-description');
  assert.match(description.textContent, /town’s adventure/);
  assert.ok(description.classList.contains('is-collapsed'));
  assert.ok(x.nodes.some(node => node.cls === 'detail-facts' && node.textContent.includes('2026')));
  const toggle = x.nodes.find(node => node.cls === 'detail-description-toggle');
  toggle.listeners.click();
  assert.equal(description.classList.contains('is-collapsed'), false);
  assert.equal(toggle.textContent, 'Show less');
  x.controller.invalidate();
  x.reads.get('/api/catalogue/1').resolve({});
  await pending;
});


test('marked Madoka synopsis stays out of rendered text until explicitly revealed', async () => {
  const x = fixture(), pending = x.controller.showDetail({ anidbId: 8778, title: 'Madoka Magica' });
  const reader = createAniDbDisplayReader({ fetchImpl: async () => Response.json({
    anidb_id: 8778, title: 'Madoka Magica', restricted: false, tags: [],
    description: 'Beginnings — https://anidb.net/ch123 [spoiler]First marked scene.[/spoiler] ' +
      'Eternal — https://anidb.net/cr456 [spoiler="Spoilers for Mahou Shoujo Madoka Magica series"]' +
      'Second marked scene.[/spoiler] Rebellion — ' + 'A magical girl begins a new adventure. '.repeat(9),
  }) });
  x.reads.get('/api/catalogue/8778/display').resolve(await reader.read({ anidbId: 8778 }));
  await new Promise(resolve => setImmediate(resolve));
  const description = x.nodes.find(node => node.cls === 'detail-description');
  const full = x.nodes.find(node => node.textContent === 'Read full synopsis');
  const spoilers = x.nodes.find(node => node.textContent === 'Show spoilers');
  assert.match(description.textContent, /Beginnings.*Eternal.*Rebellion/);
  assert.doesNotMatch(description.textContent, /\[\/?spoiler|marked scene/i);
  full.listeners.click();
  assert.doesNotMatch(description.textContent, /marked scene/);
  spoilers.listeners.click();
  assert.match(description.textContent, /First marked scene.*Second marked scene/);

  x.reads.get('/api/catalogue/8778').resolve({ state: 'detail_pending', restricted: false });
  await pending;
  const refreshed = x.nodes.filter(node => node.cls === 'detail-description').at(-1);
  assert.notEqual(refreshed, description, 'the slower episode response re-renders display metadata');
  assert.match(refreshed.textContent, /First marked scene.*Second marked scene/);
  x.nodes.findLast(node => node.textContent === 'Hide spoilers').listeners.click();
  assert.doesNotMatch(refreshed.textContent, /marked scene/);
});

const seriesPage = (episodes, overrides = {}) => ({ state: 'details', anidbId: 1,
  title: 'Title', kind: 'series', restricted: false, requestsOpen: true,
  releaseState: 'released', scheduleAsOf: '2026-12-10', episodeCount: 1,
  episodes, page: 1, total: episodes.length, nextPage: null, ...overrides });
const firstEpisode = availability => ({ id: 101, type: 'Episode', number: 1,
  title: 'First episode', airDate: '2026-12-01', availability });

async function openSeries(t, x, first) {
  const Observer = class { observe() {} unobserve() {} disconnect() {} };
  const originals = { IntersectionObserver: globalThis.IntersectionObserver, ResizeObserver: globalThis.ResizeObserver };
  Object.assign(globalThis, { IntersectionObserver: Observer, ResizeObserver: Observer });
  t.after(() => Object.assign(globalThis, originals));
  const reading = x.controller.showDetail({ anidbId: 1, title: 'Title' });
  x.reads.get('/api/catalogue/1/display').resolve(null);
  x.reads.get('/api/catalogue/1').resolve(first);
  await reading;
  assert.equal(x.nodes.some(node => node.textContent === 'Try again'), false);
}

test('late initial coverage read cannot reverse a fresher explicit withdrawal', async t => {
  let refresh;
  const x = fixture({ setTimeout(fn) { refresh = fn; } });
  x.state.user = { id: 1, role: 'admin' };
  await openSeries(t, x, seriesPage([firstEpisode('available')], { total: 2, nextPage: 2 }));
  const pendingOld = refresh();
  const old = x.reads.get('/api/catalogue/1');
  const verifying = x.nodes.find(node => node.textContent === 'Check in Plex').listeners.click();
  x.reads.get('/api/catalogue/1/episodes/101/availability?kind=series').resolve({ state: 'unknown' });
  await new Promise(resolve => setImmediate(resolve));
  const latest = x.reads.get('/api/catalogue/1');
  assert.notEqual(latest, old);
  latest.resolve(seriesPage([firstEpisode('previously_available')], {
    total: 2, nextPage: 2, regularSeason: { total: 1, verified: 0 },
  }));
  await verifying;
  old.resolve(seriesPage([firstEpisode('available')], {
    total: 2, nextPage: 2, regularSeason: { total: 1, verified: 1 },
  }));
  await pendingOld;
  await new Promise(resolve => setImmediate(resolve));
  assert.match(x.panel.querySelector('.availability-evidence').children[1].textContent, /0 of 1 regular episodes/);
  assert.equal(x.nodes.find(node => node.textContent === 'Request episode').hidden, false);
});

test('warmed title coverage updates the row and request action along with the total', async t => {
  let refresh;
  const x = fixture({ setTimeout(fn) { refresh = fn; } });
  x.state.user = { id: 1, role: 'member' };
  await openSeries(t, x, seriesPage([firstEpisode('unknown')], { total: 2, nextPage: 2 }));
  const request = x.nodes.find(node => node.textContent === 'Request episode');
  assert.equal(request.hidden, false);
  refresh();
  x.reads.get('/api/catalogue/1').resolve(seriesPage([firstEpisode('available')], {
    total: 2, nextPage: 2, regularSeason: { total: 1, verified: 1 },
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(x.panel.querySelector('.availability-evidence').children[1].textContent, /1 of 1 regular episodes/);
  assert.match(x.panel.querySelector('.episode-entry-description').children[1].textContent, /Playable in Plex/);
  assert.equal(request.hidden, true);
});

test('Show more reveals a proven aired regular episode after 100 trailers', async t => {
  let request;
  const x = fixture({ requestKeys: { pending: () => 'key', saved() {} },
    currentAcquisitionNotice() {}, message() {}, loadRequests() {},
    api: (url, options) => {
      if (url === '/api/requests') request = JSON.parse(options.body);
      const read = deferred();
      x.reads.set(url, read);
      return read.promise;
    },
  });
  x.state.user = { id: 1, role: 'member' };
  const trailers = Array.from({ length: 100 }, (_, index) => ({
    id: index + 201, type: 'Trailer', number: index + 1, title: 'Preview ' + (index + 1),
  }));
  await openSeries(t, x, seriesPage(trailers, { releaseState: 'upcoming', total: 101, nextPage: 2 }));
  assert.equal(x.panel.querySelector('.episode-regular').hidden, true);
  x.nodes.find(node => node.textContent === 'Show more episodes').listeners.click();
  x.reads.get('/api/catalogue/1?page=2').resolve(seriesPage([firstEpisode('missing')], {
    releaseState: 'airing', page: 2, total: 101,
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.panel.querySelector('.episode-regular').hidden, false);
  const action = x.nodes.find(node => node.textContent === 'Request episode');
  assert.equal(action.hidden, false);
  const saving = action.listeners.click();
  assert.deepEqual(request, { anidbId: 1, scope: 'episodes', episodeIds: [101], requestKey: 'key' });
  x.reads.get('/api/requests').resolve({ state: 'held', requestId: 919 });
  await saving;
  assert.equal(x.nodes.some(node => node.textContent === 'View request #919'), true);
});

test('a title detail that establishes identity retries the display request that got a 404', async () => {
  const x = fixture(), pending = x.controller.showDetail({ anidbId: 1, title: 'Title' });
  const display = x.reads.get('/api/catalogue/1/display');
  display.reject(Object.assign(new Error('Title not found'), { status: 404 }));
  x.reads.get('/api/catalogue/1').resolve({ state: 'details', anidbId: 1, title: 'Title', kind: 'movie',
    restricted: false, requestsOpen: true, total: 0, page: 1, nextPage: null, episodes: [] });
  await pending;
  const retried = x.reads.get('/api/catalogue/1/display');
  assert.notEqual(retried, display);
  retried.resolve({ state: 'display', restricted: false, type: 'Movie', startYear: 2026 });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(x.nodes.some(node => node.cls === 'detail-facts' && node.textContent.includes('2026')));
});

for (const requestsOpen of [true, false]) test(`film preparation respects request access with empty metadata: ${requestsOpen}`, async () => {
  const x = fixture();
  x.state.user = { id: 1, role: 'member', adultAllowed: true };
  const pending = x.controller.showDetail({ anidbId: 1, title: 'Title' });
  x.reads.get('/api/catalogue/1/display').resolve(null);
  x.reads.get('/api/catalogue/1').resolve({ state: 'details', anidbId: 1, title: 'Title', kind: 'movie',
    restricted: false, requestsOpen, total: 0, page: 1, nextPage: null, episodes: [] });
  await pending;
  assert.equal(x.panel.descendants().some(node => node.cls === 'request-action'), requestsOpen);
});
test('a previous title failure cannot replace the newer title or add its retry button', async () => {
  const x = fixture(), old = x.controller.showDetail({ anidbId: 1, title: 'Old' });
  const current = x.controller.showDetail({ anidbId: 2, title: 'Current' });
  const snapshot = [...x.panel.children];
  x.reads.get('/api/catalogue/1/display').resolve(null);
  x.reads.get('/api/catalogue/1').reject(new Error('late failure'));
  await old;
  assert.deepEqual(x.panel.children, snapshot);
  x.controller.invalidate();
  x.reads.get('/api/catalogue/2/display').resolve(null);
  x.reads.get('/api/catalogue/2').resolve({});
  await current;
  assert.deepEqual(x.panel.children, snapshot);
});

test('a current title read names the browser tab and a late old read cannot replace it',async()=>{
 const x=fixture(),old=x.controller.showDetail({anidbId:1,title:'Anime 1'}),current=x.controller.showDetail({anidbId:2,title:'Anime 2'});
 x.reads.get('/api/catalogue/2/display').resolve(null);x.reads.get('/api/catalogue/2').resolve({state:'detail_pending',anidbId:2,title:'Current anime',restricted:false});await current;
 assert.equal(x.document.title,'Negev · Current anime');x.reads.get('/api/catalogue/1/display').resolve(null);x.reads.get('/api/catalogue/1').resolve({state:'detail_pending',anidbId:1,title:'Old anime',restricted:false});await old;
 assert.equal(x.document.title,'Negev · Current anime');x.controller.invalidate();
});


test('detail tab resets before unverified reads and follows late allowed English metadata',async()=>{
 const x=fixture();x.state.user={id:1,adultAllowed:true};x.state.preferEnglish=true;x.document.title='Negev · Previous private title';
 const pending=x.controller.showDetail({anidbId:1,title:'Anime 1'});assert.equal(x.document.title,'Negev · Title');
 x.reads.get('/api/catalogue/1').resolve({state:'detail_pending',anidbId:1,title:'Private original',restricted:true,requestsOpen:false});await pending;
 x.reads.get('/api/catalogue/1/display').resolve({state:'display',restricted:true,englishTitle:'Private English'});await new Promise(r=>setImmediate(r));
 assert.equal(x.document.title,'Negev · Private English');
 x.state.showAdult=false;const hidden=x.controller.showDetail({anidbId:1,title:'Private original'});assert.equal(x.document.title,'Negev · Title');
 x.reads.get('/api/catalogue/1').resolve({state:'detail_pending',anidbId:1,title:'Private original',restricted:true});await hidden;assert.equal(x.document.title,'Negev · Title');x.controller.invalidate();
});

test('title preference cannot copy an unvalidated loading title into the tab',async()=>{
 const {createViewHelpers}=await import('../src/web/public/view-helpers.mjs');const document={title:'Negev · Title',querySelectorAll:()=>[],querySelector:()=>({textContent:'Unvalidated sensitive title'})};
 createViewHelpers({document,state:{routePage:'title',showAdult:false,preferEnglish:true},byId:()=>({setAttribute(){}})}).applyTitlePreference();assert.equal(document.title,'Negev · Title');
});
for(const older of [0,1])test('whole-title progress names its own evidence and expiry: '+older,async()=>{
 const x=fixture();x.state.titleChecks=true;x.state.user={id:1,role:'admin'};
 const reading=x.controller.showDetail({anidbId:1,title:'Title'});x.reads.get('/api/catalogue/1/display').resolve(null);x.reads.get('/api/catalogue/1').resolve({state:'detail_pending',anidbId:1,title:'Title',restricted:false});await reading;
 x.reads.get('/api/catalogue/1/title-check').resolve({state:'done',totalCount:7,checkedCount:7,recentAvailableCount:older?0:1,lastVerifiedAvailableCount:1});await new Promise(r=>setImmediate(r));
 const summary=x.nodes.find(n=>n.cls==='title-check-summary'),text=summary.children[1].textContent;assert.match(text,/Last whole-title check/);assert.match(text,/verified by this check/);assert.equal(text.includes('expired'),older===1);if(older)assert.match(text,/Other episode checks may be newer/);x.controller.invalidate();
});

test('a historical title check uses the same scope notice on the title page as in Admin', async () => {
  const x = fixture(); x.state.titleChecks = true; x.state.user = { id: 1, role: 'admin' };
  const reading = x.controller.showDetail({ anidbId: 1, title: 'Title' });
  x.reads.get('/api/catalogue/1/display').resolve(null);
  x.reads.get('/api/catalogue/1').resolve({ state: 'detail_pending', anidbId: 1, title: 'Title', restricted: false });
  await reading;
  x.reads.get('/api/catalogue/1/title-check').resolve({ state: 'done', totalCount: 7,
    checkedCount: 7, recentAvailableCount: 1, unscopedEntries: 7 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.nodes.find(node => node.cls === 'title-check-summary').children[1].textContent,
    'Earlier check · rerun to count episodes and Specials');
  x.controller.invalidate();
});

for (const transition of ['another title', 'another session', 'same title refresh']) {
  test(`a cold request acknowledgement respects ${transition}`, async () => {
    const sessionResponses = createResponseEpoch();
    const location = { hash: '#/title/1' };
    const effects = [];
    const cleared = [];
    const x = fixture({ sessionResponses, location,
      requestKeys: { pending: () => 'original-key', saved: (scope, key) => cleared.push({ scope, key }) },
      refreshTrackingAfterRequest: () => effects.push('refresh tracking'),
      loadRequests: () => effects.push('load requests'),
      message: () => effects.push('notify'),
    });
    x.state.user = { id: 1 };
    x.state.routePage = 'title';
    const startOpen = anidbId => {
      location.hash = `#/title/${anidbId}`;
      const item = { anidbId, title: `Title ${anidbId}` };
      const reading = x.controller.showDetail(item);
      return async () => {
        x.reads.get(`/api/catalogue/${anidbId}/display`).resolve(null);
        x.reads.get(`/api/catalogue/${anidbId}`).resolve({ ...item, state: 'detail_pending', restricted: false });
        await reading;
      };
    };
    await startOpen(1)();
    const action = x.nodes.find(node => node.cls === 'request-action');
    const button = action.querySelector('.primary');
    await button.listeners.click();
    const saving = button.listeners.click();
    let finishRefresh;
    if (transition === 'another title') await startOpen(2)();
    else if (transition === 'another session') {
      sessionResponses.invalidate();
      x.state.user = { id: 2 };
    } else {
      const query = x.panel.querySelector.bind(x.panel);
      x.panel.querySelector = selector => selector === '.request-action[data-pending="true"]'
        ? action : query(selector);
      finishRefresh = startOpen(1);
      assert.equal(action.isConnected, false);
    }
    x.reads.get('/api/requests').resolve({ state: 'held', requestId: 16 });
    await saving;
    if (finishRefresh) {
      await finishRefresh();
      assert.equal(action.isConnected, true);
      assert.equal(action.dataset.saving, 'false');
      assert.equal(action.dataset.saved, 'true');
    }
    assert.deepEqual(cleared, [{ scope: { userId: 1, anidbId: 1 }, key: 'original-key' }]);
    assert.deepEqual(effects, transition === 'same title refresh'
      ? ['refresh tracking', 'notify', 'load requests'] : []);
    x.controller.invalidate();
  });
}

test('temporary progress failure resumes a read without starting a new scan',async()=>{
 let retry;const x=fixture({setTimeout:(fn,ms)=>{if(ms>=15000)retry=fn;return 1},clearTimeout(){}});
 x.state.titleChecks=true;x.state.user={id:1,role:'admin'};
 const reading=x.controller.showDetail({anidbId:1,title:'Title'});x.reads.get('/api/catalogue/1/display').resolve(null);x.reads.get('/api/catalogue/1').resolve({state:'detail_pending',anidbId:1,title:'Title',restricted:false});await reading;
 const key='/api/catalogue/1/title-check';x.reads.get(key).reject(new Error('temporary'));await new Promise(r=>setImmediate(r));
 assert.equal(typeof retry,'function');retry();x.reads.get(key).resolve({state:'not_started'});await new Promise(r=>setImmediate(r));
 assert.match(x.nodes.find(n=>n.cls==='title-check-summary').children[1].textContent,/whole-title scan/);x.controller.invalidate();
});
test('a late English display updates tracking and an incomplete roster still shows verified counts',async t=>{
 const observer=class {observe(){} unobserve(){} disconnect(){}};
 const originals={IntersectionObserver:globalThis.IntersectionObserver,ResizeObserver:globalThis.ResizeObserver};
 Object.assign(globalThis,{IntersectionObserver:observer,ResizeObserver:observer});
 t.after(()=>Object.assign(globalThis,originals));
 const track=new Node('button');
 const x=fixture({makeTrackButton:()=>track}); x.state.preferEnglish=true;
 const pending=x.controller.showDetail({anidbId:1,title:'Original'});
 x.reads.get('/api/catalogue/1').resolve({state:'details',anidbId:1,title:'Original',kind:'series',restricted:false,
   releaseState:'released',requestsOpen:true,total:2,page:1,pageSize:50,nextPage:null,episodeCount:3,
   episodes:[{id:11,type:'Episode',number:1,title:'First',availability:'available'},{id:12,type:'Episode',number:2,title:'Second',availability:'missing'}]});
 await new Promise(resolve=>setImmediate(resolve));
 x.reads.get('/api/catalogue/1/display').resolve({state:'display',restricted:false,title:'Original',englishTitle:'Localized',type:'TV'});
 await pending;await new Promise(resolve=>setImmediate(resolve));
 assert.equal(track.dataset.trackTitle,'Localized');
 assert.ok(x.nodes.some(n=>n.textContent?.includes('1 of 2 listed episodes playable')), 'shows positive count');
 assert.ok(x.nodes.some(n=>n.textContent?.includes('3 expected episodes')), 'does not imply a complete roster');
});
test('automatic title refresh follows exact roster growth, replacement, removal and release',async t=>{
  const x=fixture();
  const globals={window:globalThis.window,document:globalThis.document};
  Object.assign(globalThis,{window:{innerHeight:700,scrollY:0,scrollTo(){}},document:x.document});
  t.after(()=>Object.assign(globalThis,globals));
  x.state.user={id:1,role:'admin'};
  const one=firstEpisode('available'), two={...one,id:102,number:2};
  const initial=seriesPage([one],{episodeCount:2,releaseState:'airing'});
  await openSeries(t,x,initial);
  const ids=()=>x.panel.descendants().filter(n=>n.cls==='episode-entry').map(n=>n.dataset.episodeId);
  let revision=0;
  const refresh=page=>x.controller.refreshVisibleDetail(async url=>url.includes('visible?')?
    {items:[{anidbId:1,presence:{revision:++revision}}]}:page,()=>true);
  const expanded=seriesPage([firstEpisode('unknown'),two],{episodeCount:2,releaseState:'airing'});
  await refresh(expanded);
  assert.deepEqual(ids(),['101','102']);
  assert.equal(x.panel.descendants().filter(n=>n.cls==='episode-entry')[0].descendants()
    .some(n=>String(n.textContent).includes('Playable in Plex')),false);
  await refresh(seriesPage([{...two,id:105,number:1}]));
  assert.deepEqual(ids(),['105']);
  await refresh(seriesPage([],{releaseState:'upcoming'}));
  assert.ok(x.panel.querySelector('.detail-release-note'));
  const label={textContent:'In library'};
  const related={dataset:{anidbId:'2'},querySelector:()=>label,
    getBoundingClientRect:()=>({height:30,top:0,bottom:30})};
  x.panel.querySelectorAll=s=>s.startsWith('.related-card')?[related]:[];
  await x.controller.refreshVisibleDetail(async url=>url.includes('visible?')?
    {items:[{anidbId:1,presence:{revision:++revision}},
      {anidbId:2,presence:{state:'in_library',verifiedEpisodeCount:3}}]}:
      seriesPage([],{releaseState:'upcoming'}),()=>true);
  assert.equal(label.textContent,'3 items verified in Plex');
  await refresh(seriesPage([one]));
  assert.deepEqual(ids(),['101']);
  const checking=x.panel.descendants().find(n=>n.textContent==='Check in Plex').listeners.click();
  await refresh(expanded);
  assert.deepEqual(ids(),['101']);
  x.reads.get('/api/catalogue/1/episodes/101/availability?kind=series').resolve({state:'unknown'});
  await new Promise(resolve=>setImmediate(resolve));
  x.reads.get('/api/catalogue/1').resolve(seriesPage([one]));
  await checking;
  await refresh(expanded);
  assert.deepEqual(ids(),['101','102']);
});
