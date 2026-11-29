import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {buildUserApp} from '../src/web/user-app.mjs';

test('season API forwards an opaque continuation revision and reports changed order without stale items',async t=>{
 const user={id:1,username:'Owner',role:'admin',sessionVersion:1,adultAllowed:true};const calls=[];const origin='http://localhost:3000';
 const app=await buildUserApp({accounts:{authenticate:async()=>user,getSessionUser:()=>user,
  registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false},sessionKey:randomBytes(32),
  publicOrigin:origin,secureCookies:false,submitRequest:async()=>null,readRequest:()=>null,
  listSeasonalTitles:async input=>{calls.push(input);return{state:'changed'};}});t.after(()=>app.close());
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'synthetic-password'}});
 assert.equal(login.statusCode,200);const cookie=login.cookies.map(x=>x.name+'='+x.value).join('; '),revision='a'.repeat(64);
 const response=await app.inject({url:'/api/seasons?year=0&season=ALL&after=18&revision='+revision,headers:{cookie}});
 assert.equal(response.statusCode,200);assert.deepEqual(response.json(),{state:'changed'});assert.equal(calls[0].revision,revision);
 assert.equal((await app.inject({url:'/api/seasons?year=0&season=ALL&after=18&revision=bad',headers:{cookie}})).statusCode,400);
 assert.equal(calls.length,1);
});
