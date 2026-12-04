import {readShokoOneFile} from '../src/availability/shoko-one-file.mjs';
import {openFileBackfillCursor} from '../src/availability/file-backfill-cursor.mjs';
import {openShokoInventoryLedger} from '../src/availability/shoko-inventory-worker.mjs';
import {openRequestLedger} from '../src/requests/request-ledger.mjs';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import test from 'node:test';
import {setup} from './helpers/handover-multipart-harness.mjs';
test('handover multipart routes', async()=>{
for(const newer of [false,true]){
 const z=await setup({guidProbe:false});try{
 await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);z.clock(600);await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});for(let i=0;i<3;i++)await z.s.tickFileBackfill();
 const before=await z.api();assert.equal(before.state,'available');assert.deepEqual(await z.counts(),{detail:1,library:1});
 z.clock(650);await z.s.refreshShokoFile(52);assert.deepEqual(await z.counts(),{detail:1,library:1});
 z.x.files[1].Release.CrossReferences[0].PercentageStart=60;if(newer)z.x.files[1].Updated='2026-11-23T01:00:00Z';z.clock(700);const refreshed=await z.s.refreshShokoFile(52);assert.deepEqual(await z.counts(),{detail:0,library:0});const cursor=openFileBackfillCursor(z.x.config.dbPath);cursor.prioritizeFile({fileId:52,observedMs:700});cursor.close();const backfills=[];for(let i=0;i<3;i++)backfills.push(await z.s.tickFileBackfill());const after=await z.api();const counts=await z.counts();await z.reopen();const reopened=await z.api();const reopenedCounts=await z.counts();assert.equal(after.state,'unknown');assert.deepEqual(counts,{detail:0,library:0});assert.equal(reopened.state,'unknown');assert.deepEqual(reopenedCounts,{detail:0,library:0});z.clock(1800701);
 }finally{await z.finish();}
}
for(const rows of [0,1,2]){
 const z=await setup({inventory:false,guidProbe:true});try{let reads=0;const orig=z.x.config.fetchImpl;z.x.config.fetchImpl=async(url,init)=>{if(url.hostname==='shoko'&&/^\/api\/v3\/File\/\d+$/.test(url.pathname))reads++;return orig(url,init);};if(rows>0)await z.s.refreshShokoFile(51);if(rows>1)await z.s.refreshShokoFile(52);reads=0;const result=await z.api();assert.equal(result.state,'available');assert.equal((await z.api()).state,'available');const db=new DatabaseSync(z.x.config.dbPath);try{assert.equal(db.prepare('SELECT COUNT(*) n FROM shoko_inventory_files').get().n,rows);assert.equal(db.prepare('SELECT COUNT(*) n FROM file_availability_proofs').get().n,0);}finally{db.close();}}finally{await z.finish();}
}




});
test('handover multipart race', async()=>{
for(const invalidate of [false,true]){
 const z=await setup({guidProbe:false});try{
 await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);z.clock(600);await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});
 let fired=false,readIds=[];const original=z.x.config.fetchImpl;
 z.x.config.fetchImpl=async(url,init)=>{if(url.hostname==='shoko'&&/^\/api\/v3\/File\/\d+$/.test(url.pathname)){readIds.push(Number(url.pathname.split('/').at(-1)));if(invalidate&&url.pathname==='/api/v3/File/52'&&!fired){fired=true;const inventory=openShokoInventoryLedger(z.x.config.dbPath);try{inventory.recordFileObservation({item:{fileId:51,updated:'2026-11-23T01:00:00Z',state:'unverified',pairs:[]},observedMs:650});}finally{inventory.close();}}}return original(url,init);};
 const first=await z.api();const second=await z.api();const db=new DatabaseSync(z.x.config.dbPath);const source=db.prepare('SELECT state,updated FROM shoko_inventory_files WHERE file_id=51').get();const proofCount=db.prepare('SELECT COUNT(*) n FROM file_availability_proofs').get().n;db.close();assert.equal(first.state,invalidate?'unknown':'available');assert.equal(second.state,invalidate?'unknown':'available');
 }finally{await z.finish();}
}

});
test('handover multipart admin', async()=>{
for(const gap of [false,true]){
 const z=await setup({guidProbe:true});try{
 await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);z.clock(600);await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});const old=structuredClone(z.x.files);if(gap)z.x.files[1].Release.CrossReferences[0].PercentageStart=60;
 let reads=0;const original=z.x.config.fetchImpl;z.x.config.fetchImpl=async(url,init)=>{if(url.hostname==='shoko'&&url.pathname==='/api/v3/Episode/AniDB/1001/Episode')return Response.json({IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:old});if(url.hostname==='shoko'&&/^\/api\/v3\/File\/\d+$/.test(url.pathname))reads++;return original(url,init);};
 const requests=openRequestLedger(z.x.config.dbPath);const saved=requests.submit({requesterId:1,requestKey:'presence-fixture',intent:{state:'ready',anidbId:42,kind:'series',episodeIds:[1001],monitorFuture:false},nowMs:600});requests.close();const session=(await z.s.app.inject({url:'/api/session',headers:z.headers})).json();
 const result=await z.s.app.inject({method:'POST',url:'/api/requests/'+saved.requestId+'/presence-probe',headers:{...z.headers,origin:'http://localhost:3000','x-negev-csrf':session.csrfToken},payload:{episodeIds:[1001]}});assert.equal(result.statusCode,200,result.body);const adminReads=reads;reads=0;const member=await z.api();assert.equal(result.json().targets[0].state,gap?'present_in_shoko':'available');assert.ok(adminReads>0);assert.equal(member.state,gap?'unknown':'available');
 }finally{await z.finish();}
}

});
test('handover multipart title', async()=>{
for(const rows of [0,1,2]){
 const z=await setup({inventory:false,guidProbe:true});try{
 if(rows>0)await z.s.refreshShokoFile(51);if(rows>1)await z.s.refreshShokoFile(52);let reads=0;const original=z.x.config.fetchImpl;z.x.config.fetchImpl=async(url,init)=>{if(url.hostname==='shoko'&&/^\/api\/v3\/File\/\d+$/.test(url.pathname))reads++;return original(url,init);};const session=(await z.s.app.inject({url:'/api/session',headers:z.headers})).json();const started=await z.s.app.inject({method:'POST',url:'/api/catalogue/42/title-check',headers:{...z.headers,origin:'http://localhost:3000','x-negev-csrf':session.csrfToken},payload:{force:true}});assert.equal(started.statusCode,202,started.body);const turns=[];for(let i=0;i<4;i++)turns.push(await z.s.tickTitleCheck());const progress=(await z.s.app.inject({url:'/api/catalogue/42/title-check',headers:z.headers})).json();assert.equal(progress.recentAvailableCount,1);
 }finally{await z.finish();}
}


});

test('a live same-timestamp coverage contradiction withdraws saved counts before restart',async()=>{
 const z=await setup({guidProbe:false});try{
  await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);z.clock(600);
  await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});
  for(let i=0;i<3;i++)await z.s.tickFileBackfill();
  assert.equal((await z.api()).state,'available');assert.deepEqual(await z.counts(),{detail:1,library:1});
  z.x.files[1].Release.CrossReferences[0].PercentageStart=60;z.clock(700);
  assert.equal((await z.api()).state,'unknown');assert.deepEqual(await z.counts(),{detail:0,library:0});
  await z.reopen();assert.equal((await z.api()).state,'unknown');assert.deepEqual(await z.counts(),{detail:0,library:0});
 }finally{await z.finish();}
});

for(const change of [false,true])test('same-tick signature source fence, changed='+change,async()=>{
 const z=await setup({guidProbe:false});try{
  await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);
  await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});
  const original=z.x.config.fetchImpl;let fired=false;
  z.x.config.fetchImpl=async(url,init)=>{
   if(url.hostname==='shoko' && url.pathname==='/api/v3/File/52' && !fired){
    fired=true;if(change)z.x.files[0].Release.CrossReferences[0].PercentageEnd=40;
    const fresh=await readShokoOneFile({baseUrl:z.x.config.shokoBaseUrl,apiKey:'synthetic',fileId:51,fetchImpl:original});
    const inventory=openShokoInventoryLedger(z.x.config.dbPath);
    try{inventory.recordFileObservation({item:fresh.item,observedMs:500});}finally{inventory.close();}
   }
   return original(url,init);
  };
  assert.equal((await z.api()).state,change?'unknown':'available');assert.equal(fired,true);
  const inventory=openShokoInventoryLedger(z.x.config.dbPath);
  try{assert.equal(inventory.getFile(51).observedMs,change?501:500);}finally{inventory.close();}
  assert.equal((await z.api()).state,change?'unknown':'available');
 }finally{await z.finish();}
});

test('v345 warm multipart caches remain historical across all routes and restart until fresh verification',async()=>{
 const z=await setup({guidProbe:false});try{
  await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);z.clock(600);
  await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});
  for(let i=0;i<3;i++)await z.s.tickFileBackfill();
  assert.equal((await z.api()).state,'available');
  for(let i=0;i<3;i++)await z.s.tickDirectAvailability();
  const session=(await z.s.app.inject({url:'/api/session',headers:z.headers})).json();
  const start=()=>z.s.app.inject({method:'POST',url:'/api/catalogue/42/title-check',headers:{...z.headers,origin:'http://localhost:3000','x-negev-csrf':session.csrfToken},payload:{force:true}});
  assert.equal((await start()).statusCode,202);
  for(let i=0;i<4;i++)await z.s.tickTitleCheck();
  assert.deepEqual(await z.counts(),{detail:1,library:1});
  const db=new DatabaseSync(z.x.config.dbPath);try{
   for(const [table,column]of [['file_availability_proofs','components_json'],['direct_availability_targets','proof_components_json'],['title_check_positive_proofs','proof_json']]){
    const rows=db.prepare('SELECT rowid,'+column+' AS value FROM '+table+' WHERE '+column+' IS NOT NULL').all();assert.ok(rows.length>0,table+' must have a warm multipart witness');
    for(const row of rows){const parts=JSON.parse(row.value);for(const part of parts){part.metadataVersion=1;delete part.tmdbMovieId;}db.prepare('UPDATE '+table+' SET '+column+'=? WHERE rowid=?').run(JSON.stringify(parts),row.rowid);}
   }
  }finally{db.close();}
  const original=z.x.config.fetchImpl;
  z.x.config.fetchImpl=async(url,init)=>url.hostname==='plex'&&url.pathname==='/library/metadata/500'?new Response(null,{status:503}):original(url,init);
  for(let restart=0;restart<2;restart++){
   if(restart)await z.reopen();
   assert.equal((await z.api()).state,'unknown');assert.deepEqual(await z.counts(),{detail:0,library:0});
   const progress=(await z.s.app.inject({url:'/api/catalogue/42/title-check',headers:z.headers})).json();assert.equal(progress.recentAvailableCount,0);assert.equal(progress.lastVerifiedAvailableCount,0);
   const retained=new DatabaseSync(z.x.config.dbPath);try{assert.ok(retained.prepare('SELECT COUNT(*) n FROM file_availability_proofs').get().n>0,'read admission must retain historical rows');}finally{retained.close();}
  }
  z.x.config.fetchImpl=original;
  assert.equal((await z.api()).state,'available');
  const cursor=openFileBackfillCursor(z.x.config.dbPath);try{cursor.prioritizeFile({fileId:51,observedMs:700});}finally{cursor.close();}
  z.clock(700);for(let i=0;i<3;i++)await z.s.tickFileBackfill();
  assert.deepEqual(await z.counts(),{detail:1,library:1});
 }finally{await z.finish();}
});

for(const populated of [false,true])for(const mutation of ['none','selected','unrelated'])test('multipart mutation fence: populated='+populated+', mutation='+mutation,async()=>{
 const z=await setup({inventory:populated,guidProbe:true});try{
  if(populated){await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);}
  const original=z.x.config.fetchImpl;let fired=false;
  z.x.config.fetchImpl=async(url,init)=>{
   if(url.hostname==='shoko' && url.pathname==='/api/v3/File/52' && !fired){
    fired=true;
    if(mutation!=='none'){
     if(mutation==='selected')z.x.files[0].Release.CrossReferences[0].PercentageEnd=40;
     const inventory=openShokoInventoryLedger(z.x.config.dbPath);
     try{
      if(!populated || mutation==='unrelated')assert.equal(inventory.invalidateFileEvent({fileId:mutation==='selected'?51:99,observedMs:500}).state,'invalidated');
      else {const previous=inventory.getFile(51);assert.equal(inventory.recordFileObservation({item:{fileId:51,updated:previous.updated,state:'unverified',pairs:[]},observedMs:previous.observedMs}).state,'recorded_file');assert.equal(inventory.getFile(51).observedMs,500);}
     }finally{inventory.close();}
    }
   }
   return original(url,init);
  };
  assert.equal((await z.api()).state,mutation==='selected'?'unknown':'available');assert.equal(fired,true);
  assert.equal((await z.api()).state,mutation==='selected'?'unknown':'available');
  if(!populated){const db=new DatabaseSync(z.x.config.dbPath);try{assert.equal(db.prepare('SELECT COUNT(*) n FROM shoko_inventory_files').get().n,0);}finally{db.close();}}
 }finally{await z.finish();}
});

for(const outage of [false,true])test('whole-title transient remains retryable after sparse on-demand positive: outage='+outage,async()=>{
 const z=await setup({inventory:false,guidProbe:true});try{
  assert.equal((await z.api()).state,'available');
  const original=z.x.config.fetchImpl;let failing=outage;
  z.x.config.fetchImpl=async(url,init)=>failing&&url.hostname==='plex'&&(url.pathname.endsWith('/all')||url.pathname==='/library/metadata/500')?new Response(null,{status:503}):original(url,init);
  const session=(await z.s.app.inject({url:'/api/session',headers:z.headers})).json();
  assert.equal((await z.s.app.inject({method:'POST',url:'/api/catalogue/42/title-check',headers:{...z.headers,origin:'http://localhost:3000','x-negev-csrf':session.csrfToken},payload:{force:true}})).statusCode,202);
  for(let i=0;i<4;i++)await z.s.tickTitleCheck();
  const progress=() => z.s.app.inject({url:'/api/catalogue/42/title-check',headers:z.headers});
  const before=(await progress()).json();assert.equal(before.state,outage?'checking':'done');assert.equal(before.checkedCount,outage?0:1);
  failing=false;z.clock(300501);for(let i=0;i<4;i++)await z.s.tickTitleCheck();
  const after=(await progress()).json();assert.equal(after.state,'done');assert.equal(after.recentAvailableCount,1);
 }finally{await z.finish();}
});

for(const gap of [false,true])test('targeted local AniDB coverage changes withdraw saved counts immediately: gap='+gap,async()=>{
 const z=await setup({guidProbe:false});try{
  for(const [i,file]of z.x.files.entries()){
   file.Release.CrossReferences[0].PercentageStart=0;file.Release.CrossReferences[0].PercentageEnd=0;
   Object.assign(file.SeriesIDs[0].EpisodeIDs[0],{Source:'AniDB',Percentage:{Start:i*50,End:(i+1)*50}});
  }
  await z.s.refreshShokoFile(51);await z.s.refreshShokoFile(52);z.clock(600);
  await z.s.tickPublicPlexPage({libraryId:102,kind:'episode'});for(let i=0;i<3;i++)await z.s.tickFileBackfill();
  assert.equal((await z.api()).state,'available');assert.deepEqual(await z.counts(),{detail:1,library:1});
  if(gap)z.x.files[1].SeriesIDs[0].EpisodeIDs[0].Percentage.Start=60;
  z.clock(700);assert.equal((await z.s.refreshShokoFile(52)).state,'recorded_file');
  assert.deepEqual(await z.counts(),{detail:gap?0:1,library:gap?0:1});
  await z.reopen();assert.deepEqual(await z.counts(),{detail:gap?0:1,library:gap?0:1});
  assert.equal((await z.api()).state,gap?'unknown':'available');
 }finally{await z.finish();}
});
