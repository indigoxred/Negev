import test from 'node:test';import assert from 'node:assert/strict';
import {runNavigationBrowser} from './helpers/discover-window.mjs';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';import {navigationPageServer} from './helpers/navigation-page.mjs';
const browser=findTestBrowser();
test('Discover renders only its top-rated catalogue with released default',
 {skip:browser?false:browserSkipReason},async()=>{
 const fixture=await navigationPageServer({checkScript:`(async()=>{const until=async f=>{for(let i=0;i<800;i++){if(f())return;await new Promise(r=>setTimeout(r,20));}throw Error('Timed out');};await until(()=>document.querySelector('#season-list a.poster-card'));const out=document.createElement('pre');out.id='discover-check';out.textContent=JSON.stringify({current:Boolean(document.querySelector('#discover-current-season')),top:!document.querySelector('#discover-ranked-heading').hidden,release:document.querySelector('#season-status').value,main:document.querySelectorAll('#season-list .poster-card').length,shelf:document.querySelectorAll('#discover-current-list .poster-card').length,overflow:document.documentElement.scrollWidth>innerWidth});document.body.append(out);})().catch(error=>{const out=document.createElement('pre');out.id='discover-check';out.textContent='ERROR '+error.message;document.body.append(out);});`}),profile=await mkdtemp(path.join(tmpdir(),'negev-navigation-'));
 try{
  // Virtual timers can expire before the fixture server answers real HTTP reads.
  const result=await runNavigationBrowser(browser,profile,new URL(fixture.url),{viewport:'800,600'});
  assert.equal(result.current,false);assert.equal(result.top,true);assert.equal(result.release,'released');assert.equal(result.main,1);assert.equal(result.shelf,0);assert.equal(result.overflow,false);
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
