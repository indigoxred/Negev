import test from 'node:test';import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';
import {episodeLayoutServer} from './helpers/episode-layout-page.mjs';
const browser=findTestBrowser();
for(const width of [360,375,709,1200])test('visible episode rows fit '+width+'px with full upcoming labels',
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
  assert.ok(result.scrollWidth<=result.width,JSON.stringify(result));
  assert.ok(result.check.left>=0&&result.check.right<=result.width&&result.check.width>0);assert.equal(result.check.disabled,false);assert.equal(result.check.focused,true);
  assert.match(result.labels[0],/Upcoming · scheduled 2027-01-15 · episode name unavailable/);assert.match(result.labels[1],/remain readable without horizontal scrolling/);
  assert.deepEqual(result.groups,['Episodes','Season extras']);
  assert.deepEqual(result.supplemental,{closed:true,labels:['Ending 1a','The Next Chapter Preview']});
  assert.equal(result.requestDisabled,true,'upcoming episode request guard remains');
  assert.match(result.paged,/A paged episode/);
  assert.deepEqual(result.episodeCommands,[
   {url:'/api/catalogue/1?page=2',body:null},
   {url:'/api/requests',body:{anidbId:1,scope:'episodes',episodeIds:[2],requestKey:'ui-entry'}},
   {url:'/api/catalogue/1/episodes/1/availability?kind=series',body:null},
  ]);
  assert.match(result.episodeProof,/Playable in Plex/);
  assert.deepEqual(result.reviewedLinks,[['First story','https://example.invalid/a'],['Second story','https://example.invalid/b']]);
  assert.equal(result.groupedNotice,true);
  assert.equal(result.noUnchosenFilm,true);
  assert.deepEqual(result.filmCommand,{url:'/api/requests',
   body:{anidbId:1,scope:'episodes',episodeIds:[82],requestKey:'ui-entry'}});
  assert.equal(result.ownedFilmDisabled,true);
  assert.equal(result.otherFilmEnabled,true);
  assert.deepEqual(result.upperFilmCommand,result.filmCommand);
  assert.equal(result.extrasModal.visible,true);
  assert.ok(result.extrasModal.scrollWidth<=result.extrasModal.width+1,JSON.stringify(result.extrasModal));
  const option=result.extrasModal.option;
  assert.ok(option.left>=0&&option.right<=result.width&&option.scrollWidth<=option.width+1,JSON.stringify(option));
  assert.deepEqual(result.extraCommand,{url:'/api/request-groups',anidbId:1,includeSeason:false,
   extras:[{anidbId:2,episodeId:311}],requestKey:'ui-fixture',releaseMode:'auto',residualMode:'auto'});
  assert.match(result.extrasReceipt,/An OVA with a very long title.*Queued for a separate release/);
  assert.deepEqual(result.seasonCommands,[{url:'/api/requests/seasons',
   seasons:[{anidbId:1,releaseMode:'auto_review',requestKey:'ui-fixture'}]},
  {url:'/api/request-groups',anidbId:1,includeSeason:true,
   extras:[{anidbId:2,episodeId:311}],requestKey:'ui-fixture',releaseMode:'auto',residualMode:'auto'}]);
  assert.match(result.combinedReceipt,/Season request #80.*Queued for a separate release/);
  assert.equal(result.wholeWorkEnabled,true);
  assert.deepEqual(result.wholeWorkCommand,{anidbId:1,includeSeason:false,
   extras:Array.from({length:24},(_,index)=>({anidbId:2,episodeId:500+index})),
   requestKey:'ui-fixture',releaseMode:'auto',residualMode:'auto'});
 }finally{await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
