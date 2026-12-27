import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowseFixture } from './helpers/browse-controller-fixture.mjs';

test('both Airing lists restore route position and focus after their fresh render',async()=>{
 let restores=0;const f=createBrowseFixture({location:{hash:'#/airing'},restoreRoutePosition:()=>{restores++;},
  ensureTrackingPreferences:async()=>({mode:'all',trackedAnidbIds:[]}),renderTrackedTitles:()=>{},
  api:async url=>url.startsWith('/api/seasons')?{state:'ready',items:[],availableTags:[],nextAfter:null}:{state:'ready',week:'2026-W49',items:[]}});
 f.byId('airing-form').querySelector=()=>f.deps.element();await f.controller.loadAiring();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(restores,2,'ongoing and weekly render each run the restore boundary');
});

for(const boundary of ['session','account','route','response'])for(const outcome of ['resolved-null','resolved-value','rejected'])test('late Airing preferences do not alter newer state after '+boundary+' '+outcome,async()=>{
 let finish,fail;const pending=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
 const f=createBrowseFixture({location:{hash:'#/airing'},ensureTrackingPreferences:()=>pending});
 f.byId('airing-season-state').textContent='Newer page';const reading=f.controller.loadAiring();
 const newer={mode:'custom',trackedAnidbIds:[99]};f.deps.state.airingPreferences=newer;
 if(boundary==='session')f.deps.sessionResponses.invalidate();
 if(boundary==='account')f.deps.state.user={id:2};
 if(boundary==='route')f.deps.location.hash='#/library';
 if(boundary==='response')f.deps.airingResponses.invalidate();
 if(outcome==='resolved-null')finish(null);else if(outcome==='resolved-value')finish({mode:'all',trackedAnidbIds:[]});else fail(Error('obsolete request failed'));
 await reading;assert.equal(f.deps.state.airingPreferences,newer);assert.equal(f.byId('airing-season-state').textContent,'Newer page');
});

for(const scenario of ['later-card','all-empty','earlier-card'])test('Library empty state waits for exhausted pages: '+scenario,async t=>{
 const previous=globalThis.IntersectionObserver;globalThis.IntersectionObserver=class{observe(){}disconnect(){}};t.after(()=>{globalThis.IntersectionObserver=previous;});
 const item={anidbId:7,title:'Verified title',verifiedEpisodeCount:1};let pageNumber=0;
 const pages=scenario==='later-card'?[{items:[],nextAfterAnidbId:1},{items:[],nextAfterAnidbId:2},{items:[item],nextAfterAnidbId:null}]
  :scenario==='all-empty'?[{items:[],nextAfterAnidbId:1},{items:[],nextAfterAnidbId:null}]
  :[{items:[item],nextAfterAnidbId:7},{items:[],nextAfterAnidbId:null}];
 const f=createBrowseFixture({api:async()=>pages[pageNumber++],markAdult:node=>node,titleLabel:()=>f.deps.element('span','Verified title'),
  posterImage:()=>f.deps.element('img'),trackedCard:node=>node,restoreRoutePosition:()=>{}});
 const list=f.byId('library-list');await f.controller.loadLibrary();
 assert.equal(list.querySelector('.empty-state'),null,'continuation is not proof of an empty Library');
 while(pageNumber<pages.length){
  const marker=list.querySelector('.library-page-marker');assert.ok(marker);await f.controller.loadLibrary(true,{marker});
  if(pageNumber<pages.length)assert.equal(list.querySelector('.empty-state'),null);
 }
 assert.equal(Boolean(list.querySelector('.empty-state')),scenario==='all-empty');
 assert.equal(list.querySelectorAll('.poster-card').length,scenario==='all-empty'?0:1);
});

test('Airing score refresh cannot replace a list after continuation starts or asks for refresh',async t=>{
 const previous=globalThis.IntersectionObserver;globalThis.IntersectionObserver=class{observe(){}disconnect(){}};
 t.after(()=>{globalThis.IntersectionObserver=previous;});const calls=[],timers=[];let finish;const pending=new Promise(resolve=>finish=resolve);
 const f=createBrowseFixture({location:{hash:'#/airing'},setTimeout:fn=>{timers.push(fn);},
  api:async (url,options)=>{calls.push(options);return calls.length===1?{state:'ready',orderState:'score_loading',items:[],availableTags:[],nextAfter:12,catalogueRevision:'a'.repeat(64)}:pending;}});
 f.deps.state.routePage='airing';f.byId('airing-form').querySelector=()=>f.deps.element();
 await f.controller.loadCurrentAiring(f.deps.sessionResponses.current(),f.deps.airingSeasonResponses.current(),1);
 const marker=f.byId('airing-season-list').nextSibling;assert.equal(timers.length,1);
 marker.children.find(x=>x.textContent==='Load more titles').listeners.get('click')();
 await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,2);
 assert.match(marker.textContent,/Waiting to load more titles/);
 calls[1].catalogueOnStart();
 assert.match(marker.textContent,/Loading more titles/);
 timers[0]();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,2,'a pending continuation must suppress first-page refresh');
 finish({state:'changed'});await new Promise(resolve=>setImmediate(resolve));
 timers[0]();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,2,'changed continuation requires explicit refresh');
});

for(const view of ['discover','airing'])test(view+' real continuation marker replaces retry with guarded refresh',async t=>{
 const previous=globalThis.IntersectionObserver;globalThis.IntersectionObserver=class{observe(){}disconnect(){}};
 t.after(()=>{globalThis.IntersectionObserver=previous;});const calls=[];const revision='a'.repeat(64);
 const f=createBrowseFixture({location:{hash:'#/'+view},restoreRoutePosition:()=>{},
  api:async url=>{calls.push(url);return calls.length===2?{state:'changed'}:{state:'ready',sourceDate:'2026-11-05',items:[],availableTags:[],catalogueRevision:revision,nextAfter:calls.length===1?18:null};}});
 f.byId((view==='discover'?'season':'airing')+'-form').querySelector=()=>f.deps.element();
 if(view==='discover')await f.controller.loadSeasonal({year:0,season:'ALL',after:0,kind:'all',tag:'',sort:'score_desc'});
 else await f.controller.loadCurrentAiring(f.deps.sessionResponses.current(),f.deps.airingSeasonResponses.current(),1);
 const list=f.byId(view==='discover'?'season-list':'airing-season-list'),marker=list.nextSibling;
 assert.ok(marker);marker.children.find(x=>x.textContent==='Load more titles').listeners.get('click')();
 await new Promise(resolve=>setImmediate(resolve));
 const refresh=marker.children.find(x=>x.textContent==='Refresh this list');assert.ok(refresh,'changed order must not offer retry of stale offset');
 refresh.listeners.get('click')();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls.length,3);const fresh=new URL(calls[2],'http://local');assert.equal(fresh.searchParams.has('after'),false);assert.equal(fresh.searchParams.has('revision'),false);
});

for(const view of ['discover','airing'])test(view+' changed continuation keeps loaded cards and offers a fresh start',async()=>{
 const revision='a'.repeat(64),calls=[];let refresh;
 const f=createBrowseFixture({location:{hash:'#/'+view},api:async url=>{calls.push(url);return{state:'changed'};}});
 const list=f.byId(view==='discover'?'season-list':'airing-season-list');const old={title:'Previously loaded card'};list.children.push(old);
 const continuation={showChanged:callback=>{refresh=callback;},showError:()=>assert.fail('changed snapshot needs refresh, not retry of old offset')};
 if(view==='discover')await f.controller.loadSeasonal({year:0,season:'ALL',after:18,kind:'all',tag:'',sort:'score_desc',revision},0,continuation);
 else await f.controller.loadCurrentAiring(f.deps.sessionResponses.current(),f.deps.airingSeasonResponses.current(),1,12,continuation,revision);
 assert.equal(new URL(calls[0],'http://local').searchParams.get('revision'),revision);
 assert.deepEqual(list.children,[old]);assert.equal(typeof refresh,'function');
});

test('leaving a browse route cancels its pending filter submissions', () => {
  const jobs = new Map(); let next = 0;
  const f = createBrowseFixture({ setTimeout: (fn, delay) => { jobs.set(++next, { fn, delay }); return next; },
    clearTimeout: id => jobs.delete(id) });
  f.controller.scheduleFilterApply('season', 100);
  f.controller.scheduleFilterApply('airing', 250);
  assert.equal(jobs.size, 2);
  f.controller.handleFilterRouteChange();
  assert.equal(jobs.size, 0);
});

for (const boundary of ['session', 'route']) {
  test(`a pending library response cannot render across a ${boundary} change`, async () => {
    let resolve; const pending = new Promise(r => { resolve = r; });
    const f = createBrowseFixture({ api: () => pending });
    const reading = f.controller.loadLibrary();
    if (boundary === 'session') { f.deps.sessionResponses.invalidate(); f.deps.state.user = { id: 2 }; }
    else f.deps.location.hash = '#/discover';
    resolve({ items: [{ anidbId: 42, title: 'Old result' }], nextAfterAnidbId: null });
    await reading;
    assert.equal(f.deps.state.libraryLoaded, false);
    assert.deepEqual(f.byId('library-list').children, []);
  });
}


for(const boundary of ['return','session','account','preference','cleared','fresh-navigation','other-title-origin','title-main-navigation'])test('Discover restores its complete loaded window only in the original scope: '+boundary,async t=>{
  const previous=globalThis.IntersectionObserver;globalThis.IntersectionObserver=class{observe(){}disconnect(){}};t.after(()=>globalThis.IntersectionObserver=previous);
  let reads=0;const choice={year:0,season:'ALL',after:0,kind:'all',tag:'',sort:'score_desc',status:'released',featured:false};
  const f=createBrowseFixture({location:{hash:'#/discover?sort=score_desc'},api:async url=>{
    reads++;const after=Number(new URL(url,'http://local').searchParams.get('after')??0);
    return{state:'ready',items:Array.from({length:18},(_,i)=>({anidbId:after+i+1,title:'Title '+(after+i+1)})),availableTags:[],nextAfter:after+18,catalogueRevision:'a'.repeat(64)};
  },markAdult:n=>n,titleLabel:item=>f.deps.element('span',item.title),posterImage:()=>f.deps.element('img'),trackedCard:n=>n,restoreRoutePosition:()=>{}});
  f.byId('season-form').querySelector=()=>f.deps.element();
  await f.controller.loadSeasonal(choice);
  await f.controller.loadSeasonal({...choice,after:18},0,{showError:()=>assert.fail('unexpected error')});
  await f.controller.loadSeasonal({...choice,after:36},0,{showError:()=>assert.fail('unexpected error')});
  const list=f.byId('season-list'),card45=list.querySelectorAll('.poster-card')[44];assert.ok(card45);
  f.controller.stopBrowsePageObserver('discover');f.deps.location.hash='#/title/45';
  f.deps.location.hash='#/discover?sort=score_desc';
  if(boundary==='session')f.deps.sessionResponses.invalidate();
  if(boundary==='account')f.deps.state.user={id:2};
  if(boundary==='preference')f.deps.state.showAdult=false;
  if(boundary==='cleared')list.replaceChildren();
  assert.equal(f.controller.resumeSeasonal?.(choice,{fromTitle:boundary!=='fresh-navigation',titleOriginRoute:boundary==='other-title-origin'?'#/library':'#/discover?sort=score_desc',freshNavigation:boundary==='title-main-navigation'})??false,boundary==='return');
  if(boundary==='return'){
    assert.equal(list.querySelectorAll('.poster-card').length,54);assert.equal(list.querySelectorAll('.poster-card')[44],card45);assert.equal(reads,3);
    assert.ok(list.nextSibling,'continuation is rearmed from the saved revision and offset');
  }
});


for(const obsolete of [false,true])test('default Discover Retry keeps the ranked default and the original guarded route: '+obsolete,async()=>{
  let healthy=false;const calls=[];
  const f=createBrowseFixture({location:{hash:'#/discover'},restoreRoutePosition(){},now:()=>Date.UTC(2026,10,30),
    api:async url=>{calls.push(url);return !healthy&&url.includes('year=0')?{state:'unavailable'}:{state:'ready',items:[],availableTags:[],nextAfter:null};}});
  f.byId('season-form').querySelector=()=>f.deps.element();f.byId('season-form').requestSubmit=()=>f.controller.handleSeasonSubmit({preventDefault(){}});
  const choice=f.controller.seasonChoice({page:'discover'});await f.controller.loadSeasonal(choice);await new Promise(r=>setImmediate(r));
  const retry=f.byId('season-state').children.find(n=>n.tag==='button');assert.ok(retry);
  healthy=true;if(obsolete)f.deps.sessionResponses.invalidate();
  const before=calls.length;retry.listeners.get('click')();await new Promise(r=>setImmediate(r));
  assert.equal(f.deps.location.hash,'#/discover');
  assert.equal(calls.length,before+(obsolete?0:1));
  if(!obsolete){assert.equal(f.byId('discover-ranked-heading').hidden,false);}
});


for(const status of ['released','all'])test('empty future-year Discover explains released filtering and preserves choices: '+status,async()=>{
  const f=createBrowseFixture({location:{hash:'#/discover?year=2030&season=ALL&kind=movies&tag=drama&sort=score_desc'},
    restoreRoutePosition(){},api:async()=>({state:'ready',items:[],availableTags:[],nextAfter:null})});
  f.byId('season-form').querySelector=()=>f.deps.element();
  await f.controller.loadSeasonal({year:2030,season:'ALL',after:0,kind:'movies',tag:'drama',sort:'score_desc',status});
  const empty=f.byId('season-list').children.find(n=>n.className==='empty-state');assert.ok(empty);
  const link=empty.children.find(n=>n.tag==='a');
  if(status==='released'){
    assert.match(empty.textContent,/Announced titles are hidden/);assert.ok(link);
    const params=new URLSearchParams(link.href.split('?')[1]);assert.equal(params.get('year'),'2030');assert.equal(params.get('kind'),'movies');assert.equal(params.get('tag'),'drama');assert.equal(params.get('sort'),'score_desc');assert.notEqual(params.get('status'),'released');
  }else{assert.equal(link,undefined);assert.match(empty.textContent,/No verified titles/);}
});

test('Library continuation waits for Back refresh and uses its new cursor', async t=>{
 const priorObserver=globalThis.IntersectionObserver;globalThis.IntersectionObserver=class{observe(){}disconnect(){}};
 t.after(()=>{globalThis.IntersectionObserver=priorObserver;});
 const calls=[], gate=Promise.withResolvers();
 const row=id=>({anidbId:id,title:'Title '+id,verifiedEpisodeCount:1});
 const f=createBrowseFixture({api:async url=>{calls.push(url);if(calls.length===1)return {items:[row(10),row(11)],nextAfterAnidbId:11};if(calls.length===2)return gate.promise;return {items:[row(13)],nextAfterAnidbId:null};},markAdult:node=>node,titleLabel:item=>f.deps.element('span',item.title),posterImage:()=>f.deps.element('img'),trackedCard:node=>node,restoreRoutePosition(){}});
 await f.controller.loadLibrary();
 const loading=f.controller.loadLibrary(false,null,{fromTitle:true,originId:10});
 const marker=f.byId('library-list').querySelector('.library-page-marker');
 marker.children.find(x=>x.textContent==='Load more titles').listeners.get('click')();
 assert.equal(calls.length,2,'append waits without starting an obsolete API read');
 gate.resolve({items:[row(11),row(12)],nextAfterAnidbId:12});
 await loading;await new Promise(resolve=>setImmediate(resolve));
 assert.match(calls[2],/afterAnidbId=12/);
 assert.deepEqual(f.byId('library-list').querySelectorAll('.poster-card').map(x=>x.href),['#/title/11','#/title/12','#/title/13']);
});

test('Airing title Back retains the loaded window and cursor, while a new mode fetches a fresh page', async t => {
  const previousObserver = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { globalThis.IntersectionObserver = previousObserver; });
  const reads = [], preferenceReads = [];
  let weekReads = 0, mode = 'all', revision = 'a'.repeat(64);
  const f = createBrowseFixture({ location: { hash: '#/airing' },
    ensureTrackingPreferences: async ({ fresh }) => {
      preferenceReads.push(fresh);
      return { mode, trackedAnidbIds: [] };
    },
    renderTrackedTitles() {}, restoreRoutePosition() {},
    markAdult: node => node, trackedCard: node => node,
    titleLabel: () => f.deps.element('strong'), posterImage: () => f.deps.element('img'),
    api: async (url, options) => {
      if (url === '/api/airing') {
        weekReads++;
        return { state: 'ready', week: '2026-W49', items: [] };
      }
      reads.push([url, options]);
      const after = Number(new URL(url, 'http://fixture').searchParams.get('after'));
      return { state: 'ready', airingMode: mode, availableTags: [], nextAfter: after + 1,
        catalogueRevision: revision, items: [{ anidbId: after + 1, title: 'Show ' + (after + 1) }] };
    },
  });
  const turn = async () => new Promise(resolve => setImmediate(resolve));
  f.byId('airing-form').querySelector = () => f.deps.element();
  await f.controller.loadAiring();
  await turn();
  const list = f.byId('airing-season-list');
  await list.nextSibling.children.find(node => node.tag === 'button').listeners.get('click')();
  await turn();
  const firstTwo = [...list.children];
  f.controller.stopBrowsePageObserver('airing');
  f.deps.location.hash = '#/title/2';
  revision = 'b'.repeat(64);
  f.deps.location.hash = '#/airing';
  await f.controller.loadAiring({ fromTitle: true });
  await turn();
  assert.equal(preferenceReads.at(-1), true);
  assert.equal(reads.length, 4, 'Back revalidates only the two retained pages');
  assert.match(reads[3][0], /revision=b{64}/, 'the retained range uses the fresh first-page revision');
  assert.equal(weekReads, 2, 'Back refreshes the independent weekly schedule');
  assert.deepEqual(list.children, firstTwo);
  await list.nextSibling.children.find(node => node.tag === 'button').listeners.get('click')();
  await turn();
  assert.match(reads.at(-1)[0], /after=2/);
  assert.equal(list.children.length, 3);
  mode = 'custom';
  await f.controller.loadAiring({ fromTitle: true });
  await turn();
  assert.doesNotMatch(reads.at(-1)[0], /after=/);
  assert.equal(f.byId('airing-view-mode').value, 'custom');
  assert.equal(weekReads, 3);
  assert.equal(list.children.length, 1);
});

for (const previousWeekly of ['loading', 'retry']) {
  test(`multi-page Airing Back revalidates withdrawn rows and recovers weekly ${previousWeekly}`, async t => {
    const previousObserver = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
    t.after(() => { globalThis.IntersectionObserver = previousObserver; });
    const turn = () => new Promise(resolve => setImmediate(resolve));
    const initialWeek = Promise.withResolvers(), refreshedSeason = Promise.withResolvers();
    const reads = [];
    let returning = false, weekReads = 0, focusRestores = 0;
    const retained = { anidbId: 42, title: 'Still playable' };
    const withdrawn = { anidbId: 43, title: 'Withdrawn Plex match' };
    const seasonPage = (items, nextAfter = null) => ({ state: 'ready', airingMode: 'library',
      catalogueRevision: 'a'.repeat(64), availableTags: [], items, nextAfter });
    const f = createBrowseFixture({ location: { hash: '#/airing' },
      ensureTrackingPreferences: async () => ({ mode: 'library', trackedAnidbIds: [] }),
      renderTrackedTitles() {}, restoreRoutePosition() { focusRestores++; }, markAdult: node => node, trackedCard: node => node,
      titleLabel: item => f.deps.element('strong', item.title), posterImage: () => f.deps.element('img'),
      api: async url => {
        if (url === '/api/airing') {
          weekReads++;
          if (weekReads === 1 && previousWeekly === 'loading') return initialWeek.promise;
          if (weekReads <= 2) throw Error('Weekly unavailable');
          return { state: 'ready', week: '2026-W49', items: [{ anidbId: 42, title: 'Fresh weekly item' }] };
        }
        const after = Number(new URL(url, 'http://fixture').searchParams.get('after'));
        reads.push(after);
        if (returning) return refreshedSeason.promise;
        return after === 0 ? seasonPage([retained], 12) : seasonPage([withdrawn], 24);
      },
    });
    f.byId('airing-form').querySelector = () => f.deps.element();
    const initial = f.controller.loadAiring();
    await turn();
    if (previousWeekly === 'retry') await initial;
    const season = f.byId('airing-season-list'), weekly = f.byId('airing-list');
    await season.nextSibling.children.find(node => node.tag === 'button').listeners.get('click')();
    await turn();
    const retainedNode = season.children[0];
    assert.equal(season.children.length, 2);

    f.deps.location.hash = '#/title/42';
    f.controller.stopBrowsePageObserver('airing');
    returning = true;
    initialWeek.resolve({ state: 'ready', week: '2026-W49', items: [withdrawn] });
    await initial;
    f.deps.location.hash = '#/airing';
    const restoresBeforeBack = focusRestores;
    const reopening = f.controller.loadAiring({ fromTitle: true });
    assert.equal(focusRestores, restoresBeforeBack + 1);
    await reopening;
    assert.deepEqual(reads, [0, 12, 0]);
    assert.equal(season.children[0], retainedNode);
    assert.equal(season.children.length, 2, 'the retained window stays visible while revalidating');
    const retry = f.byId('airing-state').children.find(node => node.tag === 'button');
    assert.equal(retry?.textContent, 'Retry weekly schedule');
    await retry.listeners.get('click')();
    await turn();
    assert.equal(weekReads, 3);
    assert.equal(weekly.children[0].querySelector('.result-copy').children[0].textContent, 'Fresh weekly item');

    refreshedSeason.resolve(seasonPage([retained]));
    await turn();
    assert.deepEqual(season.children, [retainedNode]);
    assert.deepEqual(reads, [0, 12, 0], 'the new list ends earlier');
  });
}

for (const preference of ['preferEnglish', 'showChinese', 'showAdult']) {
  test(`Airing Back recovers Retry and pagination when ${preference} changes during the retained refresh`, async t => {
    const oldObserver = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
    t.after(() => { globalThis.IntersectionObserver = oldObserver; });
    const turn = () => new Promise(resolve => setImmediate(resolve));
    const delayed = Promise.withResolvers();
    const reads = [];
    const ready = (id, nextAfter) => ({ state: 'ready', airingMode: 'all',
      items: [{ anidbId: id, title: 'Ongoing ' + id }], availableTags: [],
      catalogueRevision: 'a'.repeat(64), nextAfter });
    const f = createBrowseFixture({ location: { hash: '#/airing' },
      ensureTrackingPreferences: async () => ({ mode: 'all', trackedAnidbIds: [] }),
      renderTrackedTitles() {}, restoreRoutePosition() {}, markAdult: node => node,
      trackedCard: node => node, titleLabel: item => f.deps.element('strong', item.title),
      posterImage: () => f.deps.element('img'),
      api: async url => {
        if (url === '/api/airing') return { state: 'ready', week: '2026-W49', items: [] };
        const after = Number(new URL(url, 'http://fixture').searchParams.get('after') ?? 0);
        reads.push(after);
        return [ready(1, 12), ready(2, 24), delayed.promise,
          { state: 'unavailable' }, ready(3, 12), ready(4, null)][reads.length - 1];
      },
    });
    f.byId('airing-form').querySelector = () => f.deps.element();
    await f.controller.loadAiring();
    await turn();
    const list = f.byId('airing-season-list');
    list.nextSibling.children.find(node => node.tag === 'button').listeners.get('click')();
    await turn();
    await f.controller.loadAiring({ fromTitle: true });
    assert.match(f.byId('airing-season-state').textContent, /Refreshing saved ongoing titles/);
    f.deps.state[preference] = !f.deps.state[preference];
    delayed.resolve(ready(10, 12));
    await turn();
    const notice = f.byId('airing-season-state');
    const retry = notice.children.find(node => node.tag === 'button');
    assert.equal(retry?.textContent, 'Retry ongoing titles');
    assert.deepEqual(reads, [0, 12, 0, 0], 'starts the changed preference scope at the first page');
    retry.listeners.get('click')();
    await turn();
    assert.equal(list.children[0].querySelector('.poster-copy').children[0].textContent, 'Ongoing 3');
    list.nextSibling.children.find(node => node.tag === 'button').listeners.get('click')();
    await turn();
    assert.equal(list.children[1].querySelector('.poster-copy').children[0].textContent, 'Ongoing 4');
    assert.deepEqual(reads, [0, 12, 0, 0, 0, 12]);
  });
}

test('one Library entry keeps its foreground refresh across duplicate navigation events', async () => {
  const reads = [];
  const page = Promise.withResolvers();
  const f = createBrowseFixture({ restoreRoutePosition() {}, api: (url, options) => {
    reads.push({ url, options });
    return page.promise;
  } });
  const first = f.controller.loadLibrary(false, null, { freshNavigation: true });
  await f.controller.loadLibrary();
  assert.equal(reads.length, 1);
  assert.equal(reads[0].options.catalogueForeground, true);
  page.resolve({ items: [], nextAfterAnidbId: null });
  await first;
  assert.equal(f.deps.state.libraryLoaded, true);
});

test('one-page Airing Back retains focusable nodes until the refreshed lists arrive', async () => {
  const ong = Promise.withResolvers(), week = Promise.withResolvers();
  let returning = false;
  const f = createBrowseFixture({ location: { hash: '#/airing' },
    ensureTrackingPreferences: async () => ({ mode: 'all', trackedAnidbIds: [] }),
    renderTrackedTitles() {}, restoreRoutePosition() {},
    markAdult: node => node, trackedCard: node => node,
    titleLabel: item => f.deps.element('strong', item.title),
    posterImage: () => f.deps.element('img'),
    api: async (url, options) => {
      if (url === '/api/airing') return returning ? week.promise : {
        state: 'ready', week: '2026-W49', items: [{ anidbId: 41, title: 'Weekly' }],
      };
      if (returning) {
        assert.equal(options.catalogueForeground, true);
        return ong.promise;
      }
      return { state: 'ready', availableTags: [], nextAfter: null,
        items: [{ anidbId: 42, title: 'Ongoing' }] };
    },
  });
  f.byId('airing-form').querySelector = () => f.deps.element();
  await f.controller.loadAiring();
  const ongoing = f.byId('airing-season-list'), weekly = f.byId('airing-list');
  const before = [ongoing.children[0], weekly.children[0]];
  returning = true;
  const reopening = f.controller.loadAiring({ fromTitle: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([ongoing.children[0], weekly.children[0]], before);
  ong.resolve({ state: 'ready', availableTags: [], nextAfter: null,
    items: [{ anidbId: 43, title: 'New ongoing' }] });
  week.resolve({ state: 'ready', week: '2026-W49',
    items: [{ anidbId: 44, title: 'New weekly' }] });
  await reopening;
  assert.notEqual(ongoing.children[0], before[0]);
  assert.notEqual(weekly.children[0], before[1]);
});

for (const change of ['replacement', 'withdrawal', 'moved focus']) {
  test(`Airing Back restores focused list controls after ${change}`, async () => {
    const refresh = Promise.withResolvers();
    const body = {}, outside = {};
    const focused = [];
    let returning = false;
    const item = (anidbId, title) => ({ anidbId, title });
    const saved = [item(41, 'First'), item(42, 'Selected'), item(43, 'Next'), item(44, 'Last')];
    const page = items => ({ state: 'ready', availableTags: [], nextAfter: null, items });
    const f = createBrowseFixture({ location: { hash: '#/airing' },
      ensureTrackingPreferences: async () => ({ mode: 'library', trackedAnidbIds: [] }),
      renderTrackedTitles() {}, restoreRoutePosition() {}, markAdult: node => node,
      trackedCard: (card, entry) => {
        const row = f.deps.element('div');
        row.dataset.anidbId = String(entry.anidbId);
        row.append(card);
        row.querySelector = () => card;
        card.closest = () => entry.anidbId === 43 ? { hidden: true } : null;
        card.focus = options => { focused.push([entry.anidbId, options]); f.deps.document.activeElement = card; };
        const remove = row.remove.bind(row);
        row.remove = () => {
          if (row.contains(f.deps.document.activeElement)) f.deps.document.activeElement = body;
          remove();
        };
        return row;
      },
      titleLabel: () => f.deps.element('strong'), posterImage: () => f.deps.element('img'),
      api: async url => url === '/api/airing' ? { state: 'ready', week: '2026-W49', items: [] }
        : returning ? refresh.promise : page(saved),
    });
    f.byId('airing-form').querySelector = () => f.deps.element();
    f.deps.document.body = body;
    await f.controller.loadAiring();
    const list = f.byId('airing-season-list');
    const selected = list.children[1].children[0];
    f.deps.document.activeElement = selected;
    returning = true;
    await f.controller.loadAiring({ fromTitle: true });
    assert.equal(f.deps.document.activeElement, selected);
    if (change === 'moved focus') f.deps.document.activeElement = outside;
    refresh.resolve(page(change === 'replacement'
      ? [saved[0], item(42, 'Selected with updated availability'), ...saved.slice(2)]
      : saved.slice(1).filter(entry => entry.anidbId !== 42)));
    await new Promise(resolve => setImmediate(resolve));
    if (change === 'moved focus') {
      assert.equal(f.deps.document.activeElement, outside);
      assert.deepEqual(focused, []);
    } else {
      const expected = change === 'replacement' ? 42 : 44;
      assert.deepEqual(focused, [[expected, { preventScroll: true }]]);
      assert.equal(f.deps.document.activeElement, list.children[1].children[0]);
    }
  });
}

test('a superseded Library response stays stale after leaving and reentering the same hash', async () => {
  const reads = [];
  const location = { hash: '#/library' };
  const f = createBrowseFixture({ location, restoreRoutePosition() {},
    markAdult: node => node, trackedCard: node => node,
    posterImage: () => f.deps.element('img'), titleLabel: item => f.deps.element('strong', item.title),
    api: (_url, options) => {
      const next = Promise.withResolvers();
      reads.push({ ...next, current: options.catalogueCurrent });
      return next.promise;
    },
  });
  const obsolete = f.controller.loadLibrary();
  location.hash = '#/title/1';
  f.controller.leaveLibraryVisit();
  location.hash = '#/library';
  f.controller.leaveLibraryVisit();
  const live = f.controller.loadLibrary(false, null, { freshNavigation: true });
  assert.equal(reads.length, 2);
  assert.equal(reads[0].current(), false);
  assert.equal(reads[1].current(), true);
  reads[1].resolve({ items: [{ anidbId: 2, title: 'Current title' }], nextAfterAnidbId: null });
  await live;
  reads[0].reject(new Error('Obsolete route read was aborted'));
  await obsolete;
  assert.equal(f.byId('library-list').querySelectorAll('.poster-card').length, 1);
  assert.doesNotMatch(f.byId('library-state').textContent, /could not be refreshed/i);
  assert.equal(f.byId('library-state').children.length, 0);
});

test('deep Library Back rechecks the viewport without replaying 48 pages',async t=>{
  const prior=globalThis.IntersectionObserver;
  globalThis.IntersectionObserver=class{observe(){} disconnect(){}};
  t.after(()=>{globalThis.IntersectionObserver=prior});
  let reads=0, withdrawn=false;
  const f=createBrowseFixture({
    api:async url=>{
      reads++;
      const start=Number(new URL(url,'https://fixture.test').searchParams.get('afterAnidbId'));
      const items=[];
      for(let id=start+1;id<=957 && items.length<20;id++){
        if(!withdrawn || id!==952)items.push({anidbId:id,title:'Show '+id,verifiedEpisodeCount:1});
      }
      return {items,nextAfterAnidbId:items.at(-1)?.anidbId<957?items.at(-1).anidbId:null};
    },
    markAdult:node=>node, titleLabel:item=>f.deps.element('span',item.title),
    posterImage:()=>f.deps.element('img'),restoreRoutePosition(){},
    trackedCard:(node,item)=>{
      node.className='tracked-title poster-card';
      node.dataset.anidbId=String(item.anidbId);
      node.getBoundingClientRect=()=>item.anidbId>=948?{top:10,bottom:220}:{top:-300,bottom:-20};
      node.replaceWith=function(next){this.parentNode.insertBefore(next,this);this.remove()};
      return node;
    }
  });
  await f.controller.loadLibrary(false,null,{retryPages:48});
  const list=f.byId('library-list');
  assert.equal(list.children.length,957);
  const before=list.children[0];
  assert.equal(reads,48);
  withdrawn=true;
  await f.controller.loadLibrary(false,null,{fromTitle:true,originId:951});
  assert.ok(reads>=49 && reads<=51);
  assert.equal(list.children[0],before);
  assert.equal(list.children.some(x=>x.dataset.anidbId==='952'),false);
  assert.equal(list.children.length,956);
});
