import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {openFileProofLedger} from '../src/availability/file-proof-ledger.mjs';
import {createUserService} from '../src/web/user-service.mjs';
const origin='http://localhost:3000';
import {openEpisodeEditions} from '../src/catalogue/episode-editions.mjs';
import {openLibraryEpisodeIndex} from '../src/catalogue/library-episode-index.mjs';

for(const declared of [1,6])for(const ids of [[20],[21,22],[31,32,33]])test('authenticated Library retains numbered edition declared '+declared+' parts '+ids.length+' across archive warm-up and restart',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'numbered-api-'));
 const dbPath=path.join(root,'state.sqlite');
 try{
 await writeFile(path.join(root,'anime-titles.dat.gz'),gzipSync('13|1|x-jat|Local Library Name\n'));
 const accounts=openAccountLedger(dbPath);
 try{await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'})}finally{accounts.close()}
 const episodes=[20,21,22,31,32,33].map((id,i)=>({id,type:'Episode',number:i+1,
   title:['TV Special','Part 1 of 2','Part 2 of 2','Part 1 of 3','Part 2 of 3','Part 3 of 3'][i],airDate:'2020-08-12'}));
 const detail={anidbId:13,kind:'series',state:'details',format:'TV Special',complete:true,page:1,
   nextPage:null,title:'Example',restricted:false,airDate:'2020-08-12',endDate:'2020-08-12',total:6,episodeCount:declared,episodes};
 const clock=Date.now();
 const key=randomBytes(32);
 for(const pass of ['cold','restart','changed']){
 let reads=0;
 const current=episodes.map(e=>({...e,id:e.id+(pass==='changed'?100:0)}));
 const service=await createUserService({dbPath,dataDir:root,anidbTitleDump:true,shokoBaseUrl:'http://shoko:8111/',shokoApiKey:'synthetic',sessionKey:key,publicOrigin:origin,secureCookies:false,now:()=>clock,fileProofLifetimeMs:1800000,
 plex:{plexBaseUrl:'http://plex:32400/',plexToken:'synthetic',publicSections:{episode:[102],movie:[]},shokoMount:{appRoot:'/pure',localRoot:root},plexMount:{appRoot:'/source-pure',localRoot:root}},
 fetchImpl:async input=>{
 const url=new URL(input);
 if(url.pathname==='/identity')return Response.json({MediaContainer:{machineIdentifier:'synthetic-a'}});
 if(url.href==='https://animap.id/api/anidb/13/raw'){
   reads++;
   return Response.json({anime:{'@id':'13','@restricted':'false',type:'TV Special',titles:{title:{'#text':'Example'}},
     startdate:'2020-08-12',enddate:'2020-08-12',episodecount:String(declared),episodes:{episode:current.map(e=>({
       '@id':String(e.id),epno:{'@type':'1','#text':String(e.number)},title:{'#text':e.title},airdate:e.airDate}))}}});
 }
 if(url.pathname==='/api/v3/Series/AniDB/13')return Response.json({ID:13,Title:'Example',Type:'TVSpecial',AirDate:'2020-08-12',EndDate:'2020-08-12',EpisodeCount:declared,Restricted:false});
 return new Response(null,{status:404});
 }});
 try{
 await service.ensurePublicAvailabilityScope();
 if(pass==='cold'){
 const proofs=openFileProofLedger(dbPath,{positiveLifetimeMs:1800000,now:()=>clock});
 const compact=openLibraryEpisodeIndex(dbPath),store=openEpisodeEditions(dbPath);
 try{
 for(const episodeId of ids)proofs.observe({anidbId:13,episodeId,proof:{fileId:episodeId,libraryId:102,ratingKey:500+episodeId,partId:900+episodeId},checkedMs:clock-10});
 assert.ok(compact.put(13,detail,clock));
 if(declared===6)assert.deepEqual(store.observe(detail,ids.map(episodeId=>({episodeId}))).episodeIds,ids);
 }finally{proofs.close();compact.close();store.close()}
 }
 const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:{username:'Owner',password:'long-owner-passphrase'}});assert.equal(login.statusCode,200,login.body);const cookie=login.headers['set-cookie'].split(';')[0];
 const get=url=>service.app.inject({method:'GET',url,headers:{cookie}});

 const before=(await get('/api/library')).json();
 assert.equal(before.items[0].title,'Local Library Name');
 const response=await get('/api/catalogue/13');
 const after=(await get('/api/library')).json();
 const coverage=body=>{
   assert.equal(body.items.length,1);
   assert.equal(body.items[0].anidbId,13);
   const {verified,total}=body.items[0].regularCoverage;
   return {verified,total};
 };
 const learned={verified:ids.length,total:ids.length};
 const expected=pass==='changed'?{verified:0,total:6}:learned;
 assert.deepEqual(coverage(before),learned);
 assert.equal(response.statusCode,200,response.body);
 assert.equal(response.json().episodeCount,pass==='changed'?declared:expected.total);
 assert.deepEqual(response.json().regularSeason,expected);
 assert.deepEqual(response.json().episodes.map(e=>e.id),pass==='changed'?current.map(e=>e.id):ids);
 assert.equal(reads,1,'the actual AniMap archive was parsed');
 for(const id of pass==='changed'?current.map(e=>e.id):ids){
   const link=await get('/api/catalogue/13/play/'+id);
   if(pass==='changed'){assert.equal(link.statusCode,404);continue}
   assert.equal(link.statusCode,200,link.body);
   const links=link.json().destinations;
   assert.equal(links.length,1);
   assert.ok(links[0][0].endsWith('/details?key=%2Flibrary%2Fmetadata%2F'+(500+id)));
 }
 assert.deepEqual(coverage(after),expected);
 assert.deepEqual(coverage((await get('/api/library')).json()),expected);
 assert.equal(reads,1,'the warm index is reused');
 }finally{await service.close()}
 }
 }finally{await rm(root,{recursive:true,force:true})}
});
