import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,writeFile,link,rm}from'node:fs/promises';import{tmpdir}from'node:os';import path from'node:path';
import{readShokoEpisodeFiles}from'../src/availability/shoko-episode-files.mjs';import{readPlexItemParts}from'../src/availability/plex-item-parts.mjs';import{observeKnownCardAvailability}from'../src/availability/known-card-availability.mjs';import{openPlexCardIndex}from'../src/availability/plex-card-index.mjs';
async function fixture(t){const root=await mkdtemp(path.join(tmpdir(),'negev-multipart-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'pt1.mkv'),'first');await writeFile(path.join(root,'pt2.mkv'),'second');let ranges=[[0,50],[50,100]],badIdentity=false;const files=[0,1].map(i=>{const size=5+i,digest=(i?'B':'A').repeat(32);return{ID:51+i,Size:size,IsIgnored:false,Hashes:[{Type:'ED2K',Value:digest}],Locations:[{FileID:51+i,IsAccessible:true,AbsolutePath:'/pure/pt'+(i+1)+'.mkv'}],Release:{ID:'anidb://'+digest+'+'+size,ProviderName:'AniDB',ReleaseURI:'https://anidb.net/file/'+(800+i),FileSize:size,IsCorrupted:false,Hashes:[{Type:'ED2K',Value:digest}],CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:2001+i,PercentageStart:0,PercentageEnd:100},{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:0,PercentageEnd:0}]}}});
const read=purpose=>readShokoEpisodeFiles({baseUrl:'http://shoko:8111',apiKey:'synthetic',anidbId:42,episodeId:1001,purpose,fetchImpl:async url=>{assert.equal(url.origin,'http://shoko:8111');if(url.pathname.includes('/Episode/'))return Response.json({IDs:{ID:555,ParentSeries:99,AniDB:1001},Files:files});const index=Number(url.pathname.split('/').at(-1))-51;const f=structuredClone(files[index]);return Response.json({...f,ID:badIdentity?99:f.ID,SeriesIDs:[{SeriesID:{ID:99,AniDB:42},EpisodeIDs:[{AniDB:2001+index,Source:'AniDB',Percentage:{Start:0,End:100}},{AniDB:1001,Source:'AniDB',Percentage:{Start:ranges[index][0],End:ranges[index][1]}}]}]})}});
const card={ratingKey:'512',type:'episode',librarySectionID:102,guid:'tv.plex.agents.custom.shoko://episode/e555',grandparentGuid:'tv.plex.agents.custom.shoko://show/99',Media:[{id:700,Part:files.map((f,i)=>({id:88+i,file:'/plex/pt'+(i+1)+'.mkv',size:f.Size}))}]};
const observe=async(fileId)=>{const shoko=await read('availability');const plex=await readPlexItemParts({baseUrl:'http://plex:32400',token:'synthetic',ratingKey:512,expectedType:'episode',libraryId:102,fetchImpl:async()=>Response.json({MediaContainer:{size:1,Metadata:[card]}})});return observeKnownCardAvailability({target:{anidbId:42,episodeId:1001,kind:'series',...(fileId===undefined?{}:{fileId})},shoko,plex:{...plex,parts:plex.parts?.map(p=>({...p,ratingKey:512}))},publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:root},plexMount:{appRoot:'/plex',localRoot:root}})};return{root,read,observe,card,files,setRanges:x=>ranges=x,wrongIdentity:()=>badIdentity=true};}
test('registered file ranges plus two ordered physically exact Plex parts prove a complete episode',async t=>{const x=await fixture(t);const result=await x.observe();assert.equal(result.state,'available',JSON.stringify(result));assert.equal(result.multipart,true);assert.deepEqual(result.fileIds,[51,52]);assert.equal(result.proof.parts.length,2);assert.equal((await x.read('registered')).state,'unavailable');});
for(const [name,change]of[['alternate versions',x=>x.card.Media=x.card.Media[0].Part.map((p,i)=>({id:700+i,Part:[p]}))],['reversed playback',x=>x.card.Media[0].Part.reverse()],['range gap',x=>x.setRanges([[0,49],[50,100]])],['range overlap',x=>x.setRanges([[0,60],[50,100]])],['extra unproven part',x=>x.card.Media[0].Part.push({id:90,file:'/plex/extra.mkv',size:10})],['different file identity',x=>x.wrongIdentity()]])test('multipart proof rejects '+name,async t=>{const x=await fixture(t);change(x);assert.notEqual((await x.observe()).state,'available');});
test('removing either original half withdraws a fresh combined observation',async t=>{const x=await fixture(t);assert.equal((await x.observe()).state,'available');await rm(path.join(x.root,'pt2.mkv'));assert.notEqual((await x.observe()).state,'available');});
test('Plex card revision changes when the same part IDs change playback order',async t=>{const x=await fixture(t),db=openPlexCardIndex(path.join(x.root,'index.sqlite'));try{const parts=[88,89].map((id,i)=>({libraryId:102,partId:id,size:5+i,plexPath:'/plex/pt'+(i+1)+'.mkv',mediaId:700,partIndex:i,partCount:2}));db.recordCard({libraryId:102,ratingKey:512,kind:'episode',parts,observedMs:1000});const before=db.getCardRevision({libraryId:102,ratingKey:512});db.recordCard({libraryId:102,ratingKey:512,kind:'episode',parts:parts.map(p=>({...p,partIndex:1-p.partIndex})),observedMs:1001});assert.notEqual(db.getCardRevision({libraryId:102,ratingKey:512}).identitySignature,before.identitySignature);}finally{db.close()}});

test('same-episode multipart segment is labelled linked while a different episode remains alternate',async t=>{const x=await fixture(t);x.card.guid='tv.plex.agents.custom.shoko://episode/e555p2';const same=await x.observe();assert.equal(same.state,'available');assert.equal(same.multipart,true);assert.equal(same.proof.presentation,undefined);assert.ok(same.proof.parts.every(p=>p.presentation===undefined));x.card.guid='tv.plex.agents.custom.shoko://episode/e999';const other=await x.observe();assert.equal(other.state,'available');assert.equal(other.proof.presentation,'alternate_card');assert.ok(other.proof.parts.every(p=>p.presentation==='alternate_card'));});

test('a requested non-first file is accepted only inside the complete physically proven Media',async t=>{
 const x=await fixture(t);const result=await x.observe(52);assert.equal(result.state,'available',JSON.stringify(result));assert.equal(result.multipart,true);
 assert.notEqual((await x.observe(99)).state,'available');x.card.Media[0].Part.reverse();assert.notEqual((await x.observe(52)).state,'available');
});

for(const alternative of ['whole','multipart'])for(const reversed of [false,true])test(`owned multipart proof survives another complete version (alternative=${alternative}, reverse=${reversed})`,async t=>{
 const x=await fixture(t),shoko=await x.read('availability');
 const extras=alternative==='whole'?[{fileId:53,size:7,range:[0,100]}]:[{fileId:53,size:7,range:[0,50]},{fileId:54,size:8,range:[50,100]}];
 for(const f of extras){await writeFile(path.join(x.root,`version-${f.fileId}.mkv`),Buffer.alloc(f.size,2));shoko.files.push({...f,anidbId:42,anidbFileId:f.fileId,episodeIds:[1001],coverage:[{episodeId:1001,start:f.range[0],end:f.range[1]}],sourcePaths:[`/pure/version-${f.fileId}.mkv`]});}
 const second={id:701,Part:extras.map((f,i)=>({id:90+i,file:`/plex/version-${f.fileId}.mkv`,size:f.size}))};
 x.card.Media=reversed?[second,x.card.Media[0]]:[x.card.Media[0],second];
 const plex=await readPlexItemParts({baseUrl:'http://plex:32400',token:'synthetic',ratingKey:512,expectedType:'episode',libraryId:102,fetchImpl:async()=>Response.json({MediaContainer:{size:1,Metadata:[x.card]}})});
 for(const fileId of alternative==='whole'?[52]:[52,54]){
  const result=await observeKnownCardAvailability({target:{anidbId:42,episodeId:1001,kind:'series',fileId},shoko,plex:{...plex,parts:plex.parts.map(part=>({...part,ratingKey:512}))},publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:x.root},plexMount:{appRoot:'/plex',localRoot:x.root}});
  assert.equal(result.state,'available',JSON.stringify(result));assert.equal(result.multipart,true);assert.ok(result.proof.parts.some(part=>part.fileId===fileId));
 }
});


async function addHardlinkAliases(x,members){
 for(const i of members){const name='alias-pt'+(i+1)+'.mkv';await link(path.join(x.root,'pt'+(i+1)+'.mkv'),path.join(x.root,name));x.files[i].Locations.push({FileID:51+i,IsAccessible:true,AbsolutePath:'/pure/'+name});}
}
for(const members of [[0],[1],[0,1]])for(const fileId of [undefined,51,52])test('hardlink paths retain the exact complete multipart proof: members='+members+' target='+fileId,async t=>{
 const x=await fixture(t),before=await x.observe(fileId);assert.equal(before.state,'available');await addHardlinkAliases(x,members);
 const after=await x.observe(fileId);assert.equal(after.state,'available',JSON.stringify(after));assert.deepEqual(after,before,'aliases must not add, remove or reorder physical proof members');
});
for(const [label,change]of [
 ['missing',async x=>rm(path.join(x.root,'pt2.mkv'))],
 ['reversed',x=>x.card.Media[0].Part.reverse()],
 ['gap',x=>x.setRanges([[0,49],[50,100]])],
 ['overlap',x=>x.setRanges([[0,60],[50,100]])],
 ['separate Media',x=>{x.card.Media=x.card.Media[0].Part.map((p,i)=>({id:700+i,Part:[p]}));}],
 ['real repeated Part',x=>x.card.Media[0].Part.push({id:90,file:'/plex/alias-pt1.mkv',size:5})],
 ['wrong physical copy',async x=>{await writeFile(path.join(x.root,'copy.mkv'),'first');x.card.Media[0].Part[0].file='/plex/copy.mkv';}],
 ['wrong file identity',x=>x.wrongIdentity()]
])test('hardlink aliases cannot hide '+label,async t=>{const x=await fixture(t);await addHardlinkAliases(x,[0]);await change(x);assert.notEqual((await x.observe()).state,'available');});

test('a readable Plex hardlink remains valid after the other filename is removed',async t=>{
 const x=await fixture(t);await addHardlinkAliases(x,[0]);x.card.Media[0].Part[0].file='/plex/alias-pt1.mkv';
 assert.equal((await x.observe()).state,'available');await rm(path.join(x.root,'pt1.mkv'));assert.equal((await x.observe()).state,'available');
});
for(const coverage of [false,true])test('aliases never erase conflicting registered physical claims (coverage conflict='+coverage+')',async t=>{
 const x=await fixture(t);await addHardlinkAliases(x,[0]);const extra=structuredClone(x.files[0]);extra.ID=53;extra.Release.CrossReferences[0].AnidbEpisodeID=2003;extra.Locations=[{FileID:53,IsAccessible:true,AbsolutePath:'/pure/alias-pt1.mkv'}];x.files.push(extra);x.setRanges([[0,50],[50,100],[0,coverage?60:50]]);
 const result=await x.observe();assert.equal(result.state,'held',JSON.stringify(result));assert.equal(result.reason,'conflicting_storage_identity');
});

test('an alias cannot authorize an unproved requested file',async t=>{const x=await fixture(t);await addHardlinkAliases(x,[0,1]);assert.notEqual((await x.observe(99)).state,'available');});
for(const registration of [800,1800])test('independent duplicate Shoko records cannot be collapsed as path aliases: registered='+registration,async t=>{
 const x=await fixture(t);await addHardlinkAliases(x,[0]);const extra=structuredClone(x.files[0]);extra.Locations=[{FileID:51,IsAccessible:true,AbsolutePath:'/pure/alias-pt1.mkv'}];extra.Release.ReleaseURI='https://anidb.net/file/'+registration;x.files.push(extra);
 const normalized=await x.read('availability');assert.equal(normalized.state,'ok');assert.equal(normalized.files.filter(f=>f.fileId===51).length,2);
 assert.notEqual((await x.observe(52)).state,'available','only path aliases within a single accepted source row may collapse');
});

for(const secondMediaId of [700,'700'])test('hardlinks cannot combine incomplete Media entries with a repeated ID: '+typeof secondMediaId,async t=>{
 const x=await fixture(t);await addHardlinkAliases(x,[0]);const [first,second]=x.card.Media[0].Part;
 x.card.Media=[{id:700,Part:[first,{id:90,file:'/plex/unproved-a.mkv',size:13}]},{id:secondMediaId,Part:[{id:91,file:'/plex/unproved-b.mkv',size:13},second]}];
 assert.notEqual((await x.observe()).state,'available','each original Media must independently cover the episode');
});
