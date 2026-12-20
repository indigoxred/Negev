import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {runNavigationBrowser} from './helpers/discover-window.mjs';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';
import {navigationPageServer} from './helpers/navigation-page.mjs';
import {liveScenario} from './helpers/live-availability-scenario.mjs';

async function lateWatch({el,row,set,refresh,wait,advance,detail,posts}){
  let state='import_identity_waiting';
  set([row(42,2)],12);
  detail(()=>{
    const episodes=Array.from({length:12},(_,i)=>({
      id:101+i,number:i+1,type:'Episode',title:'Story '+(i+1),
      airDate:i===11?'2099-01-01':'2020-01-01',
      availability:[3,10].includes(i)?'available':'unknown',
      ...([3,9,10,11].includes(i)?{}:{existingRequest:{requestId:12,state:i===4?state:'waiting_release'}})
    }));
    return {state:'details',anidbId:42,title:'Fixture 42',kind:'series',
      restricted:false,requestsOpen:true,activeWatchRequestId:12,futureEpisodesMonitored:true,
      page:1,nextPage:null,total:12,episodeCount:12,releaseState:'airing',scheduleAsOf:'2026-01-01',
      regularSeason:{total:12,verified:2},regularSchedule:{total:12,aired:11,verifiedAired:2,upcoming:1,undated:0},
      regularEpisodeGaps:{aired:[1,2,3,5,6,7,8,9,10]},episodes};
  });
  location.hash='#/title/42';
  await wait('review',()=>el('.missing-review:not([hidden])'));
  el('.missing-review').click();
  const list=()=>el('.missing-review-list:not([hidden])');
  await wait('outstanding',()=>list()?.children.length===9);
  const before=list().textContent;
  const links=list().querySelectorAll('a[href*="requestId=12"]').length;
  state='downloading';
  advance();advance();advance();advance();advance();refresh();
  await wait('episode-only status change',()=>list()?.textContent.includes('Downloading'));
  const after=list().textContent;
  for (const [step,label] of [['identifying','awaiting episode identification'],
    ['identification_review','identification needs attention'],['import_unverified','Waiting for Plex verification']]) {
    state=step;
    for(let i=0;i<5;i++) advance();
    refresh();
    await wait(step,()=>list()?.textContent.includes(label));
  }
  return {before,after,links,posts:posts(),
    trace:JSON.parse(el('.availability-evidence').dataset.availabilityHistory)};
}
const browser=findTestBrowser();
test('monitored catch-up review shows individual claims without submitting a season',
  {skip:browser?false:browserSkipReason},async()=>{
    const server=await navigationPageServer({checkScript:'('+liveScenario.toString()+')('+lateWatch.toString()+')'});
    const profile=await mkdtemp(path.join(tmpdir(),'negev-late-watch-'));
    try{
      const result=await runNavigationBrowser(browser,profile,new URL(server.url),{
        viewport:'800,800',resultId:'availability-test'});
      assert.equal(result.posts,0);
      assert.equal(result.links,8);
      assert.deepEqual(JSON.parse(result.trace.at(-1).signature),['current',2,12,2,12,false]);
      assert.match(result.before,/Episode 10 · Outside your current request/);
      assert.match(result.before,/Episode 5 · Checking downloaded file/);
      assert.doesNotMatch(result.before,/Episode 12/);
      assert.doesNotMatch(result.after,/Checking downloaded file/);
      assert.match(result.after,/Episode 1 · Awaiting a suitable release/);
    }finally{await server.close();await rm(profile,{recursive:true,force:true,maxRetries:5});}
  });
