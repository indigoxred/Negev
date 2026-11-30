import test from 'node:test';import assert from 'node:assert/strict';
import {createBrowseFixture} from './helpers/browse-controller-fixture.mjs';
import {seasonRoute,parseConsumerRoute,browseReturnDestination} from '../src/web/public/consumer-route.mjs';

test('Discover refreshes changed continuation as a ranked list without extra seasonal reads',async t=>{
 const previous=Object.getOwnPropertyDescriptor(globalThis,'IntersectionObserver');globalThis.IntersectionObserver=class{observe(){}disconnect(){}};
 t.after(()=>{if(previous)Object.defineProperty(globalThis,'IntersectionObserver',previous);else delete globalThis.IntersectionObserver;});
 const calls=[];const f=createBrowseFixture({api:async url=>{calls.push(url);return new URL(url,'http://local').searchParams.has('after')?{state:'changed'}:{state:'ready',items:[],nextAfter:18,catalogueRevision:'rank-v1'};},restoreRoutePosition(){}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();
 await f.controller.loadSeasonal(f.controller.seasonChoice(parseConsumerRoute('#/discover')));
 const marker=f.byId('season-list').nextSibling;marker.children.find(n=>n.textContent==='Load more titles').listeners.get('click')();await new Promise(r=>setImmediate(r));assert.equal(calls.length,2);
 marker.children.find(n=>n.textContent==='Refresh this list').listeners.get('click')();await new Promise(r=>setImmediate(r));assert.equal(calls.length,3);
 assert.equal(f.byId('discover-ranked-heading').hidden,false);
 assert.ok(calls.every(url=>{const p=new URL(url,'http://local').searchParams;return p.get('year')==='0'&&p.get('season')==='ALL'&&p.get('status')==='released'&&p.get('sort')==='score_desc';}));
});

test('released choice survives bookmark, return navigation and continuation filters',()=>{
 const href=seasonRoute(0,'ALL',18,{sort:'score_desc',status:'released'});assert.match(href,/status=released/);const route=parseConsumerRoute(href);assert.equal(route.status,'released');assert.equal(browseReturnDestination(route).href,href);assert.equal(parseConsumerRoute('#/discover?year=0&season=ALL&status=invalid').year,undefined);
});

for(const boundary of ['sign-out','filters'])test('late Discover results cannot repopulate after '+boundary,async()=>{
 let finish;const pending=new Promise(r=>finish=r);let reads=0;
 const f=createBrowseFixture({api:()=>++reads===1?pending:Promise.resolve({state:'ready',items:[],nextAfter:null}),restoreRoutePosition(){}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();const choice=f.controller.seasonChoice(parseConsumerRoute('#/discover'));
 const reading=f.controller.loadSeasonal(choice);
 if(boundary==='sign-out'){f.deps.state.user=null;f.deps.sessionResponses.invalidate();}
 else await f.controller.loadSeasonal({...choice,featured:false,year:2020,status:'all'});
 finish({state:'ready',items:[{anidbId:99,title:'Obsolete title'}],nextAfter:null});await reading;
 assert.equal(f.byId('season-list').querySelectorAll('.poster-card').length,0);assert.equal(f.deps.state.searchItems.has(99),false);
});
