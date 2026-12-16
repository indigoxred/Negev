import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';

const publicRoot = new URL('../../src/web/public/', import.meta.url);
export async function adminLayoutServer() {
  const allowed = new Set(await readdir(publicRoot));
  for (const name of await readdir(new URL('fonts/',publicRoot))) allowed.add('fonts/'+name);
  const page = (await readFile(new URL('index.html', publicRoot), 'utf8'))
    .replace('<script src="/app.js" type="module"></script>', '')
    .replace('</body>', `<pre id="layout-result" hidden>pending</pre><script type="module">
      import { createAdminController } from '/admin-controller.mjs';
      import { createViewHelpers } from '/view-helpers.mjs';
      import { createResponseEpoch } from '/response-epoch.mjs';
      const byId = id => document.getElementById(id);
      const state = {user:{id:1,role:'admin'}};
      const {element,titleLabel} = createViewHelpers({byId,state});
      byId('workspace').hidden = false; byId('view-admin').hidden = false;
      byId('view-discover').hidden = true; byId('message').hidden = true;
      const controller = createAdminController({byId,state,element,titleLabel,
        sessionResponses:createResponseEpoch(), reviewResponses:createResponseEpoch(),
        message(){}, api:async()=>({items:[
          {id:1,username:'Owner',role:'admin',adultAllowed:true,disabled:false},
          {id:2,username:'AnExtremelyLongButValidUsername32',role:'member',adultAllowed:true,disabled:false},
          {id:3,username:'DisabledMemberWithLongUsername32',role:'member',adultAllowed:false,disabled:true}
        ]})});
      await controller.loadUsers(); await document.fonts.ready;
      const controls = [...byId('admin-users').querySelectorAll('button')].filter(button=>!button.hidden);
      const width = document.documentElement.clientWidth;
      const rows=[...byId('admin-users').children];
      const aligned=[1,2].every(column=>rows.every(row=>Math.abs(row.children[column].getBoundingClientRect().left-rows[0].children[column].getBoundingClientRect().left)<1));
      import {mountManagement} from '/management.mjs';
      import {createRequestController} from '/request-controller.mjs';
      const sessionResponses=createResponseEpoch();
      let disconnected=false, password=false;
      mountManagement({byId,sessionResponses,message(){},clearWorkspace(){},api:async url=>{
        if(url.endsWith('disconnect')){disconnected=true;return {}}
        if(url.endsWith('password')){password=true;return {}}
        if(url.endsWith('devices'))return {devices:[{current:true},...(disconnected?[]:[{current:false,key:'device'}])]};
        if(url.includes('/events'))return url.includes('before=100')?{events:[{action:'older',outcome:'ok'}]}:{events:[{action:'first',outcome:'ok'}],next:100};
        return {version:'fixture',worker:{bytesHashed:0},issues:[{kind:'Registration',requestId:77}],
          providers:[],storage:{blocked:[{requestId:78,required:2048}],reason:'storage_low'},holds:1};
      }});
      const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
      byId('admin-review').hidden=true;
      byId('service-status').open=true;await settle();
      const recovery=[...byId('status-details').querySelectorAll('a')].map(a=>a.hash).sort();
      byId('event-log').querySelector('button')?.click();await settle();
      const older=!/scheduled backup|backup and restore/i.test(byId('status-details').textContent)&&!byId('event-category').querySelector('option[value=backup]')&&byId('event-log').textContent.includes('older');
      byId('event-log').querySelector('button')?.click();await settle();
      const newer=byId('event-log').textContent.includes('first');
      byId('manage-devices').click();await settle();
      byId('active-devices').querySelector('button')?.click();await settle();
      const devices=disconnected&&byId('active-devices').textContent.includes('This device')&&!byId('active-devices').textContent.includes('Other session');
      byId('change-password').dispatchEvent(new Event('submit',{cancelable:true}));await settle();
      Object.assign(state,{nextBeforeId:{},requestScope:'mine',routePage:'requests'});
      const requests=createRequestController({state,sessionResponses,byId,element,titleLabel,
        requestResponses:{history:createResponseEpoch()},restoreRoutePosition(){},posterImage:()=>element('img'),
        message(){},api:async url=>url.includes('/play/')?{destinations:[['https://plex.invalid/1','https://plex.invalid/2']]}:
        {items:[{id:77,requesterId:1,anidbId:42,title:'Two episodes',kind:'series',status:'held',
          episodeIds:[10,11],playableIds:[10,11],createdMs:1000,progress:{state:'saved',targetCount:2,publicVerifiedTargets:2,publicAvailability:'verified_recently'}}],nextBeforeId:null}});
      byId('view-requests').hidden=false;
      await requests.loadRequestView('history');
      const picker=byId('request-list').querySelector('.request-plex-link select');
      if(picker){picker.value='11';picker.dispatchEvent(new Event('change'));byId('request-list').querySelector('.request-plex-link button').click();await settle()}
      const parts=[...byId('request-list').querySelectorAll('.request-plex-link a')].map(a=>a.textContent);
      const result = {width,aligned,recovery,older,newer,devices,password,parts,
        scrollWidth:document.documentElement.scrollWidth,
        controls:controls.map(button=>{const box=button.getBoundingClientRect();return {
          label:button.textContent,left:box.left,right:box.right,width:box.width,height:box.height};}),
        selfControls:[...byId('admin-users').firstElementChild.querySelectorAll('button')].map(button=>button.textContent),
        labels:[...byId('admin-users').querySelectorAll('.user-setting > span')].map(label=>label.textContent)
      };
      const {createMissingMedia}=await import('/missing-media.mjs');
      let calls=0,defaultAction=false;
      const media=createMissingMedia({byId,element,state:{user:{role:'admin',adultAllowed:true}},
        currentAdminSession:()=>()=>true,api:async url=>{
          calls++;
          if(calls===1)defaultAction=new URL(url,location.href).searchParams.get('category')==='action';
          const detail=url.includes('expand=42'),offset=Number(new URL(url,location.href).searchParams.get('offset'));
          const details=Array.from({length:Math.min(25,343-offset)},(_,i)=>({id:9000+i+offset,number:838+i+offset,category:'identity',files:1,priorParts:0,sources:[]}));
          return {at:1000,queue:{priority:0,routine:100,expiry:0,unknown:1},
            total:1,page:1,pages:1,episodes:343,items:[{id:42,title:'Example title with a long name in the library',
            count:343,total:1180,verified:837,range:'838–1180',...(detail?{details,offset}:{})}]};
        }});
      media.mount();
      const panel=byId('admin-missing');panel.open=true;panel.ontoggle();await settle();
      panel.querySelector('.missing-item button').click();await settle();
      result.missing=defaultAction&&calls===2&&panel.textContent.includes('Identity needs review')&&
        panel.scrollWidth<=panel.clientWidth+1&&document.activeElement.getAttribute('aria-expanded')==='true';
      const next=text=>[...panel.querySelectorAll('button')].find(b=>b.textContent===text);
      const box=el=>el.getBoundingClientRect();
      const buttons=['Apply filters','Clear','Refresh'].map(x=>box(next(x)));
      const sort=box(panel.querySelectorAll('select')[4]);
      result.toolbar=buttons.every(b=>Math.abs(b.bottom-buttons[0].bottom)<2)&&
        (width<1200||Math.abs(sort.bottom-buttons[0].bottom)<2);
      result.paging=true;
      for(let step=1;step<=14;step++){
        const button=next(step===14?'Earlier entries':'More entries');
        button.scrollIntoView();button.focus();button.click();await settle();
        const index=step===14?12:step,heading=panel.querySelector('.missing-range');
        result.paging&&=document.activeElement===heading&&box(heading).top>=0&&box(heading).bottom<innerHeight&&
          heading.textContent==='Entries '+(index*25+1)+'–'+Math.min(index*25+25,343)+' of 343'&&
          panel.querySelector('.missing-entry strong').textContent.includes(String(838+index*25));
      }
      next('Clear').click();await settle();
      result.paging&&=!panel.querySelector('.missing-range')&&panel.querySelectorAll('select')[0].value==='action';
      media.reset();
      byId('layout-result').textContent = JSON.stringify(result);
      if (parent !== window) parent.postMessage(result,location.origin);
    </script></body>`);
  const server = createServer(async (request, response) => {
    const parsed = new URL(request.url, 'http://localhost');
    const pathname = parsed.pathname;
    if (pathname === '/') {
      response.setHeader('Content-Type', 'text/html');
      const width = Number(parsed.searchParams.get('width'));
      response.end([360,375,390,709,768,1024,1200,1280,1440,1920].includes(width) ? `<!doctype html><pre id="layout-result" hidden>pending</pre>
        <script>addEventListener('message',event=>{if(event.origin===location.origin)document.getElementById('layout-result').textContent=JSON.stringify(event.data);});</script>
        <iframe src="/?frame=1" style="width:${width}px;height:900px;border:0"></iframe>` : page);
      return;
    }
    const name = pathname.slice(1);
    if (!allowed.has(name) || !/\.(?:mjs|css|png|ttf)$/.test(name)) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : name.endsWith('.mjs') ? 'text/javascript' : name.endsWith('.ttf') ? 'font/ttf' : 'image/png');
    response.end(await readFile(new URL(name, publicRoot)));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {server,url:`http://127.0.0.1:${server.address().port}/`};
}
if (process.argv.includes('--serve')) console.log((await adminLayoutServer()).url);
