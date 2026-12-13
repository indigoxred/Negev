import test from 'node:test';
import assert from 'node:assert/strict';
import * as controller from '../src/web/public/request-controller.mjs';
import * as related from '../src/web/public/detail-related.mjs';
test('separate visits to one route keep independent boundaries and clear on sign out',()=>{
 const visits=controller.createRequestVisits();
 const history={state:null,replaceState(s){this.state=s}};
 visits.enter(history);const first=history.state;
 const selection={scope:'mine',watching:true,link:'#/requests/88',y:1024,pages:{watching:18}};
 visits.leave(selection);selection.pages.watching=7;
 history.state=null;visits.enter(history);const second=history.state;
 visits.leave({scope:'all',watching:false,y:160,link:'#/requests/86'});
 history.state=first;const original=visits.enter(history);
 assert.equal(original.pages.watching,18);assert.equal(original.link,'#/requests/88');assert.equal(original.y,1024);
 history.state=second;assert.equal(visits.enter(history).link,'#/requests/86');
 visits.clear();assert.equal(visits.enter(history),null);
});
test('mounted shelf retries a pending card on renewed demand but stops after success',async()=>{
 let calls=0;
 const check=related.createCardReader(async()=>({state:++calls===1?'detail_pending':'details'}),()=>{});
 await Promise.all([check(42),check(42)]);assert.equal(calls,1);
 await check(42);await check(42);assert.equal(calls,2);
});

import * as browser from './helpers/browser-executable.mjs';
test('a partially written Chromium endpoint cannot end the readiness wait',()=>{
 for(const value of ['', '0','65536','12x','-1','1234'])assert.equal(browser.debugPort(value),null);
 assert.equal(browser.debugPort('9222\n/devtools/browser/123'),9222);
});
