import test from 'node:test';import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';
import {episodeLayoutServer} from './helpers/episode-layout-page.mjs';
const browser=findTestBrowser();
for(const width of [360,375,709,1200])test('expanded native episode selector fits '+width+'px with full upcoming labels',
 {skip:browser?false:browserSkipReason},async()=>{
 const {server,url}=await episodeLayoutServer(),profile=await mkdtemp(path.join(tmpdir(),'negev-episode-layout-'));
 try{
  const html=await new Promise((resolve,reject)=>{
   const child=spawn(browser,['--headless=new','--no-first-run','--disable-gpu','--disable-dev-shm-usage','--no-sandbox',
    '--user-data-dir='+profile,'--window-size=1280,1000','--virtual-time-budget=6000','--dump-dom',url+'?width='+width],{stdio:['ignore','pipe','ignore']});
   let output='';const timer=setTimeout(()=>{child.kill();reject(Error('Episode layout browser timed out'));},30000);
   child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>output+=chunk);child.on('error',error=>{clearTimeout(timer);reject(error);});
   child.on('close',code=>{clearTimeout(timer);code===0?resolve(output):reject(Error('Browser exited '+code));});
  });
  const match=/<pre id="episode-layout-result"[^>]*>([^<]+)<\/pre>/.exec(html);assert.ok(match,'real episode controls rendered');
  const result=JSON.parse(match[1].replaceAll('&quot;','"'));assert.ok(result.width<=width&&result.width>=width-20);
  assert.ok(result.collapsed<=result.width);assert.ok(result.expanded<=result.width,JSON.stringify(result));
  assert.ok(result.select.left>=0&&result.select.right<=result.width&&result.select.width>0);assert.equal(result.select.disabled,false);assert.equal(result.select.focused,true);
  assert.match(result.labels[0],/Upcoming · scheduled 2027-01-15 · episode name unavailable/);assert.match(result.labels[1],/remain complete inside the native episode selector/);
  assert.equal(result.requestDisabled,true,'upcoming episode request guard remains');
 }finally{await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true});}
});
