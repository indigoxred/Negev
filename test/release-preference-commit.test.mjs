import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {buildUserApp} from '../src/web/user-app.mjs';
import {createReleaseSelection} from '../src/acquisition/release-selection.mjs';
const origin='http://localhost:3000';
for(const mode of ['downgrade-allages','downgrade-restricted','unchanged'])test('Manual choice commits the current future-group permission: '+mode,async()=>{
 let adultAllowed=true;const user=()=>({id:7,username:'Owner',role:'member',adultAllowed,sessionVersion:1});
 const accounts={authenticate:async()=>user(),getSessionUser:()=>user(),registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false};
 const request={id:1,requesterId:7,anidbId:42,status:'held',kind:'series',episodeIds:[1],monitorFuture:true,watchClosed:false};
 let control={mode:'manual',phase:'selecting',revision:1,preference:{group:'OriginalGroup',audio:'japanese',knownEpisodeIds:[1],createdMs:1000}};
 const requests={getRequest:()=>request,getReleaseControl:()=>control,getPreferredWait:()=>null,updateReleaseControl:(id,rev,next)=>{assert.equal(rev,control.revision);control={...control,...next,revision:rev+1};return{state:'updated',control}}};
 const selection=createReleaseSelection({requests,discoverCandidates:async()=>({state:'candidates',releaseState:'airing',items:[{guid:'release',indexerId:1,title:'[NewGroup] Example - 01 WEB 1080p',size:100,seeders:10}]}),previewCandidate:async()=>{if(mode!=='unchanged')adultAllowed=false;return{state:'preflight',torrentHash:'a'.repeat(40),episodeIds:[1],files:[{name:'file.mkv',size:100,episodeIds:[1]}]}},readPublicCoverage:async()=>({availableEpisodeIds:[],uncertainEpisodeIds:[]})});
 const app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,submitRequest:async()=>null,readRequest:()=>request,loadDetail:async()=>({restricted:mode==='downgrade-restricted'}),releaseSelection:selection});
 try{
  const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'long-owner-passphrase'}});
  const cookie=login.headers['set-cookie'].split(';')[0];const session=await app.inject({url:'/api/session',headers:{cookie}});const headers={cookie,origin,'x-negev-csrf':session.json().csrfToken};
  const found=await app.inject({url:'/api/requests/1/releases',headers});assert.equal(found.statusCode,200);
  const response=await app.inject({method:'POST',url:'/api/requests/1/release-choice',headers,payload:{action:'choose',revision:1,token:found.json().items[0].token,preferFutureGroup:true}});
  assert.equal(response.statusCode,mode==='downgrade-restricted'?403:200,response.body);
  assert.equal(control.preference.group,mode==='unchanged'?'NewGroup':'OriginalGroup');
  if(mode!=='downgrade-restricted')assert.equal(control.selection.preview.torrentHash,'a'.repeat(40));
 }finally{await app.close();}
});
