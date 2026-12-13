import {createServer} from 'node:http';import {randomBytes} from 'node:crypto';
import {buildUserApp} from '../../src/web/user-app.mjs';

export async function navigationPageServer({checkScript,seasonalItems,libraryItems,libraryUnavailable=false,readCataloguePresence}={}){
 const user={id:1,username:'Fixture',role:'member',sessionVersion:1,adultAllowed:true};
 const item={anidbId:42,title:'Navigation fixture',adult:false,type:'Movie'};let app;
 let weeklyReads = 0;
 let ongoingReads = 0;
 const check=`(async()=>{
  const until=async (stage,test)=>{
   document.documentElement.dataset.navigationFixtureStage=stage;
   for(let i=0;i<850;i++){if(test())return;await new Promise(resolve=>setTimeout(resolve,20));}
   throw Error('Navigation condition timed out at '+stage);
  };
  await until('initial Discover catalogue',()=>document.querySelector('#season-list a.poster-card'));
  const discover=document.querySelector('#season-list a.poster-card');const discoverHref=discover.getAttribute('href');discover.focus();discover.click();
  await until('opening the Discover title',()=>location.hash==='#/title/42'&&document.querySelector('#detail h1')?.textContent==='Navigation fixture');
  const titleFocus=document.activeElement.id;history.back();
  await until('restoring the Discover card focus',()=>location.hash==='#/discover'&&document.activeElement===document.querySelector('#season-list a.poster-card'));
  const discoverReturn=true;location.hash='#/discover?q=fixture';
  await until('first search page and continuation',()=>document.querySelector('#results button'));
  document.querySelector('#results button').click();
  const searchResult=()=>document.querySelector('#results a[href="#/title/42"]');
  await until('second search page',searchResult);
  const result=searchResult(),searchHref=result.getAttribute('href');result.focus();result.click();
  await until('opening the second-page search title',()=>location.hash==='#/title/42'&&document.activeElement.id==='main-content');history.back();
  await until('refreshing both search pages and restoring focus',()=>location.hash==='#/discover?q=fixture'&&searchResult()!==result&&document.activeElement===searchResult());
  const searchReturn=document.querySelectorAll('#results a.result').length===2;
  location.hash='#/library';
  await until('first Library page',()=>document.querySelector('#library-list .poster-card'));
  const libraryResult=()=>document.querySelector('#library-list a[href="#/title/42"]');
  if(!libraryResult())document.querySelector('#library-list .library-page-marker button')?.click();
  await until('second Library page',libraryResult);
  const library=libraryResult();library.focus();library.click();
  await until('opening the second-page Library title',()=>location.hash==='#/title/42'&&document.activeElement.id==='main-content');
  document.querySelector('#back-to-discover').focus();
  document.querySelector('#back-to-discover').click();
  await until('refreshing both paced Library pages and restoring focus',()=>location.hash==='#/library'&&libraryResult()!==library&&document.activeElement===libraryResult());
  const libraryReturn=document.querySelectorAll('#library-list a.poster-card').length===2;
  location.hash='#/airing';
  await until('weekly schedule and ongoing catalogue',()=>document.querySelector('#airing-list button.result')&&document.querySelector('#airing-season-list a.poster-card'));
  document.querySelector('#jump-weekly').click();const weeklyJump=document.activeElement.id==='weekly-title';
  const weekly=document.querySelector('#airing-list button.result'),ongoing=document.querySelector('#airing-season-list a.poster-card');weekly.focus();weekly.click();
  await until('opening the weekly schedule title',()=>location.hash==='#/title/42'&&document.activeElement.id==='main-content');history.back();
  await until('refreshing both Airing lists and restoring focus',()=>{
   const currentWeekly=document.querySelector('#airing-list button.result');
   return location.hash==='#/airing'&&currentWeekly!==weekly&&
    currentWeekly?.textContent.includes('Episode 2')&&document.activeElement===currentWeekly&&
    document.querySelector('#airing-season-state').textContent.includes('AniList ranking.');
  });
  if(document.querySelector('#airing-season-list a.poster-card')!==ongoing)
   throw Error('The unchanged ongoing card lost its DOM identity');
  const weeklyReturn=true;location.hash='#/requests';await until('opening Requests',()=>!document.querySelector('#view-requests').hidden);
  const group=document.querySelector('.request-tabs'),historyButton=group.querySelector('[data-request-tab=history]'),watching=group.querySelector('[data-request-tab=watching]');
  watching.click();const watchingPressed=watching.getAttribute('aria-pressed')==='true'&&historyButton.getAttribute('aria-pressed')==='false'&&!document.querySelector('#request-watching').hidden;
  historyButton.click();const historyPressed=historyButton.getAttribute('aria-pressed')==='true'&&watching.getAttribute('aria-pressed')==='false'&&!document.querySelector('#request-history').hidden;
  const out=document.createElement('pre');out.id='navigation-result';out.hidden=true;out.textContent=JSON.stringify({discoverHref,searchHref,titleFocus,discoverReturn,searchReturn,libraryReturn,weeklyReturn,weeklyJump,role:group.getAttribute('role'),watchingPressed,historyPressed});document.body.append(out);
 })().catch(error=>{const out=document.createElement('pre');out.id='navigation-result';out.textContent='ERROR '+error.message;document.body.append(out);});`;
 const server=createServer(async(req,res)=>{
  try{
   if(req.url==='/navigation-check.js'){res.setHeader('content-type','text/javascript');res.end(checkScript??check);return;}
   const response=await app.inject({url:req.url,method:req.method,headers:{...req.headers,'accept-encoding':'identity'}});
   const headers={...response.headers};delete headers['content-length'];res.writeHead(response.statusCode,headers);
   res.end(new URL(req.url,'http://local').pathname==='/'?response.body.replace('</body>','<script src="/navigation-check.js"></script></body>'):response.rawPayload);
  }catch(error){res.writeHead(500).end(String(error));}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 app=await buildUserApp({accounts:{devices:()=>[{key:'test',current:true,created:1,lastSeen:1}],authenticate:async()=>user,getSessionUser:()=>user,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false,
  getAiringPreferences:()=>({mode:'all',trackedAnidbIds:[42]})},sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,
  submitRequest:async()=>({state:'held'}),readRequest:()=>null,listRequests:()=>({items:[],nextBeforeId:null}),listPendingTitles:()=>({items:[],nextBeforeId:null}),
  titleRegistry:{observe:()=>true},readCataloguePresence,searchTitles:async({page})=>({state:'results',page,total:2,catalogueSource:'fixture',items:[page===1?{...item,anidbId:41,title:'Earlier fixture'}:item]}),
  listLibraryTitles:libraryUnavailable?undefined:async({afterAnidbId})=>libraryItems?{
    state:'current_proofs',items:libraryItems.filter(entry=>entry.anidbId>afterAnidbId).slice(0,20),
    nextAfterAnidbId:libraryItems.filter(entry=>entry.anidbId>afterAnidbId).length>20?afterAnidbId+20:null
  }:({state:'current_proofs',
    items:[{anidbId:afterAnidbId?42:41,title:afterAnidbId?item.title:'Earlier fixture',
      verifiedEpisodeCount:1,lastVerifiedMs:1}],nextAfterAnidbId:afterAnidbId?null:41}),
  listSeasonalTitles:async({year,season,after=0,status})=>seasonalItems?({state:'ready',year,season,sourceDate:'2026-11-30',availableTags:[],
    catalogueRevision:'a'.repeat(64),total:seasonalItems.length,items:seasonalItems.slice(after,after+18),nextAfter:after+18<seasonalItems.length?after+18:null}):
    ({state:'ready',year,season,sourceDate:'2026-11-30',availableTags:[],total:1,items:[{...item,releaseStatus:'FINISHED'}],nextAfter:null,
      ...(status==='ongoing'&&++ongoingReads>1 ? {orderState:'anilist_popular'} : {})}),
  listAiringSchedule:async()=>({state:'ready',week:'2026-W49',checkedMs:1,items:[{...item,scheduledDate:'2026-11-30',episodeNumber:String(++weeklyReads),libraryPresence:{state:'unknown',verifiedEpisodeCount:0}}]}),
  readDisplayMetadata:async()=>({state:'display',...item,restricted:false,description:'Fixture display',tags:[],englishTitle:null}),
  loadDetail:async()=>({state:'details',...item,restricted:false,kind:'movie',page:1,total:0,nextPage:null,episodes:[]}),
  loadRelatedTitles:async()=>({state:'related_titles',anidbId:42,completeness:'unproven',items:[]})});
 return{server,url:origin+'/#/discover',close:async()=>{await app.close();await new Promise(resolve=>server.close(resolve));}};
}
