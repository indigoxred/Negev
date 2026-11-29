import {createServer} from 'node:http';
import {readFile,readdir} from 'node:fs/promises';
const root=new URL('../../src/web/public/',import.meta.url);

export async function episodeLayoutServer(){
 const allowed=new Set(await readdir(root));for(const name of await readdir(new URL('fonts/',root)))allowed.add('fonts/'+name);
 const page=(await readFile(new URL('index.html',root),'utf8'))
  .replace('<script src="/app.js" type="module"></script>','')
  .replace('</body>',`<pre id="episode-layout-result" hidden>pending</pre><script type="module">
   import {createDetailEpisodeControls} from '/detail-episodes.mjs';
   import {createViewHelpers} from '/view-helpers.mjs';
   const byId=id=>document.getElementById(id),state={user:{id:1}};
   const {element}=createViewHelpers({byId,state});
   byId('workspace').hidden=false;byId('view-title').hidden=false;byId('session-loading').hidden=true;
   for(const name of ['discover','airing','library','requests','admin'])byId('view-'+name).hidden=true;
   const panel=byId('detail');panel.replaceChildren();
   const episodes=[{id:1,type:'Episode',number:1,title:'Episode 1',airDate:'2027-01-15'},
    {id:2,type:'Special',number:1,title:'An unusually long special title that must remain complete inside the native episode selector'}];
   const view={api:async()=>({state:'unknown'}),currentAcquisitionNotice:()=>'',data:{kind:'series',restricted:false,total:2,scheduleAsOf:'2026-11-30'},
    element,isCurrentDetail:()=>true,item:{anidbId:1},loadRequests(){},message(){},notReleased:false,
    pager:{episodes,nextPage:null},panel,refreshAvailabilitySummary(){},refreshRequestAction(){},refreshSelectedRequestAction(){},requestKeys:{},state};
   createDetailEpisodeControls(view);
   const tools=panel.querySelector('.episode-tools');await document.fonts.ready;
   const collapsed=document.documentElement.scrollWidth;tools.open=true;
   const select=tools.querySelector('select');select.focus();
   const box=select.getBoundingClientRect(),width=document.documentElement.clientWidth;
   const result={width,collapsed,expanded:document.documentElement.scrollWidth,
    select:{left:box.left,right:box.right,width:box.width,disabled:select.disabled,focused:document.activeElement===select},
    labels:[...select.options].map(option=>option.textContent),
    requestDisabled:[...tools.querySelectorAll('button')].find(button=>button.textContent==='Request this episode').disabled};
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
