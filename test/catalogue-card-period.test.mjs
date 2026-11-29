import test from 'node:test';import assert from 'node:assert/strict';
import {createBrowseFixture} from './helpers/browse-controller-fixture.mjs';

test('source-supported years populate both pickers and future cards visibly say Upcoming',async()=>{
 const item={anidbId:42,title:'Future title',adult:false,type:'TV Series',year:2029,season:'WINTER',releaseStatus:'UPCOMING'};
 const f=createBrowseFixture({api:async()=>({state:'ready',items:[item],availableYears:[2029,1980],nextAfter:null}),
  markAdult:node=>node,posterImage:()=>f.deps.element('img'),titleLabel:()=>f.deps.element('strong','Future title'),trackedCard:node=>node,restoreRoutePosition:()=>{}});
 f.byId('season-form').querySelector=()=>f.deps.element();f.byId('airing-year').value='1980';
 await f.controller.loadSeasonal({year:2029,season:'WINTER',after:0,kind:'all',tag:'',sort:'newest'});
 for(const id of ['season-year','airing-year'])assert.deepEqual(f.byId(id).children.map(x=>x.value),['0','2029','1980']);
 assert.equal(f.byId('season-year').value,'2029');assert.equal(f.byId('airing-year').value,'1980');
 const card=f.byId('season-list').querySelector('.poster-card');assert.equal(card.querySelector('.upcoming-label').textContent,'Upcoming');
 assert.ok(card.querySelectorAll('*').some(x=>x.textContent==='TV Series · Winter 2029'));
});
test('released cards keep their catalogue period without an Upcoming claim',async()=>{
 const item={anidbId:42,title:'Released title',adult:false,type:'Movie',year:2020,season:'SPRING',releaseStatus:'FINISHED'};
 const f=createBrowseFixture({api:async()=>({state:'ready',items:[item],availableYears:[2020],nextAfter:null}),
  markAdult:node=>node,posterImage:()=>f.deps.element('img'),titleLabel:()=>f.deps.element('strong','Released title'),trackedCard:node=>node,restoreRoutePosition:()=>{}});
 f.byId('season-form').querySelector=()=>f.deps.element();await f.controller.loadSeasonal({year:0,season:'ALL',after:0,kind:'all',tag:'',sort:'newest'});
 const card=f.byId('season-list').querySelector('.poster-card');assert.equal(card.querySelector('.upcoming-label'),null);
 assert.ok(card.querySelectorAll('*').some(x=>x.textContent==='Movie · Spring 2020'));
});
test('catalogue years do not undo a newer filter choice made during a read',async()=>{
 let finish;const pending=new Promise(resolve=>finish=resolve);
 const f=createBrowseFixture({api:()=>pending,restoreRoutePosition:()=>{}});f.byId('season-form').querySelector=()=>f.deps.element();
 const reading=f.controller.loadSeasonal({year:2026,season:'ALL',after:0,kind:'all',tag:'',sort:'newest'});
 f.byId('season-year').value='1980';finish({state:'ready',items:[],availableYears:[2029,2026,1980],nextAfter:null});await reading;
 assert.equal(f.byId('season-year').value,'1980');
});
