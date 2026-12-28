import assert from 'node:assert/strict';
import test from 'node:test';
import { createDetailEpisodeControls } from '../src/web/public/detail-episodes.mjs';
import { createRequestKeyStore } from '../src/web/public/request-key.mjs';
import { createRequestController } from '../src/web/public/request-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';
import { compactReleaseRow } from '../src/web/public/release-row.mjs';
import { descendants, element } from './helpers/controller-dom.mjs';
import { details, seriesFixture, settle } from './helpers/series-controller-fixture.mjs';

const options = [
  { anidbId: 42, episodeId: 201, kind: 'special', title: 'After the Journey',
    label: 'Special S21', relation: 'same_title', availability: 'unconfirmed' },
  { anidbId: 43, episodeId: 301, kind: 'ova', title: 'Side-story OVA',
    label: 'Episode 1', relation: 'side_story', availability: 'available' },
  { anidbId: 44, episodeId: 401, kind: 'movie', title: 'The New Film',
    label: 'Main film', relation: 'side_story', availability: 'upcoming', airDate: '2027-12-05' },
  { anidbId: 45, episodeId: 501, kind: 'ona', title: 'Web Story',
    label: 'Episode 1', relation: 'side_story', availability: 'unconfirmed' },
];

function fixture({ entries, data, releaseSearch = true, save, read } = {}) {
  const reads = [], posts = [];
  const x = seriesFixture({ entries, data, releaseSearch, api: async (url, init) => {
    if (init?.method !== 'POST') {
      reads.push(url);
      return read ? read(url) : { state: 'extras', options };
    }
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    if (url === '/api/requests/seasons') return { items: [{anidbId:42,status:202,result:{state:'held',requestId:7,created:true,targetIds:[1]}}] };
    if (save) return save(body);
    return { state: 'saved', group: { id: 7, anidbId:body.anidbId, parentNeedsReleaseChoice:body.includeSeason && body.releaseMode==='manual', parentRequestId: body.includeSeason ? 90 : null,
      packState: 'pending', extras: body.extras.map(entry => ({
        ...options.find(choice => choice.episodeId === entry.episodeId), requestId: 91,
        mode: body.releaseMode, status: entry.episodeId === 401 ? 'upcoming' :
          body.releaseMode === 'manual' ? 'manual_required' : 'queued',
      })) } };
  } });
  return { ...x, reads, posts, option: id => x.find(`.season-extra-option[data-episode-id="${id}"]`)?.children[0],
  async chooseSeason(id = 42) {
    await x.find('.season-request-trigger').click();
    const row = x.find(`.season-request-row[data-anidb-id="${id}"]`);
    row.children[0].checked = true;
    await row.children[0].emit('change');
  },
  async showOptions() {
    const chooser = x.find('.season-extras-chooser');
    assert.ok(chooser, 'the season offers an extras disclosure');
    chooser.open = true;
    await chooser.emit('toggle');
    await settle();
  } };
}

async function choose(input) {
  assert.ok(input, 'the exact episode is visible');
  assert.equal(input.disabled, false);
  input.checked = true;
  await input.emit('change');
}

test('page two inserts earlier episode numbers and members see request controls without scan controls', async () => {
  const panel=element();
  const episode=(id,number)=>({id,number,type:'Episode',title:'Example'});
  const episodes=[episode(8,8),episode(4,4)];
  const readLater=episode(2,2);
  const view={panel,element,data:{kind:'series',restricted:false},
    state:{user:{id:7,role:'member'}},isCurrentDetail:()=>true,notReleased:false,item:{anidbId:42},
    pager:{episodes,nextPage:2,append(){
      this.nextPage=null;episodes.push(readLater);return {state:'appended',episodes:[readLater]};
    }},
    api:async()=>({episodes:[readLater]}),refreshAvailabilitySummary(){},refreshRequestAction(){}};
  createDetailEpisodeControls(view);
  assert.deepEqual(panel.querySelectorAll('.episode-entry').map(row=>row.dataset.episodeId),['4','8']);
  await view.loadNextEpisodePage();
  assert.deepEqual(panel.querySelectorAll('.episode-entry').map(row=>row.dataset.episodeId),['2','4','8']);
  assert.equal(panel.querySelector('.episode-entry').querySelectorAll('button').length,1);
  assert.match(panel.querySelector('.episode-entry').textContent,/Request episode/);
});

test('related TV specials called Episode 1 use their own title and relationship', async () => {
  const x=fixture({read:()=>({state:'extras',options:[
    {anidbId:50,episodeId:501,kind:'special',format:'TV Special',title:'First side story',label:'Episode 1',relation:'side_story',availability:'unconfirmed'},
    {anidbId:60,episodeId:601,kind:'special',format:'TV Short',title:'Second short',label:'Episode 1',relation:'side_story',availability:'unconfirmed'},
  ]})});
  await x.chooseSeason();
  await x.showOptions();
  assert.match(x.find('.season-extra-work[data-anidb-id="50"]').textContent,/First side story.*TV Special.*Episode 1.*No verified Plex match for this extra/);
  assert.match(x.find('.season-extra-work[data-anidb-id="60"]').textContent,/Second short.*TV Short.*Episode 1/);
});

test('a single-season Auto request saves only the explicitly selected exact extras', async () => {
  const x = fixture({ entries: [42, 44] });
  await x.chooseSeason();
  await x.showOptions();
  assert.deepEqual(x.reads, ['/api/catalogue/42/extras']);
  assert.equal(x.option(301).disabled, true, 'already playable OVA stays visible and cannot be selected');
  await choose(x.option(201));
  await choose(x.option(501));
  assert.match(x.find('.season-extra-selection').textContent, /2 extra requests · 2 episodes/);
  assert.match(x.find('.season-extra-selection').textContent, /separate requests for the season and each selected extra/);
  assert.equal(x.find('.season-request-row[data-anidb-id="44"]').children[0].disabled, true);
  await x.button('Auto-Pick').click();
  await settle();
  assert.deepEqual(x.posts, [{ url: '/api/request-groups', body: {
    anidbId: 42, includeSeason: true, requestKey: 'key', releaseMode: 'auto', residualMode: 'auto',
    extras: [{ anidbId: 42, episodeId: 201 }, { anidbId: 45, episodeId: 501 }],
  } }]);
  const receipt = x.find('.season-extras-receipt');
  assert.match(receipt.textContent, /After the Journey/);
  assert.match(receipt.textContent, /Web Story/);
  assert.ok(descendants(receipt).some(node => node.tag === 'a' && node.href.includes('91')));
});

test('opening and reading optional extras leaves the regular Auto request command unchanged', async () => {
  const x = fixture();
  await x.chooseSeason();
  assert.deepEqual(x.reads, []);
  await x.showOptions();
  await x.button('Auto-Pick').click();
  assert.deepEqual(x.posts, [{ url: '/api/requests/seasons', body: {
    seasons: [{ anidbId: 42, releaseMode: 'auto_review', requestKey: 'key' }],
  } }]);
});

test('the extras picker follows the current account’s 18+ display preference', async () => {
  const x = fixture({ read: () => ({ state: 'extras', options: options.map(option => ({
    ...option, restricted: option.episodeId === 501,
  })) }) });
  x.view.state.showAdult = false;
  await x.chooseSeason();
  await x.showOptions();
  assert.ok(x.option(201));
  assert.equal(x.option(501), undefined);
});

test('movie editions stay out of the season extras picker', async () => {
  const x = fixture({ read: () => ({ state: 'extras', options: [options[2], {
    ...options[2], episodeId: 402, label: 'Alternate edition',
  }] }) });
  await x.chooseSeason();
  await x.showOptions();
  assert.equal(x.option(401), undefined);
  assert.equal(x.option(402), undefined);
});

test('mainstream story OVAs and ONAs stay visible while niche extras are collapsed', async () => {
  const x = fixture({ read: () => ({ state: 'extras', options: [
    ...options,
    { ...options[3], anidbId: 17833, episodeId: 288144, title: 'Overtake! Extra' },
    { ...options[0], episodeId: 602, work: {
      id: 'magic', title: 'Frieren Mini Anime · Magic Episodes', format: 'ONA',
    } },
    { ...options[0], episodeId: 603, presentation: 'catalogue_only' },
  ] }) });
  await x.chooseSeason();
  await x.showOptions();
  const more = x.find('.season-extra-more');
  assert.equal(more.tag, 'details');
  assert.equal(more.open, false);
  assert.equal(more.children[0].textContent, 'More extras');
  for (const id of [201, 288144, 602]) {
    assert.ok(more.querySelector(`.season-extra-option[data-episode-id="${id}"]`));
  }
  for (const id of [301, 501]) {
    assert.ok(x.option(id));
    assert.equal(more.querySelector(`.season-extra-option[data-episode-id="${id}"]`), null);
  }
  assert.equal(x.option(401), undefined);
  assert.equal(x.option(603), undefined);
  assert.equal(x.posts.length, 0);
  more.open = true;
  await choose(x.option(288144));
  await x.button('Auto-Pick').click();
  assert.deepEqual(x.posts[0].body.extras, [{ anidbId: 17833, episodeId: 288144 }]);
});

test('a season-linked OVA checkbox selects only missing exact episodes', async () => {
  const x = fixture({ read: () => ({ state: 'extras', options: [
    options[1], { ...options[1], episodeId: 302, label: 'Episode 2', availability: 'unconfirmed' },
    { ...options[1], episodeId: 303, label: 'Episode 3', availability: 'unconfirmed' },
  ] }) });
  await x.chooseSeason();
  await x.showOptions();
  const work = x.find('.season-extra-work[data-anidb-id="43"]');
  assert.ok(work, 'the OVA has one selectable title row');
  await choose(work.querySelector('.season-extra-work-select'));
  assert.equal(x.option(301).checked, false);
  assert.equal(x.option(302).checked, true);
  assert.equal(x.option(303).checked, true);
  x.option(302).checked = false;
  await x.option(302).emit('change');
  assert.equal(work.querySelector('.season-extra-work-select').indeterminate, true);
  await x.button('Auto-Pick').click();
  assert.deepEqual(x.posts[0].body.extras, [{ anidbId: 43, episodeId: 303 }]);
});

test('a whole mini-series can be requested in one selection even above twenty episodes', async () => {
  const options = Array.from({ length: 24 }, (_, index) =>
    ({ anidbId: 45, episodeId: 501 + index, kind: 'ona', title: 'Web Story',
      relation: 'side_story', label: `Episode ${index + 1}`,
      availability: index === 0 ? 'available' : 'unconfirmed' }));
  const x = fixture({ data: details(42, { regularSeason: { total: 1, verified: 1 } }),
    read: () => ({ state: 'extras', options }) });
  await x.button('Request extras').click();
  await settle();
  const work = x.find('.season-extra-work[data-anidb-id="45"]');
  const bulk = work.querySelector('.season-extra-work-select');
  assert.match(work.textContent, /Select all 23 missing episodes/);
  await choose(bulk);
  assert.equal(x.option(501).checked, false);
  assert.equal(x.option(524).checked, true);
  assert.match(work.textContent, /23 of 23 selected/);
  x.option(524).checked = false;
  await x.option(524).emit('change');
  assert.equal(x.button('Auto-Pick').disabled, true, 'over twenty individual choices still cannot be submitted');
  await choose(bulk);
  await x.button('Auto-Pick').click();
  assert.equal(x.posts[0].body.includeSeason, false);
  assert.deepEqual(x.posts[0].body.extras, options.map(({ anidbId, episodeId }) => ({ anidbId, episodeId })));
});

test('Request extras is available before the season is complete', async () => {
  const x = fixture();
  const trigger = x.button('Request extras');
  assert.ok(trigger && !trigger.hidden);
  await trigger.click();
  await settle();
  await choose(x.option(501));
  await x.button('Auto-Pick').click();
  assert.equal(x.posts[0].body.includeSeason, false);
  assert.deepEqual(x.posts[0].body.extras, [{ anidbId: 45, episodeId: 501 }]);
});

for (const watched of [false, true]) test(`an ${watched ? 'already watched' : 'already playable'} season can request an extra on its own`, async () => {
  const x = fixture({ data: details(42, { regularSeason: { total: 1, verified: 1 },
    futureEpisodesMonitored: watched }), releaseSearch: false });
  const trigger = x.button('Request extras');
  assert.ok(trigger && !trigger.hidden);
  await trigger.click();
  await settle();
  await choose(x.option(501));
  await x.button('Request selected extras').click();
  assert.equal(x.posts[0].url, '/api/request-groups');
  assert.equal(x.posts[0].body.includeSeason, false);
  assert.deepEqual(x.posts[0].body.extras, [{ anidbId: 45, episodeId: 501 }]);
});

test('Manual Pick opens the season and extra as independent release choices', async () => {
  const x = fixture();
  await x.chooseSeason();
  await x.showOptions();
  await choose(x.option(201));
  await x.button('Manual Pick').click();
  assert.deepEqual(x.posts, []);
  assert.ok(!x.find('.season-extra-fallback'));
  await x.button('Save and choose release').click();
  await settle();
  assert.equal(x.posts[0].body.releaseMode, 'manual');
  assert.equal(x.posts[0].body.residualMode, 'manual');
  assert.deepEqual(x.opened.map(job => [job.mode, job.jobs.map(request => request.requestId)]),
    [['manual', [90, 91]]]);
});

test('a pending group key can survive reload without colliding with a season or changed extras', () => {
  const storage = new Map();
  let n = 0;
  const config = { storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key) }, createKey: () => `key-${++n}` };
  const store = createRequestKeyStore(config), season = { userId: 7, anidbId: 42 };
  const choice = { ...season, selection: 'group-1-manual-auto-42_201.44_401' };
  const first = store.pending(choice);
  assert.equal(createRequestKeyStore(config).pending(choice), first);
  assert.notEqual(store.pending(season), first);
  assert.notEqual(store.pending({ ...choice, selection: 'group-1-manual-manual-42_201.44_401' }), first);
  store.saved(choice, first);
  assert.notEqual(store.pending(choice), first);
  const group = length => ({ ...choice, selection: 'group-0-auto-auto-' +
    Array.from({ length }, (_, i) => `45_${501 + i}`).join('.') });
  const whole = store.pending(group(24));
  assert.equal(createRequestKeyStore(config).pending(group(24)), whole);
  assert.throws(() => store.pending(group(51)), /Invalid request key selection/);
});

test('episode controls retain exact requests for unidentified Specials in a collapsed section', () => {
  const panel = element(), episodes = [
    { id: 1, number: 1, type: 'Episode', title: 'The Beginning' },
    { id: 2, number: 3, type: 'Credit', title: 'Ending 1a' },
    { id: 3, number: 21, type: 'Special', title: 'Episode S21' },
    { id: 4, number: 5, type: 'Trailer', title: 'First Preview' },
  ];
  createDetailEpisodeControls({ api: async () => ({ state: 'unknown' }), data: { kind: 'series', restricted: false },
    element, isCurrentDetail: () => true, item: { anidbId: 42 }, panel, state:{user:{role:'admin'}},
    pager: { episodes, nextPage: null }, notReleased: false });
  assert.match(panel.querySelector('.episode-regular')?.textContent, /Episodes.*The Beginning/);
  const other = panel.querySelector('.episode-other-specials');
  assert.equal(other.open, false);
  assert.match(other.textContent, /Other season specials.*Special S21/);
  assert.equal(other.querySelectorAll('button')[1].textContent, 'Request Special');
  const supplemental = panel.querySelector('.episode-supplemental');
  assert.equal(supplemental.open, false);
  assert.match(supplemental.textContent, /Ending 1a/);
  assert.match(supplemental.textContent, /First Preview/);
  assert.equal(supplemental.querySelectorAll('button').length, 1, 'supplemental entries can only be checked');
});

test('visible episode actions check and request exact entries while preserving Plex proof', async () => {
  const panel = element(), calls = [], messages = [];
  let result, current = true;
  const episodes = [
    { id: 101, number: 1, type: 'Episode', title: 'Playable', availability: 'available' },
    { id: 102, number: 2, type: 'Episode', title: 'Missing', airDate: '2026-01-01' },
    { id: 103, number: 3, type: 'Episode', title: 'Upcoming', airDate: '2027-01-01' },
    { id: 221, number: 21, type: 'Special', title: 'After the Journey' },
  ];
  const scope = { userId: 7, anidbId: 42, selection: 'episode-221' };
  createDetailEpisodeControls({
    api: async (url, init) => {
      calls.push([url, init?.body && JSON.parse(init.body)]);
      return init ? { requestId: 18 } : result;
    },
    data: { kind: 'series', restricted: false, scheduleAsOf: '2026-11-30' },
    isCurrentDetail: () => current, element, item: { anidbId: 42 }, panel,
    pager: { episodes, nextPage: null }, notReleased: false,
    state: { user: { id: 7, role:'admin' } }, message: text => messages.push(text),
    currentAcquisitionNotice: () => '', refreshAvailabilitySummary() {}, refreshRequestAction() {},
    refreshSelectedRequestAction() {}, loadRequests() {},
    requestKeys: { pending(value) { assert.deepEqual(value, scope); return 'stable-key'; },
      saved(value, key) { assert.deepEqual(value, scope); assert.equal(key, 'stable-key'); } },
  });
  const row = id => panel.querySelector(`.episode-entry[data-episode-id="${id}"]`);
  const buttons = id => row(id).querySelectorAll('button');
  assert.deepEqual(calls, [], 'displaying episode rows does not query Plex');
  assert.deepEqual([101, 102, 103, 221].map(id => buttons(id)[1].disabled), [true, false, true, false]);
  result = { state: 'unknown' };
  await buttons(101)[0].click();
  assert.match(row(101).textContent, /Playable in Plex/);
  assert.equal(buttons(101)[1].disabled, true);
  result = { state: 'available', presentation: 'alternate_card' };
  await buttons(102)[0].click();
  assert.match(row(102).textContent, /Playable in Plex; episode card not linked/);
  assert.equal(buttons(102)[1].disabled, true);
  const requestSpecial = buttons(221)[1];
  await requestSpecial.click();
  assert.match(row(221).textContent, /View request #18/);
  current = false;
  await requestSpecial.click();
  assert.deepEqual(calls, [
    ['/api/catalogue/42/episodes/101/availability?kind=series', undefined],
    ['/api/catalogue/42/episodes/102/availability?kind=series', undefined],
    ['/api/requests', { anidbId: 42, scope: 'episodes', episodeIds: [221], requestKey: 'stable-key' }],
  ]);
  assert.match(messages[0], /Request #18 saved for special 21/);
});

test('a success from an obsolete detail page cannot clear the newer pending exact request', async () => {
  const panel = element(), keys = new Map(), messages = [];
  let sequence = 0, finish, current = true;
  const scope = { userId: 7, anidbId: 42, selection: 'episode-221' };
  const requestKeys = createRequestKeyStore({
    storage: { getItem: key => keys.get(key), setItem: (key, value) => keys.set(key, value),
      removeItem: key => keys.delete(key) }, createKey: () => `key-${++sequence}`,
  });
  createDetailEpisodeControls({
    api: () => new Promise(resolve => { finish = resolve; }),
    isCurrentDetail: () => current, data: { kind: 'series', restricted: false },
    item: { anidbId: 42 }, state: { user: { id: 7, role:'admin' } }, panel, element, requestKeys,
    pager: { episodes: [{ id: 221, type: 'Special', number: 21 }], nextPage: null },
    message: text => messages.push(text), notReleased: false,
  });
  const saving = panel.querySelector('.episode-entry').querySelectorAll('button')[1].click();
  current = false;
  assert.equal(requestKeys.pending(scope), 'key-1');
  requestKeys.saved(scope, 'key-1');
  assert.equal(requestKeys.pending(scope), 'key-2');
  finish({ requestId: 18 });
  await saving;
  assert.equal(requestKeys.pending(scope), 'key-2');
  assert.deepEqual(messages, []);
});

test('My Requests reads durable extras receipts on demand and pages older receipts', async () => {
  const state = { user: { id: 7 }, routePage: 'requests', showAdult: true };
  const sessionResponses = createResponseEpoch();
  const nodes = new Map(['request-extras', 'request-extras-list', 'more-request-extras'].map(id => [id, element()]));
  const reads = [];
  const requests = createRequestController({ state, sessionResponses, element, byId: id => nodes.get(id),
    api: async (url) => {
      reads.push(url);
      const id = reads.length === 1 ? 8 : 7;
      return { items: [{ id, anidbId: 42, parentRequestId: id === 8 ? 90 : null,
        extras: [{ title: id === 8 ? 'ONA side story' : 'Film side story', requestId: 92,
          status: id === 8 ? 'pending_verification' : 'available' }] }], nextBeforeId: id === 8 ? 8 : null };
    } });
  assert.equal(typeof requests.loadExtrasReceipts, 'function');
  await requests.loadExtrasReceipts();
  assert.deepEqual(reads, [], 'closed receipt section does not fetch');
  nodes.get('request-extras').open = true;
  await requests.loadExtrasReceipts();
  assert.match(nodes.get('request-extras-list').textContent, /ONA side story.*Verifying in the Library/);
  await requests.loadExtrasReceipts({ append: true });
  assert.deepEqual(reads, ['/api/request-groups', '/api/request-groups?beforeId=8']);
  assert.match(nodes.get('request-extras-list').textContent, /ONA side story.*Film side story.*Playable in Plex/);
  assert.equal(nodes.get('more-request-extras').hidden, true);
  requests.clearExtrasReceipts();
  assert.doesNotMatch(nodes.get('request-extras-list').textContent, /side story/);
});

test('My Requests clears late receipts and filters the new read after 18+ display changes', async () => {
  const state = { user: { id: 7 }, routePage: 'requests', showAdult: true };
  const sessionResponses = createResponseEpoch();
  const nodes = new Map(['request-extras', 'request-extras-list', 'more-request-extras'].map(id => [id, element()]));
  nodes.get('request-extras').open = true;
  const reads = [];
  let finish;
  const requests = createRequestController({ state, sessionResponses, element, byId: id => nodes.get(id),
    api: async url => {
      reads.push(url);
      return url.includes('hideAdult') ? { items: [], nextBeforeId: null }
        : new Promise(resolve => { finish = resolve; });
    } });
  const late = requests.loadExtrasReceipts();
  state.showAdult = false;
  await requests.loadExtrasReceipts();
  finish({ items: [{ id: 7, extras: [{ title: 'Restricted extra', status: 'available' }] }], nextBeforeId: null });
  await late;
  assert.deepEqual(reads, ['/api/request-groups', '/api/request-groups?hideAdult=true']);
  assert.doesNotMatch(nodes.get('request-extras-list').textContent, /Restricted extra/);
});

test('Manual Pick shows grouped file coverage before confirming the release', async () => {
  let choices = 0;
  const row = compactReleaseRow({ element, candidate: { title: 'Example season pack', eligible: true, size: 8000 },
    inspect: async () => ({ state: 'preflight', files: [{ name: 'Example 01.mkv', episodeIds: [1] }],
      episodeIds: [1], selectedExtraCoverage: { covered: 1, total: 2 } }),
    choose: async () => { choices++; }, isCurrent: () => true, isBusy: () => false,
    setBusy() {}, onError: error => error.message, onSelected() {} });
  const pick = row.querySelector('.release-pick');
  await pick.click();
  assert.equal(choices, 0);
  assert.equal(pick.textContent, 'Confirm release');
  assert.equal(row.querySelector('details').open, true);
  assert.match(row.textContent, /1 of 2 selected extras covered.*1 will need a separate release/);
  await pick.click();
  assert.equal(choices, 1);
});

test('a failed evidence refresh does not reassert saved playback after a negative live check', async()=>{
 const panel=element(),episode={id:12,number:1,type:'Episode',title:'Example',availability:'available'};
 let checks=0;
 const view={panel,element,data:{kind:'series',restricted:false},state:{user:{id:7,role:'admin'}},isCurrentDetail:()=>true,
  notReleased:false,item:{anidbId:42},pager:{episodes:[episode],nextPage:null},api:async()=>({state:'unknown'}),
  refreshEpisodeEvidence:async()=>{if(++checks===1)return false;episode.availability='unknown';return true;},
  refreshAvailabilitySummary(){},refreshRequestAction(){},refreshSelectedRequestAction(){}};
 createDetailEpisodeControls(view);
 const row=panel.querySelector('.episode-entry');
 await row.querySelectorAll('button')[0].click();
 assert.match(row.textContent,/last seen playable/i);
 assert.match(row.textContent,/Try.*again/i);
 assert.doesNotMatch(row.textContent,/saved Plex availability is still current/);
 await row.querySelectorAll('button')[0].click();
 assert.match(row.textContent,/No current Plex match/);
 assert.doesNotMatch(row.textContent,/last seen playable/i);
 assert.equal(row.querySelectorAll('button')[1].disabled,false);
});

test('refreshing extras receipts keeps the user-loaded history boundary after a new first row', async () => {
  const state = { user: { id: 7 }, routePage: 'requests', showAdult: true };
  const ids = ['request-extras', 'request-extras-list', 'more-request-extras'];
  const nodes = new Map(ids.map(id => [id, element()]));
  nodes.get('request-extras').open = true;
  const reads = [];
  let head = 100;
  const controller = createRequestController({ state, element, byId: id => nodes.get(id),
    sessionResponses: createResponseEpoch(),
    api: async url => {
      const before = Number(new URL(url, 'http://fixture').searchParams.get('beforeId')) || head + 1;
      reads.push(before);
      const items = Array.from({ length: 20 }, (_, n) => ({
        id: before - n - 1, anidbId: 42, extras: [] }));
      return { items, nextBeforeId: items.at(-1).id };
    },
  });
  const list = nodes.get('request-extras-list');
  await controller.loadExtrasReceipts();
  await controller.loadExtrasReceipts({ append: true });
  assert.equal(list.children.length, 40);
  head++;
  await controller.loadExtrasReceipts();
  assert.equal(list.children.length, 41);
  assert.deepEqual(reads, [101, 81, 102, 82, 62]);
  await controller.loadExtrasReceipts({ append: true });
  assert.equal(reads.at(-1), 61);
  assert.equal(list.children.length, 61);
});

test('select all cannot select a hidden adaptation',async()=>{
 const x=fixture({entries:[42,43]});await settle();await x.chooseSeason();
 const row=x.find('.season-request-row[data-anidb-id="43"]');row.hidden=true;
 const button=x.all().find(n=>n.textContent==='Select all shown');await button.click();
 assert.equal(row.children[0].checked,false);
});
test('bulk selection follows continuity and retains a classification absent from details',async()=>{
 const x=seriesFixture({entries:[42,43,44,45,46],relations:{
  43:{relatedFrom:42,relation:'AlternativeVersion'},44:{relatedFrom:43,relation:'Sequel'},
  45:{relatedFrom:42,relation:'Sequel',chineseProduction:true},46:{relatedFrom:42,relation:'Sequel'}}});
 x.view.state.showChinese=false;
 await x.find('.season-request-trigger').click();await settle();
 await x.button('Select main seasons').click();
 const row=id=>x.find('.season-request-row[data-anidb-id="'+id+'"]');
 assert.deepEqual([42,43,44,45,46].map(id=>row(id).children[0].checked),[true,false,false,false,true]);
 assert.equal(row(45).hidden,true);
});
test('a cancelled Manual group never opens the parent chooser',async()=>{
 const x=fixture({save:()=>({state:'saved',group:{id:1,anidbId:42,parentRequestId:90,
  parentCancelled:true,parentNeedsReleaseChoice:true,outcome:'cancelled',
  extras:[{anidbId:42,episodeId:201,requestId:91,status:'cancelled',mode:'manual'}]}})});
 await x.chooseSeason();await x.showOptions();await choose(x.option(201));
 await x.button('Manual Pick').click();await x.button('Save and choose release').click();await settle();
 assert.deepEqual(x.opened,[]);
});

for(const group of [{id:12},{id:12,anidbId:42,parentRequestId:1,parentNeedsReleaseChoice:true,
 extras:[{anidbId:42,episodeId:999,status:'manual_required',requestId:777,mode:'manual'}]}]){
 test('incomplete or mismatched selection receipt keeps the retry key '+group.extras?.length,async()=>{
 const x=fixture({save:()=>({state:'saved',group})});let cleared=0;
 x.view.requestKeys.saved=()=>cleared++;
 await x.chooseSeason();await x.showOptions();await choose(x.option(201));
 await x.button('Manual Pick').click();await x.button('Save and choose release').click();await settle();
 assert.equal(cleared,0);assert.deepEqual(x.opened,[]);
 });
}
