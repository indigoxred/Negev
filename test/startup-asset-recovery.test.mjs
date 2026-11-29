import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {buildUserApp} from '../src/web/user-app.mjs';

async function fixture(t, url='http://localhost:3000/?invite=keep#/requests') {
 const app=await buildUserApp({accounts:{authenticate:async()=>null,getSessionUser:()=>null,
  registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false},
  sessionKey:randomBytes(32),publicOrigin:'http://localhost:3000',secureCookies:false,
  submitRequest:async()=>null,readRequest:()=>null});
 t.after(()=>app.close());
 const response=await app.inject({url:'/'});
 const script=/<script id="startup-recovery">([\s\S]*?)<\/script>/.exec(response.body)?.[1];
 assert.ok(script,'recovery runs before the potentially missing module graph');
 const revision=/<meta name="negev-client-revision" content="([^"]+)"/.exec(response.body)[1];
 const handlers=new Map(),navigations=[],messages=[],replacements=[];
 const location={href:url,origin:new URL(url).origin,replace:value=>navigations.push(value)};
 const document={querySelector:()=>({content:revision}),getElementById:()=>({replaceChildren:(...args)=>messages.push(args)}),
  createElement:()=>({})};
 const window={addEventListener:(name,fn)=>handlers.set(name,fn),removeEventListener:name=>handlers.delete(name)};
 vm.runInNewContext(script,{window,document,location,URL,history:{replaceState:(_,__,value)=>replacements.push(value)}});
 return {response,script,revision,handlers,navigations,messages,replacements};
}

test('the only inline startup script is hash pinned ahead of asset loads under strict CSP',async t=>{
 const x=await fixture(t),hash=createHash('sha256').update(x.script).digest('base64');
 const policy=x.response.headers['content-security-policy'];
 assert.match(policy,new RegExp("script-src 'self' 'sha256-"+hash.replace(/[+]/g,'\\+')+"'"));
 assert.doesNotMatch(policy,/unsafe-inline|unsafe-eval|https?:/);
 assert.ok(x.response.body.indexOf('id="startup-recovery"')<x.response.body.indexOf('rel="stylesheet"'));
});
test('Windows CRLF sources hash the exact browser-normalized inline script',async t=>{
 const original=fs.readFile;
 fs.readFile=async(...args)=>{
  const source=await original(...args);
  return String(args[0]).endsWith('/startup-recovery.js')?source.replace(/\r?\n/g,'\r\n'):source;
 };
 syncBuiltinESMExports();
 try{
  const x=await fixture(t),browserText=x.script.replace(/\r\n?/g,'\n');
  const hash=createHash('sha256').update(browserText).digest('base64');
  assert.ok(x.response.headers['content-security-policy'].includes("'sha256-"+hash+"'"));
 }finally{fs.readFile=original;syncBuiltinESMExports();}
});
for(const tagName of ['SCRIPT','LINK'])test('missing '+tagName+' recovers once, keeping route and invitation query',async t=>{
 const x=await fixture(t);
 const target={tagName,rel:'stylesheet',src:'http://localhost:3000/assets/'+x.revision+'/missing.mjs',
  href:'http://localhost:3000/assets/'+x.revision+'/consumer.css'};
 x.handlers.get('error')({target});x.handlers.get('error')({target});
 assert.equal(x.navigations.length,1);
 const fresh=new URL(x.navigations[0]);assert.equal(fresh.hash,'#/requests');assert.equal(fresh.searchParams.get('invite'),'keep');
 assert.equal(fresh.searchParams.get('_negev_recover'),x.revision);
 x.handlers.get('load')();assert.equal(x.replacements.length,0,'failed load cannot erase loop guard');
 const retry=await fixture(t,fresh.href);retry.handlers.get('error')({target});
 assert.equal(retry.navigations.length,0);assert.equal(retry.messages.length,1,'manual recovery after one failed refresh');
});
test('slow healthy startup and unrelated failures never cause a reload; healthy recovery cleans its marker',async t=>{
 const x=await fixture(t);
 for(const target of [{tagName:'IMG',src:'http://localhost:3000/assets/'+x.revision+'/poster.png'},
  {tagName:'SCRIPT',src:'https://untrusted.invalid/assets/'+x.revision+'/x.js'},
  {tagName:'SCRIPT',src:'http://localhost:3000/not-an-asset.js'},null])x.handlers.get('error')({target});
 assert.deepEqual(x.navigations,[]);assert.equal(x.handlers.has('error'),true);
 x.handlers.get('load')();assert.equal(x.handlers.has('error'),false);
 const recovered=await fixture(t,'http://localhost:3000/?invite=keep&_negev_recover=old#/requests');
 recovered.handlers.get('load')();assert.equal(recovered.replacements.length,1);
 assert.equal(new URL(recovered.replacements[0]).search,'?invite=keep');
 assert.equal(new URL(recovered.replacements[0]).hash,'#/requests');
});
