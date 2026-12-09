import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPlexAvailabilityService } from '../src/availability/plex-availability-service.mjs';
import { parsePlexCardParts } from '../src/availability/plex-item-parts.mjs';
import { openPlexCardIndex } from '../src/availability/plex-card-index.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { openFileBackfillCursor } from '../src/availability/file-backfill-cursor.mjs';
import { createFileBackfillWorker } from '../src/availability/file-backfill-worker.mjs';
import { readShokoFileCandidate } from '../src/availability/shoko-file-candidate.mjs';

const rangeSets=[[188748,24612,[0,25,50,75,100]],[188747,24611,[0,33,67,100]]];
const anidbId=13033, libraryId=102, updated='2026-12-09T00:00:00Z';
const seriesGuid='tv.plex.agents.custom.shoko://show/805';
const guid=id=>'tv.plex.agents.custom.shoko://episode/e'+id;

async function setup(t, cohorts=rangeSets) {
  const root=await mkdtemp(join(tmpdir(),'negev-split-episode-'));
  const dbPath=join(root,'proof.sqlite');
  const cards=new Map(), files=new Map(), groups=new Map(), finalReads=[];
  let race, clock=500, service, index, inventory, cursor, proofs;
  const config={baseUrl:'http://shoko/',apiKey:'test'};
  const fetchImpl=async url=>{
    if(url.hostname==='plex'){
      const ratingKey=Number(url.pathname.split('/').at(-1));
      const card=cards.get(ratingKey);
      if(url.searchParams.get('checkFiles')==='1'){
        finalReads.push(ratingKey);
        await race?.(ratingKey);
      }
      if(card)return Response.json({MediaContainer:{size:1,Metadata:[card]}});
    }else{
      const id=Number(/\/(\d+)(?:\/Episode)?$/.exec(url.pathname)?.[1]);
      if(url.pathname.includes('/File/')&&files.has(id))return Response.json(files.get(id));
      const group=groups.get(id);
      if(group)return Response.json({IDs:{ID:group.localId,ParentSeries:805,AniDB:id},
        Files:group.files.map(fileId=>files.get(fileId))});
    }
    return new Response(null,{status:404});
  };
  const open=()=>{
    index=openPlexCardIndex(dbPath);
    inventory=openShokoInventoryLedger(dbPath);
    cursor=openFileBackfillCursor(dbPath);
    proofs=openFileProofLedger(dbPath,{positiveLifetimeMs:1_800_000,now:()=>clock});
    service=createPlexAvailabilityService({dbPath,shokoBaseUrl:config.baseUrl,shokoApiKey:config.apiKey,
      plexBaseUrl:'http://plex/',plexToken:'test',publicSections:{episode:[libraryId],movie:[]},
      shokoMount:{appRoot:'/shoko',localRoot:root},plexMount:{appRoot:'/plex',localRoot:root},
      fetchImpl,now:()=>clock,
      readSourceRevision:fileId=>inventory.getFile(fileId),
      readProviderRevision:fileId=>inventory.getProviderRevision(fileId),
      readFileMutationRevision:fileId=>inventory.getFileMutationRevision(fileId),
      readWitnessVersion:()=>inventory.getWitnessVersion(),
      hasWitnessMutation:(...args)=>inventory.hasWitnessMutation(...args),
      hasMultipartWithdrawal:(...args)=>inventory.hasMultipartWithdrawal(...args),
    });
  };
  const close=()=>{service.close();proofs.close();cursor.close();inventory.close();index.close();};
  open();
  t.after(async()=>{close();await rm(root,{recursive:true,force:true});});
  let offset=0;
  const indexCard=card=>{
    const info=parsePlexCardParts({item:card,libraryId,ratingKey:card.ratingKey,expectedType:'episode'});
    assert.equal(info.state,'ok');
    return index.recordCard({kind:'episode',libraryId,ratingKey:card.ratingKey,
      parts:info.parts,observedMs:++clock});
  };
  for(const [episodeId,localId,bounds] of cohorts){
    const ids=[];
    for(let i=0;i<bounds.length-1;i++){
      const fileId=14001+offset++,ratingKey=47000+offset;
      const name=fileId+'.mkv', size=100+offset, digest=offset.toString(16).toUpperCase().repeat(32);
      await writeFile(join(root,name),Buffer.alloc(size,offset));
      const halfId=195000+offset,halfLocal=24630+offset;
      const ref=(id,start,end)=>({AnidbAnimeID:anidbId,AnidbEpisodeID:id,PercentageStart:start,PercentageEnd:end});
      const hashes=[{Type:'ED2K',Value:digest}];
      files.set(fileId,{ID:fileId,Size:size,Updated:updated,IsIgnored:false,Hashes:hashes,
        Locations:[{FileID:fileId,IsAccessible:true,AbsolutePath:'/shoko/'+name}],
        SeriesIDs:[{SeriesID:{ID:805,AniDB:anidbId},EpisodeIDs:[{ID:localId,AniDB:episodeId},{ID:halfLocal,AniDB:halfId}]}],
        Release:{ID:'anidb://'+digest+'+'+size,ProviderName:'AniDB',ReleaseURI:'https://anidb.net/file/'+(280000+offset),
          FileSize:size,IsCorrupted:false,Hashes:hashes,CrossReferences:[ref(episodeId,bounds[i],bounds[i+1]),ref(halfId,0,100)]}});
      inventory.recordFileObservation({observedMs:100,item:{fileId,updated,state:'linked',
        pairs:[{anidbId,episodeId},{anidbId,episodeId:halfId}],hint:{size,sourcePaths:['/shoko/'+name]}}});
      const card={ratingKey,librarySectionID:libraryId,type:'episode',guid:guid(halfLocal),grandparentGuid:seriesGuid,grandparentRatingKey:474330,
        Media:[{id:64000+offset,Part:[{id:49000+offset,size,file:'/plex/'+name,accessible:true,exists:true}]}]};
      cards.set(ratingKey,card);
      assert.equal(indexCard(card).state,'recorded_card');
      ids.push(fileId);
    }
    groups.set(episodeId,{localId,files:ids});
  }
  const target=episodeId=>({anidbId,episodeId,kind:'series'});
  const states=()=>cohorts.map(([episodeId])=>proofs.getCurrent(target(episodeId)).state);
  const runWorker=async()=>createFileBackfillWorker({cursor,inventory,proofs,now:()=>++clock,
    readCandidate:input=>readShokoFileCandidate({...config,...input,fetchImpl}),
    resolveKind:async()=> 'series',observeCandidate:input=>service.observeFileCandidate(input)}).runOnce();
  const warm=async count=>{
    for(let i=0;i<count&&!states().every(state=>state==='available');i++)await runWorker();
  };
  return {dbPath,indexCard,cards,files,finalReads,warm,runWorker,states,target,
    observe:episodeId=>{clock++;return service.observeTarget(target(episodeId),undefined,{includeProof:true});},
    prioritize:fileId=>cursor.prioritizeFile({fileId,observedMs:++clock}),
    forget:ratingKey=>index.forgetCard({ratingKey,libraryId,observedMs:++clock}),
    reopen:()=>{close();open();},race:fn=>race=fn};
}

for(const change of ['remove','remap'])test('background worker restores only the withdrawn split episode after '+change,async t=>{
  const f=await setup(t);
  await f.warm(18);
  assert.deepEqual(f.states(),['available','available']);
  const sql=new DatabaseSync(f.dbPath,{readOnly:true});
  try {
    const rows=sql.prepare('SELECT episode_id,components_json FROM file_availability_proofs WHERE episode_id IN (188747,188748)').all();
    assert.ok(rows.length>=2);
    for(const row of rows) {
      const parts=JSON.parse(row.components_json);
      assert.equal(new Set(parts.map(part=>part.ratingKey)).size,row.episode_id===188748?4:3);
    }
  } finally {sql.close();}
  const middle=47002,original=structuredClone(f.cards.get(middle));
  if(change==='remove'){
    f.cards.delete(middle);
    assert.equal(f.forget(middle).state,'card_forgotten');
  } else {
    const remap=structuredClone(original);
    remap.Media[0].id++;
    f.cards.set(middle,remap);
    assert.equal(f.indexCard(remap).state,'recorded_card');
  }
  assert.deepEqual(f.states(),['unknown','available']);
  f.reopen();
  assert.deepEqual(f.states(),['unknown','available']);
  f.cards.set(middle,original);
  assert.equal(f.indexCard(original).state,'recorded_card');
  await f.warm(20);
  assert.deepEqual(f.states(),['available','available']);
  f.reopen();
  assert.deepEqual(f.states(),['available','available']);
});

test('a middle component changed during final reread holds the result for retry',async t=>{
  const f=await setup(t);
  f.race(rating=>{
    if(rating===47003){
      const row=structuredClone(f.cards.get(47002));
      row.Media[0].id+=1000;
      f.cards.set(47002,row);
      f.indexCard(row);
      f.race(null);
    }
  });
  assert.equal((await f.observe(188748)).reason,'source_generation_changed');
  const current=await f.observe(188748);
  assert.equal(current.state,'available',JSON.stringify({current,reads:f.finalReads}));
  assert.ok([47001,47002,47003,47004].every(id=>f.finalReads.includes(id)));
});

test('the normal backfill persists an eight-card split within bounded read budgets',async t=>{
  const f=await setup(t,[[188748,24612,[0,12,25,37,50,62,75,87,100]]]);
  await f.warm(10);
  assert.deepEqual(f.states(),['available']);
  assert.equal(new Set(f.finalReads).size,8);
});

test('a persisted split receipt checks the middle card on every cached read',async t=>{
  const f=await setup(t);
  await f.warm(18);
  assert.deepEqual(f.states(),['available','available']);
  // Model a newer stored card revision before a delayed invalidation arrives.
  const db=new DatabaseSync(f.dbPath);
  try {
    const row=db.prepare('SELECT identity_signature FROM plex_card_observations WHERE rating_key=47002').get();
    const signature=JSON.parse(row.identity_signature);
    signature[1][0][10]++;
    db.prepare('UPDATE plex_card_observations SET identity_signature=? WHERE rating_key=47002')
      .run(JSON.stringify(signature));
  } finally {db.close();}
  assert.deepEqual(f.states(),['unknown','available']);
  f.reopen();
  assert.deepEqual(f.states(),['unknown','available']);
});

test('the singleton Media ID upgrade preserves an existing scalar proof',async t=>{
  const f=await setup(t);
  const card=f.cards.get(47001);
  const db=new DatabaseSync(f.dbPath);
  try {
    const row=db.prepare('SELECT identity_signature FROM plex_card_observations WHERE rating_key=47001').get();
    const signature=JSON.parse(row.identity_signature);
    signature[1][0]=signature[1][0].slice(0,10);
    db.prepare('UPDATE plex_card_observations SET identity_signature=? WHERE rating_key=47001')
      .run(JSON.stringify(signature));
    db.prepare(`INSERT INTO file_availability_proofs
      (anidb_id,episode_id,file_id,library_id,rating_key,part_id,verified_ms,presentation)
      VALUES(13033,195001,14001,102,47001,49001,500,'exact')`).run();
    assert.equal(f.indexCard(card).state,'recorded_card');
    f.reopen();
    assert.ok(db.prepare('SELECT file_id FROM file_availability_proofs WHERE episode_id=195001').get());
  } finally {db.close();}
});

test('the split verifier includes keyless indexed copies before concluding the group is unique',async t=>{
  const f=await setup(t);
  assert.equal((await f.observe(188748)).state,'available');
  const duplicate=structuredClone(f.cards.get(47002));
  duplicate.ratingKey=47800;
  duplicate.guid=guid(24999);
  duplicate.Media[0].id=64800;
  duplicate.Media[0].Part[0].id=49800;
  f.cards.set(duplicate.ratingKey,duplicate);
  assert.equal(f.indexCard(duplicate).state,'recorded_card');
  assert.notEqual((await f.observe(188748)).state,'available');
});
