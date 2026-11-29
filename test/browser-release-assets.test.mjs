import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {buildUserApp} from '../src/web/user-app.mjs';
import {findTestBrowser,browserSkipReason} from './helpers/browser-executable.mjs';

const browser=findTestBrowser();
test('real app boots coherent modules and Admin CSS despite cached legacy CSS',
 {skip:browser?false:browserSkipReason},async()=>{
 let app;const requested=[];
 const check=`const timer=setInterval(async()=>{
  const rows=[...document.querySelectorAll('#admin-users .user-setting')];if(rows.length!==3)return;
  clearInterval(timer);await document.fonts.ready;
  const width=document.documentElement.clientWidth,controls=rows.flatMap(row=>[...row.querySelectorAll('button')].filter(el=>!el.hidden));
  const result={width,scroll:document.documentElement.scrollWidth,wrap:getComputedStyle(rows[1]).flexWrap,
   controls:controls.length,contained:controls.every(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=width&&r.width>0}),
   sheets:[...document.querySelectorAll('link[rel=stylesheet]')].map(el=>new URL(el.href).pathname)};
  const out=document.createElement('pre');out.id='asset-result';out.hidden=true;out.textContent=JSON.stringify(result);document.body.append(out);
 },50);`;
 const server=createServer(async(req,res)=>{
  try{
   requested.push(req.url);
   if(req.url==='/driver'){
    res.setHeader('content-type','text/html');res.end(`<!doctype html><link rel="stylesheet" href="/consumer.css"><script>
     addEventListener('load',async()=>{await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'Owner',password:'synthetic-password'})});location.href='/#/admin';});</script>`);return;
   }
   if(req.url==='/consumer.css'){res.setHeader('content-type','text/css');res.setHeader('cache-control','max-age=14400');res.end('.user-setting{display:flex;flex-wrap:nowrap!important}');return;}
   if(req.url==='/check.js'){res.setHeader('content-type','text/javascript');res.end(check);return;}
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const headers=req.url==='/'?{...req.headers,'accept-encoding':'identity'}:req.headers;
   const reply=await app.inject({method:req.method,url:req.url,headers,...(chunks.length?{payload:Buffer.concat(chunks)}:{})});
   if(req.url==='/'){
    const body=reply.body.replace('</body>','<script src="/check.js" defer></script></body>');
    const headers={...reply.headers};delete headers['content-length'];res.writeHead(reply.statusCode,headers);res.end(body);
   }else {res.writeHead(reply.statusCode,reply.headers);res.end(reply.rawPayload);}
  }catch{res.writeHead(500).end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const user={id:1,username:'Owner',role:'admin',sessionVersion:1,adultAllowed:true};
 const users=[user,{id:2,username:'AnExtremelyLongButValidUsername32',role:'member',adultAllowed:true},
  {id:3,username:'DisabledMemberWithLongUsername32',role:'member',adultAllowed:false,disabled:true}];
 const profile=await mkdtemp(path.join(tmpdir(),'negev-release-assets-'));
 try{
  app=await buildUserApp({accounts:{authenticate:async()=>user,getSessionUser:input=>input.userId===1?user:null,
   registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false,listUsers:()=>({items:users}),listInvites:()=>({items:[]})},
   sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,submitRequest:async()=>null,readRequest:()=>null});
  const html=await new Promise((resolve,reject)=>{
   const child=spawn(browser,['--headless=new','--no-first-run','--disable-gpu','--disable-dev-shm-usage','--no-sandbox',
    '--window-size=500,900','--virtual-time-budget=12000','--user-data-dir='+profile,'--dump-dom',origin+'/driver'],{stdio:['ignore','pipe','ignore']});
   let output='';const timeout=setTimeout(()=>{child.kill();reject(Error('Release browser timed out'));},30000);
   child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>output+=chunk);
   child.on('error',error=>{clearTimeout(timeout);reject(error);});child.on('close',code=>{clearTimeout(timeout);code===0?resolve(output):reject(Error('Browser exited '+code));});
  });
  const match=/<pre id="asset-result"[^>]*>([^<]+)<\/pre>/.exec(html);assert.ok(match,'actual app initialized the Admin controller');
  const result=JSON.parse(match[1].replaceAll('&quot;','"'));assert.equal(result.wrap,'wrap');assert.equal(result.controls,9);
  assert.ok(result.contained,JSON.stringify(result));assert.ok(result.scroll<=result.width,JSON.stringify(result));
  assert.equal(result.sheets.length,2);assert.ok(result.sheets.every(url=>/^\/assets\/[a-f0-9]{64}\//.test(url)));
  assert.ok(requested.includes('/consumer.css'),'legacy CSS was preloaded with a four-hour TTL');
  assert.ok(new Set(requested.filter(url=>/^\/assets\/[a-f0-9]{64}\/.*\.(?:mjs|js)$/.test(url))).size>=40,'actual browser fetched the versioned module graph');
 }finally{await app?.close();await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true});}
});
