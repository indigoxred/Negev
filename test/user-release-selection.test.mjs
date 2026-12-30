import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { buildUserApp } from '../src/web/user-app.mjs';
async function fixture(run) {
  let role='member',adultAllowed=false;const calls=[];
  const user=()=>({id:7,username:'member',role,adultAllowed,sessionVersion:1});
  const accounts={authenticate:async()=>user(),getSessionUser:({userId,version})=>userId===7&&version===1?user():null,registerInvite:async()=>null,
    createInvite:()=>null,revokeSessions:()=>false};
  const selection={snapshot:()=>({mode:'manual',phase:'selecting',revision:1}),
    search:async(id,query)=>{calls.push([id,query]);return {state:'candidates',items:[]};},
    begin:()=>({state:'updated'}),choose:()=>({state:'updated'}),auto:()=>({state:'updated'}),
    decide:()=>({state:'updated'}),inspect:()=>({state:'preflight',files:[]})};
  const app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:'http://localhost:3000',secureCookies:false,
    submitRequest:async()=>({state:'held'}),readRequest:id=>({id,requesterId:id===1?7:8,anidbId:id===3?99:42,episodeIds:[1]}),
    loadDetail:async({anidbId})=>({restricted:anidbId===99}),releaseSelection:selection});
  try {
    const login=await app.inject({method:'POST',url:'/api/login',headers:{origin:'http://localhost:3000'},payload:{username:'member',password:'test-passphrase'}});
    const cookie=login.headers['set-cookie'].split(';')[0];
    const session=await app.inject({url:'/api/session',headers:{cookie}});
    const headers={cookie,origin:'http://localhost:3000','x-negev-csrf':session.json().csrfToken};
    await run({app,headers,calls,selection,setAdmin:()=>{role='admin'},allowAdult:()=>{adultAllowed=true}});
  } finally {await app.close();}
}
test('members can search their own request, but not another user or adult title',()=>fixture(async({app,headers,calls,setAdmin})=>{
  assert.equal((await app.inject({url:'/api/requests/1/releases',headers})).statusCode,200);
  assert.equal((await app.inject({url:'/api/requests/2/releases',headers})).statusCode,404);
  setAdmin();assert.equal((await app.inject({url:'/api/requests/3/releases',headers})).statusCode,403);
  assert.equal(calls.length,1);
  assert.equal((await app.inject({url:'/api/requests/1/releases?offset=200',headers})).statusCode,400);
  assert.equal((await app.inject({url:'/api/requests/1/releases?offset=50',headers})).statusCode,200);
}));
test('selection writes require CSRF and a valid revision, and provider failures are recoverable',()=>fixture(async({app,headers,selection})=>{
  assert.equal((await app.inject({method:'POST',url:'/api/requests/1/release-choice',headers:{cookie:headers.cookie,origin:headers.origin},payload:{action:'begin',mode:'manual',revision:1}})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/requests/1/release-choice',headers,payload:{action:'begin',mode:'manual',revision:-1}})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url:'/api/requests/1/release-choice',headers,payload:{action:'begin',mode:'manual',revision:1}})).statusCode,200);
  selection.search=async()=>{throw new Error('provider-private-credential');};
  const failed=await app.inject({url:'/api/requests/1/releases',headers});
  assert.equal(failed.statusCode,503);assert.equal(failed.body.includes('provider-private'),false);
}));

test('saved selections and both proposal alternatives expose only opaque provider identities',()=>fixture(async({app,headers,selection})=>{
 const descriptor={guid:'https://tracker.invalid/download/1?passkey=synthetic-control-secret',indexerId:1,title:'[Group] Film 1080p',size:100,seeders:10};
 const saved={candidate:descriptor,preview:{torrentHash:'a'.repeat(40),episodeIds:[1],files:[{name:'film.mkv',size:100,episodeIds:[1]}]}};
 for(const control of [{mode:'manual',phase:'chosen',revision:2,selection:saved},{mode:'auto',phase:'proposal',revision:2,expiresMs:Date.now()+60000,proposal:{registered:saved,better:{...saved,candidate:{...descriptor,indexerId:2}},benefit:'Different release'}}]){
  selection.snapshot=()=>control;selection.choose=async()=>({state:'updated',control});
  const read=await app.inject({url:'/api/requests/1/release-choice',headers});
  const write=await app.inject({method:'POST',url:'/api/requests/1/release-choice',headers,payload:{action:'choose',revision:1,token:'receipt'}});
  for(const response of [read,write]){assert.equal(response.statusCode,200,response.body);assert.equal(response.body.includes('synthetic-control-secret'),false);assert.equal(response.body.includes('tracker.invalid'),false);assert.ok(response.json().control);}
 }
 assert.equal(descriptor.guid,'https://tracker.invalid/download/1?passkey=synthetic-control-secret');
}));

test('release filters and future preferences validate input and retain ownership and CSRF boundaries',()=>fixture(async({app,headers,selection})=>{
  const calls=[];selection.setPreference=async(...args)=>{calls.push(args);return {state:'updated'};};
  for(const query of ['quality=invalid','audio=invalid','offset=1'])assert.equal((await app.inject({url:'/api/requests/1/releases?'+query,headers})).statusCode,400);
  assert.equal((await app.inject({url:'/api/requests/1/releases?quality=bd1080&audio=japanese',headers})).statusCode,200);
  const payload={action:'preference',group:'SubsPlease',audio:'japanese',revision:1};
  const post=(id,body=payload,h=headers)=>app.inject({method:'POST',url:`/api/requests/${id}/release-choice`,headers:h,payload:body});
  assert.equal((await post(2)).statusCode,404);
  assert.equal((await post(1,payload,{cookie:headers.cookie,origin:headers.origin})).statusCode,403);
  for (const futureResolution of ['1080',720,2160,null]) {
    assert.equal((await post(1,{...payload,futureResolution})).statusCode,400);
  }
  assert.equal((await post(1,{action:'choose',token:'receipt',revision:1,futureResolution:1080})).statusCode,400);
  assert.equal((await post(1,{action:'future-auto',revision:1,futureResolution:1080})).statusCode,400);
  assert.equal((await post(1,{...payload,audio:'invalid'})).statusCode,400);
  assert.equal((await post(1,{action:'choose',token:'receipt',revision:1,preferFutureGroup:'yes'})).statusCode,400);
  assert.equal(calls.length,0);
  assert.equal((await post(1)).statusCode,200);assert.deepEqual(calls.map(args=>args.slice(0,4)),[[1,'SubsPlease',1,'japanese']]);
}));

test('the public release route validates and forwards the optional pack checkbox',()=>fixture(async({app,headers,selection})=>{
 const seen=[];selection.search=async(...args)=>{seen.push(args);return{state:'candidates',items:[]};};
 for(const value of ['true','false'])assert.equal((await app.inject({url:'/api/requests/1/releases?packsOnly='+value,headers})).statusCode,200);
 assert.deepEqual(seen.map(args=>args[3].packsOnly),[true,false]);
 assert.equal((await app.inject({url:'/api/requests/1/releases?packsOnly=yes',headers})).statusCode,400);
 assert.equal(seen.length,2);
}));

test('read-only evidence checks preserve ownership and the explicit selection rate budget',()=>fixture(async({app,headers,selection,setAdmin})=>{
 const url='/api/requests/1/release-inspection?token=receipt';
 assert.equal((await app.inject({url})).statusCode,401);
 assert.equal((await app.inject({url:'/api/requests/2/release-inspection?token=receipt',headers})).statusCode,404);
 setAdmin();assert.equal((await app.inject({url:'/api/requests/3/release-inspection?token=receipt',headers})).statusCode,403);
 for(const query of ['','token=','token='+ 'a'.repeat(65),'token=x&extra=yes'])assert.equal((await app.inject({url:'/api/requests/1/release-inspection'+(query?'?'+query:''),headers})).statusCode,400);
 for(let i=0;i<35;i++)assert.equal((await app.inject({url,headers:{cookie:headers.cookie}})).statusCode,200);
 assert.equal((await app.inject({method:'POST',url:'/api/requests/1/release-choice',headers,payload:{action:'choose',revision:1,token:'receipt'}})).statusCode,200);
 selection.inspect=async()=>{throw Error('private-provider-secret');};const failed=await app.inject({url,headers});assert.equal(failed.statusCode,503);assert.equal(failed.body.includes('private-provider'),false);
}));

test('Manual coverage exposes only selected-extra counts, including for a filtered account', () =>
  fixture(async ({ app, headers, selection, allowAdult }) => {
    const preview = { state: 'preflight', torrentHash: 'a'.repeat(40), episodeIds: [1],
      files: [{ name: 'episode.mkv', size: 100, episodeIds: [1] }],
      extraCoverage: { coveredKeys: ['internal-target-one'], missingKeys: ['internal-target-two'] } };
    selection.inspect = async () => preview;
    selection.snapshot = () => ({ mode: 'manual', phase: 'chosen', revision: 2,
      selection: { candidate: { guid: 'opaque', indexerId: 1, title: 'Sample' }, preview } });
    for (const enabled of [false, true]) {
      if (enabled) allowAdult();
      const inspected = await app.inject({ url: '/api/requests/1/release-inspection?token=receipt', headers });
      const saved = await app.inject({ url: '/api/requests/1/release-choice', headers });
      assert.equal(inspected.statusCode, 200, inspected.body);
      assert.equal(saved.statusCode, 200, saved.body);
      assert.deepEqual(inspected.json().selectedExtraCoverage, { covered: 1, total: 2 });
      assert.deepEqual(saved.json().control.selection.preview.selectedExtraCoverage, { covered: 1, total: 2 });
      assert.equal(inspected.body.includes('internal-target-'), false);
      assert.equal(saved.body.includes('internal-target-'), false);
    }
  }));

test('an account with hidden group metadata cannot probe a strict profile by requesting repair',()=>fixture(async({app,headers,selection,allowAdult})=>{
 let writes=0;
 selection.setPreference=async()=>{writes++;return {state:'updated'};};
 const post=()=>app.inject({method:'POST',url:'/api/requests/1/release-choice',headers,
  payload:{action:'preference',group:'Group',revision:1,futureResolution:1080}});
 assert.equal((await post()).statusCode,403);
 assert.equal(writes,0);
 allowAdult();
 assert.equal((await post()).statusCode,200);
 assert.equal(writes,1);
}));
