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
for(const failure of ['entry','dependency','stylesheet'])test('cached HTML recovers from missing '+failure+' under the real CSP',
 {skip:browser?false:browserSkipReason},async()=>{
 let app;const requested=[];const stale='0'.repeat(64);
 const server=createServer(async(req,res)=>{
  try{
   requested.push(req.url);
   if(req.url==='/probe.js'){
    res.setHeader('content-type','text/javascript');res.end(`addEventListener('load',()=>{
     const out=document.createElement('pre');out.id='recovered';out.textContent=JSON.stringify({href:location.href,unsafe:!!window.unsafeRan});document.body.append(out);
    });`);return;
   }
   if(req.url.startsWith('/assets/'+stale+'/')){
    if(failure==='dependency'&&req.url.endsWith('/app.js')){
     res.setHeader('content-type','text/javascript');res.end("import './missing.mjs';");return;
    }
    res.writeHead(404).end();return;
   }
   const reply=await app.inject({url:req.url,headers:{...req.headers,'accept-encoding':'identity'}});
   if(new URL(req.url,'http://local').pathname==='/'){
    let body=reply.body;
    if(!new URL(req.url,'http://local').searchParams.has('_negev_recover')){
     const current=/<meta name="negev-client-revision" content="([^"]+)"/.exec(body)[1];
     body=body.replace('content="'+current+'"','content="'+stale+'"');
     body=failure==='stylesheet'?body.replace('/assets/'+current+'/consumer.css','/assets/'+stale+'/consumer.css')
      :body.replace('/assets/'+current+'/app.js','/assets/'+stale+'/app.js');
    }else body=body.replace('</body>','<script>window.unsafeRan=true</script><script src="/probe.js"></script></body>');
    const headers={...reply.headers};delete headers['content-length'];res.writeHead(reply.statusCode,headers);res.end(body);
   }else{res.writeHead(reply.statusCode,reply.headers);res.end(reply.rawPayload);}
  }catch(error){res.writeHead(500).end(String(error));}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const profile=await mkdtemp(path.join(tmpdir(),'negev-rollback-'));
 try{
  app=await buildUserApp({accounts:{authenticate:async()=>null,getSessionUser:()=>null,
   registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false},sessionKey:randomBytes(32),
   publicOrigin:origin,secureCookies:false,submitRequest:async()=>null,readRequest:()=>null});
  const route=failure==='entry'?'#invite=synthetic-invitation':'#/requests';
  const html=await new Promise((resolve,reject)=>{
   const child=spawn(browser,['--headless=new','--no-first-run','--disable-gpu','--disable-dev-shm-usage','--no-sandbox',
    '--virtual-time-budget=5000','--user-data-dir='+profile,'--dump-dom',origin+'/?invite=keep'+route],{stdio:['ignore','pipe','ignore']});
   let output='';const timer=setTimeout(()=>{child.kill();reject(Error('Rollback browser timed out'));},30000);
   child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>output+=chunk);
   child.on('error',error=>{clearTimeout(timer);reject(error);});child.on('close',code=>{clearTimeout(timer);code===0?resolve(output):reject(Error('Browser exited '+code));});
  });
  const match=/<pre id="recovered">([^<]+)<\/pre>/.exec(html);assert.ok(match,'fresh page loaded after asset error');
  const result=JSON.parse(match[1].replaceAll('&amp;','&').replaceAll('&quot;','"'));
  assert.equal(result.unsafe,false,'arbitrary inline script remains blocked');
  assert.equal(new URL(result.href).hash,route);assert.equal(new URL(result.href).searchParams.get('invite'),'keep');
  assert.equal(requested.filter(url=>new URL(url,origin).pathname==='/').length,2,'exactly one recovery navigation');
  assert.ok(requested.some(url=>url.startsWith('/assets/'+stale+'/')));
 }finally{await app?.close();await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
