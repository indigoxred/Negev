import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTestBrowser, browserSkipReason } from './helpers/browser-executable.mjs';
import { adminLayoutServer } from './helpers/admin-layout-page.mjs';

const browser = findTestBrowser();
for (const width of [360,375,390,709,768,1024,1200,1280,1440,1920]) test(`Admin controls fit at ${width}px without hiding actions`,
  {skip:browser?false:browserSkipReason}, async () => {
    const {server,url} = await adminLayoutServer();
    const profile = await mkdtemp(join(tmpdir(),'negev-admin-layout-'));
    try {
      const output = await new Promise((resolve,reject)=>{
        const child=spawn(browser,['--headless=new','--no-first-run','--disable-gpu','--disable-dev-shm-usage',
          '--no-sandbox',`--user-data-dir=${profile}`,`--window-size=${width},900`,
          '--virtual-time-budget=6000','--dump-dom',url+'?width='+width],{stdio:['ignore','pipe','ignore']});
        let html='';const timer=setTimeout(()=>{child.kill();reject(Error('Admin fixture timed out'));},30000);
        child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>html+=chunk);
        child.on('error',error=>{clearTimeout(timer);reject(error);});
        child.on('close',code=>{clearTimeout(timer);code===0?resolve(html):reject(Error('Browser exited '+code));});
      });
      const match=output.match(/<pre id="layout-result"[^>]*>([^<]+)<\/pre>/);
      assert.ok(match,'rendered current Admin controller');
      const result=JSON.parse(match[1].replaceAll('&quot;','"'));
      assert.ok(result.width<=width&&result.width>=width-20,'fixture uses the requested iframe viewport');
      assert.equal(result.missing,true,JSON.stringify(result));
      assert.ok(result.toolbar&&result.paging,JSON.stringify(result));
      assert.deepEqual(result.recovery,['#/requests?requestId=77','#/requests?requestId=78']);
      assert.deepEqual(result.parts,['Part 1','Part 2']);
      assert.ok(result.devices&&result.password&&result.older&&result.newer,JSON.stringify(result));
      assert.equal(result.controls.length,9,'self two, member three, disabled member four actions');
      assert.deepEqual(result.selfControls,['18+ allowed','Reset password']);
      assert.equal(result.aligned,true,'owner/member action columns align');
  assert.ok(result.scrollWidth<=result.width,JSON.stringify(result));
      assert.ok(result.controls.every(box=>box.left>=0&&box.right<=result.width&&box.width>0&&box.height>0),JSON.stringify(result));
      assert.match(result.labels[1],/AnExtremelyLongButValidUsername32/);
    } finally {await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
  });
