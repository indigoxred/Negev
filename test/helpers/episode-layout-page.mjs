import {createServer} from 'node:http';
import {readFile,readdir} from 'node:fs/promises';
const root=new URL('../../src/web/public/',import.meta.url);

export async function episodeLayoutServer(){
 const allowed=new Set(await readdir(root));for(const name of await readdir(new URL('fonts/',root)))allowed.add('fonts/'+name);
 const page=(await readFile(new URL('index.html',root),'utf8'))
  .replace('<script src="/app.js" type="module"></script>','')
  .replace('</body>',`<pre id="episode-layout-result" hidden>pending</pre><script type="module">
   import {createDetailEpisodeControls} from '/detail-episodes.mjs';
   import {createInstallmentRequestControls} from '/detail-installment-request.mjs';
   import {createSeriesRequestController} from '/series-request-controller.mjs';
   import {makeReleaseActions} from '/release-dialog.mjs';
   import {createResponseEpoch} from '/response-epoch.mjs';
   import {createViewHelpers} from '/view-helpers.mjs';
   const byId=id=>document.getElementById(id),state={user:{id:1,role:'admin'}};
   const {element}=createViewHelpers({byId,state});
   byId('workspace').hidden=false;byId('view-title').hidden=false;byId('session-loading').hidden=true;
   for(const name of ['discover','airing','library','requests','admin'])byId('view-'+name).hidden=true;
   const panel=byId('detail');panel.replaceChildren();
   const episodes=[{id:1,type:'Episode',number:1,title:'Episode 1',airDate:'2027-01-15'},
    {id:2,type:'Special',number:1,title:'An unusually long special title that must remain readable without horizontal scrolling'},
    {id:3,type:'Credit',number:3,title:'Ending 1a'},{id:4,type:'Trailer',number:7,title:'The Next Chapter Preview'}];
   const commands=[];
   const view={confirmRequest:prompt=>prompt.includes("Auto-Pick") && prompt.includes("only this entry"),api:async(url,init)=>{
     if(url.endsWith('/play/1'))return {destinations:[['https://example.invalid/a','https://example.invalid/b']],
       labels:['First story','Second story'],grouped:true};
     commands.push({url,body:init?.body?JSON.parse(init.body):null});
     if(init?.method==='POST')return {requestId:72};
     if(url.endsWith('?page=2'))return {episodes:[{id:5,type:'Episode',number:2,title:'A paged episode'}]};
     return {state:'available'};
    },currentAcquisitionNotice:()=>'',data:{kind:'series',restricted:false,total:4,scheduleAsOf:'2026-11-30'},
    element,isCurrentDetail:()=>true,item:{anidbId:1},loadRequests(){},message(){},notReleased:false,
    pager:{episodes,nextPage:2,append(page){episodes.push(...page.episodes);this.nextPage=null;return {state:'appended',episodes:page.episodes};}},
    panel,refreshAvailabilitySummary(){},refreshRequestAction(){},refreshSelectedRequestAction(){},
    requestKeys:{pending:()=> 'ui-entry',saved(){}},state};
   createDetailEpisodeControls(view);
   const tools=panel.querySelector('.episode-tools');await document.fonts.ready;
   const entries=[...tools.querySelectorAll('.episode-entry')];
   const check=entries[0].querySelector('button');
   check.focus();
   const box=check.getBoundingClientRect(),width=document.documentElement.clientWidth;
   const supplemental=tools.querySelector('.episode-supplemental');
   const result={width,scrollWidth:document.documentElement.scrollWidth,
    check:{left:box.left,right:box.right,width:box.width,disabled:check.disabled,focused:document.activeElement===check},
    labels:entries.map(row=>row.textContent),
    groups:[...tools.querySelectorAll('h3')].map(group=>group.textContent),
    supplemental:{closed:!supplemental.open, labels:[...supplemental.querySelectorAll('option')].map(option=>option.textContent)},
    requestDisabled:entries[0].querySelectorAll('button')[1].disabled};
   await view.loadNextEpisodePage();
   result.paged=tools.querySelector('[data-episode-id="5"]')?.textContent;
   entries[1].querySelectorAll('button')[1].click();
   await new Promise(resolve=>setTimeout(resolve,0));
   check.click();
   await new Promise(resolve=>setTimeout(resolve,0));
   result.episodeCommands=commands.slice();
   result.episodeProof=entries[0].textContent;
   await entries[0].querySelector('.plex-choice button').onclick();
   result.reviewedLinks=[...entries[0].querySelectorAll('.plex-choice a')].map(a=>[a.textContent,a.href]);
   result.groupedNotice=entries[0].textContent.includes('full entry');
   const heading=element('h2','Related titles');panel.append(heading);
   const extra={anidbId:2,episodeId:311,kind:'ova',title:'An OVA with a very long title including a very long subtitle that must also wrap on a narrow phone',label:'Episode 1',relation:'side_story',availability:'unconfirmed',restricted:false};
   const seasonView={...view,relatedHeading:heading,document,makeReleaseActions,
    data:{...view.data,state:'details',title:'Example',regularSeason:{total:1,verified:1}},
    detailActionRow:(...nodes)=>{const row=element('div',undefined,'detail-action-row');row.append(...nodes);return row;},
    family:{items:()=>[{anidbId:1,title:'Example'}],next:()=>null},relatedDetails:{peek:()=>null},
    preferredDisplayTitle:item=>item.title,titleLabel:item=>element('span',item.title),
    sessionResponses:createResponseEpoch(),requestKeys:{pending:()=> 'ui-fixture',saved(){},rejected(){}},
    refreshTrackingAfterRequest(){},api:async(url,init)=>{
     if(url==='/api/catalogue/1/extras')return {state:'extras',options:[extra]};
     const command=JSON.parse(init.body);
     result.extraCommand={url,...command};
     return {state:'saved',group:{id:10,anidbId:1,parentNeedsReleaseChoice:false,extras:[{...extra,mode:"auto",requestId:40,status:'queued'}]}};
    }};
   createSeriesRequestController(seasonView);
   panel.querySelector('.season-extras-trigger').click();
   await new Promise(resolve=>setTimeout(resolve,0));
   const dialog=panel.querySelector('.season-request-dialog');
   const work=dialog.querySelector('.season-extra-work details');
   if(work)work.open=true;
   const option=dialog.querySelector('.season-extra-option');
   if(option){
    const optionBox=option.getBoundingClientRect();
    result.extrasModal={visible:dialog.open,width:dialog.clientWidth,scrollWidth:dialog.scrollWidth,
     option:{left:optionBox.left,right:optionBox.right,width:option.clientWidth,scrollWidth:option.scrollWidth}};
    option.querySelector('input').click();
    [...dialog.querySelectorAll('button')].find(button=>button.textContent==='Request selected extras').click();
    await new Promise(resolve=>setTimeout(resolve,0));
    result.extrasReceipt=dialog.querySelector('.season-extras-receipt')?.textContent;
    dialog.close();
    panel.replaceChildren(heading);
    const combined={...seasonView,data:{...seasonView.data,regularSeason:{total:1,verified:0}},state:{...state,releaseSearch:true},
     api:async(url,init)=>{
      if(url==='/api/catalogue/1/extras')return {state:'extras',options:[extra]};
      const command=JSON.parse(init.body);
      (result.seasonCommands??=[]).push({url,...command});
      if(url==='/api/requests/seasons')return {items:[{anidbId:1,status:503,result:{reason:'provider_unavailable'}}]};
      return {state:'saved',group:{id:11,anidbId:1,parentNeedsReleaseChoice:false,parentRequestId:80,extras:[{...extra,mode:"auto",requestId:41,status:'queued'}]}};
     }};
    createSeriesRequestController(combined);
    panel.querySelector('.season-request-trigger').click();
    const chooseSeason=panel.querySelector('.season-request-row input');
    chooseSeason.click();
    const pickAuto=panel.querySelector('.release-mode-actions .primary');
    pickAuto.click();
    await new Promise(resolve=>setTimeout(resolve,0));
    panel.querySelector('.season-extras-chooser').open=true;
    await new Promise(resolve=>setTimeout(resolve,20));
    panel.querySelector('.season-extra-work-select').click();
    pickAuto.click();
    await new Promise(resolve=>setTimeout(resolve,0));
    result.combinedReceipt=panel.querySelector('.season-extras-receipt')?.textContent;
   }
   panel.replaceChildren(heading);
   const miniSeries=Array.from({length:24},(_,index)=>({...extra,kind:'ona',
    title:'A linked mini-series',episodeId:500+index,label:'Episode '+(index+1),
    availability:index===0?'available':'unconfirmed'}));
   const completeSeason={...seasonView,api:async(url,init)=>{
    if(url==='/api/catalogue/1/extras')return {state:'extras',options:miniSeries};
    result.wholeWorkCommand=JSON.parse(init.body);
    return {state:'saved',group:{id:12,anidbId:1,parentNeedsReleaseChoice:false,extras:miniSeries.map((e,i)=>({...e,mode:"auto",requestId:i?42:null,status:i?"queued":"available"}))}};
   }};
   createSeriesRequestController(completeSeason);
   panel.querySelector('.season-extras-trigger').click();
   await new Promise(resolve=>setTimeout(resolve,0));
   const workCheckbox=panel.querySelector('.season-extra-work-select');
   result.wholeWorkEnabled=Boolean(workCheckbox&&!workCheckbox.disabled);
   workCheckbox?.click();
   [...panel.querySelectorAll('button')].find(button=>button.textContent==='Request selected extras').click();
   await new Promise(resolve=>setTimeout(resolve,0));
   panel.querySelector('dialog').close();
   panel.replaceChildren();
   const movie={...view,data:{kind:'movie',total:2,restricted:false,title:'Film collection'},pager:{nextPage:null,episodes:[
    {id:81,type:'Episode',number:1,title:'Feature',availability:'available'},
    {id:82,type:'Episode',number:2,title:'Another film',availability:'unknown'}
   ]}};
   createDetailEpisodeControls(movie);
   const movieTools=panel.querySelector('.episode-tools');
   movieTools.open=true;
   const filmPicker=movieTools.querySelector('select');
   const filmRequest=[...movieTools.querySelectorAll('button')].find(button=>button.textContent==='Request selected film entry');
   result.noUnchosenFilm=filmRequest.disabled;
   filmPicker.value='82';
   filmPicker.dispatchEvent(new Event('change'));
   filmRequest.click();
   await new Promise(resolve=>setTimeout(resolve,0));
   result.filmCommand=commands.at(-1);
   panel.replaceChildren(heading);
   createInstallmentRequestControls({...movie,relatedHeading:heading,related:{},
    detailActionRow:seasonView.detailActionRow,refreshTrackingAfterRequest(){}});
   const requestFilm=panel.querySelector('.request-action .detail-action-row button');
   const filmDialog=panel.querySelector('dialog');
   requestFilm.click();
   const upperPicker=filmDialog.querySelector('select');
   const saveFilm=[...filmDialog.querySelectorAll('button')].find(button=>button.textContent==='Save automatic request');
   upperPicker.value='81';upperPicker.dispatchEvent(new Event('change'));
   result.ownedFilmDisabled=saveFilm.disabled;
   upperPicker.value='82';upperPicker.dispatchEvent(new Event('change'));
   result.otherFilmEnabled=filmDialog.open&&!saveFilm.disabled;
   saveFilm.click();
   await new Promise(resolve=>setTimeout(resolve,0));
   result.upperFilmCommand=commands.at(-1);
   byId('episode-layout-result').textContent=JSON.stringify(result);if(parent!==window)parent.postMessage(result,location.origin);
  </script></body>`);
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://local');
  if(url.pathname==='/'){
   res.setHeader('content-type','text/html');const width=Number(url.searchParams.get('width'));
   res.end([360,375,709,1200].includes(width)?'<!doctype html><pre id="episode-layout-result" hidden>pending</pre><script>addEventListener("message",event=>{if(event.origin===location.origin)document.getElementById("episode-layout-result").textContent=JSON.stringify(event.data);});</script><iframe src="/?frame=1" style="width:'+width+'px;height:900px;border:0"></iframe>':page);return;
  }
  const name=url.pathname.slice(1);if(!allowed.has(name)||! /\.(mjs|css|png|ttf)$/.test(name)){res.writeHead(404).end();return;}
  res.setHeader('content-type',name.endsWith('.css')?'text/css':name.endsWith('.mjs')?'text/javascript':name.endsWith('.ttf')?'font/ttf':'image/png');
  res.end(await readFile(new URL(name,root)));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return{server,url:'http://127.0.0.1:'+server.address().port+'/'};
}
