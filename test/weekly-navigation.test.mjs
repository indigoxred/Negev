import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import {createBrowseFixture} from './helpers/browse-controller-fixture.mjs';
test('weekly heading describes earliest-per-title schedule and exposes a focusable shortcut target',async()=>{
 const html=await readFile(new URL('../src/web/public/index.html',import.meta.url),'utf8');
 assert.match(html,/<h2 id="weekly-title" tabindex="-1">Titles scheduled this week<\/h2>/);assert.match(html,/One entry per title, showing its earliest scheduled episode this week/);assert.match(html,/id="jump-weekly"[^>]*>Jump to this week/);
});
test('weekly shortcut focuses and scrolls the heading without changing SPA route or issuing reads',()=>{
 const events=[];const f=createBrowseFixture({api:()=>{throw Error('No read')}});f.deps.location.hash='#/airing';f.byId('weekly-title').focus=options=>events.push(['focus',options]);f.byId('weekly-title').scrollIntoView=options=>events.push(['scroll',options]);f.controller.handleWeeklyJump();
 assert.equal(f.deps.location.hash,'#/airing');assert.deepEqual(events,[['focus',{preventScroll:true}],['scroll',{block:'start',behavior:'auto'}]]);
});
