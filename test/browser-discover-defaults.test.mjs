import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';import {navigationPageServer} from './helpers/navigation-page.mjs';
const browser=findTestBrowser();
test('Discover renders separate current-season and top-rated sections with released default',
 {skip:browser?false:browserSkipReason},async()=>{
 const fixture=await navigationPageServer({checkScript:`(async()=>{const until=async f=>{for(let i=0;i<800;i++){if(f())return;await new Promise(r=>setTimeout(r,20));}throw Error('Timed out');};await until(()=>document.querySelector('#season-list a.poster-card')&&document.querySelector('#discover-current-list a.poster-card'));const out=document.createElement('pre');out.id='discover-check';out.textContent=JSON.stringify({current:document.querySelector('#discover-current-heading').textContent,top:!document.querySelector('#discover-ranked-heading').hidden,release:document.querySelector('#season-status').value,main:document.querySelectorAll('#season-list .poster-card').length,shelf:document.querySelectorAll('#discover-current-list .poster-card').length,overflow:document.documentElement.scrollWidth>innerWidth});document.body.append(out);})().catch(error=>{const out=document.createElement('pre');out.id='discover-check';out.textContent='ERROR '+error.message;document.body.append(out);});`}),profile=await mkdtemp(path.join(tmpdir(),'negev-navigation-'));
 try{
  const html=await new Promise((resolve,reject)=>{
   const child=spawn(browser,['--headless=new','--no-first-run','--disable-gpu','--disable-dev-shm-usage','--no-sandbox',
    '--user-data-dir='+profile,'--virtual-time-budget=30000','--dump-dom',fixture.url],{stdio:['ignore','pipe','ignore']});
   let output='';const timer=setTimeout(()=>{child.kill();reject(Error('Navigation browser timed out'));},45000);
   child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>output+=chunk);child.on('error',error=>{clearTimeout(timer);reject(error);});
   child.on('close',code=>{clearTimeout(timer);code===0?resolve(output):reject(Error('Browser exited '+code));});
  });
  const match=/<pre id="discover-check"[^>]*>([^<]+)<\/pre>/.exec(html);assert.ok(match,'real browser completed navigation sequence');
  assert.ok(!match[1].startsWith('ERROR'),match[1]);const result=JSON.parse(match[1].replaceAll('&quot;','"'));
  assert.match(result.current,/This season/);assert.equal(result.top,true);assert.equal(result.release,'released');assert.equal(result.main,1);assert.equal(result.shelf,1);assert.equal(result.overflow,false);
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true});}
});
