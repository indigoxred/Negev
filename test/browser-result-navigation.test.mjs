import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';import {navigationPageServer} from './helpers/navigation-page.mjs';
import {runNavigationBrowser} from './helpers/discover-window.mjs';
const browser=findTestBrowser();
test('actual app links, title focus, back-to-result focus and Requests button states work together',
 {skip:browser?false:browserSkipReason},async()=>{
 const fixture=await navigationPageServer(),profile=await mkdtemp(path.join(tmpdir(),'negev-navigation-'));
 const reads=[];
 fixture.server.on('request',req=>{
  if(req.url.startsWith('/api/')&&!req.url.startsWith('/api/catalogue/posters/'))reads.push(req.url);
 });
 try{
  const result=await runNavigationBrowser(browser,profile,new URL(fixture.url),{resultId:'navigation-result',reads});
  assert.deepEqual(result,
   {discoverHref:'#/title/42',searchHref:'#/title/42',titleFocus:'main-content',discoverReturn:true,searchReturn:true,libraryReturn:true,weeklyReturn:true,weeklyJump:true,role:'group',watchingPressed:true,historyPressed:true});
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});

for(const viewport of ['375,812','1360,810'])test('manage devices, weekly date jump and Library scope '+viewport,
 {skip:browser?false:browserSkipReason},async()=>{
 const checkScript=`(async()=>{
   const until=async fn=>{for(let n=0;n<400;n++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,20))}throw Error('Stage '+location.hash)};
   const by=id=>document.getElementById(id);
   const output=document.createElement('pre');output.id='scope-result';output.hidden=true;
   try{
    await until(()=>document.querySelector('#season-list a.poster-card'));
    by('identity').open=true;
    by('manage-devices').click();
    await until(()=>by('active-devices').textContent.includes('This device'));
    const opened=by('manage-account').open;
    by('close-management').click();
    location.hash='#/airing';
    await until(()=>by('week-days').firstElementChild);
    by('week-days').firstElementChild.click();
    const focused=document.activeElement.classList.contains('day-heading');
    location.hash='#/library';
    await until(()=>!by('view-library').hidden);
    if (by('verified-only')) throw Error('Library must always use verified results');
    by('library-query').value='fixture';
    by('library-search-button').click();
    await until(()=>by('library-search-results').dataset.complete==='true');
    output.textContent=JSON.stringify({opened,focused});
   }catch(e){output.textContent='ERROR '+e.message}
   document.body.append(output);
 })()`;
 const fixture=await navigationPageServer({checkScript}),profile=await mkdtemp(path.join(tmpdir(),'negev-scope-'));
 const reads=[];
 fixture.server.on('request',req=>reads.push(req.url));
 try{
   const result=await runNavigationBrowser(browser,profile,new URL(fixture.url),{resultId:'scope-result',viewport,reads});
   assert.deepEqual(result,{opened:true,focused:true});
   assert.ok(reads.includes('/api/catalogue/search?q=fixture&library=1'));
 }finally{await fixture.close();await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});
