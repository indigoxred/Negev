import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowseFixture } from './helpers/browse-controller-fixture.mjs';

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
