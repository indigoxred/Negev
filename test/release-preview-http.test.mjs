import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {createHeldRequestSubmitter} from '../src/requests/submit-held-request.mjs';
import {createReleasePreviews} from '../src/requests/release-previews.mjs';
import {buildUserApp} from '../src/web/user-app.mjs';
test('restricted preview keeps private receipts and duplicate commitment while withholding unverified names',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-private-preview-')),requests=openRequestLedger(path.join(dir,'db.sqlite'));
 const user={id:7,username:'Member',role:'member',adultAllowed:false,sessionVersion:1};
 const accounts={authenticate:async()=>user,getSessionUser:()=>user,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false};
 const detail={state:'details',anidbId:42,title:'Safe film',kind:'movie',restricted:false,complete:true,page:1,total:1,nextPage:null,airDate:'2020-01-01',endDate:'2020-01-01',episodeCount:1,episodes:[{id:99,number:1,type:'Episode',title:'Film',airDate:'2020-01-01'}]};
 const prepare=createHeldRequestSubmitter({ledger:{...requests,submit:submission=>({state:'prepared',submission})},confirmKnownTitle:async()=>true,loadDetail:async()=>detail,now:()=>1000,today:()=> '2026-11-30',authorizeRequester:()=>({active:true,adultAllowed:false})});
 const privateGuid='https://tracker.invalid/download/file?passkey=synthetic-private-guid',seen=[];
 const releasePreviews=createReleasePreviews({requests,prepare,now:()=>1000,selectionOptions:{
  discoverCandidates:async()=>({state:'candidates',releaseState:'completed',items:[{guid:privateGuid,indexerId:1,title:'UNVERIFIED-RELEASE-NAME 1080p',size:100,seeders:10}]}),
  previewCandidate:async({candidate})=>{seen.push(candidate.guid);return {state:'preflight',torrentHash:'b'.repeat(40),episodeIds:[99],files:[{name:'UNVERIFIED-FILE-NAME.mkv',size:100,episodeIds:[99]}],correspondence:{files:[{name:'UNVERIFIED-FILE-NAME.mkv',size:100,state:'unknown'}]}}},readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]}),loadDetail:async()=>detail}});
 const origin='http://localhost:3000',app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,loadDetail:async()=>detail,submitRequest:async()=>null,readRequest:id=>requests.getRequest(id),releaseSelection:releasePreviews.selection,releasePreviews});
 t.after(async()=>{await app.close();requests.close();await rm(dir,{recursive:true,force:true})});
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Member',password:'synthetic-long-password'}}),cookie=login.headers['set-cookie'].split(';')[0];
 const session=await app.inject({url:'/api/session',headers:{cookie}}),headers={cookie,origin,'x-negev-csrf':session.json().csrfToken},drafts=[];
 for(const requestKey of ['same-command','same-command']){
  const opened=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey}});assert.equal(opened.statusCode,200,opened.body);
  const base='/api/release-previews/'+opened.json().previewId,found=await app.inject({url:base+'/releases',headers});assert.equal(found.statusCode,200,found.body);assert.equal(found.body.includes('UNVERIFIED'),false);assert.equal(found.body.includes('synthetic-private-guid'),false);drafts.push({base,token:found.json().items[0].token});
 }
 for(const [index,{base,token}] of drafts.entries()){
  const inspected=await app.inject({url:base+'/release-inspection?token='+token,headers});assert.equal(inspected.statusCode,200,inspected.body);assert.equal(inspected.body.includes('UNVERIFIED'),false);assert.deepEqual(inspected.json().files,[]);
  const chosen=await app.inject({method:'POST',url:base+'/release-choice',headers,payload:{action:'choose',revision:1,token}});assert.equal(chosen.statusCode,200,chosen.body);assert.equal(chosen.body.includes('UNVERIFIED'),false);assert.equal(chosen.body.includes('synthetic-private-guid'),false);assert.equal(chosen.json().control.phase,'chosen');
  if(index===1)assert.equal(chosen.json().created,false,'duplicate preview must retain its committed receipt signal');
 }
 assert.equal(requests.countRequests(),1);assert.ok(seen.length>0);assert.ok(seen.every(guid=>guid===privateGuid),'opaque display identities never replace the private provider descriptor');
});
test('preview HTTP lifecycle reuses real preparation without persisting until Grab',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-preview-http-'));const requests=openRequestLedger(path.join(dir,'db.sqlite'));t.after(async()=>{requests.close();await rm(dir,{recursive:true,force:true});});
 const user={id:7,username:'Member',role:'member',adultAllowed:true,sessionVersion:1};let current=user,pending=null,holdInspection=false,inspectionEntered=false,finishInspection;
 const accounts={authenticate:async()=>current,getSessionUser:()=>current,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false};
 const detail={state:'details',anidbId:42,title:'Known film',kind:'movie',restricted:false,complete:true,page:1,total:1,nextPage:null,airDate:'2020-01-01',endDate:'2020-01-01',episodeCount:1,episodes:[{id:99,number:1,type:'Episode',title:'Film',airDate:'2020-01-01'}]};
 const prepare=createHeldRequestSubmitter({ledger:{...requests,submit:submission=>({state:'prepared',submission})},confirmKnownTitle:async()=>true,loadDetail:async()=>detail,now:()=>1000,today:()=> '2026-11-20',authorizeRequester:()=>({active:true,adultAllowed:true})});
 const selectionOptions={readGroupRegistry:async()=>({match:()=>({state:'listed',scope:'global',groupId:16037,name:'EMBER'})}),discoverCandidates:async()=>({state:'candidates',releaseState:'completed',items:[{guid:'https://tracker.invalid/download/film?passkey=synthetic-preview-secret',indexerId:1,title:'[EMBER] Known film BD 1080p',size:100,seeders:10}]}),previewCandidate:async()=>{if(holdInspection){inspectionEntered=true;await new Promise(resolve=>{finishInspection=resolve;});}return ({state:'preflight',torrentHash:'b'.repeat(40),episodeIds:[99],files:[{name:'film.mkv',size:100,episodeIds:[99]}]});},readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]}),loadDetail:async()=>detail};
 const releasePreviews=createReleasePreviews({requests,prepare,selectionOptions,now:()=>1000});
 const origin='http://localhost:3000';const app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,submitRequest:async()=>{throw Error('must not submit through ordinary path');},readRequest:id=>requests.getRequest(id),readPendingTitleByKey:()=>pending,loadDetail:async()=>detail,releaseSelection:releasePreviews.selection,releasePreviews});t.after(()=>app.close());
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Member',password:'long-passphrase'}});const cookie=login.headers['set-cookie'].split(';')[0];const session=await app.inject({url:'/api/session',headers:{cookie}});const headers={cookie,origin,'x-negev-csrf':session.json().csrfToken};
 const opened=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'film'}});assert.equal(opened.statusCode,200,opened.body);const previewId=opened.json().previewId;
 const parallel=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'film'}});
 assert.equal(parallel.statusCode,200,parallel.body);
 const parallelBase='/api/release-previews/'+parallel.json().previewId;
 const parallelSearch=await app.inject({url:parallelBase+'/releases',headers:{cookie}});
 const base='/api/release-previews/'+previewId;const found=await app.inject({url:base+'/releases',headers:{cookie}});assert.equal(found.statusCode,200,found.body);assert.equal(found.body.includes('synthetic-preview-secret'),false);assert.equal(found.body.includes('tracker.invalid'),false);assert.equal(found.json().items[0].groupRegistration?.groupId,16037);assert.equal(requests.listRequests({requesterId:7}).items.length,0);
 const race=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'inspection-race'}});const raceBase='/api/release-previews/'+race.json().previewId;
 const raceSearch=await app.inject({url:raceBase+'/releases',headers});holdInspection=true;
 const inspection=app.inject({url:raceBase+'/release-inspection?token='+raceSearch.json().items[0].token,headers}).then(result=>result);
 for(let i=0;i<40&&!inspectionEntered;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(inspectionEntered,true,'background reader must start');
 const mode=await app.inject({method:'POST',url:raceBase+'/release-choice',headers,payload:{action:'begin',mode:'auto',revision:1}});
 assert.equal(mode.statusCode,200,mode.body);assert.equal(mode.json().control.mode,'auto');
 holdInspection=false;finishInspection();const inspected=await inspection;assert.equal(inspected.statusCode,200,inspected.body);assert.equal(inspected.json().requestId,undefined);assert.equal(inspected.json().state,'preflight');assert.equal(requests.listRequests({requesterId:7}).items.length,0);
 const control=await app.inject({url:base+'/release-choice',headers:{cookie}});const chosen=await app.inject({method:'POST',url:base+'/release-choice',headers,payload:{action:'choose',revision:control.json().control.revision,token:found.json().items[0].token}});assert.equal(chosen.statusCode,200,chosen.body);assert.equal(requests.listRequests({requesterId:7}).items.length,1);assert.equal(chosen.json().control.phase,'chosen');assert.equal(chosen.body.includes('synthetic-preview-secret'),false);assert.equal(chosen.body.includes('tracker.invalid'),false);assert.equal(JSON.stringify(chosen.json()).includes('proxyUrl'),false);
 const repeat=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'film'}});
 assert.equal(repeat.statusCode,200,repeat.body);assert.deepEqual(repeat.json(),{state:'existing',requestId:chosen.json().requestId,created:false});
 const retry=await app.inject({method:'POST',url:parallelBase+'/release-choice',headers,payload:{action:'choose',revision:1,token:parallelSearch.json().items[0].token}});
 assert.equal(retry.statusCode,200,retry.body);assert.equal(retry.json().requestId,chosen.json().requestId);assert.equal(retry.json().created,false);assert.equal(JSON.stringify(retry.json()).includes('proxyUrl'),false);
 assert.equal(requests.listRequests({requesterId:7}).items.length,1);
 const conflict=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:43,scope:'installment',requestKey:'film'}});
 assert.equal(conflict.statusCode,409,conflict.body);assert.equal(conflict.json().reason,'idempotency_key_conflict');
 pending={state:'resolved',anidbId:42,normalRequestId:chosen.json().requestId};
 const resolved=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'prepared'}});assert.equal(resolved.statusCode,202,resolved.body);assert.deepEqual(resolved.json(),{state:'existing',requestId:chosen.json().requestId,created:false});
 pending={state:'pending',anidbId:42,id:900};const waiting=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'waiting'}});assert.deepEqual(waiting.json(),{state:'pending',intentId:900,created:false});pending=null;
 requests.cancelRequest({requesterId:7,requestId:chosen.json().requestId,nowMs:1100});pending={state:'resolved',anidbId:42,normalRequestId:chosen.json().requestId};
 const cancelled=await app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:42,scope:'installment',requestKey:'prepared'}});assert.equal(cancelled.statusCode,409);assert.equal(cancelled.json().reason,'request_cancelled');pending=null;
 current={...user,id:8};const stranger=await app.inject({method:'POST',url:parallelBase+'/release-choice',headers,payload:{action:'choose',revision:1,token:parallelSearch.json().items[0].token}});assert.notEqual(stranger.statusCode,200);

});

test('HTTP commits release draft quota while retaining receipt replay and expiry',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-preview-quota-http-'));const requests=openRequestLedger(path.join(dir,'db.sqlite'));
 t.after(async()=>{requests.close();await rm(dir,{recursive:true,force:true});});let clock=1000;
 const user={id:7,username:'Member',role:'member',adultAllowed:true,sessionVersion:1};
 const prepare=async input=>({state:'prepared',submission:{...input,commandKey:'exact',intent:{state:'ready',anidbId:input.anidbId,kind:'series',title:'Example',episodeIds:[input.anidbId],monitorFuture:true},nowMs:clock}});
 const releasePreviews=createReleasePreviews({requests,prepare,now:()=>clock,selectionOptions:{}});
 const accounts={authenticate:async()=>user,getSessionUser:()=>user,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false};const origin='http://localhost:3000';
 const app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,releasePreviews,releaseSelection:releasePreviews.selection,submitRequest:async()=>{throw Error('ordinary submission forbidden');},readRequest:id=>requests.getRequest(id)});t.after(()=>app.close());
 const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Member',password:'long-passphrase'}});const cookie=login.headers['set-cookie'].split(';')[0];
 const session=await app.inject({url:'/api/session',headers:{cookie}});const headers={cookie,origin,'x-negev-csrf':session.json().csrfToken};
 const open=async id=>app.inject({method:'POST',url:'/api/release-previews',headers,payload:{anidbId:id,scope:'installment',requestKey:'key'+id}});
 const command=(id,payload)=>app.inject({method:'POST',url:`/api/release-previews/${id}/release-choice`,headers,payload});
 const abandoned=await open(999),draft=abandoned.json().previewId,closeUrl='/api/release-previews/'+draft+'/close';
 assert.equal((await app.inject({method:'POST',url:closeUrl,headers:{cookie,origin},payload:{}})).statusCode,403);
 assert.equal((await app.inject({method:'POST',url:closeUrl,headers,payload:{unexpected:true}})).statusCode,400);
 assert.equal((await app.inject({method:'POST',url:closeUrl,headers,payload:{}})).statusCode,200);
 assert.equal(releasePreviews.access(draft,7),null);assert.equal(requests.countRequests(),0);
 let first,last;
 for(let id=1;id<=11;id++){
  const opened=await open(id);assert.equal(opened.statusCode,200,opened.body);const previewId=opened.json().previewId;assert.ok(previewId);
  assert.equal(requests.listRequests({requesterId:7}).items.length,id-1,'browsing must not save');
  const begun=await command(previewId,{action:'begin',mode:'auto',revision:1});assert.equal(begun.statusCode,200,begun.body);
  const saved=await command(previewId,{action:'auto',revision:begun.json().control.revision});assert.equal(saved.statusCode,202,saved.body);assert.ok(saved.json().requestId);
  first??=previewId;last=previewId;
 }
 const replay=await command(last,{action:'auto',revision:2});assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().created,false);
 clock+=600001;const expired=await command(first,{action:'auto',revision:2});assert.equal(expired.statusCode,404);
 assert.equal((await open(211)).statusCode,200);
 assert.equal(requests.listRequests({requesterId:7}).items.length,11);
});
