import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';
import {navigationPageServer} from './helpers/navigation-page.mjs';
import {liveScenario} from './helpers/live-availability-scenario.mjs';

const browser=findTestBrowser();
test('visible Library reconciles in place through arrivals, loss, recovery, filtering and navigation',
  {skip:browser?false:browserSkipReason},async()=>{
    const server=await navigationPageServer({checkScript:'('+liveScenario.toString()+')()'});
    const profile=await mkdtemp(path.join(tmpdir(),'negev-live-library-'));
    try {
      const {stdout}=await promisify(execFile)(browser,['--headless=new','--no-first-run','--disable-gpu',
        '--disable-dev-shm-usage','--no-sandbox','--user-data-dir='+profile,
        '--virtual-time-budget=30000','--dump-dom',server.url],{timeout:60000,maxBuffer:8*1024*1024});
      const text=stdout.match(/<pre id="availability-test">([^<]+)<\/pre>/)?.[1];
      assert.ok(text && !text.startsWith('ERROR'), text ?? 'browser scenario timed out');
      const result=JSON.parse(text.replaceAll('&quot;','"'));
      assert.ok(result.badgesAndMembership&&result.failureRecovery&&result.visibilityFilterSearch&&result.navigation&&result.detail);
      assert.equal(result.deep.cards,400);
      assert.equal(result.deep.reads,1);
      assert.ok(result.drawMs.length>0);
    } finally {
      await server.close();
      await rm(profile,{recursive:true,force:true});
    }
  });
