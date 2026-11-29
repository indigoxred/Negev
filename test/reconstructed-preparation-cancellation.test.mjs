import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {openPendingTitleLedger} from '../src/requests/pending-title-ledger.mjs';
import {createPendingTitleWorker} from '../src/requests/pending-title-worker.mjs';
import {buildUserApp} from '../src/web/user-app.mjs';

for(const promoted of [false,true])for(const fresh of [false,true])test(`reconstructed cancellation / ${promoted?'after':'before'} promotion / ${fresh?'fresh key':'exact replay'}`,async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'negev-cancel-acceptance-')),file=path.join(root,'state.sqlite');
 let requests=openRequestLedger(file),pending=openPendingTitleLedger(file),app;
 const user={id:7,username:'Owner',role:'admin',sessionVersion:1,adultAllowed:true},origin='http://localhost:3000';
 let cold=true;
 const submit=async input=>cold?{state:'held',reason:'detail_pending'}:requests.submit({...input,nowMs:3000,
  commandKey:JSON.stringify([4158,'installment',null]),intent:{state:'ready',anidbId:4158,title:'Pale Cocoon',kind:'series',episodeIds:[88],monitorFuture:true}});
 try{
  const prep=pending.enqueue({requesterId:7,anidbId:4158,title:'Pale Cocoon',requestKey:'original',nowMs:1000});
  let originalId=null;
  if(promoted){cold=false;const resolved=await createPendingTitleWorker({ledger:pending,submitRequest:submit,authorize:async()=>true,now:()=>2000}).runOnce();assert.equal(resolved.state,'resolved');originalId=resolved.requestId;requests.cancelRequest({requesterId:7,requestId:originalId,nowMs:4000});}
  else pending.cancel({requesterId:7,intentId:prep.intentId,nowMs:2000});
  pending.close();requests.close();requests=openRequestLedger(file);pending=openPendingTitleLedger(file);
  app=await buildUserApp({accounts:{authenticate:async()=>user,getSessionUser:()=>user,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false},
   sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,readRequest:id=>requests.getRequest(id),
   readPendingTitleByKey:input=>pending.getByKey(input),confirmKnownTitle:async()=>true,submitRequest:submit,
   queuePendingTitle:input=>pending.enqueue({...input,title:'Pale Cocoon',nowMs:5000})});
  const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'long-owner-passphrase'}});
  assert.equal(login.statusCode,200,login.body);const cookie=login.headers['set-cookie'].split(';')[0];
  const session=await app.inject({method:'GET',url:'/api/session',headers:{cookie}});
  const response=await app.inject({method:'POST',url:'/api/requests',headers:{cookie,origin,'x-negev-csrf':session.json().csrfToken},payload:{anidbId:4158,scope:'installment',requestKey:fresh?'new-key':'original'}});
  if(!fresh){assert.equal(response.statusCode,409,response.body);assert.equal(response.json().reason,'request_cancelled');}
  else if(promoted){assert.equal(response.statusCode,202,response.body);assert.notEqual(response.json().requestId,originalId);}
  else {assert.equal(response.statusCode,202,response.body);assert.notEqual(response.json().intentId,prep.intentId);}
  assert.equal(requests.countRequests(),promoted?(fresh?2:1):0);
  assert.equal(requests.listActiveAirings().length,promoted&&fresh?1:0);
  assert.equal(pending.get(prep.intentId).state,promoted?'resolved':'cancelled');
 }finally{await app?.close();pending.close();requests.close();await rm(root,{recursive:true,force:true});}
});
