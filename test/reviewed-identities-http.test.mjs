import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {mkdtemp,rm,writeFile,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {openAccountLedger} from '../src/auth/account-ledger.mjs';
import {openFileProofLedger} from '../src/availability/file-proof-ledger.mjs';
import {createUserService} from '../src/web/user-service.mjs';
import {openLibraryEpisodeIndex} from '../src/catalogue/library-episode-index.mjs';

test('real authenticated catalogue, Library, search and playback respect reviewed order and withdrawal',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'identity-api-'));
  const dbPath=path.join(root,'state.sqlite'),origin='http://localhost:3000';
  const clock=Date.now(), sessionKey=randomBytes(32);
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'anime-titles.dat.gz'),gzipSync('13|1|x-jat|Local Library Name\n'));
  const accounts=openAccountLedger(dbPath);
  try { await accounts.bootstrapAdmin({username:'Owner',password:'long-owner-passphrase'}); }
  finally { accounts.close(); }
  const episodes=[20,21].map((id,i)=>({id,type:'Episode',number:i+1,title:'Story '+id,airDate:'2020-08-12'}));
  const detail={anidbId:13,kind:'series',state:'details',format:'TV Series',complete:true,page:1,
    nextPage:null,title:'Example',restricted:false,airDate:'2020-08-12',endDate:'2020-08-12',total:2,episodeCount:2,episodes};
  const open=()=>createUserService({dbPath,dataDir:root,anidbTitleDump:true,shokoBaseUrl:'http://shoko:8111/',
    shokoApiKey:'synthetic',sessionKey,publicOrigin:origin,secureCookies:false,now:()=>clock,fileProofLifetimeMs:1800000,
    plex:{plexBaseUrl:'http://plex:32400/',plexToken:'synthetic',publicSections:{episode:[102],movie:[]},
      shokoMount:{appRoot:'/pure',localRoot:root},plexMounts:[{appRoot:'/source',localRoot:root}]},
    fetchImpl:async input=>{
      const url=new URL(input);
      if(url.pathname==='/identity')return Response.json({MediaContainer:{machineIdentifier:'synthetic-a'}});
      if(url.href==='https://animap.id/api/anidb/13/raw')return Response.json({anime:{'@id':'13','@restricted':'false',
        type:'TV Series',titles:{title:{'#text':'Example'}},startdate:'2020-08-12',enddate:'2020-08-12',episodecount:'2',
        episodes:{episode:episodes.map(e=>({'@id':String(e.id),epno:{'@type':'1','#text':String(e.number)},
          title:{'#text':e.title},airdate:e.airDate}))}}});
      if(url.pathname==='/api/v3/Series/AniDB/13')return Response.json({ID:13,Title:'Example',Type:'TVSeries',
        AirDate:'2020-08-12',EndDate:'2020-08-12',EpisodeCount:2,Restricted:false});
      return new Response(null,{status:404});
    }});
  const initial=await open();
  try {await initial.ensurePublicAvailabilityScope();} finally {await initial.close();}
  const ledger=openFileProofLedger(dbPath,{positiveLifetimeMs:1800000,now:()=>clock});
  const compact=openLibraryEpisodeIndex(dbPath),db=new DatabaseSync(dbPath);
  const sources=[];
  try {
    assert.ok(compact.put(13,detail,clock));
    for(const {id} of episodes){
      const name=path.join(root,String(id));
      await writeFile(name,'fixture');
      const st=await stat(name,{bigint:true}),key=[st.dev,st.ino,st.size].join(':');
      const s={file:id,part:id,media:id,anime:13,registered:id,rating:500+id,library:102,
        path:'/pure/'+id,stamp:key+':'+st.mtimeNs,segments:['Reviewed story '+(41-id)]};
      sources.push(s);
      ledger.observe({anidbId:13,episodeId:id,proof:{fileId:id,libraryId:102,ratingKey:s.rating,partId:id},checkedMs:clock-10});
      db.prepare("INSERT INTO shoko_inventory_files VALUES(?,'a','linked',?,1,?)").run(id,JSON.stringify([{anidbId:13,episodeId:id}]),clock);
      db.prepare("INSERT INTO shoko_inventory_pairs VALUES(?,13,?)").run(id,id);
      db.prepare("INSERT INTO shoko_inventory_file_hints VALUES(?,'a',7,?,?)").run(id,JSON.stringify([s.path]),clock);
      const p=[id,7,'/source/'+id,null,null,null,key,null,null,null,id,false];
      db.prepare("INSERT INTO plex_card_observations VALUES(102,?,'episode',?,?)").run(s.rating,clock,JSON.stringify(['episode',[p]]));
      db.prepare('INSERT INTO plex_part_candidates VALUES(102,?,?,7,?,?)').run(s.rating,id,p[2],key);
    }
  } finally {db.close();compact.close();ledger.close();}
  const editions=[{anidbId:13,evidence:'Verified reverse order',sources,
    episodes:episodes.map(e=>({episodeId:e.id,number:e.number,count:1,parts:[[41-e.id,1]]}))}];
  await writeFile(dbPath+'.identities.json',JSON.stringify({version:1,editions,
    sha256:createHash('sha256').update(JSON.stringify(editions)).digest('hex')}));
  const service=await open();
  try {
    await service.ensurePublicAvailabilityScope();
    const login=await service.app.inject({method:'POST',url:'/api/login',headers:{origin},
      payload:{username:'Owner',password:'long-owner-passphrase'}});
    assert.equal(login.statusCode,200);
    const cookie=login.headers['set-cookie'].split(';')[0];
    const get=url=>service.app.inject({method:'GET',url,headers:{cookie}});
    const page=async url=>{const r=await get(url);assert.equal(r.statusCode,200,r.body);return r.json();};
    assert.equal((await page('/api/library')).items[0].regularCoverage.verified,2);
    assert.equal((await page('/api/catalogue/13')).regularSeason.verified,2);
    assert.match((await page('/api/catalogue/13/play/20')).destinations[0][0],/521$/);
    assert.match((await page('/api/catalogue/13/play/21')).destinations[0][0],/520$/);
    const report=await page('/api/admin/missing-media?category=all&expand=13');
    assert.equal(report.items[0].details[0].sources[0].file,21);
    await rm(path.join(root,'21'));
    assert.equal((await get('/api/catalogue/13/play/20')).statusCode,404);
    assert.equal((await page('/api/library')).items[0].regularCoverage.verified,1);
    const item=await page('/api/catalogue/13');
    assert.equal(item.regularSeason.verified,1);
    assert.equal(item.episodes[0].availability,'unknown');
    assert.equal(item.episodes[1].availability,'available');
    const search=await page('/api/catalogue/search?q=Local');
    assert.equal(search.items[0].libraryPresence.regularCoverage.verified,1);
  } finally {await service.close();}
  await rm(dbPath+'.identities.json');
  const restarted=await open();
  try{
    await restarted.ensurePublicAvailabilityScope();
    const login=await restarted.app.inject({method:'POST',url:'/api/login',headers:{origin},
      payload:{username:'Owner',password:'long-owner-passphrase'}});
    const cookie=login.headers['set-cookie'].split(';')[0];
    const report=await restarted.app.inject({method:'GET',url:'/api/admin/missing-media?expand=13',headers:{cookie}});
    assert.equal(report.statusCode,200);
    assert.equal(report.json().warning,true);
    assert.deepEqual(report.json().items[0].details.map(e=>e.category),['identity','identity']);
  }finally{await restarted.close();}
});
