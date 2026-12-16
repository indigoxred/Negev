import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {createUserService} from '../src/web/user-service.mjs';

const origin='http://localhost:3000',anidbId=17501;
const ids=[271474,271475,271476,271477,272429,272430,272431,272432,273149,273150,273151,273152,274020,274021,274022,274023,276630,276631,276632,276633,277800,277801,277802,277803,278612];const files=ids.map((_,i)=>i===17?18603:1000+i);
test('Shangri-La 3–5 exact selection and idempotent submit',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'review-http-'))),dbPath=join(root,'db.sqlite');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const login={username:'Owner',password:'long-owner-passphrase'};
 const accounts=openAccountLedger(dbPath);await accounts.bootstrapAdmin(login);accounts.close();
 const sources=files.map((file,i)=>{
   const path=join(root,({2:'S01E03',17:'S01E04',4:'S01E05'})[i]??String(file));writeFileSync(path,'fixture');
   const st=statSync(path,{bigint:true});
   return {file,anime:17501,registered:ids[i],library:102,rating:file,part:file,media:file,
     path:'/pure/'+path.slice(root.length+1),stamp:[st.dev,st.ino,st.size,st.mtimeNs].join(':'),segments:['Story '+(i+1)]};
 });


 const service=await createUserService({dbPath,shokoBaseUrl:'http://shoko:8111/',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,now:()=>1000,fileProofLifetimeMs:1800000,
 readShokoConnectionState:()=>({state:'connected'}),waitForImportQuiet:async()=>{},
 plex:{sourcePolicy:[{libraryId:102,type:'show',agent:'tv.plex.agents.custom.shoko',scanner:'Plex TV Series',roots:['/anime-native/Relay']}],plexBaseUrl:'http://plex:32400/',plexToken:'synthetic',publicSections:{episode:[102],movie:[]},shokoMount:{appRoot:'/pure',localRoot:root},plexMount:{appRoot:'/source-pure',localRoot:root},plexMounts:[{appRoot:'/source-pure',localRoot:root}]},fetchImpl:async url=>{
 if(url.pathname==='/library/sections/102')return Response.json({MediaContainer:{librarySectionID:102,Directory:[{type:'4',key:'/library/sections/102/all?type=4'}]}});
 if(url.pathname==='/library/sections/102/all')return Response.json({MediaContainer:{librarySectionID:102,offset:0,totalSize:0,size:0}});
 if(url.pathname==='/library/sections')return Response.json({MediaContainer:{size:1,Directory:[{key:'102',type:'show',agent:'tv.plex.agents.custom.shoko',scanner:'Plex TV Series',Location:[{path:'/anime-native/Relay'}]}]}});
 const match=url.pathname.match(/^\/api\/v3\/Episode\/AniDB\/(\d+)(\/Episode)?$/);
 if(match){

   const id=Number(match[1]),s=sources.find(x=>x.registered===id);
   if(!match[2])return Response.json({ID:id,AnimeID:anidbId});
   const Files=s&&!ids.slice(2,5).includes(id)?[{ID:s.file,Size:7,IsIgnored:false,Locations:[{FileID:s.file,IsAccessible:true,AbsolutePath:s.path}],
     Release:{CrossReferences:[{AnidbAnimeID:anidbId,AnidbEpisodeID:id}]}}]:[];

   return Response.json({IDs:{AniDB:id},Files});
 }
 if(url.pathname==='/identity')return Response.json({MediaContainer:{machineIdentifier:'example'}});
 if(url.pathname.endsWith('/Search'))return Response.json({Total:1,List:[{ID:17501,Title:'Example'}]});
 if(url.pathname.endsWith('/17501'))return Response.json({ID:17501,Title:'Example',Type:'TV',AirDate:'2009-01-01',EndDate:'2009-12-01',EpisodeCount:25,Restricted:false});
 if(url.pathname.endsWith('/17501/Episode'))return Response.json({Total:25,List:ids.map((ID,i)=>({ID,AnimeID:17501,EpisodeNumber:i+1,Type:'Episode',Title:'Story '+(i+1),AirDate:'2009-01-01'}))});
 return new Response(null,{status:503});}});
 try {
 await service.ensurePublicAvailabilityScope();
 const db=new DatabaseSync(dbPath);
 const put=s=>{
 const {file:f,anime:a,registered:r}=s,key=s.stamp.split(':').slice(0,3).join(':'),path=s.path.replace('/pure/','/source-pure/');
 db.prepare("INSERT OR REPLACE INTO shoko_inventory_files(file_id,updated,state,pairs_json,seen_pass,observed_ms) VALUES(?,'a','linked','[]',1,900)").run(f);
 db.prepare("INSERT OR REPLACE INTO shoko_inventory_file_hints VALUES(?,'a',7,?,900)").run(f,JSON.stringify([s.path]));
 db.prepare('INSERT INTO shoko_inventory_pairs VALUES (?,?,?)').run(f,a,r);
 db.prepare("INSERT INTO plex_card_observations VALUES(102,?,'episode',900,?)").run(f,JSON.stringify(['episode',[[f,7,path,null,null,null,key,null,null,null,f,false]]]));
 db.prepare('INSERT INTO plex_part_candidates VALUES(102,?,?,7,?,?)').run(f,f,path,key);
 db.prepare('INSERT INTO file_availability_proofs(anidb_id,episode_id,file_id,library_id,rating_key,part_id,verified_ms) VALUES(?,?,?,102,?,?,900)').run(a,r,f,f,f);
 };
 try{
 sources.filter((_,i)=>![2,3,4].includes(i)).forEach(put);
 put({...sources[2],anime:18578,registered:290188,file:18602});
 put({...sources[4],anime:18578,registered:290190,file:18604});
 const auth=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:login});
 const cookie=auth.headers['set-cookie'].split(';')[0],get=url=>service.app.inject({method:'GET',url,headers:{cookie}}),session=(await get('/api/session')).json();
 await get('/api/catalogue/search?q=Example');


 const detail=(await get('/api/catalogue/17501')).json();
 const wanted=ids.slice(2,5);
 assert.deepEqual(detail.episodes.filter(e=>e.availability!=='available').map(e=>e.id),wanted);
 const make=episodeIds=>service.app.inject({method:'POST',url:'/api/requests',headers:{cookie,origin,'x-negev-csrf':session.csrfToken},payload:{anidbId,scope:'episodes',episodeIds,requestKey:'shangri-la-'+episodeIds[0]}});
 const first=await make(wanted);assert.equal(first.statusCode,202,first.body);
 assert.equal((await make(wanted)).json().requestId,first.json().requestId);
 assert.equal((await make([ids[17]])).statusCode,409);
 assert.equal(db.prepare('select count(*) n from requests').get().n,1);
 assert.deepEqual(db.prepare('select episode_id id from targets order by episode_id').all().map(x=>x.id),wanted);
 }finally{db.close();}
 }finally{await service.close();}
});
