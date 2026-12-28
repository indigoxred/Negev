import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { buildUserApp } from '../src/web/user-app.mjs';
const origin='http://localhost:3000';
const rawGet=(port,path,headers)=>new Promise((resolve,reject)=>{
 const request=httpRequest({host:'127.0.0.1',port,path,method:'GET',headers:{...headers,host:'localhost:3000'}},response=>{
  const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('error',reject);
  response.on('end',()=>resolve({statusCode:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString()}));
 });request.on('error',reject);request.end();
});
async function fixture(run) {
 let allowed=false, valid=true; const classes=new Map([[1,false],[2,true],[3,null]]);
 const user=()=>({id:7,username:'Viewer',role:'admin',adultAllowed:allowed,sessionVersion:1});
 const accounts={getAiringPreferences:()=>({mode:'all',trackedAnidbIds:[]}),authenticate:async()=>user(),getSessionUser:({userId})=>valid&&userId===7?user():null,getActiveUser:({userId})=>userId===7?user():{id:8,adultAllowed:false},registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false};
 const items=[1,2,3].map(anidbId=>({anidbId,title:`SECRET-${anidbId}`,relation:'sequel',id:anidbId,requesterId:7,status:'held',canCancel:true,kind:'series',episodeIds:[10],progress:{state:'saved',targetCount:1,publicAvailability:'unverified'},state:'held',reason:'pending',nowMs:1}));
 const selection={search:async()=>({state:'candidates',items:[{title:'SECRET-release'}]}),snapshot:()=>null,context:async()=>({title:'SECRET-context'}),begin:()=>({state:'updated'})};
 const submissions=[]; const gate={refresh:async()=>({state:'ready'}),status:()=> 'eligible'};
 const options={listOperationalReview:async()=>({state:'review',items:items.map(item=>({...item,attemptId:item.id,requestId:item.id,stage:'start_hold',observedMs:0})),nextAfterAttemptId:3}),listLibraryTitles:async()=>({state:'current_proofs',items:items.map(item=>({...item,verifiedEpisodeCount:1,lastVerifiedMs:0})),nextAfterAnidbId:3}),listAiringSchedule:async()=>({state:'ready',week:'2026-W48',checkedMs:0,items:items.map(item=>({...item,adult:false,scheduledDate:'2026-11-28',episodeNumber:'1',libraryPresence:{state:'unknown',verifiedEpisodeCount:0}}))}),listSeasonalTitles:async({year,season})=>({state:'ready',year,season,sourceDate:'2026-11-28',availableTags:[],total:3,items:items.map(item=>({...item,adult:false,type:'TV',releaseStatus:'airing'})),nextAfter:3}),ownershipGate:gate,accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,submitRequest:async input=>{submissions.push(input);return {state:'held',requestId:1};},readRequest:id=>({...items[id-1],requesterId:id===2?8:7}),listRequests:()=>({items,nextBeforeId:2}),listPendingTitles:()=>({items,nextBeforeId:2}),titleRegistry:{observe:()=>true,isKnownTitle:()=>true},
 loadRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,completeness:'unproven',items}),
 loadDetail:async({anidbId})=>({state:'details',anidbId,restricted:classes.get(anidbId),title:`SECRET-${anidbId}`}),
 readDisplayMetadata:async({anidbId})=>({state:'display',anidbId,restricted:classes.get(anidbId)}),
 readCataloguePoster:async()=>({state:'image',type:'image/jpeg',bytes:Buffer.from('SECRET-image')}),
 readPoster:async()=>({state:'image',type:'image/jpeg',bytes:Buffer.from('SECRET-image')}),readPosterTitle:async()=>2,
 getTitleCheck:async()=>({state:'done',generation:1,totalCount:1,checkedCount:1,recentAvailableCount:1}),observePublicTarget:async()=>({state:'available'}),releaseSelection:selection};
 options.releasePreviews={selection,access:(previewId,userId)=>previewId==='synthetic-preview'&&userId===7?1:null,readRequest:id=>items[id-1],command:(_previewId,_userId,body)=>selection.inspect(1,body.token)};
 options.readVisiblePresence=(anidbId,view,weekly)=>({anidbId,presence:{state:'in_library',verifiedEpisodeCount:1,...(weekly?{playableNumbers:[...weekly]}:{})}});
 const app=await buildUserApp(options);
 try {const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Viewer',password:'long-passphrase'}});const cookie=login.headers['set-cookie'].split(';')[0];const session=await app.inject({url:'/api/session',headers:{cookie}});await run({app,headers:{cookie,origin,'x-negev-csrf':session.json().csrfToken},classes,selection,options,gate,submissions,items,allow:value=>{allowed=value},revoke:()=>{valid=false}});}finally{await app.close();}
}
test('related titles verify each current classification and keep only safe metadata',()=>fixture(async({app,headers})=>{
 const response=await app.inject({url:'/api/catalogue/1/related',headers});assert.equal(response.statusCode,200);assert.deepEqual(response.json().items.map(x=>x.anidbId),[1]);
}));

test('matched library route filters restricted and unknown metadata for every accepted request target',()=>fixture(async({app,headers})=>{
 await app.listen({host:'127.0.0.1',port:0});const port=app.server.address().port;
 for(const path of ['/api/library','/%61pi/library','http://localhost:3000/api/library']){
  const response=await rawGet(port,path,headers);assert.equal(response.statusCode,200,path);
  assert.deepEqual(JSON.parse(response.body).items.map(item=>item.anidbId),[1],path);
  assert.equal(response.body.includes('SECRET-2'),false,path);assert.equal(response.body.includes('SECRET-3'),false,path);
  assert.match(response.headers['cache-control'],/no-store/,path);
 }
}));

test('matched poster route denies restricted and unknown images for every accepted request target',()=>fixture(async({app,headers})=>{
 await app.listen({host:'127.0.0.1',port:0});const port=app.server.address().port;
 for(const id of [2,3])for(const path of [`/api/catalogue/posters/anidb/${id}`,`/%61pi/catalogue/posters/anidb/${id}`,`http://localhost:3000/api/catalogue/posters/anidb/${id}`]){
  const response=await rawGet(port,path,headers);assert.equal(response.statusCode,403,path);
  assert.equal(response.body.includes('SECRET-image'),false,path);assert.match(response.headers['cache-control'],/no-store/,path);
 }
 const safe=await rawGet(port,'/%61pi/catalogue/posters/anidb/1',headers);assert.equal(safe.statusCode,200);assert.equal(safe.body,'SECRET-image');
}));
test('history retains cancellation identity and pagination but redacts restricted and unknown metadata',()=>fixture(async({app,headers})=>{
 for(const url of ['/api/requests','/api/request-preparations']) {const response=await app.inject({url,headers});assert.equal(response.statusCode,200);assert.equal(response.json().nextBeforeId,2);assert.equal(response.json().items.length,3);assert.equal(response.json().items[1].id,2);assert.equal(response.body.includes('SECRET-2'),false);assert.equal(response.body.includes('SECRET-3'),false);assert.equal(response.body.includes('SECRET-1'),true);}
}));

test('restricted release listings withhold unverified names in saved-request and preview routes',()=>fixture(async({app,headers,selection,allow})=>{
 selection.search=async()=>({state:'candidates',items:[{guid:'opaque-id',token:'receipt',indexerId:1,title:'UNRELATED-RELEASE-NAME',group:'UNRELATED-GROUP',indexer:'UNRELATED-INDEXER',eligible:true,size:100,seeders:4,resolution:1080}]});
 for(const base of ['/api/requests/1','/api/release-previews/synthetic-preview']){
  const response=await app.inject({url:base+'/releases',headers});assert.equal(response.statusCode,200,response.body);
  assert.equal(response.body.includes('UNRELATED'),false);assert.equal(response.json().items[0].token,'receipt');assert.equal(response.json().items[0].metadataHidden,true);
 }
 allow(true);const allowed=await app.inject({url:'/api/requests/1/releases',headers});assert.equal(allowed.statusCode,200);assert.equal(allowed.body.includes('UNRELATED-RELEASE-NAME'),true);
}));

test('restricted inspection withholds rejected names and unrelated approved-manifest members',()=>fixture(async({app,headers,selection})=>{
 for(const base of ['/api/requests/1','/api/release-previews/synthetic-preview']){
  selection.inspect=async()=>({state:'inspection',selectionStatus:'rejected',reason:'identity_mismatch',files:[{name:'UNRELATED-REJECTED.mkv',size:1,type:'video'}]});
  const rejected=await app.inject({url:base+'/release-inspection?token=receipt',headers});assert.equal(rejected.statusCode,200,rejected.body);assert.equal(rejected.body.includes('UNRELATED'),false);assert.deepEqual(rejected.json().files,[]);
  selection.inspect=async()=>({state:'preflight',torrentHash:'a'.repeat(40),episodeIds:[10],selectionStatus:'eligible',files:[{name:'Safe.mkv',size:1,episodeIds:[10]},{name:'UNRELATED-OTHER.mkv',size:1,episodeIds:[20]},{name:'UNRELATED-UNVERIFIED.mkv',size:1,episodeIds:[10]}],subtitles:[{name:'UNRELATED.ass',size:1}],bonusFiles:[{name:'UNRELATED-OVA.mkv',anidbId:2}],filesToExclude:[{name:'UNRELATED-EXCLUDED.mkv'}],correspondence:{files:[{name:'Safe.mkv',size:1,state:'previously_verified'},{name:'UNRELATED-OTHER.mkv',size:1,state:'likely'},{name:'UNRELATED-UNVERIFIED.mkv',size:1,state:'unknown'}]}});
  const checked=await app.inject({url:base+'/release-inspection?token=receipt',headers});assert.equal(checked.statusCode,200,checked.body);assert.equal(checked.body.includes('UNRELATED'),false);assert.equal(checked.body.includes('a'.repeat(40)),false,'unverified torrent coordinates stay private');assert.deepEqual(checked.json().files.map(file=>file.name),['Safe.mkv']);assert.equal(checked.json().selectionStatus,'eligible');
 }
}));

test('restricted saved controls and proposals withhold unverified candidate names',()=>fixture(async({app,headers,selection})=>{
 const selected={candidate:{guid:'private-provider-id',indexerId:1,title:'UNRELATED-SAVED-NAME',size:1},preview:{episodeIds:[10],files:[{name:'Safe.mkv',size:1,episodeIds:[10]}],correspondence:{files:[{name:'Safe.mkv',size:1,state:'previously_verified'}]},torrentHash:'a'.repeat(40)}};
 for(const control of [{mode:'manual',phase:'chosen',revision:2,selection:selected},{mode:'auto',phase:'proposal',revision:2,proposal:{registered:selected,better:selected,benefit:'Better source'}}]){
  selection.snapshot=()=>control;
  for(const base of ['/api/requests/1','/api/release-previews/synthetic-preview']){const response=await app.inject({url:base+'/release-choice',headers});assert.equal(response.statusCode,200,response.body);assert.equal(response.body.includes('UNRELATED'),false);assert.equal(response.body.includes('Safe.mkv'),true);}
 }
}));

test('restricted contexts and controls hide provider-derived future group names without losing intent flags',()=>fixture(async({app,headers,selection})=>{
 const group='UNVERIFIED-SAVED-GROUP';
 selection.snapshot=()=>({mode:'manual',phase:'selecting',revision:2,preference:{group,audio:'japanese',knownEpisodeIds:[10],createdMs:1}});
 selection.context=async()=>({confirmedAiring:true,preferredGroup:group,preferredWait:{group,audio:'japanese',deadlineMs:10000}});
 selection.search=async()=>({state:'candidates',items:[],confirmedAiring:true,preferredGroup:group,preferredWait:{group,audio:'japanese',deadlineMs:10000}});
 for(const url of ['/api/requests/1/release-choice','/api/requests/1/releases']){
  const response=await app.inject({url,headers});assert.equal(response.statusCode,200,response.body);assert.equal(response.body.includes(group),false);
  const data=response.json();if(data.control){assert.equal(data.control.preference.groupHidden,true);assert.equal(data.control.preference.audio,'japanese');assert.equal(data.context.preferredGroupHidden,true);assert.equal(data.context.preferredWait.groupHidden,true);assert.equal(data.context.preferredWait.deadlineMs,10000);}
  else{assert.equal(data.preferredGroupHidden,true);assert.equal(data.preferredWait.groupHidden,true);}
 }
}));

test('safe-title history also withholds provider-derived preference groups',()=>fixture(async({app,headers,items})=>{
 items[0].releasePreference={group:'UNVERIFIED-HISTORY-GROUP',audio:'japanese'};items[0].preferredWait={group:'UNVERIFIED-HISTORY-GROUP',deadlineMs:10000};
 for(const url of ['/api/requests','/api/requests/1']){
  const response=await app.inject({url,headers});assert.equal(response.statusCode,200,response.body);assert.equal(response.body.includes('UNVERIFIED-HISTORY-GROUP'),false);
  const safe=response.json().items?.find(item=>item.id===1)??response.json();assert.equal(safe.title,'SECRET-1');assert.equal(safe.releasePreference.groupHidden,true);assert.equal(safe.preferredWait.groupHidden,true);
 }
}));

test('hidden request preparation and admin history keeps opaque action identity but no catalogue coordinates',()=>fixture(async({app,headers})=>{
 for(const url of ['/api/requests','/api/request-preparations','/api/admin/review']){
  const response=await app.inject({url,headers});assert.equal(response.statusCode,200,response.body);const hidden=response.json().items.find(item=>(item.id??item.requestId)===2);
  assert.equal(hidden.metadataHidden,true);assert.equal(hidden.id??hidden.requestId,2);assert.equal('anidbId' in hidden,false,url);assert.equal('episodeIds' in hidden,false,url);
  if(url==='/api/requests'){assert.equal(hidden.canCancel,true);assert.equal(hidden.progress.targetCount,1);}
  if(url==='/api/admin/review'){assert.equal(hidden.attemptId,2);assert.equal(hidden.stage,'start_hold');}
 }
 const direct=await app.inject({url:'/api/requests/2',headers});assert.equal(direct.statusCode,200);assert.equal(direct.json().id,2);assert.equal('anidbId' in direct.json(),false);assert.equal('episodeIds' in direct.json(),false);
}));
test('posters, title checks and episode observations deny restricted and unknown direct targets',()=>fixture(async({app,headers})=>{
 for(const url of ['/api/catalogue/posters/anidb/2','/api/catalogue/posters/anidb/3','/api/catalogue/posters/12345678-1234-1234-1234-123456789012','/api/catalogue/2/title-check','/api/catalogue/3/episodes/1/availability?kind=series']) {const response=await app.inject({url,headers});assert.equal(response.statusCode,403,url);assert.equal(response.body.includes('SECRET'),false);assert.match(response.headers['cache-control'],/no-store/);}
}));
test('release metadata rereads permission after an awaited provider result',()=>fixture(async({app,headers,allow,selection})=>{
 allow(true);selection.search=async()=>{allow(false);return {state:'candidates',items:[{title:'SECRET-release'}]};};const response=await app.inject({url:'/api/requests/3/releases',headers});assert.equal(response.statusCode,403);assert.equal(response.headers['x-negev-adult-allowed'],'false');assert.equal(response.body.includes('SECRET'),false);
}));
test('admin actor cannot use a release picker for a restricted request owner',()=>fixture(async({app,headers,allow})=>{
 allow(true);const response=await app.inject({url:'/api/requests/2/releases',headers});assert.equal(response.statusCode,403);
}));
test('session revocation during a provider await withholds the response',()=>fixture(async({app,headers,allow,revoke,selection})=>{
 allow(true);selection.search=async()=>{revoke();return {state:'candidates',items:[{title:'SECRET-release'}]};};const response=await app.inject({url:'/api/requests/1/releases',headers});assert.equal(response.statusCode,401);assert.equal(response.body.includes('SECRET'),false);
}));
test('direct request history redacts a restricted title while retaining its cancellation identity',()=>fixture(async({app,headers})=>{
 const response=await app.inject({url:'/api/requests/2',headers});assert.equal(response.statusCode,200);assert.equal(response.json().id,2);assert.equal(response.json().state,'held');assert.equal(response.json().status,'held');assert.equal(response.json().canCancel,true);assert.equal(response.body.includes('SECRET-2'),false);
}));
test('reclassification applies to the next request without a process restart',()=>fixture(async({app,headers,classes})=>{
 assert.equal((await app.inject({url:'/api/catalogue/1',headers})).statusCode,200);classes.set(1,true);assert.equal((await app.inject({url:'/api/catalogue/1',headers})).statusCode,403);classes.set(1,null);assert.equal((await app.inject({url:'/api/catalogue/1',headers})).statusCode,403);classes.set(1,false);assert.equal((await app.inject({url:'/api/catalogue/1',headers})).statusCode,200);
}));
test('UID artwork resolves only a server-observed search association and fails closed after app restart',async()=>{
 const user={id:7,username:'Viewer',role:'member',adultAllowed:false,sessionVersion:1};
 const accounts={getAiringPreferences:()=>({mode:'all',trackedAnidbIds:[]}),authenticate:async()=>user,getSessionUser:()=>user,registerInvite:async()=>null,createInvite:()=>null,revokeSessions:()=>false};
 const uid='12345678-1234-1234-1234-123456789012';
 for(let restart=0;restart<2;restart++) {
  const app=await buildUserApp({accounts,sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,submitRequest:async()=>null,readRequest:()=>null,titleRegistry:{observe:()=>true,isKnownTitle:()=>true},searchTitles:async()=>({state:'results',total:1,items:[{anidbId:1,title:'Safe',adult:false,posterUid:uid}]}),readDisplayMetadata:async()=>({restricted:false}),readPoster:async()=>({state:'image',type:'image/jpeg',bytes:Buffer.from('image')})});
  try {const login=await app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Viewer',password:'long-passphrase'}});const headers={cookie:login.headers['set-cookie'].split(';')[0]};
   assert.equal((await app.inject({url:'/api/catalogue/posters/'+uid,headers})).statusCode,403);
   await app.inject({url:'/api/catalogue/search?q=safe',headers});
   const poster=await app.inject({url:'/api/catalogue/posters/'+uid,headers});assert.equal(poster.statusCode,200);assert.equal(poster.body,'image');assert.equal(poster.headers['cache-control'],'no-store');
  } finally {await app.close();}
 }
});

test('permission revocation during request ownership refresh prevents submitting a restricted request',()=>fixture(async({app,headers,allow,gate,submissions})=>{
 allow(true);gate.refresh=async()=>{allow(false);return {state:'ready'};};
 const response=await app.inject({method:'POST',url:'/api/requests',headers,payload:{anidbId:2,scope:'installment',requestKey:'revoke'}});assert.equal(response.statusCode,403);assert.equal(submissions.length,0);
}));
test('a permission change between rows cannot leave an earlier restricted row in a filtered response',()=>fixture(async({app,headers,allow,classes,options})=>{
 let marker=false,ticks=0;const originalGet=classes.get.bind(classes),sessionUser=options.accounts.getSessionUser;
 classes.get=id=>{if(id===1&&!marker){marker=true;allow(true);}return originalGet(id);};
 options.accounts.getSessionUser=input=>{if(marker&&++ticks>=4)allow(false);return sessionUser(input);};
 const response=await app.inject({url:'/api/requests',headers});assert.equal(response.statusCode,200);assert.equal(response.headers['x-negev-adult-allowed'],'false');assert.equal(response.body.includes('SECRET-2'),false);
}));
test('an administrator cannot execute release commands for a disabled request owner',()=>fixture(async({app,headers,allow,classes,options,selection})=>{
 allow(true);classes.set(2,false);options.accounts.getActiveUser=()=>null;let commands=0;selection.begin=()=>{commands++;return {state:'updated'};};
 const response=await app.inject({method:'POST',url:'/api/requests/2/release-choice',headers,payload:{action:'begin',mode:'manual',revision:0}});assert.equal(response.statusCode,403);assert.equal(commands,0);
}));



test('library, airing and season rows use current classification and preserve their original cursors',()=>fixture(async({app,headers})=>{
 for(const [url,cursor] of [['/api/library','nextAfterAnidbId'],['/api/airing',null],['/api/seasons?year=2026&season=FALL','nextAfter']]) {const response=await app.inject({url,headers});assert.equal(response.statusCode,200,response.body);assert.deepEqual(response.json().items.map(item=>item.anidbId),[1]);if(cursor)assert.equal(response.json()[cursor],3);assert.equal(response.body.includes('SECRET-2'),false);assert.equal(response.body.includes('SECRET-3'),false);}
}));
test('binary responses publish the permission reread after classification and keep the correct body length',()=>fixture(async({app,headers,classes,allow})=>{
 const original=classes.get.bind(classes);classes.get=id=>{allow(true);return original(id);};
 const response=await app.inject({url:'/api/catalogue/posters/anidb/2',headers});assert.equal(response.statusCode,200);assert.equal(response.headers['x-negev-adult-allowed'],'true');assert.equal(Number(response.headers['content-length']),Buffer.byteLength(response.body));
}));
test('redacted history supplies a generic title and safe status for the actual request presenter',()=>fixture(async({app,headers})=>{
 const response=await app.inject({url:'/api/requests/2',headers});const item=response.json();
 assert.equal(item.title,'Title hidden by account permissions');assert.equal(item.metadataHidden,true);assert.equal(item.englishTitle,null);assert.equal(item.progress.state,'saved');
 const {createRequestController}=await import('../src/web/public/request-controller.mjs');const {requestItemPresentation}=createRequestController({});assert.equal(requestItemPresentation(item).stage,'Requested');
}));


test('an adult-disabled administrator retains safe review controls without title metadata',()=>fixture(async({app,headers})=>{
 const response=await app.inject({url:'/api/admin/review',headers});assert.equal(response.statusCode,200,response.body);assert.equal(response.json().nextAfterAttemptId,3);const restricted=response.json().items[1];assert.equal(restricted.attemptId,2);assert.equal(restricted.requestId,2);assert.equal(restricted.stage,'start_hold');assert.equal(restricted.title,'Title hidden by account permissions');assert.equal(response.body.includes('SECRET-2'),false);
}));
test('an administrator losing its role during search cannot return another owner release metadata',()=>fixture(async({app,headers,allow,classes,selection,options})=>{
 allow(true);classes.set(2,false);const original=options.accounts.getSessionUser;
 selection.search=async()=>{options.accounts.getSessionUser=input=>({...original(input),role:'member'});return {state:'candidates',items:[{title:'SECRET-release'}]};};
 const response=await app.inject({url:'/api/requests/2/releases',headers});assert.equal(response.statusCode,404);assert.equal(response.body.includes('SECRET'),false);
}));

test('session payload and permission header use the same final account state',()=>fixture(async({app,headers,allow,options})=>{
 allow(true);let reads=0;const original=options.accounts.getSessionUser;
 options.accounts.getSessionUser=input=>{const value=original(input);if(++reads===1)allow(false);return value;};
 const response=await app.inject({url:'/api/session',headers});assert.equal(response.statusCode,200);assert.equal(response.headers['x-negev-adult-allowed'],'false');assert.equal(response.json().user.adultAllowed,false);
}));

for (const [url,status] of [['/api/admin/review',403],['/api/requests?scope=all',403],['/api/requests/2',404]]) test('role demotion during classification cannot release privileged metadata: '+url,()=>fixture(async({app,headers,classes,options})=>{
 const readClass=classes.get.bind(classes),readUser=options.accounts.getSessionUser;
 classes.get=id=>{options.accounts.getSessionUser=input=>({...readUser(input),role:'member'});return readClass(id);};
 const response=await app.inject({url,headers});assert.equal(response.statusCode,status);assert.equal(response.body.includes('SECRET'),false);
}));

test('revocation during the final target authorization cannot return a previously captured detail payload',()=>fixture(async({app,headers,allow,options})=>{
 allow(true);let reads=0;const original=options.accounts.getSessionUser;
 options.accounts.getSessionUser=input=>{const value=original(input);if(++reads===4)allow(false);return value;};
 const response=await app.inject({url:'/api/catalogue/2',headers});assert.equal(response.statusCode,403);assert.equal(response.body.includes('SECRET-2'),false);
}));

test('the same completed request keeps safe lifecycle history while its title is redacted',()=>fixture(async({app,headers,items,allow,classes})=>{
 items[1].progress.oneTimeAcquisitionComplete=true;
 for(const visible of [true,false,true]){
  allow(visible);classes.set(2,visible?false:null);
  const result=await app.inject({url:'/api/requests/2',headers});assert.equal(result.statusCode,200);
  const item=result.json();assert.equal(item.progress.oneTimeAcquisitionComplete,true);
  assert.equal(item.metadataHidden===true,!visible);if(!visible)assert.equal(result.body.includes('SECRET-2'),false);
 }
}));

test('visible coverage is bounded, private and subject to current account classification',()=>fixture(async({app,headers,allow,revoke})=>{
  const url='/api/catalogue/visible?view=discover&ids=1,2,3';
  assert.equal((await app.inject({url})).statusCode,401);
  for(const ids of ['0','1,1','2147483648','1,2,x',Array.from({length:25},(_,i)=>i+1).join(',')])
    assert.equal((await app.inject({url:'/api/catalogue/visible?view=discover&ids='+ids,headers})).statusCode,400);
  const weekly='/api/catalogue/visible?view=airing&ids=1,2&weekly=';
  const exact=await app.inject({url:weekly+'1.1500,2.777,1.1500',headers});
  assert.deepEqual(exact.json().items.map(x=>x.presence.playableNumbers),[[1500]]);
  for(const invalid of ['1.0','1.NaN','3.1',Array(49).fill('1.11').join(',')])
    assert.equal((await app.inject({url:weekly+invalid,headers})).statusCode,400);
  const visible=await app.inject({url,headers});
  assert.equal(visible.statusCode,200);
  assert.equal(visible.headers['cache-control'],'no-store');
  assert.deepEqual(visible.json().items.map(x=>x.anidbId),[1]);
  allow(true);
  assert.equal((await app.inject({url,headers})).json().items.length,3);
  revoke();
  assert.equal((await app.inject({url,headers})).statusCode,401);
}));
