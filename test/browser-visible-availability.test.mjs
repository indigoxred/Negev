import test from 'node:test';
import assert from 'node:assert/strict';
import {runNavigationBrowser} from './helpers/discover-window.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';
import {navigationPageServer} from './helpers/navigation-page.mjs';
import {liveScenario} from './helpers/live-availability-scenario.mjs';

import {drafts} from './helpers/visible-drafts.mjs';
import {boundaries} from './helpers/availability-boundaries.mjs';
const browser=findTestBrowser();
for (const [scenario,width] of [[null,800],[null,1600],[boundaries,800],[drafts,1600]])
test(scenario===drafts?'visible search pages and an open extras draft survive roster refresh':scenario?'Library cursor, returning search page and changing episode roster':'visible Library reconciles in place through arrivals, loss, recovery, filtering and navigation at '+width,
  {skip:browser?false:browserSkipReason},async()=>{
    const server=await navigationPageServer({checkScript:'('+liveScenario.toString()+')('+(scenario?.toString()??'')+')'});
    const profile=await mkdtemp(path.join(tmpdir(),'negev-live-library-'));
    try {
      // Native cross-tab locks progress on wall time, outside Chromium's virtual timer.
      const result=await runNavigationBrowser(browser,profile,new URL(server.url),{
        viewport:width===800?'800,600':'1600,1000',resultId:'availability-test'});
      console.log('availability browser metrics '+JSON.stringify(result));
      if(scenario===drafts){
        assert.match(result.last,/12\/12/);
        assert.equal(result.reads,8);
        for (const key of ['same','wide','concurrent','stable','open','kept','focus','remapped','notice'])assert.equal(result[key],true,key);
        return;
      }
      if(scenario){
        const expected=Array.from({length:40},(_,i)=>i+1).filter(n=>n!==20);
        assert.deepEqual(result.first,expected.slice(0,20));
        assert.deepEqual(result.more,expected);
        assert.equal(result.shrank,20);
        assert.ok(result.restored&&result.growth&&result.withdrawn,JSON.stringify(result));
        return;
      }
      assert.ok(result.badgesAndMembership&&result.failureRecovery&&result.visibilityFilterSearch&&result.navigation&&result.detail);
      assert.equal(result.deep.cards,400);
      assert.equal(result.deep.reads,1);
      assert.ok(result.drawMs.length>0);
    } finally {
      await server.close();
      await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:150});
    }
  });
