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
      const result = {width,aligned,
        scrollWidth:document.documentElement.scrollWidth,
        controls:controls.map(button=>{const box=button.getBoundingClientRect();return {
          label:button.textContent,left:box.left,right:box.right,width:box.width,height:box.height};}),
        selfControls:[...byId('admin-users').firstElementChild.querySelectorAll('button')].map(button=>button.textContent),
        labels:[...byId('admin-users').querySelectorAll('.user-setting > span')].map(label=>label.textContent)
      };
      byId('layout-result').textContent = JSON.stringify(result);
      if (parent !== window) parent.postMessage(result,location.origin);
    </script></body>`);
  const server = createServer(async (request, response) => {
    const parsed = new URL(request.url, 'http://localhost');
    const pathname = parsed.pathname;
    if (pathname === '/') {
      response.setHeader('Content-Type', 'text/html');
      const width = Number(parsed.searchParams.get('width'));
      response.end([360,375,709,1200].includes(width) ? `<!doctype html><pre id="layout-result" hidden>pending</pre>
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
