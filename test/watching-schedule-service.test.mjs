import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAccountLedger } from '../src/auth/account-ledger.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { createUserService } from '../src/web/user-service.mjs';

for(const paused of [0,20])test('authenticated Watching warms active titles with paused count '+paused,async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-watch-schedule-')),dbPath=path.join(dir,'negev.sqlite');
 const accounts=openAccountLedger(dbPath,{now:()=>1000});const owner=await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'});accounts.close();
 const ledger=openRequestLedger(dbPath);ledger.submit({requesterId:owner.id,requestKey:'watch',nowMs:1000,intent:{state:'ready',anidbId:42,title:'Airing title',kind:'series',episodeIds:[1],monitorFuture:true}});for(let i=0;i<paused;i++){
  const {requestId}=ledger.submit({requesterId:owner.id,requestKey:'paused-'+i,nowMs:1001+i,intent:{state:'ready',anidbId:43+i,title:'Paused '+i,kind:'series',episodeIds:[10+i],monitorFuture:true}});
  ledger.setMonitoring({requestId,requesterId:owner.id,revision:ledger.monitoring(requestId).revision,action:'pause',today:'2026-11-22'});
 }
 ledger.close();
 const raw=[];let finish,reads=0;const wait=new Promise(r=>finish=r);const service=await createUserService({dbPath,shokoBaseUrl:'http://shoko.internal:8111',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:'http://localhost:3000',secureCookies:false,now:()=>1000,today:()=> '2026-11-22',fetchImpl:async(url)=>{
  if(String(url).endsWith('/raw'))raw.push(String(url));
  if(String(url)==='https://animap.id/api/anidb/42/raw'){reads++;await wait;return Response.json({anime:{'@id':'42','@restricted':'false',type:'TV Series',startdate:'2026-11-15',episodecount:'2',titles:{title:{'@type':'main','#text':'Airing title'}},episodes:{episode:[{'@id':'1',epno:{'@type':'1','#text':'1'},title:{'#text':'First'},airdate:'2026-11-15'},{'@id':'2',epno:{'@type':'1','#text':'2'},title:{'#text':'Second'},airdate:'2026-11-29'}]}}});}
  return new Response(null,{status:404});
 }});
 try{
  const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'Owner',password:'long-owner-passphrase'}});const cookie=login.headers['set-cookie'].split(';')[0];
  const cold=await service.app.inject({method:'GET',url:'/api/requests?view=watching&limit=50',headers:{cookie}});assert.equal(cold.statusCode,200,cold.body);assert.equal(cold.json().items.length,1+paused);
  assert.equal(cold.json().items.filter(i=>i.monitoring?.paused&&i.nextAir===null&&i.episodeIds.length===1).length,paused);
  assert.deepEqual(raw,['https://animap.id/api/anidb/42/raw']);assert.equal(cold.json().items.find(i=>i.anidbId===42).nextAir,null);assert.equal(cold.json().items.find(i=>i.anidbId===42).scheduleState,'loading');assert.equal(reads,1);
  finish();let item;for(let i=0;i<20;i++){await new Promise(r=>setImmediate(r));const r=await service.app.inject({method:'GET',url:'/api/requests?view=watching&limit=50',headers:{cookie}});item=r.json().items.find(i=>i.anidbId===42);if(item.nextAir)break;}
  assert.equal(item.scheduleState,'ready');assert.deepEqual(item.nextAir,{nextAirDate:'2026-11-29',nextEpisodeNumber:2});assert.equal(reads,1);assert.equal(item.monitorFuture,true);
 }finally{finish();await service.close();await rm(dir,{recursive:true,force:true});}
});
