import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import secureSession from '@fastify/secure-session';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {buildUserApp} from '../src/web/user-app.mjs';

const publicOrigin='https://anime.example.test',localOrigin='http://192.168.50.138:17116';
const password='synthetic-long-owner-passphrase';
const cookieOf=response=>{const header=response.headers['set-cookie'];return(Array.isArray(header)?header[0]:header).split(';')[0]};
const rename=(cookie,name)=>name+cookie.slice(cookie.indexOf('='));
async function fixture(t){
 const dir=await mkdtemp(path.join(tmpdir(),'negev-channel-')),accounts=openAccountLedger(path.join(dir,'accounts.sqlite'));
 const owner=await accounts.bootstrapAdmin({username:'Owner',password}),key=randomBytes(32);
 const options={accounts,sessionKey:key,publicOrigin,localOrigin,secureCookies:true,submitRequest:async()=>null,readRequest:()=>null};
 let app=await buildUserApp(options);
 t.after(async()=>{await app.close();accounts.close();await rm(dir,{recursive:true,force:true})});
 const read=(site,cookie)=>app.inject({url:'/api/session',headers:{host:new URL(site).host,cookie}});
 const login=async site=>{const response=await app.inject({method:'POST',url:'/api/login',headers:{host:new URL(site).host,origin:site},payload:{username:'Owner',password}});assert.equal(response.statusCode,200,response.body);return cookieOf(response)};
 return {get app(){return app},accounts,owner,key,read,login,async restart(){await app.close();app=await buildUserApp(options)}};
}

test('renaming captured cookies cannot transfer authority between LAN and public channels',async t=>{
 const f=await fixture(t),pub=await f.login(publicOrigin),lan=await f.login(localOrigin);
 assert.equal((await f.read(publicOrigin,pub)).statusCode,200);assert.equal((await f.read(localOrigin,lan)).statusCode,200);
 assert.equal((await f.read(publicOrigin,rename(lan,'__Host-negev'))).statusCode,401);
 assert.equal((await f.read(localOrigin,rename(pub,'negev-lan-session'))).statusCode,401);
});

test('request host selects the session channel even when a foreign cookie keeps its original name',async t=>{
 const f=await fixture(t),pub=await f.login(publicOrigin),lan=await f.login(localOrigin);
 assert.equal((await f.read(localOrigin,pub)).statusCode,401);
 assert.equal((await f.read(publicOrigin,lan)).statusCode,401);
});

test('channel sessions survive restart with the same root key and logout ends only its own device',async t=>{
 const f=await fixture(t),pub=await f.login(publicOrigin),lan=await f.login(localOrigin);await f.restart();
 const current=await f.read(localOrigin,lan);assert.equal(current.statusCode,200);assert.equal((await f.read(publicOrigin,pub)).statusCode,200);
 const ended=await f.app.inject({method:'POST',url:'/api/logout',headers:{host:new URL(localOrigin).host,origin:localOrigin,cookie:lan,'x-negev-csrf':current.json().csrfToken},payload:{}});
 assert.equal(ended.statusCode,204);assert.equal((await f.read(localOrigin,lan)).statusCode,401);assert.equal((await f.read(publicOrigin,pub)).statusCode,200);
});

test('legacy root-key cookies cannot be replayed through either renamed channel',async t=>{
 const f=await fixture(t),issuer=Fastify();t.after(()=>issuer.close());
 await issuer.register(secureSession,{key:f.key,cookieName:'legacy',cookie:{path:'/'}});
 const sid=f.accounts.createSession({userId:f.owner.id}).sessionId;
 issuer.get('/',request=>{request.session.set('userId',f.owner.id);request.session.set('version',f.owner.sessionVersion);request.session.set('sid',sid);request.session.set('csrfToken','legacy-csrf');return {ok:true}});
 const cookie=cookieOf(await issuer.inject('/'));
 assert.equal((await f.read(publicOrigin,rename(cookie,'__Host-negev'))).statusCode,401);
 assert.equal((await f.read(localOrigin,rename(cookie,'negev-lan-session'))).statusCode,401);
});

test('public origin cannot issue a LAN cookie on the direct LAN host',async t=>{
 const f=await fixture(t);
 const response=await f.app.inject({method:'POST',url:'/api/login',headers:{host:new URL(localOrigin).host,origin:publicOrigin},payload:{username:'Owner',password}});
 assert.equal(response.statusCode,403);assert.equal(response.headers['set-cookie'],undefined);
});
