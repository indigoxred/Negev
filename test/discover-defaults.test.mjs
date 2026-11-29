import test from 'node:test';import assert from 'node:assert/strict';
import {createBrowseFixture} from './helpers/browse-controller-fixture.mjs';
import {seasonRoute,parseConsumerRoute,browseReturnDestination} from '../src/web/public/consumer-route.mjs';
test('Discover default requests released top rated catalogue and a separate current-season shelf',async()=>{
 const calls=[];const f=createBrowseFixture({now:()=>Date.UTC(2026,10,30),api:async url=>{calls.push(new URL(url,'http://local'));return{state:'ready',items:[],nextAfter:null};},restoreRoutePosition:()=>{}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();
 const choice=f.controller.seasonChoice(parseConsumerRoute('#/discover'));assert.equal(choice.sort,'score_desc');assert.equal(choice.status,'released');
 await f.controller.loadSeasonal(choice);assert.equal(calls.length,2);
 assert.ok(calls.every(url=>url.searchParams.get('status')==='released'));
 assert.ok(calls.some(url=>url.searchParams.get('year')==='2026'&&url.searchParams.get('season')==='FALL'));
 assert.ok(calls.some(url=>url.searchParams.get('year')==='0'&&url.searchParams.get('sort')==='score_desc'));
 assert.equal(f.byId('discover-current-season').hidden,false);
});
test('released choice survives bookmark, return navigation and continuation filters',()=>{
 const href=seasonRoute(0,'ALL',18,{sort:'score_desc',status:'released'});assert.match(href,/status=released/);
 const route=parseConsumerRoute(href);assert.equal(route.status,'released');assert.equal(browseReturnDestination(route).href,href);
 assert.equal(parseConsumerRoute('#/discover?year=0&season=ALL&status=invalid').year,undefined);
});
test('late current-season shelf cannot render after sign-out',async()=>{
 let finish;const pending=new Promise(resolve=>finish=resolve);
 const f=createBrowseFixture({api:url=>url.includes('year=0')?Promise.resolve({state:'ready',items:[],nextAfter:null}):pending,restoreRoutePosition:()=>{}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();
 const reading=f.controller.loadSeasonal({...f.controller.seasonChoice(parseConsumerRoute('#/discover'))});
 f.deps.state.user=null;f.deps.sessionResponses.invalidate();finish({state:'ready',items:[{anidbId:99}],nextAfter:null});await reading;
 assert.equal(f.byId('discover-current-list').children.length,0);
});

test('ready main results render while a slow current-season shelf is still pending',async()=>{
 let finish;const pending=new Promise(resolve=>finish=resolve);const f=createBrowseFixture({api:url=>url.includes('year=0')?Promise.resolve({state:'ready',items:[],nextAfter:null}):pending,restoreRoutePosition:()=>{}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();
 let done=false;const read=f.controller.loadSeasonal(f.controller.seasonChoice(parseConsumerRoute('#/discover'))).then(()=>done=true);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(done,true,'the main page must not await the shelf');
 finish({state:'ready',items:[],nextAfter:null});await read;
});

test('main catalogue pagination does not cancel a pending current-season shelf',async()=>{
 let finish;const pending=new Promise(resolve=>finish=resolve);const f=createBrowseFixture({api:(url,options)=>url.includes('year=0')?Promise.resolve({state:'ready',items:[],nextAfter:null}):pending.then(page=>{if(!options.catalogueCurrent())throw Error('superseded');return page;}),restoreRoutePosition:()=>{}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();const choice=f.controller.seasonChoice(parseConsumerRoute('#/discover'));
 await f.controller.loadSeasonal(choice);await f.controller.loadSeasonal({...choice,featured:false,after:18},0,{marker:f.deps.element(),showError(){}});
 finish({state:'ready',items:[],nextAfter:null});await new Promise(resolve=>setImmediate(resolve));assert.equal(f.byId('discover-current-state').textContent,'No verified released titles to show yet.');
});

test('changing filters still discards the old seasonal shelf after pagination generations are separated',async()=>{
 let finish;const pending=new Promise(resolve=>finish=resolve);const f=createBrowseFixture({api:url=>url.includes('year=0')?Promise.resolve({state:'ready',items:[],nextAfter:null}):pending,restoreRoutePosition:()=>{}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();const choice=f.controller.seasonChoice(parseConsumerRoute('#/discover'));await f.controller.loadSeasonal(choice);
 await f.controller.loadSeasonal({...choice,featured:false,status:'all'});finish({state:'ready',items:[{anidbId:99,title:'Old title'}],nextAfter:null});await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.byId('discover-current-season').hidden,true);assert.equal(f.byId('discover-current-list').children.length,0);assert.equal(f.byId('discover-current-state').textContent,'');assert.equal(f.deps.state.searchItems.has(99),false);
});
