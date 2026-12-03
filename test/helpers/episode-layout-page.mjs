import {createServer} from 'node:http';
import {readFile,readdir} from 'node:fs/promises';
const root=new URL('../../src/web/public/',import.meta.url);

export async function episodeLayoutServer(){
 const allowed=new Set(await readdir(root));for(const name of await readdir(new URL('fonts/',root)))allowed.add('fonts/'+name);
 const page=(await readFile(new URL('index.html',root),'utf8'))
  .replace('<script src="/app.js" type="module"></script>','')
  .replace('</body>',`<pre id="episode-layout-result" hidden>pending</pre><script type="module">
   import {createDetailEpisodeControls} from '/detail-episodes.mjs';
   import {createSeriesRequestController} from '/series-request-controller.mjs';
   import {makeReleaseActions} from '/release-dialog.mjs';
   import {createResponseEpoch} from '/response-epoch.mjs';
   import {createViewHelpers} from '/view-helpers.mjs';
   const byId=id=>document.getElementById(id),state={user:{id:1}};
   const {element}=createViewHelpers({byId,state});
   byId('workspace').hidden=false;byId('view-title').hidden=false;byId('session-loading').hidden=true;
   for(const name of ['discover','airing','library','requests','admin'])byId('view-'+name).hidden=true;
   const panel=byId('detail');panel.replaceChildren();
   const episodes=[{id:1,type:'Episode',number:1,title:'Episode 1',airDate:'2027-01-15'},
    {id:2,type:'Special',number:1,title:'An unusually long special title that must remain complete inside the native episode selector'},
    {id:3,type:'Credit',number:3,title:'Ending 1a'},{id:4,type:'Trailer',number:7,title:'The Next Chapter Preview'}];
   const view={api:async()=>({state:'unknown'}),currentAcquisitionNotice:()=>'',data:{kind:'series',restricted:false,total:4,scheduleAsOf:'2026-11-30'},
    element,isCurrentDetail:()=>true,item:{anidbId:1},loadRequests(){},message(){},notReleased:false,
    pager:{episodes,nextPage:null},panel,refreshAvailabilitySummary(){},refreshRequestAction(){},refreshSelectedRequestAction(){},requestKeys:{},state};
   createDetailEpisodeControls(view);
   const tools=panel.querySelector('.episode-tools');await document.fonts.ready;
   const collapsed=document.documentElement.scrollWidth;tools.open=true;
   const select=tools.querySelector('select');select.focus();
   const box=select.getBoundingClientRect(),width=document.documentElement.clientWidth;
   const supplemental=tools.querySelector('.episode-supplemental');
   const result={width,collapsed,expanded:document.documentElement.scrollWidth,
    select:{left:box.left,right:box.right,width:box.width,disabled:select.disabled,focused:document.activeElement===select},
    labels:[...select.options].map(option=>option.textContent),
    groups:[...select.querySelectorAll('optgroup')].map(group=>group.label),
    supplemental:{closed:!supplemental.open, labels:[...supplemental.querySelectorAll('option')].map(option=>option.textContent)},
    requestDisabled:[...tools.querySelectorAll('button')].find(button=>button.textContent==='Request this episode').disabled};
   const heading=element('h2','Related titles');panel.append(heading);
   const extra={anidbId:2,episodeId:311,kind:'movie',title:'A film with a very long title including a very long subtitle that must also wrap on a narrow phone',label:'Film entry',relation:'side_story',availability:'unconfirmed',restricted:false};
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
     return {state:'saved',group:{id:10,extras:[{...extra,requestId:40,status:'queued'}]}};
    }};
   createSeriesRequestController(seasonView);
   panel.querySelector('.season-extras-trigger').click();
   await new Promise(resolve=>setTimeout(resolve,0));
   const dialog=panel.querySelector('.season-request-dialog');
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
      return {state:'saved',group:{id:11,parentRequestId:80,extras:[{...extra,requestId:41,status:'waiting_for_pack'}]}};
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
    panel.querySelector('.season-extra-option input').click();
    pickAuto.click();
    await new Promise(resolve=>setTimeout(resolve,0));
    result.combinedReceipt=panel.querySelector('.season-extras-receipt')?.textContent;
   }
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
