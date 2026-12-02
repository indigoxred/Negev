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
