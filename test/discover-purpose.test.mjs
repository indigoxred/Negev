import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowseFixture} from './helpers/browse-controller-fixture.mjs';
import {parseConsumerRoute} from '../src/web/public/consumer-route.mjs';

test('default Discover fetches only the released top-rated catalogue, without a seasonal shelf',async()=>{
 const calls=[];const f=createBrowseFixture({api:async url=>{calls.push(new URL(url,'http://local'));return{state:'ready',items:[],nextAfter:null};},restoreRoutePosition(){}});
 f.deps.location.hash='#/discover';f.byId('season-form').querySelector=()=>f.deps.element();
 await f.controller.loadSeasonal(f.controller.seasonChoice(parseConsumerRoute('#/discover')));
 assert.equal(calls.length,1,'Discover must not fetch a second seasonal shelf');
 const params=calls[0].searchParams;assert.equal(params.get('year'),'0');assert.equal(params.get('season'),'ALL');assert.equal(params.get('sort'),'score_desc');assert.equal(params.get('status'),'released');
 assert.equal(f.byId('discover-ranked-heading').hidden,false);
});
