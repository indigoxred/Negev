import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync,renameSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {createUserService} from '../src/web/user-service.mjs';

const origin='http://localhost:3000',anidbId=6367;
const ids=[102633,102632,102631,102630,102629,102628,102627,102626,102662,103077,103078,103079,103080,103888,104933,103889,104932,104931,104930,105133,105134,105135,105136,105137,105139,105140,108585,108586];
const old=[48663,48950,48952,49333,49336,50261,48951,0,49330,49329,49331,0,0,0,0,0,0,0,0,0,0,0,0,0,48662,49335,49334,49332];
const registration=[48663,48950,48952,49333,49336,50261,48951,102633,49330,49329,49331,102632,102631,102630,102629,102628,102627,102626,102662,103077,103078,103079,103080,103888,48662,49335,49334,49332];
const files=[14820,14828,14827,14822,14825,14819,14818,14813,14817,14826,14816,14812,14801,14809,14807,14810,14806,14811,14805,14808,14804,14802,14814,14803,14815,14824,14821,14823];

for (const mode of ['original','single','all','revised'])
for (const start of [0,5,10,15,20,25]) test(mode+' chronological withdrawals agree across authenticated detail and request submission from '+(start+1),async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'review-http-'))),dbPath=join(root,'db.sqlite');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const login={username:'Owner',password:'long-owner-passphrase'};
 const accounts=openAccountLedger(dbPath);await accounts.bootstrapAdmin(login);accounts.close();
 const sources=files.map((file,i)=>{
   const path=join(root,String(file));writeFileSync(path,'fixture');
   const st=statSync(path,{bigint:true});
   return {file,anime:old[i]?3651:6367,registered:registration[i],library:102,rating:file,part:file,media:file,
     path:'/pure/'+file,stamp:[st.dev,st.ino,st.size,st.mtimeNs].join(':'),segments:['Story '+(i+1)]};
 });
 const reviewedSources=structuredClone(sources);
 sources.forEach((s,i)=>{
   if(!old[i] && (mode==='single' ? i===23 : mode!=='original')) s.registered=ids[i];
 });
 const editions=[{anidbId,evidence:'Reviewed chronology fixture',sources:mode==='revised'?sources:reviewedSources,episodes:ids.map((episodeId,i)=>({episodeId,number:i+1,count:1,parts:[[files[i],1]]}))}];
 writeFileSync(dbPath+'.identities.json',JSON.stringify({version:1,editions,sha256:createHash('sha256').update(JSON.stringify(editions)).digest('hex')}));
 let withdrawn;
 let offline=false,alternative=false;
 const service=await createUserService({dbPath,shokoBaseUrl:'http://shoko:8111/',shokoApiKey:'synthetic',sessionKey:randomBytes(32),publicOrigin:origin,secureCookies:false,now:()=>1000,fileProofLifetimeMs:1800000,
 readShokoConnectionState:()=>({state:'connected'}),waitForImportQuiet:async()=>{},
 plex:{sourcePolicy:[{libraryId:102,type:'show',agent:'tv.plex.agents.custom.shoko',scanner:'Plex TV Series',roots:['/anime-native/Relay']}],plexBaseUrl:'http://plex:32400/',plexToken:'synthetic',publicSections:{episode:[102],movie:[]},shokoMount:{appRoot:'/pure',localRoot:root},plexMount:{appRoot:'/source-pure',localRoot:root},plexMounts:[{appRoot:'/source-pure',localRoot:root}]},fetchImpl:async url=>{
 if(url.pathname==='/library/sections/102')return Response.json({MediaContainer:{librarySectionID:102,Directory:[{type:'4',key:'/library/sections/102/all?type=4'}]}});
 if(url.pathname==='/library/sections/102/all')return Response.json({MediaContainer:{librarySectionID:102,offset:0,totalSize:0,size:0}});
 if(url.pathname==='/library/sections')return Response.json({MediaContainer:{size:1,Directory:[{key:'102',type:'show',agent:'tv.plex.agents.custom.shoko',scanner:'Plex TV Series',Location:[{path:'/anime-native/Relay'}]}]}});
 const match=url.pathname.match(/^\/api\/v3\/Episode\/AniDB\/(\d+)(\/Episode)?$/);
 if(match){
   if(offline)return new Response(null,{status:503});
   const id=Number(match[1]),matching=sources.filter(x=>x.registered===id&&x.file!==withdrawn);
   if(!match[2])return Response.json({ID:id,AnimeID:anidbId});
   const Files=matching.map(s=>({ID:s.file,Size:7,IsIgnored:false,Locations:[{FileID:s.file,IsAccessible:true,AbsolutePath:s.path}],
     Release:{CrossReferences:[{AnidbAnimeID:anidbId,AnidbEpisodeID:id}]}}));
   if(alternative)Files.push({ID:555});
   return Response.json({IDs:{AniDB:id},Files});
 }
 if(url.pathname==='/identity')return Response.json({MediaContainer:{machineIdentifier:'example'}});
 if(url.pathname.endsWith('/Search'))return Response.json({Total:1,List:[{ID:6367,Title:'Example'}]});
 if(url.pathname.endsWith('/6367'))return Response.json({ID:6367,Title:'Example',Type:'TV',AirDate:'2009-01-01',EndDate:'2009-12-01',EpisodeCount:28,Restricted:false});
 if(url.pathname.endsWith('/6367/Episode'))return Response.json({Total:28,List:ids.map((ID,i)=>({ID,AnimeID:6367,EpisodeNumber:i+1,Type:'Episode',Title:'Story '+(i+1),AirDate:'2009-01-01'}))});
 return new Response(null,{status:503});}});
 try {
 await service.ensurePublicAvailabilityScope();
 const db=new DatabaseSync(dbPath);
 const put=s=>{
 const {file:f,anime:a,registered:r}=s,key=s.stamp.split(':').slice(0,3).join(':'),path='/source-pure/'+f;
 db.prepare("INSERT OR REPLACE INTO shoko_inventory_files(file_id,updated,state,pairs_json,seen_pass,observed_ms) VALUES(?,'a','linked','[]',1,900)").run(f);
 db.prepare("INSERT OR REPLACE INTO shoko_inventory_file_hints VALUES(?,'a',7,?,900)").run(f,JSON.stringify([s.path]));
 db.prepare('INSERT INTO shoko_inventory_pairs VALUES (?,?,?)').run(f,a,r);
 db.prepare("INSERT INTO plex_card_observations VALUES(102,?,'episode',900,?)").run(f,JSON.stringify(['episode',[[f,7,path,null,null,null,key,null,null,null,f,false]]]));
 db.prepare('INSERT INTO plex_part_candidates VALUES(102,?,?,7,?,?)').run(f,f,path,key);
 db.prepare('INSERT INTO file_availability_proofs(anidb_id,episode_id,file_id,library_id,rating_key,part_id,verified_ms) VALUES(?,?,?,102,?,?,900)').run(a,r,f,f,f);
 };
 try{
 sources.forEach(put);
 const auth=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},payload:login});
 const cookie=auth.headers['set-cookie'].split(';')[0],get=url=>service.app.inject({method:'GET',url,headers:{cookie}}),session=(await get('/api/session')).json();
 await get('/api/catalogue/search?q=Example');
 const failures=[];
 for(const [i,s] of sources.entries()){
 if(i<start||i>=start+5)continue; const f=s.file;withdrawn=f;
 const play=()=>get('/api/catalogue/6367/play/'+ids[i]);
 const original=()=>get('/api/catalogue/3651/play/'+old[i]);
 if(i===start)await get('/api/catalogue/6367');
 if(old[i])assert.ok((await original()).json().destinations[0][0].endsWith('%2F'+f));
 assert.ok((await play()).json().destinations[0][0].endsWith(String(f)));
 db.exec('DELETE FROM file_availability_proofs WHERE file_id='+f+';DELETE FROM shoko_inventory_pairs WHERE file_id='+f+';DELETE FROM shoko_inventory_file_hints WHERE file_id='+f+';UPDATE shoko_inventory_files SET state=\'unverified\' WHERE file_id='+f+';DELETE FROM plex_part_candidates WHERE part_id='+f+';DELETE FROM plex_card_observations WHERE rating_key='+f);
 renameSync(join(root,String(f)),join(root,'held'));
 const detail=(await get('/api/catalogue/6367')).json();
 assert.equal(detail.episodes?.filter(e=>e.availability==='available').length,27,JSON.stringify(detail).slice(0,480));
 assert.equal(detail.episodes.find(e=>e.id===ids[i]).availability,'unknown');
 assert.equal((await play()).statusCode,404);
 if(old[i])assert.equal((await original()).statusCode,404);
 if(i===0){
   const report=await get('/api/admin/missing-media?expand=6367');
   assert.equal(report.statusCode,200,report.body);
   assert.equal(report.json().items[0]?.details[0]?.category,'withdrawn');
 }
 const response=await service.app.inject({method:'POST',url:'/api/requests',headers:{cookie,origin,'x-negev-csrf':session.csrfToken},payload:{anidbId,scope:'episodes',episodeIds:[ids[i]],requestKey:'review-episode-'+i}});
 if(response.statusCode!==202)failures.push([i+1,response.statusCode,response.json().reason]);
 const request={id:response.json().requestId,anidbId,kind:'series',episodeIds:[ids[i]]};
 const coverage=()=>service.readRequestCoverage(request);
 const missing=await coverage();
 assert.deepEqual(missing.availableEpisodeIds,[]);
 assert.deepEqual(missing.uncertainEpisodeIds,[]);
 const fence=await service.observeFirstTimeUncertain({anidbId,kind:'series',episodeIds:request.episodeIds});
 assert.equal(fence?.importFence?.state,'target_rechecked',JSON.stringify(fence));
 offline=true;assert.deepEqual((await coverage()).uncertainEpisodeIds,request.episodeIds);offline=false;
 alternative=true;assert.deepEqual((await coverage()).uncertainEpisodeIds,request.episodeIds);alternative=false;
 withdrawn=undefined;renameSync(join(root,'held'),join(root,String(f)));put(s);
 assert.deepEqual((await coverage()).availableEpisodeIds,request.episodeIds);
 if(old[i])assert.ok((await original()).json().destinations[0][0].endsWith('%2F'+f));
 assert.ok((await play()).json().destinations[0][0].endsWith(String(f)));
 }
 assert.deepEqual(failures,[]);
 }finally{db.close();}
 }finally{await service.close();}
});
