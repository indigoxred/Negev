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
  api:async url=>{calls.push(url);return calls.length===1?{state:'ready',orderState:'score_loading',items:[],availableTags:[],nextAfter:12,catalogueRevision:'a'.repeat(64)}:pending;}});
 f.deps.state.routePage='airing';f.byId('airing-form').querySelector=()=>f.deps.element();
 await f.controller.loadCurrentAiring(f.deps.sessionResponses.current(),f.deps.airingSeasonResponses.current(),1);
 const marker=f.byId('airing-season-list').nextSibling;assert.equal(timers.length,1);
 marker.children.find(x=>x.textContent==='Load more titles').listeners.get('click')();
 await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,2);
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
