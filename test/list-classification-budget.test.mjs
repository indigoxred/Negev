import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {buildUserApp} from '../src/web/user-app.mjs';

async function fixture(t,readTitleClassification,classificationTimeoutMs=4000){
 let valid=true;const user={id:1,username:'Viewer',role:'member',sessionVersion:1,adultAllowed:false};
 const app=await buildUserApp({accounts:{authenticate:async()=>user,getSessionUser:()=>valid?user:null,
  registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false},sessionKey:randomBytes(32),
  publicOrigin:'http://localhost:3000',secureCookies:false,submitRequest:async()=>null,readRequest:()=>null,
  readTitleClassification,classificationTimeoutMs,
  listLibraryTitles:async()=>({state:'current_proofs',items:Array.from({length:20},(_,i)=>({anidbId:i+1,title:'Private title '+(i+1),verifiedEpisodeCount:1,lastVerifiedMs:1})),nextAfterAnidbId:null})});
 t.after(()=>app.close());
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'Viewer',password:'synthetic-password'}});
 assert.equal(login.statusCode,200);const cookie=login.cookies.map(x=>x.name+'='+x.value).join('; ');
 return {read:()=>app.inject({url:'/api/library',headers:{cookie}}),revoke:()=>{valid=false;}};
}
test('restricted listing classification has shared bounded concurrency and preserves every safe row',async t=>{
 let finish;const wait=new Promise(resolve=>finish=resolve);let active=0,peak=0,calls=0;
 const x=await fixture(t,async({anidbId})=>{calls++;active++;peak=Math.max(peak,active);await wait;active--;return{restricted:anidbId%3===0};});
 const reading=Promise.all([x.read(),x.read()]);
 try{
  for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(peak,4,'use bounded parallel reads rather than serial additive latency');assert.equal(calls,4,'bound is shared across responses');
 }finally{finish();}
 for(const response of await reading){assert.equal(response.statusCode,200);assert.deepEqual(response.json().items.map(x=>x.anidbId),[1,2,4,5,7,8,10,11,13,14,16,17,19,20]);}
 assert.equal(peak,4);
});
test('classification deadline returns unknown safely while uncooperative reads still own their slots',async t=>{
 let finish;const wait=new Promise(resolve=>finish=resolve);let calls=0;
 const x=await fixture(t,async()=>{calls++;await wait;return{restricted:false};},20);
 let settled=false;const reading=x.read().then(result=>{settled=true;return result;});
 try{
  await Promise.race([reading,delay(500)]);assert.equal(settled,true,'HTTP response must not await every slow classification');
  const response=await reading;assert.equal(response.statusCode,200);assert.deepEqual(response.json().items,[]);assert.equal(calls,4);
  const later=await x.read();assert.deepEqual(later.json().items,[]);assert.equal(calls,4,'timing out cannot manufacture free provider capacity');
 }finally{finish();await reading;}
});
test('revocation during parallel classification still denies the whole response',async t=>{
 let finish;const wait=new Promise(resolve=>finish=resolve);
 const x=await fixture(t,async()=>{await wait;return{restricted:false};});const reading=x.read();
 await new Promise(resolve=>setImmediate(resolve));x.revoke();finish();const response=await reading;
 assert.equal(response.statusCode,401);assert.doesNotMatch(response.body,/Private title/);
});
