import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';import {navigationPageServer} from './helpers/navigation-page.mjs';
const browser=findTestBrowser();
for(const back of ['history','title-link'])test('Discover '+back+' Back retains three loaded pages, originating card focus and continuation',
 {skip:browser?false:browserSkipReason},async()=>{
 const fixture=await navigationPageServer({seasonalItems:Array.from({length:90},(_,i)=>({anidbId:i+1,title:'Return fixture '+(i+1),adult:false,type:'Movie',releaseStatus:'FINISHED'})),checkScript:"(async()=>{\nconst until=async f=>{for(let i=0;i<700;i++){if(f())return;await new Promise(r=>setTimeout(r,20));}throw Error('Return-window condition timed out');};\nlocation.hash='#/discover?year=0&season=ALL&sort=score_desc&status=released';\nconst cards=()=>document.querySelectorAll('#season-list a.poster-card');\nawait until(()=>cards().length>=18);\nwhile(cards().length<54){const count=cards().length;const marker=document.querySelector('#view-discover .browse-page-marker');const more=[...marker?.querySelectorAll('button')??[]].find(b=>b.textContent==='Load more titles');if(more)more.click();await until(()=>cards().length>count);}\nconst before=cards().length,origin=cards()[44],href=origin.getAttribute('href');origin.focus();origin.click();\nawait until(()=>location.hash===href&&document.activeElement.id==='main-content');history.back();\nawait until(()=>location.hash.startsWith('#/discover?')&&document.activeElement.getAttribute('href')===href);\nconst out=document.createElement('pre');out.id='discover-check';out.textContent=JSON.stringify({before,after:cards().length,focused:document.activeElement.getAttribute('href'),href,retained:document.activeElement===origin,continuation:Boolean(document.querySelector('#view-discover .browse-page-marker'))});document.body.append(out);\n})().catch(error=>{const out=document.createElement('pre');out.id='discover-check';out.textContent='ERROR '+error.message;document.body.append(out);});" .replace('history.back();',back==='history'?'history.back();':"document.querySelector('#back-to-discover').click();")}),profile=await mkdtemp(path.join(tmpdir(),'negev-navigation-'));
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
  assert.ok(result.before>=54);assert.equal(result.after,result.before);assert.equal(result.focused,result.href);assert.equal(result.retained,true);assert.equal(result.continuation,true);
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true});}
});
