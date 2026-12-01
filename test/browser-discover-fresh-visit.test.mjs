import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';import {navigationPageServer} from './helpers/navigation-page.mjs';
import {checkDiscoverWindow} from './helpers/discover-window.mjs';
const browser=findTestBrowser();
for(const origin of ['library','discover-title','library-title'])for(const destination of ['main-nav','brand'])
test('fresh Discover visit refreshes its catalogue from '+origin+' via '+destination,
 {skip:browser?false:browserSkipReason},async()=>{
 const items=[{anidbId:42,title:'Original entry',adult:false,type:'Movie',releaseStatus:'FINISHED'}];
 const checkScript=`(async()=>{
  const until=async f=>{for(let i=0;i<600;i++){if(f())return;await new Promise(r=>setTimeout(r,20));}throw Error('Fresh navigation timed out');};
  await until(()=>document.querySelector('#season-list a.poster-card'));
  const before=document.querySelector('#season-list a.poster-card').textContent;
  ${origin==='library'?`
   document.querySelector('#main-nav a[href="#/library"]').click();
   await until(()=>!document.querySelector('#view-library').hidden&&document.querySelector('#library-state').textContent.includes('could not'));
  `:origin==='library-title'?`
   location.hash='#/library?q=fixture';
   await until(()=>document.querySelector('#library-search-results a.result'));
   document.querySelector('#library-search-results a.result').click();
  `:`document.querySelector('#season-list a.poster-card').click();`}
  ${origin.endsWith('title')?`await until(()=>location.hash==='#/title/42'&&document.querySelector('#detail h1'));`:''}
  document.querySelector(${JSON.stringify(destination==='brand'?'.brand':'#main-nav a[href="#/discover"]')}).click();
  await until(()=>document.querySelector('#season-list a.poster-card')?.textContent.includes('Updated entry'));
  const out=document.createElement('pre');out.id='discover-check';out.textContent=JSON.stringify({before,after:document.querySelector('#season-list a.poster-card').textContent,shelf:Boolean(document.querySelector('#discover-current-season'))});document.body.append(out);
 })().catch(error=>{const out=document.createElement('pre');out.id='discover-check';out.textContent='ERROR '+error.message;document.body.append(out);});`;
 const fixture=await navigationPageServer({seasonalItems:items,checkScript}),profile=await mkdtemp(path.join(tmpdir(),'negev-navigation-'));
 let reads=0;
 fixture.server.on('request',req=>{
  if(req.url.startsWith('/api/seasons'))reads++;
  if(req.url.startsWith('/api/library')||req.url.startsWith('/api/catalogue/42/'))items[0].title='Updated entry';
 });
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
  assert.match(result.before,/Original entry/);assert.match(result.after,/Updated entry/);assert.equal(result.shelf,false);assert.equal(reads,2);
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true});}
});

for (const [destination, selector, viewport] of [
  ['desktop navigation', '#main-nav a[href="#/discover"]', '1140,480'],
  ['bottom navigation', '#mobile-nav a[href="#/discover"]', '620,480'],
  ['brand', '.brand', '1140,480'],
]) {
  test('fresh Discover via '+destination+' resets deep scroll before the next title and Back',
    { skip: browser ? false : browserSkipReason }, async () => {
      const result = await checkDiscoverWindow(browser, `async () => {
        const oldFirst = cards()[0];
        const link = document.querySelector(${JSON.stringify(selector)});
        if (!link.getClientRects().length) throw Error('Discover link is hidden');
        link.focus({ preventScroll: true });
        link.click();
        await until(() => location.hash === '#/discover' && !document.querySelector('#view-discover').hidden);
        const query = document.querySelector('#discover-query');
        query.focus({ preventScroll: true });
        await until(() => cards()[0] && cards()[0] !== oldFirst);
        await settle();
        const first = cards()[0], fresh = {
          cards: cards().length, y: scrollY, focusKept: document.activeElement === query,
        };
        first.focus({ preventScroll: true });
        first.click();
        await until(() => location.hash === first.getAttribute('href') && document.activeElement.id === 'main-content');
        history.back();
        await until(() => location.hash === '#/discover' && document.activeElement === first);
        await settle();
        return { fresh, back: { cards: cards().length, y: scrollY } };
      }`, { viewport });
      assert.equal(result.before.cards, 54);
      assert.equal(result.before.href, '#/title/45');
      assert.ok(result.before.y > 0);
      assert.deepEqual(result.fresh, { cards: 18, y: 0, focusKept: true });
      assert.deepEqual(result.back, { cards: 18, y: 0 });
      assert.deepEqual(result.reads, [0, 18, 36, 0], 'only a fresh first-page read, with no old-position continuation');
    });
}
