import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openPendingTitleLedger} from '../src/requests/pending-title-ledger.mjs';
import {createHeldRequestSubmitter} from '../src/requests/submit-held-request.mjs';
import {buildUserApp} from '../src/web/user-app.mjs';

const origin='http://localhost:3000',password='synthetic-long-owner-passphrase';
for(const boundary of ['detail','availability','pending'])for(const revoke of [false,true,'everywhere'])test(`HTTP request commit after ${boundary} await (session revoked=${revoke})`,{timeout:15000},async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-request-session-'));
 const accounts=openAccountLedger(path.join(dir,'accounts.sqlite')),requests=openRequestLedger(path.join(dir,'requests.sqlite')),pending=openPendingTitleLedger(path.join(dir,'pending.sqlite'));
 await accounts.bootstrapAdmin({username:'Owner',password});
 const prior=requests.submit({requesterId:1,requestKey:'previous-command',intent:{state:'ready',anidbId:43,kind:'movie',monitorFuture:false,episodeIds:[199],title:'Existing film',restricted:false},nowMs:Date.now()});
 const gate=Promise.withResolvers(),entered=Promise.withResolvers();let pendingCalls=0;
 const detail={state:'details',anidbId:42,title:'Safe film',kind:'movie',restricted:false,complete:true,page:1,total:1,nextPage:null,airDate:'2020-01-01',endDate:'2020-01-01',episodeCount:1,episodes:[{id:99,number:1,type:'Episode',title:'Film',airDate:'2020-01-01'}]};
 const submit=createHeldRequestSubmitter({ledger:requests,confirmKnownTitle:async()=>true,now:Date.now,today:()=> '2026-11-30',authorizeRequester:({requesterId})=>({active:Boolean(accounts.getActiveUser({userId:requesterId})),adultAllowed:true}),
  loadDetail:async()=>{if(boundary==='detail'){entered.resolve();await gate.promise}return detail},recentlyAvailable:async()=>{if(boundary==='availability'){entered.resolve();await gate.promise}return false}});
 const app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,loadDetail:async()=>detail,readTitleClassification:async()=>({restricted:false}),confirmKnownTitle:async()=>true,
  submitRequest:boundary==='pending'?async()=>{entered.resolve();await gate.promise;return {state:'held',reason:'detail_pending'}}:submit,
  readRequest:id=>requests.getRequest(id),queuePendingTitle:async input=>{pendingCalls++;return pending.enqueue({...input,title:'Safe film',nowMs:Date.now()})}});
 t.after(async()=>{gate.resolve();await app.close();pending.close();requests.close();accounts.close();await rm(dir,{recursive:true,force:true})});
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password}});assert.equal(login.statusCode,200);
 const cookie=login.headers['set-cookie'].split(';')[0],session=await app.inject({url:'/api/session',headers:{cookie}}),headers={cookie,origin,'x-negev-csrf':session.json().csrfToken};
 const command=app.inject({method:'POST',url:'/api/requests',headers,payload:{anidbId:42,scope:'installment',requestKey:'new-command'}}).then(response=>response);
 await entered.promise;
 if(revoke==='everywhere')accounts.revokeSessions({userId:1});
 else if(revoke)assert.equal((await app.inject({method:'POST',url:'/api/logout',headers,payload:{}})).statusCode,204);
 gate.resolve();const response=await command;
 assert.equal(response.statusCode,revoke?401:202,response.body);
 assert.equal(requests.countRequests(),boundary==='pending'||revoke?1:2,'revoked commands must not create durable requests');
 assert.equal(requests.getRequest(prior.requestId).status,'held','logout must preserve already committed work');
 assert.equal(pending.listForUser({requesterId:1}).items.length,boundary==='pending'&&!revoke?1:0,'revoked commands must not enqueue preparation');
 if(boundary==='pending')assert.equal(pendingCalls,revoke?0:1);
});
