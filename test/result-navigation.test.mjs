import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import {createSearchCard} from '../src/web/public/search-card.mjs';
import {createBrowseFixture} from './helpers/browse-controller-fixture.mjs';

test('search results are real title links and unchecked results remain metadata-free',()=>{
 const f=createBrowseFixture();let posters=0;
 const card=createSearchCard({...f.deps,markAdult:node=>node,posterImage:()=>{posters++;return f.deps.element('img');},
  publicPresenceBadge:()=>f.deps.element(),titleLabel:()=>f.deps.element('strong','Title'),trackedCard:node=>node});
 const result=card.searchResultCard({anidbId:42,title:'Title',adult:false},false);
 assert.equal(result.tag,'a');assert.equal(result.href,'#/title/42');assert.equal(result.listeners.has('click'),false,'native modified clicks remain available');
 const unknown=card.searchResultCard({anidbId:43},false);assert.equal(unknown.tag,'div');assert.equal(unknown.href,undefined);assert.equal(posters,1);
});
test('Discover catalogue cards provide native links and retain metadata before navigation',async()=>{
 const item={anidbId:42,title:'Title',type:'TV Series',adult:false};
 const f=createBrowseFixture({api:async()=>({state:'ready',items:[item],nextAfter:null}),markAdult:node=>node,
  posterImage:()=>f.deps.element('img'),titleLabel:()=>f.deps.element('strong','Title'),trackedCard:node=>node,restoreRoutePosition:()=>{}});
 f.byId('season-form').querySelector=()=>f.deps.element();
 await f.controller.loadSeasonal({year:0,season:'ALL',after:0,kind:'all',tag:'',sort:'newest'});
 const card=f.byId('season-list').querySelector('.poster-card');assert.ok(card);assert.equal(card.tag,'a');assert.equal(card.href,'#/title/42');
 assert.equal(f.deps.state.searchItems.get(42).title,'Title');
});
test('Requests status views expose a pressed-button group rather than incomplete tabs',async()=>{
 const html=await readFile(new URL('../src/web/public/index.html',import.meta.url),'utf8');
 const group=/<div class="request-tabs"([^>]+)>([\s\S]*?)<\/div>/.exec(html);assert.ok(group);
 assert.match(group[1],/role="group"/);assert.doesNotMatch(group[1],/tablist/);
 assert.match(group[2],/data-request-tab="history" aria-pressed="true"/);assert.match(group[2],/data-request-tab="watching" aria-pressed="false"/);
 assert.doesNotMatch(group[2],/aria-selected/);
});
