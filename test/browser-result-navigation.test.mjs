import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';import {navigationPageServer} from './helpers/navigation-page.mjs';
const browser=findTestBrowser();
test('actual app links, title focus, back-to-result focus and Requests button states work together',
 {skip:browser?false:browserSkipReason},async()=>{
 const fixture=await navigationPageServer(),profile=await mkdtemp(path.join(tmpdir(),'negev-navigation-'));
 try{
  const html=await new Promise((resolve,reject)=>{
   const child=spawn(browser,['--headless=new','--no-first-run','--disable-gpu','--disable-dev-shm-usage','--no-sandbox',
    '--user-data-dir='+profile,'--virtual-time-budget=30000','--dump-dom',fixture.url],{stdio:['ignore','pipe','ignore']});
   let output='';const timer=setTimeout(()=>{child.kill();reject(Error('Navigation browser timed out'));},45000);
   child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>output+=chunk);child.on('error',error=>{clearTimeout(timer);reject(error);});
   child.on('close',code=>{clearTimeout(timer);code===0?resolve(output):reject(Error('Browser exited '+code));});
  });
  const match=/<pre id="navigation-result"[^>]*>([^<]+)<\/pre>/.exec(html);assert.ok(match,'real browser completed navigation sequence');
  assert.ok(!match[1].startsWith('ERROR'),match[1]);assert.deepEqual(JSON.parse(match[1].replaceAll('&quot;','"')),
   {discoverHref:'#/title/42',searchHref:'#/title/42',titleFocus:'main-content',discoverReturn:true,searchReturn:true,libraryReturn:true,weeklyReturn:true,weeklyJump:true,role:'group',watchingPressed:true,historyPressed:true});
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true});}
});
