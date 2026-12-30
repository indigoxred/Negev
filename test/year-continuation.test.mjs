import {catalogueSeasonHints} from '../src/acquisition/trusted-release-queries.mjs';
import {contradictsCatalogueSeason} from '../src/acquisition/selected-file-evidence.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {previewRequestCandidate} from '../src/acquisition/request-candidate-preflight.mjs';
const ids=[301318,301319,301320,301321,303382,303383,303384,303385,305259,305260];
const base='Uma Musume Cinderella Gray';
const detail=id=>{
 const part=id===19419,n=part?10:13;
 return {anidbId:id,state:'details',kind:'series',format:'TV Series',restricted:false,complete:true,page:1,nextPage:null,total:n,
 title:'Uma Musume: Cinderella Gray'+(part?' (2025)':''),
 episodes:Array.from({length:n},(_,i)=>({type:'Episode',number:i+1,title:'Episode '+(i+1),id:part?ids[i]:200001+i,airDate:part?'2025-10-01':'2025-04-01'}))};
};
function fixture(span='14-23',prefix='',from=14,to=23){
 const files=Array.from({length:to-from+1},(_,i)=>({name:'[Demo] '+base+' - '+prefix+String(i+from).padStart(2,'0')+' [1080p].mkv',size:1000}));
 const candidate={title:'[Demo] '+base+' '+span+' [1080p]',guid:'example',indexerId:5,size:files.length*1000};
 return {requestId:4,candidate,readRequest:()=>({id:4,status:'held',kind:'series',anidbId:19419,monitorFuture:false,episodeIds:ids}),
 loadDetail:async({anidbId})=>detail(anidbId),releaseQueries:async({anidbId})=>[detail(anidbId).title,detail(anidbId).title.replace('Uma Musume','Umamusume')],
 readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===19419?[{relation:'Prequel',title:detail(18829).title,anidbId:18829}]:[]}),
 prepare:async()=>({state:'prepared_stopped',expected:{hash:'a'.repeat(40)},version:'v1',totalBytes:candidate.size,files}),
 offlineLookup:async({filename})=>{
 const n=+(filename.match(/(\d+)(?:v2)? \[/)?.[1]??0);
 return {status:200,release:{ProviderName:'Offline Importer',ID:'offline://19419-'+ids[n>=14?n-14:n-1],OriginalFilename:filename,IsCorrupted:false,
 CrossReferences:[{AnidbAnimeID:19419,AnidbEpisodeID:ids[n>=14?n-14:n-1],PercentageStart:0,PercentageEnd:100}]}};}};
}
for(const [span,prefix,first,last] of [['14-23','',14,23],['S01E14-E23','',14,23],['01-23','',1,23],['14','',14,14],['S01E14','S01E',14,14],['S01E14-E23','S01E',14,23]]){
 test('verified second installment '+span+' files '+prefix,async()=>{
 const r=await previewRequestCandidate(fixture(span,prefix,first,last));
 assert.equal(r.state,'preflight',r.reason);
 assert.deepEqual(r.episodeIds,ids.slice(0,last-13));
 });
}
for(const [span,prefix] of [['S02E01-E10','S02E'],['Part 2 01-10',''],['Season 2 01-10','S02E']]){
 test('local second installment '+span,async()=>{
 const r=await previewRequestCandidate(fixture(span,prefix,1,10));
 assert.equal(r.state,'preflight',r.reason);assert.deepEqual(r.episodeIds,ids);
 });
}
test('shared first-part coordinates are not evidence of a restart',async()=>{
 for(const span of ['01-10','S01E01-E10','S03E01-E10']){
 const r=await previewRequestCandidate(fixture(span,'',1,10));
 assert.equal(r.state,'held',span);}
});
import {stoppedPack} from './helpers/stopped-pack.mjs';
import {submitMissingCandidate} from '../src/acquisition/submit-missing-candidate.mjs';
const abstain=async({filename})=>({status:200,release:{ProviderName:'Offline Importer',ID:null,OriginalFilename:filename,IsCorrupted:false,CrossReferences:[]}});
for(const [span,changed] of [['14-23'],['01-23'],['S02E01-E10'],['01-23',true],['E14-E23'],['Episode 14-23'],['2nd Cour 01-10'],['S01E14-E23'],['S01E14-E23',true]]){
 test('real reservation and mocked Start exclude the predecessor '+span+(changed?' with changed provider':''), async t=>{
 const local=span.startsWith('S02')||span.startsWith('2nd'), mixed=span==='01-23';
 const opts=fixture(span,span==='S01E14-E23'?'S01E':span.startsWith('Episode')?'Episode ':span.startsWith('E')?'E':local?'S02E':'',local||mixed?1:14,local?10:23);
 const exact=opts.offlineLookup;
 if(span==='S01E14-E23')opts.offlineLookup=abstain;
 const names=(await opts.prepare()).files.map(f=>f.name);
 const x=await stoppedPack(t,{anidbId:19419,episodeIds:ids,count:names.length,selected:[],reserve:false,
 fileNames:names,priorityFailure:'none'});
 const candidate={...x.candidate,title:opts.candidate.title,size:names.length*100};
 const request={...opts.readRequest(),id:x.requestId,title:detail(19419).title};
 const preview=await previewRequestCandidate({...opts,candidate,requestId:x.requestId,readRequest:()=>request,prepare:async()=>x.prepared});
 assert.equal(preview.state,'preflight',preview.reason);
 const result=await submitMissingCandidate({...opts,candidate,request,detail:detail(19419),
 expectedHash:x.hash,searchQuery:preview.searchQuery,episodeIds:preview.episodeIds,plannedFiles:preview.files,
 requireSeasonPartition:true,requireCompleteSeason:true,ledger:x.ledger,publicLibraryIds:[102],
 readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
 prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
 Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
 new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
 qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));
 x.useAttempt(result.attemptId);x.reopen();
 if(changed){
   const lookup=exact;
   opts.offlineLookup=async input=>{
     if(span==='S01E14-E23'&&!input.filename.includes('E23'))return abstain(input);
     const reply=await lookup(input);
     reply.release.CrossReferences[0].AnidbAnimeID=18829;
     return reply;
   };
 }
 const start=await x.start({loadDetail:opts.loadDetail,releaseQueries:opts.releaseQueries,readRelatedTitles:opts.readRelatedTitles,offlineLookup:opts.offlineLookup});
 if(changed){assert.equal(x.state.starts,0);assert.equal(start.state,'held');return;}
 assert.equal(x.state.starts,1,JSON.stringify(start));
 assert.deepEqual(x.files.filter(f=>f.priority).map(f=>f.name),names.slice(-10));
 assert.deepEqual(preview.episodeIds,ids);
 });
}
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
test('ambiguity and explicit contradictions never validate a second part',async()=>{
 for(const bad of ['no relation','two','gap','duplicate','trailer','special','wrong title','opposing','incomplete','wrong season','unknown','timeout']){
   const f=fixture(), prepared=await f.prepare(), rel=await f.readRelatedTitles({anidbId:19419});
   if(bad==='two')rel.items.push({...rel.items[0],anidbId:999});
   if(bad==='no relation')rel.items=[];
   if(bad==='gap')prepared.files.splice(1,1);
   if(bad==='duplicate')prepared.files[1]={...prepared.files[2]};
   if(bad==='incomplete')f.loadDetail=async({anidbId})=>({...detail(anidbId),episodeCount:15});
   if(['trailer','special','wrong title','wrong season'].includes(bad))
     prepared.files[5].name=prepared.files[5].name.replace(base,{'trailer':base+' Trailer','special':base+' OVA','wrong title':'Another Story','wrong season':base+' S03'}[bad]);
   if(bad==='opposing'||bad==='timeout'||bad==='unknown'){
     const original=f.offlineLookup;
     f.offlineLookup=async x=>{const r=await original(x);
       if(!x.filename.includes(' - 17 '))return r;
       if(bad==='opposing'){r.release.CrossReferences[0].AnidbAnimeID=18829;return r;}
       return {status:bad==='timeout'?503:204};};
   }
   const r=await previewRequestCandidate({...f,prepare:async()=>prepared,
     readRelatedTitles:async x=>x.anidbId===19419?rel:f.readRelatedTitles(x)});
   assert.equal(r.state,'held',bad);
 }
});
test('a different predecessor length, padded versions and airing residual single',async()=>{
 const f=fixture('09-18','',9,18);
 const original=f.loadDetail, prior=detail(18829), prepared=await f.prepare();
 prior.total=8;prior.episodes.length=8;
 f.loadDetail=async x=>x.anidbId===18829?prior:original(x);
 f.releaseQueries=async({anidbId})=>[anidbId===18829?'North Star':'North Star Part 2'];
 prior.title='North Star';
 f.readRelatedTitles=async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===18829?[]:[{anidbId:18829,title:prior.title,relation:'Prequel'}]});
 const read=f.offlineLookup;
 f.offlineLookup=async({filename})=>{const r=await read({filename:filename.replace(/(\d+)v2/,(_,n)=>String(+n+5))});r.release.OriginalFilename=filename;return r;};
 f.candidate.title='[Demo] North Star 009-018 [1080p]';
 prepared.files.forEach((x,i)=>x.name='[Demo] North Star - '+String(i+9).padStart(3,'0')+'v2 [1080p].mkv');
 f.loadDetail=async x=>x.anidbId===18829?prior:{...await original(x),title:'North Star Part 2'};
 let result=await previewRequestCandidate(f);
 assert.equal(result.state,'preflight',result.reason);assert.deepEqual(result.episodeIds,ids);
 for(const monitorFuture of [true,false])for(const [span,prefix] of [['09',''],['S01E09','S01E'],['10',''],['09-10','']]){
   const n=span==='10'?1:0,items=prepared.files.slice(n,n+(span.includes('-')?2:1));
   const selected=await previewRequestCandidate({...f,candidate:{...f.candidate,title:'[Demo] North Star '+span+' [1080p]',size:items.length*1000},
    readRequest:()=>({...f.readRequest(),monitorFuture}),prepare:async()=>({...prepared,files:items.map((x,i)=>({...x,name:'[Demo] North Star - '+prefix+String(n+i+9).padStart(2,'0')+'v2 [1080p].mkv'})),totalBytes:items.length*1000})});
   assert.equal(selected.state,'preflight',span+' '+selected.reason);assert.deepEqual(selected.episodeIds,ids.slice(n,n+items.length));
 }
 f.candidate.title='[Demo] North Star - 018v2 [1080p]';f.candidate.size=1000;
 prepared.files=prepared.files.slice(-1);prepared.totalBytes=1000;f.prepare=async()=>prepared;
 const request=f.readRequest(); f.readRequest=()=>({...request,episodeIds:[ids[9]],monitorFuture:true});
 result=await previewRequestCandidate(f);
 assert.equal(result.state,'preflight',result.reason);assert.deepEqual(result.episodeIds,[ids[9]]);
});
test('89 hits preserve a verifiable continuation in the first 50 and normal worker selection',async()=>{
 const f=fixture(), request={...f.readRequest(),title:detail(19419).title};
 const item={...f.candidate,seeders:12,evidence:'unverified'};
 const items=[...Array.from({length:88},(_,i)=>({...item,guid:'p'+i,title:'[Team'+i+'] '+base+' 01-10 [1080p]',seeders:80})),item];
 const loadDetail=async x=>({...await f.loadDetail(x),airDate:'2025-10-01',endDate:'2025-12-30',episodeCount:x.anidbId===19419?10:13});
 const discover=createRequestCandidateDiscovery({...f,loadDetail,readRequest:()=>request,pause:async()=>{},today:()=> '2026-12-28',
   searchReleases:async({query})=>({state:'candidates',items:query.includes('Umamusume')?items.slice(50):items.slice(0,50)})});
 const page=await discover({requestId:4,searchTargetEpisodeId:ids[0]});
 assert.equal(page.state,"candidates",JSON.stringify(page).slice(0,140));assert.equal(page.items.length,50);
 assert.ok(page.items.some(x=>x.guid===item.guid));
 let submitted;
 const worker=createAcquisitionRequestProcessor({...f,readRequest:()=>request,loadDetail,
   discoverCandidates:discover,requireReleasePolicy:true,preferShokoPreview:true,preferRegisteredCorrespondence:true,adaptive:true,
   previewCandidate:async x=>previewRequestCandidate({...f,...x,loadDetail,prepare:x.candidate.guid===item.guid?f.prepare:fixture('01-10','',1,10).prepare}),
   submitCandidate:async x=>{submitted=x;return {state:'stopped_observed',attemptId:1};}});
 let r;for(let pass=1;pass<=40&&!submitted;pass++)r=await worker({requestId:4,pass,candidateFingerprint:r?.nextCandidateFingerprint,candidateOffset:r?.nextCandidateOffset});assert.equal(r.state,'stopped_observed',r.reason);assert.equal(submitted.candidate.guid,item.guid);assert.deepEqual(submitted.episodeIds,ids);
});

test('trusted punctuation and joined aliases in a residual backfill',async()=>{
 const f=fixture(),req=f.readRequest();
 f.readRequest=()=>({...req,episodeIds:[ids[6]]});
 f.candidate.title=f.candidate.title.replace(base,'Umamusume: Cinderella Gray');
 const result=await previewRequestCandidate(f);
 assert.equal(result.state,'preflight',result.reason);
 assert.deepEqual(result.episodeIds,[ids[6]]);
});

test('explicit full continuous coordinates retain native eligibility on empty prediction only',async()=>{
 const f=fixture('S01E14-E23','S01E');
 const result=await previewRequestCandidate({...f,offlineLookup:async()=>({status:204})});
 assert.equal(result.state,'preflight',result.reason);
 assert.equal(result.shokoPreview,'uncertain');
 const mismatch=await previewRequestCandidate({...f,offlineLookup:async x=>{const r=await f.offlineLookup(x);r.release.CrossReferences[0].AnidbAnimeID=18829;return r;}});
 assert.equal(mismatch.state,'held');
});
test('technical range spelling preserves coordinates',async()=>{
 for(const suffix of ['[BD1080p]','[BD 1080p]']){
 const f=fixture('14 ~ 23'); f.candidate.title=f.candidate.title.replace('[1080p]',suffix);
 const result=await previewRequestCandidate(f);
 assert.equal(result.state,'preflight',result.reason);}
});

test('dotted technical labels with matching suffix preserve the verified scope',async()=>{
 const f=fixture(),prepared=await f.prepare(),read=f.offlineLookup;
 f.candidate.title='Uma.Musume.Cinderella.Gray.S01E14-E23.1080p.WEB-DL-Team';
 f.offlineLookup=async({filename})=>{
   const r=await read({filename:filename.replace('.1080p',' [1080p]')});r.release.OriginalFilename=filename;return r;
 };
 prepared.files.forEach((x,i)=>x.name='Uma.Musume.Cinderella.Gray.S01E'+(14+i)+'.1080p.WEB-DL-Team.mkv');
 const r=await previewRequestCandidate(f);
 assert.equal(r.state,'preflight',r.reason);assert.deepEqual(r.episodeIds,ids);
 prepared.files[0].name=prepared.files[0].name.replace('Team','Other');
 assert.equal((await previewRequestCandidate(f)).state,'held');
});

test('alternative release coordinates match independently in listing and descriptor',async()=>{
 for(const label of ['14','E14','Episode 14','Ep.14'])for(const prefix of ['','E','Episode ']){
  const r=await previewRequestCandidate(fixture(label,prefix,14,14));
  assert.equal(r.state,'preflight',label+' '+prefix+' '+r.reason);
  assert.deepEqual(r.episodeIds,[ids[0]]);
 }
 for(const label of ['OVA E14','S03 E14','Recap Episode 14','Episode 09','Episode 3 - Stage 14','01 - Episode 14','2nd Cour 14','2nd Season E14']){
  const r=await previewRequestCandidate(fixture(label,'E',14,14));
  assert.equal(r.state,'held',label);
 }
});

test('dated continuous run follows an additional same-family prequel only with verified regular rosters',async()=>{
 const f=fixture('Episode 21-30','E',21,30);
 const read=f.offlineLookup;
 f.offlineLookup=async({filename})=>{
  const r=await read({filename:filename.replace(/E(\d+)/,(_,n)=>String(+n-7))});r.release.OriginalFilename=filename;return r;
 };
 const older=detail(18829);
 older.anidbId=777;older.episodes.length=7;older.total=7;
 older.episodes.forEach((e,i)=>{e.id=80001+i;e.airDate='2024-01-01';});
 const mid=detail(18829);mid.title+=' (2025)';
 f.loadDetail=async({anidbId:id})=>id===777?older:id===18829?mid:detail(id);
 f.releaseQueries=async x=>[(await f.loadDetail(x)).title];
 f.readRelatedTitles=async({anidbId:id})=>({state:'related_titles',anidbId:id,items:id===777?[]:[{relation:'Prequel',anidbId:id===19419?18829:777,title:id===19419?mid.title:older.title}]});
 const r=await previewRequestCandidate(f);
 assert.equal(r.state,'preflight',r.reason);assert.deepEqual(r.episodeIds,ids);
 for(const variant of ['cross-family','overlap','unordered','duplicate','unknown','cycle']){
  const x=structuredClone(older);
  if(variant==='cross-family')x.title='A Different Show';
  if(variant==='overlap')x.episodes[6].id=ids[0];
  if(variant==='unordered')x.episodes[6].airDate='2025-07-01';
  if(variant==='duplicate')x.episodes[5].number=7;
  if(variant==='unknown')x.complete=false;
  const altered={...f,loadDetail:async y=>y.anidbId===777?x:f.loadDetail(y)};
  if(variant==='cycle')altered.readRelatedTitles=async y=>y.anidbId===777?{state:'related_titles',anidbId:777,items:[{relation:'Prequel',anidbId:18829}]}:f.readRelatedTitles(y);
  assert.equal((await previewRequestCandidate(altered)).state,'held',variant);
 }
});

test('only a valid empty reply can stand in for 204 on fully explicit continuous files',async()=>{
 const f=fixture('S01E14-E23','S01E');
 for(const change of [{},{OriginalFilename:'other.mkv'},{ProviderName:'other'},{IsCorrupted:true},{ID:'offline://1-2'},{CrossReferences:null}]){
   const result=await previewRequestCandidate({...f,offlineLookup:async x=>{
     const reply=await abstain(x);
     if(x.filename.includes('E23'))Object.assign(reply.release,change);
     return reply;
   }});
   if(Object.keys(change).length)assert.equal(result.state,'held');
   else {assert.equal(result.state,'preflight',result.reason);assert.equal(result.shokoPreview,'uncertain');}
 }
 for(const input of [fixture(),fixture('01-10','',1,10),fixture('S01E14-E23',''),fixture('Part 2 01-10','',1,10)]){
   assert.equal((await previewRequestCandidate({...input,offlineLookup:abstain})).state,'held');
 }
 for(const reply of [{status:503},{status:204,release:{ID:'unexpected'}}]){
   assert.equal((await previewRequestCandidate({...f,offlineLookup:async()=>reply})).state,'held');
 }
});
function localRelease(source,episode=1){
 const n=String(episode).padStart(2,'0');
 const f=fixture('Part 2 - '+n,'',episode,episode);
 const label='[Demo] Uma Musume: Cinderella Gray Part 2 - '+n+' [1080p '+source+'][MultiSub][1234ABCD]';
 const name=label.replace(':',' -')+'.mkv';
 f.candidate={...f.candidate,title:label,seeders:16,evidence:'unverified'};
 const prepare=f.prepare;
 f.prepare=async()=>({...await prepare(),files:[{name,size:1000}]});
 return f;
}
for(const source of ['AMZN WEB-DL AVC EAC3','ADN WEBRip HEVC AAC','volume 14','volume 17','volume team','volume PVSubs','volume TeamV2',...['S02E01','S02','Season2','Part.1','E01','NCOP','OVA','Special','S02P01E01','S02EP01','NCOPv2','Opening','Ending','Team.S03P2','OVA2v3','PV01','PV01v2','OAV2','Team.PV01','pv2'].map(tag=>'bad '+tag)]){
 test('Part qualifier survives descriptor punctuation through Auto and reopened Start '+source,async t=>{
 const tag=source.match(/^volume ([a-z]\w*)$/i)?.[1];
 const begin=source==='volume 14'?14:source==='volume 17'||tag||source.startsWith('bad ')?17:0;
 const opts=begin?volume(begin,begin===14?16:23):localRelease(source);
 const bad=source.startsWith('bad ');
 if(bad||tag)opts.candidate.title='['+(bad?source.slice(4):tag==='team'?'Team':tag)+'] '+opts.candidate.title.replace('Vol 5','Vol 6 & 7').replaceAll(/E(\d+) S01/g,'E$1, S01');
 const names=(await opts.prepare()).files.map(f=>f.name);
 const expected=ids.slice(begin?begin-14:0,(begin?begin-14:0)+names.length);
 const x=await stoppedPack(t,{anidbId:19419,episodeIds:ids,count:names.length,selected:[],reserve:false,fileNames:names,priorityFailure:'none'});
 const candidate={...opts.candidate,...x.candidate,title:opts.candidate.title,size:100*names.length,seeders:16};
 const request={...opts.readRequest(),id:x.requestId,title:detail(19419).title};
 const loadDetail=async input=>({...await opts.loadDetail(input),endDate:'2025-12-30',airDate:'2025-10-01',episodeCount:input.anidbId===19419?10:13});
 const args={...opts,loadDetail,candidate,requestId:x.requestId,readRequest:()=>request,prepare:async()=>x.prepared};
 const preview=await previewRequestCandidate(args);
 if(bad)assert.equal(preview.state,'held');
 else {assert.equal(preview.state,'preflight',preview.reason);
 assert.deepEqual(preview.episodeIds,expected);}
 for(const lookup of [abstain,async()=>({status:503}),async x=>{const r=await opts.offlineLookup(x);r.release.CrossReferences[0].AnidbAnimeID=18829;return r;}]){
   assert.equal((await previewRequestCandidate({...args,offlineLookup:lookup})).state,'held');
 }
 const discover=createRequestCandidateDiscovery({...args,pause:async()=>{},today:()=> '2026-12-28',
   searchReleases:async()=>({state:'candidates',items:[candidate]})});
 let submission;
 const worker=createAcquisitionRequestProcessor({...args,discoverCandidates:discover,requireReleasePolicy:true,
    preferShokoPreview:true,preferRegisteredCorrespondence:true,adaptive:true,
    previewCandidate:input=>previewRequestCandidate({...args,...input}),
    submitCandidate:async input=>{submission=input;return {state:'stopped_observed',attemptId:1};}});
 let turn;
 for(let pass=1;pass<=10&&!submission;pass++)turn=await worker({requestId:x.requestId,pass,candidateFingerprint:turn?.nextCandidateFingerprint,candidateOffset:turn?.nextCandidateOffset});
 if(bad){assert.equal(submission,undefined);return}
 assert.ok(submission,JSON.stringify(turn));
 assert.deepEqual(submission.episodeIds,expected);
 const result=await submitMissingCandidate({...opts,candidate,request,detail:detail(19419),
 expectedHash:x.hash,searchQuery:submission.searchQuery??preview.searchQuery,episodeIds:submission.episodeIds,plannedFiles:submission.plannedFiles??preview.files,
 requireSeasonPartition:true,requireCompleteSeason:false,ledger:x.ledger,publicLibraryIds:[102],
 readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
 prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
 Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
 new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
 qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));
 x.useAttempt(result.attemptId);x.reopen();

 const started=await x.start({loadDetail,releaseQueries:opts.releaseQueries,readRelatedTitles:opts.readRelatedTitles,offlineLookup:opts.offlineLookup});
 assert.equal(x.state.starts,1,JSON.stringify(started));
 assert.deepEqual(x.files.filter(f=>f.priority).map(f=>f.name),names);
 });
}

test('a full partition requires unique sidecar membership, independently of priority exclusions',async()=>{
 const f=fixture('S02E01-E10','S02E',1,10);
 const prepared=await f.prepare();
 const video=prepared.files[0].name;
 const stem=video.slice(0,-4);
 for(const [name,expected] of [[stem+'.en.ass','preflight'],['Subs/'+stem+'.en.ass','preflight'],['En/'+stem+'.en.ass','held'],['En/Another S01P02E01.en.ass','held']]){
   const result=await previewRequestCandidate({...f,prepare:async()=>({...prepared,files:[...prepared.files,{name,size:1000}],totalBytes:prepared.totalBytes+1000})});
   assert.equal(result.state,expected,name+' '+result.reason);
 }
});

import {releaseCoverageHint} from '../src/web/public/release-choice-fields.mjs';
function volume(first,last) {
 const opts=fixture('', '',first,last);
 const numbers=Array.from({length:last-first+1},(_,i)=>'S01E'+(first+i));
 opts.candidate.title=base+' S01 1080p BDRip DDP5.1 x264 (Vol 5) (Multi-Subs) (Umamusume: Cinderella Gray) ('+numbers.join(' ')+')';
 const prepare=opts.prepare;
 opts.prepare=async()=>({...await prepare(),files:numbers.map(n=>({size:1000,name:base.replaceAll(' ','.')+'.'+n+'.CUSTOM.1080p.BDRip.DDP5.1.x264-Team.mkv'}))});
 const lookup=opts.offlineLookup;
 opts.offlineLookup=async({filename})=>{
   const reply=await lookup({filename:filename.replace('.CUSTOM',' [')});
   reply.release.OriginalFilename=filename;
   return reply;
 };
 return opts;
}
test('enumerated split volumes retain exact continuous coordinates with independently predicted files',async()=>{
 for(const [begin,end] of [[14,16],[17,23]]){
   const f=volume(begin,end);
   assert.equal(releaseCoverageHint(f.candidate.title).kind,'advertised_pack');
   const result=await previewRequestCandidate(f);
   assert.equal(result.state,'preflight',result.reason);
   assert.deepEqual(result.episodeIds,ids.slice(begin-14,end-13));
 }
});
test('enumeration cannot supply evidence for a missing, conflicting or unpredicted file',async()=>{
 for(const change of ['duplicate','gap','season','alias','filename','empty','wrong','bare']){
   const f=volume(14,16);
   const p=await f.prepare();
   f.prepare=async()=>p;
   if(change==='duplicate')f.candidate.title=f.candidate.title.replace('S01E15','S01E14');
   if(change==='gap')f.candidate.title=f.candidate.title.replace('S01E15 ','');
   if(change==='season')f.candidate.title=f.candidate.title.replace('S01E15','S02E15');
   if(change==='alias')f.candidate.title=f.candidate.title.replace('Umamusume: Cinderella Gray','Other Show');
   if(change==='filename')p.files[2].name=p.files[2].name.replace('E16','E15');
   if(change==='bare')p.files[2].name=p.files[2].name.replace('S01E16','16');
   if(change==='empty')f.offlineLookup=abstain;
   if(change==='wrong'){
     const lookup=f.offlineLookup;
     f.offlineLookup=async x=>{const reply=await lookup(x);if(x.filename.includes('E16'))reply.release.CrossReferences[0].AnidbAnimeID=18829;return reply;};
   }
   assert.equal((await previewRequestCandidate(f)).state,'held',change);
 }
});

test('an exact multi-episode fallback competes on suitability before an eligible single',async()=>{
 const single=localRelease('AMZN WEB-DL AVC EAC3',2), pack=volume(14,16);
 const req={...single.readRequest(),title:detail(19419).title};
 for(const [seeds,quality,expected] of [[16,1080,'pack'],[2,1080,'single'],[16,720,'single']]){
   const items=[{...single.candidate,guid:'single',seeders:43},{...pack.candidate,guid:'pack',title:pack.candidate.title.replace('1080p',quality+'p'),seeders:seeds,evidence:'unverified'}];
   for(let n=0;n<4;n++)items.push({...items[0],guid:'mirror'+n,seeders:25});
   const loadDetail=async input=>({...await single.loadDetail(input),endDate:'2025-12-21',airDate:'2025-10-05',episodeCount:input.anidbId===19419?10:13});
   const args={...single,loadDetail,readRequest:()=>req};
   let submitted,turn;
   const discover=createRequestCandidateDiscovery({...args,pause:async()=>{},today:()=> '2026-12-28',
     searchReleases:async()=>({state:'candidates',items})});
   const worker=createAcquisitionRequestProcessor({...args,discoverCandidates:discover,requireReleasePolicy:true,adaptive:true,
     preferShokoPreview:true,preferRegisteredCorrespondence:true,
     previewCandidate:input=>previewRequestCandidate({...args,...(input.candidate.guid==='pack'?pack:single),loadDetail,...input}),
     submitCandidate:async input=>{submitted=input;return {state:'stopped_observed',attemptId:1};}});
   for(let pass=1;pass<=14&&!submitted;pass++)turn=await worker({requestId:4,pass,candidateFingerprint:turn?.nextCandidateFingerprint,candidateOffset:turn?.nextCandidateOffset});
   assert.equal(submitted?.candidate.guid,expected);
 }
});

test('volume formatting never replaces an explicit contiguous episode list',async()=>{
 for(const label of ['Vol 6 & 7','Vol 6-7','Vol 6 + Vol 7','Volumes 6 & 7','VOL.6 & VOL.7','Vol. 6 & Vol. 7','Vol 6 & Other','Vol 6 + S02']){
  const f=volume(17,23);
  f.candidate.title='[Team] '+f.candidate.title.replace('Vol 5',label).replaceAll(/E(\d+) S01/g,'E$1, S01');
  const result=await previewRequestCandidate(f);
  if(/Other|S02/.test(label))assert.equal(result.state,'held',label);
  else assert.deepEqual(result.episodeIds,ids.slice(3),label+' '+result.reason);
 }
});

test('alternate volume notation still needs matching titles, files and an exact independent mapping',async()=>{
 for(const conflict of [false,true]){
  const f=volume(17,23),original=f.prepare;
  const name='Northern Skies';
  f.candidate.title=f.candidate.title.replace(base,name).replace('Vol 5','Volumes 6 + 7').replace('Umamusume: Cinderella Gray',conflict?'Other Story':name);
  f.prepare=async()=>{const plan=await original();for(const file of plan.files)file.name=file.name.replace('Uma.Musume.Cinderella.Gray','Northern.Skies');return plan};
  const rename=t=>t.replace('Uma Musume: Cinderella Gray',name);
  f.loadDetail=async({anidbId})=>({...detail(anidbId),title:rename(detail(anidbId).title)});
  f.releaseQueries=async({anidbId})=>[rename(detail(anidbId).title)];
  f.readRelatedTitles=async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===19419?[{relation:'Prequel',title:name,anidbId:18829}]:[]});
  const r=await previewRequestCandidate(f);
  if(conflict)assert.equal(r.state,'held');
  else assert.deepEqual(r.episodeIds,ids.slice(3),r.reason);
 }
});

import {createMetadataLimiter} from '../src/web/metadata-limiter.mjs';
for(const params of [['14-23'],['S01E14-E23'],['01-23','',1,23],['S02E01-E10','S02E',1,10],['14','',14,14]]) {
 test('numbering resumes with the same prediction cache after local denial '+params[0],async()=>{
   const opts=fixture(...params),limiter=createMetadataLimiter(),offlineCache=new Map();
   let release,calls=0;
   const gate=limiter.run(()=>new Promise(resolve=>{release=resolve}));
   const run=()=>previewRequestCandidate({...opts,offlineCache,offlineLookup:input=>limiter.run(()=>{
     calls++;return opts.offlineLookup(input);
   })});
   const denied=await run();release();await gate;
   assert.equal(denied.reason,'metadata_reader_busy',JSON.stringify(denied));
   assert.equal(denied.readerBusy,true);
   assert.equal(calls,0);
   assert.equal(offlineCache.size,0);
   const ok=await run();
   assert.equal(ok.state,'preflight',JSON.stringify(ok));
   assert.ok(calls>0);
 });
}

for(const qualifier of ['2','II','III','Next','Returns','2 Beyond'])for(const relation of (qualifier==='2'?['same setting','Prequel','alias','year']:['same setting','Prequel']))for(const last of ['S01E10','Season 1 - 10','2 - 10']){
test('a literal sequel number cannot be dropped by '+last+' with '+relation+' '+qualifier, async t=>{
 const root='Example: Night Runners',title=root+' '+qualifier,prefix='[Team] Example - Night Runners ';
 const files=ids.map((_,i)=>prefix+(i===9&&last!=='2 - 10'?last:qualifier+' - '+String(i+1).padStart(2,'0'))+' [1080p NF WEB-DL HEVC EAC3][MultiSub].mkv');
 const ok=last==='2 - 10';
 const x=await stoppedPack(t,{anidbId:19419,episodeIds:ids,count:10,selected:[],reserve:false,fileNames:files,priorityFailure:'none'});
 const candidate={...x.candidate,title:'[Team] '+title+' - 01 ~ 10 [1080p NF WEB-DL HEVC EAC3][MultiSub] [BATCH]',size:1000,seeders:16};
 const request={id:x.requestId,anidbId:19419,title,status:'held',kind:'series',monitorFuture:false,episodeIds:ids};
 const loadDetail=async({anidbId})=>({...detail(anidbId),title:anidbId===19419?title:root,episodeCount:10,
   episodes:detail(anidbId).episodes.slice(0,10),total:10,endDate:'2025-12-30',airDate:'2025-10-01'});
 const args={pause:async()=>{},candidate,requestId:x.requestId,readRequest:()=>request,prepare:async()=>x.prepared,loadDetail,
   releaseQueries:async({anidbId})=>[(await loadDetail({anidbId})).title],offlineLookup:async()=>({status:204}),
   readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===19419?[{relation:relation==='Prequel'?relation:'same setting',title:relation==='year'?root+' (2022)':relation==='alias'?'Earlier alternative':root,aliases:relation==='alias'?[root]:[],anidbId:18829}]:[]})};
 const preview=await previewRequestCandidate(args);
 const discover=createRequestCandidateDiscovery({ ...args,today:()=> '2026-12-28',searchReleases:async()=>({state:'candidates',items:[candidate]})});
 let chosen;
 const worker=createAcquisitionRequestProcessor({...args,discoverCandidates:discover,requireReleasePolicy:true,
    preferShokoPreview:true,adaptive:true,previewCandidate:input=>previewRequestCandidate({...args,...input}),
    submitCandidate:async input=>{chosen=input;return {state:'stopped_observed',attemptId:1}}});
 let turn;
 for(let pass=1;pass<=8&&!chosen;pass++)turn=await worker({requestId:x.requestId,pass,candidateFingerprint:turn?.nextCandidateFingerprint,candidateOffset:turn?.nextCandidateOffset});
 const final=await submitMissingCandidate({...args,request,detail:await loadDetail(request),
   expectedHash:x.hash,searchQuery:title,episodeIds:ids,plannedFiles:x.prepared.files.map((f,i)=>({...f,episodeIds:[ids[i]]})),
   requireCompleteSeason:true,ledger:x.ledger,publicLibraryIds:[102],readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
   prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
 Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
 new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
   qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
 assert.deepEqual([preview.state,!!chosen,final.state],[ok?'preflight':'held',ok,ok?'stopped_observed':'held'],JSON.stringify([preview.reason,turn,final.reason]));
});
}

test('same-ID season synonyms veto a conflicting first season even when retrieval names are dated',async t=>{
 const roster=Array.from({length:12},(_,i)=>7001+i);
 const title='Kita no Hoshi ga Mieru!';
 const other='A Star in the North!';
 const aliases=[title+' (2026)',other+' (2026)'];
 const releases=async()=>aliases;
 releases.aliases=()=>[...aliases,other+' Season 2',title.slice(0,-1)+' 2nd Season'].map(x=>x.toLowerCase());
 const episodes=roster.map((id,i)=>({id,type:'Episode',number:i+1,title:'Episode '+(i+1),airDate:'2026-10-01'}));
 const sizes=roster.map(id=>350000000+id);
 const crc=roster.map(id=>id.toString(16).padStart(8,'A'));
 const tags=' [1080p][HEVC x265 10bit][Multi-Subs]';
 const files=sizes.map((size,i)=>({size,name:'[Team] '+title.slice(0,-1)+' - S01E'+String(i+1).padStart(2,'0')+tags+'['+crc[i]+'].mkv'}));
 const candidate={title:'[Team] '+title+' - (Season 01)'+tags+'[Batch]',guid:'example',indexerId:5,size:sizes.reduce((a,b)=>a+b),seeders:8};
 const opts={requestId:4,candidate,readRequest:()=>({id:4,status:'held',kind:'series',anidbId:8712,monitorFuture:false,episodeIds:roster}),
 loadDetail:async()=>({...detail(19419),anidbId:8712,title:aliases[0],total:12,episodeCount:12,episodes}),
 releaseQueries:releases,readRelatedTitles:async()=>({state:'related_titles',anidbId:8712,items:[]}),
 prepare:async()=>({state:'prepared_stopped',expected:{hash:'a'.repeat(40)},version:'v1',totalBytes:candidate.size,files}),
 offlineLookup:abstain};
 const r=await previewRequestCandidate(opts);
 assert.equal(r.state,'held',JSON.stringify([r.state,r.reason,r.shokoPreview,r.seasonPartition,r.episodeIds]));
 assert.equal(r.reason,'release_title_mismatch');
 const show=await opts.loadDetail();
 const seasonTwo=files.map(f=>({...f,name:f.name.replace('S01E','S02E')}));
 const second={...candidate,title:candidate.title.replace('Season 01','Season 02')};
 for(const alias of ['A Different Show Season Two','First Season','Season Two','An Unrelated Second Season',other+' (Season 2: Final)',other+' [Season 2)',other+' (First Season Finale)']){
   assert.equal(catalogueSeasonHints(show,aliases,{aliases:()=>[alias]}).size,0);
 }
 for(const pair of [['Second Season','Season III'],['Third Season','Season II']]){
   assert.deepEqual([...catalogueSeasonHints(show,aliases,{aliases:()=>pair.map(m=>other+' '+m)})].sort(),[2,3]);
 }
 const gate=async (synonym,listing,members)=>{
   const source=Object.assign(async()=>aliases,{aliases:()=>[...aliases,synonym]});
   const input={...opts,releaseQueries:source,candidate:listing,
     readRelatedTitles:async()=>({state:'related_titles',anidbId:8712,items:[{anidbId:8711,title,relation:'Prequel'}]}),
     prepare:async()=>({...await opts.prepare(),files:members})};
   const preview=await previewRequestCandidate(input);
   const pack=await stoppedPack(t,{anidbId:8712,episodeIds:roster,count:12,releaseTitle:listing.title,
     selected:roster.map((_,i)=>i+1),fileNames:members.map(f=>f.name),priorityFailure:'none'});
   assert.equal((await pack.submit()).state,'stopped_observed');
   pack.reopen();
   await pack.start({loadDetail:input.loadDetail,releaseQueries:source,readRelatedTitles:input.readRelatedTitles,offlineLookup:abstain});
   return [preview.state,pack.state.starts];
 };
 for(const marker of ['Second Season','Season Two','Season II','Season 2 [2026]','(Season 2)','(2nd Season)','[2nd Season]','(S02)','[S2]']){
   assert.deepEqual(await gate(other+' '+marker,candidate,files),['held',0],marker);
   assert.deepEqual(await gate(other+' '+marker,second,seasonTwo),['preflight',1],marker);
 }
 for(const tag of ['[Season One Complete (2026)]','[Season One (Complete)]','[1st Season]','[2nd Season]',
     '[Season Two (Complete)]','[Season One Complete]','[Season One (2026)]','(First Season (2026))','[Season Two Complete]','[Season One Bonus]',
     '[S01E01]','[First Season]','[Season One]','[Season Two]','[A Winter Night]',
     '(First Season)','(Season One)','(Second Season)','(A Winter Night)']){
   const expected=['Season One Complete (2026)','Season One (Complete)','1st Season','Season One Complete','Season One (2026)','First Season (2026)','S01E01','First Season','Season One'].includes(tag.slice(1,-1))?['held',0]:['preflight',1];
   const caption={...second,title:second.title+' '+tag};
   const last=seasonTwo.map((file,i)=>i!==11?file:{...file,name:file.name.replace('.mkv',' '+tag+'.mkv')});
   assert.deepEqual(await gate(other+' Season 2',caption,seasonTwo),expected,'caption '+tag);
   assert.deepEqual(await gate(other+' Season 2',second,last),expected,'member '+tag);
 }
 for(const marker of ['Season One (Complete)','Season One - Complete','Season One Complete (2025)','Season One [Complete]']){
   const wrong={...second,title:second.title.replace('Season 02',marker)};
   assert.deepEqual(await gate(other+' Season 2',wrong,seasonTwo),['held',0],marker);
 }
 for(const [listing,members] of [[candidate,seasonTwo],[second,files],[candidate,files]]){
   const prepared={...await opts.prepare(),files:members};
   const check=await previewRequestCandidate({...opts,candidate:listing,prepare:async()=>prepared,
     readRelatedTitles:async()=>({state:'related_titles',anidbId:8712,items:[{anidbId:8711,title,relation:'Prequel'}]})});
   assert.equal(check.state,'held');
 }
 const good=await previewRequestCandidate({...opts,candidate:second,prepare:async()=>({...await opts.prepare(),files:seasonTwo})});
 assert.equal(good.state,'preflight',JSON.stringify(good));
 assert.equal((await previewRequestCandidate({...opts,candidate:second,prepare:async()=>({...await opts.prepare(),rootName:candidate.title,files:seasonTwo})})).state,'held');
 for(const rootName of [aliases[0]+' - S02E99',aliases[0]+' - [PV01]',aliases[1]+' - (S02E99)',title.slice(0,-1)+' - PV01','S02 OVA','S02E99','S02E00','S02E99v2','S02 - E99',...["[S02E99]","(S02E99)","[PV01]"].map(tag=>title.slice(0,-1)+' - '+tag),'[S02E99]','(S02E99)','02x13','02\u00d713','S02 - PV01',title.slice(0,-1)+' - S02 - PV01']){
   const guarded=await previewRequestCandidate({...opts,candidate:second,prepare:async()=>({...await opts.prepare(),rootName,files:seasonTwo})});
   assert.equal(guarded.state,'held',rootName);
 }
 for(const rootName of [title+' (2025) - [PV01]','S02E01-E12','S02 + OVA','[PVSubs] North Stars','S02E12','S02 1920x1080','[1920x1080]','02x12','[S02E12]','A Special Story','Other - [PV01]',title+' - [S02E12]']){
   const guarded=await previewRequestCandidate({...opts,candidate:second,prepare:async()=>({...await opts.prepare(),rootName,files:seasonTwo})});
   assert.equal(guarded.state,'preflight',rootName);
 }
 for(const word of ['Season One','First Season','[Season One]','[First Season]',title+' Season One',title+' Season One Complete',title+' First Season','First Season Complete',title+' Season One (2025)']){
   const label=word.startsWith(title)?second.title.replace(title+' - (Season 02)',word):second.title.replace('(Season 02)',word.startsWith('[')||word.endsWith('Complete')?word:'('+word+')');
   for(const side of ['caption','root','parent']){
     const changed=seasonTwo.map((f,i)=>i===11&&side==='parent'?{...f,name:word+'/'+f.name}:f);
     const check=await previewRequestCandidate({...opts,candidate:{...second,title:side==='caption'?label:second.title},
       prepare:async()=>({...await opts.prepare(),files:changed,rootName:side==='root'?word:undefined})});
     assert.equal(check.state,'held',side+' '+word);
     if(side==='root')continue;
     const old=await stoppedPack(t,{anidbId:8712,episodeIds:roster,count:12,
       releaseTitle:side==='caption'?label:second.title,selected:roster.map((_,i)=>i+1),
       fileNames:changed.map(f=>f.name),priorityFailure:'none'});
     assert.equal((await old.submit()).state,'stopped_observed');
     old.reopen();
     const stopped=await old.start({loadDetail:opts.loadDetail,releaseQueries:releases,readRelatedTitles:opts.readRelatedTitles,offlineLookup:abstain});
     assert.equal(stopped.state,'held');assert.equal(old.state.starts,0);
   }
 }
 for(const rootName of ['[Season Two]','Season Two','Second Season','Second Season Complete',title+' Season Two (2026)',title+' Second Season',title+' Season Two Complete','My First Season','Series 1','First Season Memories']){
   assert.equal((await previewRequestCandidate({...opts,candidate:second,prepare:async()=>({...await opts.prepare(),rootName,files:seasonTwo})})).state,'preflight',rootName);
 }
 const members=seasonTwo.map((file,i)=>({...file,episodeIds:[roster[i]]}));
 for(const word of ['Season One','First Season','Season Two','Second Season'])
 for(const qualifier of ['',' Complete',' (2025)'])
 for(const [open,close] of [['',''],['(',')'],['[',']']])
 for(const separator of [' ',' - ']){
   const text=title+separator+open+word+qualifier+close;
   for(const side of ['caption','root','parent']){
     const label=side==='caption'?'[Team] '+text+tags+'[Batch]':second.title;
     const plan=members.map((f,i)=>i===11&&side==='parent'?{...f,name:text+'/'+f.name}:f);
     assert.equal(contradictsCatalogueSeason(show,aliases,releases,label,plan,undefined,side==='root'?text:undefined),
       ['Season One','First Season'].includes(word),side+' '+text);
   }
 }
 const selected=files.map((file,i)=>({...file,episodeIds:[roster[i]]}));
 assert.equal(contradictsCatalogueSeason({...show,title:'First Season'},['First Season'],releases,'[Team] First Season [1080p]',selected.map(f=>({...f,name:'First Season/'+f.name.replace('S01E','S02E')})),new Set([2]),'First Season'),false);
 for(const [label,members] of [[candidate.title,selected],[candidate.title,selected.map(f=>({...f,name:f.name.replace('S01E','S02E')}))],
     [second.title,selected],[second.title,selected.map(f=>({...f,name:'Season 01/'+f.name.replace('S01E','S02E')}))]]){
   assert.ok(contradictsCatalogueSeason(show,aliases,releases,label,members));
 }
 for(const sep of ['x','\u00d7']){
   for(const prefix of ['1','01']){
     const changed=seasonTwo.map((f,i)=>i<11?f:{...f,name:f.name.replace('S02E',prefix+sep)});
     const mixed=await previewRequestCandidate({...opts,candidate:second,prepare:async()=>({...await opts.prepare(),files:changed})});
     assert.equal(mixed.state,'held',prefix+sep);
   }
 }
 for(const folder of ['01x01','01\u00d701','[Season01]','S01P01','S01C01E01','S01Part01','S01Cour01','S.01E01','S_01E01','S01Episode01','S01v2E01','S01x01','S00P01E01']){
   const altered=selected.map((f,i)=>({...f,name:(i===11?folder+'/':'')+f.name.replace('S01E','S02E')}));
   assert.equal(contradictsCatalogueSeason(show,aliases,releases,second.title,altered),true,folder);
 }
 const correct=selected.map(f=>({...f,name:f.name.replace('S01E','S02E')}));
 assert.equal(contradictsCatalogueSeason(show,aliases,releases,second.title,correct),false);
 for(const sep of ['x','\u00d7']){
   const coordinates=n=>correct.map(f=>({...f,name:f.name.replace('S02E',n+sep).replace('1080p','1920'+sep+'1080')}));
   assert.equal(contradictsCatalogueSeason(show,aliases,releases,second.title,coordinates('1')),true);
   assert.equal(contradictsCatalogueSeason(show,aliases,releases,second.title,coordinates('2')),false);
 }
 for(const rival of [[title+' 3rd Season',other+' Season 2'],[other+' Season 2',title+' 3rd Season']])
   assert.ok(contradictsCatalogueSeason(show,aliases,{aliases:()=>rival},second.title,correct));
 const x=await stoppedPack(t,{anidbId:8712,episodeIds:roster,count:12,selected:roster.map((_,i)=>i+1),fileNames:files.map(f=>f.name),priorityFailure:'none'});
 assert.equal((await x.submit()).state,'stopped_observed');
 x.reopen();
 const started=await x.start({loadDetail:opts.loadDetail,releaseQueries:releases,readRelatedTitles:opts.readRelatedTitles,offlineLookup:abstain});
 assert.equal(started.reason,'related_installment_mismatch',JSON.stringify(started));
 assert.equal(x.state.starts,0);
 const y=await stoppedPack(t,{anidbId:8712,episodeIds:roster,count:12,selected:[],reserve:false,fileNames:files.map(f=>f.name),priorityFailure:'none'});
 const listing={...y.candidate,title:candidate.title};
 const request={...opts.readRequest(),id:y.requestId,title:show.title};
 const args={...opts,requestId:y.requestId,readRequest:()=>request,prepare:async()=>y.prepared,candidate:listing};
 const discover=createRequestCandidateDiscovery({...args,pause:async()=>{},today:()=> '2026-12-28',
    searchReleases:async()=>({state:'candidates',items:[listing]})});
 let dispatched=0;
 const worker=createAcquisitionRequestProcessor({...args,discoverCandidates:discover,requireReleasePolicy:true,
    preferShokoPreview:true,preferRegisteredCorrespondence:true,adaptive:true,
    previewCandidate:input=>previewRequestCandidate({...args,...input}),
    submitCandidate:async()=>{dispatched++;return {state:'stopped_observed',attemptId:1};}});
 const advance=async work=>{
   let turn;
   for(let pass=1;pass<=5;pass++){
    turn=await work({requestId:y.requestId,pass,candidateOffset:turn?.nextCandidateOffset,candidateFingerprint:turn?.nextCandidateFingerprint});
    if(!turn.nextCandidateFingerprint)break;
   }
   return turn;
 };
 await advance(worker);
 assert.equal(dispatched,0);
 const rejected=await submitMissingCandidate({...opts,candidate:listing,request,detail:show,
   expectedHash:y.hash,searchQuery:aliases[0],episodeIds:roster,plannedFiles:selected.map(f=>({...f,size:100})),
   ledger:y.ledger,publicLibraryIds:[102],readEvidence:y.evidence,authorizeRequest:y.authorizeRequest,now:()=>y.state.clock,
   prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
   Response.json([{...listing,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
   new Response(y.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
   qbittorrent:{saveRoot:y.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:y.fetchImpl,verifyStagingRoot:y.verifyStagingRoot}});
 assert.equal(rejected.reason,'release_title_mismatch',JSON.stringify(rejected));
 assert.equal(y.state.adds,0);
 const z=await stoppedPack(t,{anidbId:8712,episodeIds:roster,count:12,selected:[],reserve:false,fileNames:seasonTwo.map(f=>f.name),priorityFailure:'none'});
 const correctListing={...z.candidate,title:second.title};
 const positive={...args,requestId:z.requestId,candidate:correctListing,prepare:async()=>z.prepared,
   loadDetail:async()=>({...show,episodeCount:12,airDate:'2026-09-26',endDate:'2026-12-12'}),
   readRelatedTitles:async()=>({state:'related_titles',anidbId:8712,items:[{anidbId:8711,title,relation:'Prequel'}]})};
 const realDiscovery=createRequestCandidateDiscovery({...positive,pause:async()=>{},today:()=> '2026-12-28',
    searchReleases:async()=>({state:'candidates',items:[correctListing]})});
 let chosen;
 const auto=createAcquisitionRequestProcessor({...positive,discoverCandidates:realDiscovery,requireReleasePolicy:true,
    preferShokoPreview:true,preferRegisteredCorrespondence:true,adaptive:true,
    previewCandidate:input=>previewRequestCandidate({...positive,...input}),
    submitCandidate:async input=>{chosen=input;return {state:'stopped_observed',attemptId:1};}});
 const result=await advance(auto);
 assert.ok(chosen,JSON.stringify(result));
 const added=await submitMissingCandidate({...positive,request,detail:show,
   expectedHash:z.hash,searchQuery:chosen.searchQuery??good.searchQuery,episodeIds:roster,plannedFiles:correct.map(f=>({...f,size:100})),
   ledger:z.ledger,publicLibraryIds:[102],readEvidence:z.evidence,authorizeRequest:z.authorizeRequest,now:()=>z.state.clock,
   prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
   Response.json([{...correctListing,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
   new Response(z.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
   qbittorrent:{saveRoot:z.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:z.fetchImpl,verifyStagingRoot:z.verifyStagingRoot}});
 assert.equal(added.state,'stopped_observed',JSON.stringify(added));
 z.useAttempt(added.attemptId);z.reopen();
 const resumed=await z.start({loadDetail:positive.loadDetail,releaseQueries:releases,readRelatedTitles:positive.readRelatedTitles,offlineLookup:abstain});
 assert.equal(z.state.starts,1,JSON.stringify(resumed));
});

test('separated season and episode require complete corroboration through reopened Start',async t=>{
 const title='North Stars';
 const names=Array.from({length:3},(_,i)=>'[Team] '+title+' - S02 - E0'+(i+1)+' [1080p].mkv');
 const targets=[8001,8002,8003];
 const x=await stoppedPack(t,{anidbId:42,episodeIds:targets,count:3,selected:[],fileNames:names,reserve:false,priorityFailure:'none'});
 const candidate={...x.candidate,title:'[Team] '+title+' - (Season 02) [1080p][Batch]'};
 const show={...detail(19419),anidbId:42,title:title+' (2025)',episodeCount:3,total:3,airDate:'2025-01-01',endDate:'2025-01-17',
  episodes:targets.map((id,i)=>({id,number:i+1,type:'Episode',title:'Episode '+(i+1),airDate:'2025-01-0'+(i+1)}))};
 const request={id:x.requestId,title:show.title,status:'held',kind:'series',anidbId:42,monitorFuture:false,episodeIds:targets};
 const releaseQueries=Object.assign(async()=>[show.title],{aliases:()=>[title+' Season 2']});
 let oppose=false;
 const offlineLookup=async({filename})=>{
  const n=names.indexOf(filename);
  const id=oppose&&n===2?8888:targets[n];
  return {status:200,release:{ProviderName:'Offline Importer',ID:'offline://42-'+id,OriginalFilename:filename,IsCorrupted:false,
   CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};
 };
 const options={requestId:x.requestId,candidate,readRequest:()=>request,loadDetail:async()=>show,releaseQueries,offlineLookup,
   today:()=> '2026-12-28',readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]}),prepare:async()=>x.prepared};
 const first=await previewRequestCandidate(options);
 assert.equal(first.state,'preflight',JSON.stringify(first));
 assert.deepEqual(first.episodeIds,targets);
 for(const path of ['Season 01/','Season 02/','Extras/']){
   const files=x.prepared.files.map((f,i)=>i===2?{...f,name:path+f.name}:f);
   assert.equal((await previewRequestCandidate({...options,prepare:async()=>({...x.prepared,files})})).state,'held',path);
 }
 for(const last of ['E02','E03-E04','Special 03','E03 OVA','E03 NCOP','E00']){
   const files=x.prepared.files.map((f,i)=>i===2?{...f,name:f.name.replace('E03',last)}:f);
   assert.equal((await previewRequestCandidate({...options,prepare:async()=>({...x.prepared,files})})).state,'held',last);
 }
 for(const delta of [{offlineLookup:abstain},{prepare:async()=>({...x.prepared,rootName:'Season 01'})},{releaseQueries:async()=>[show.title]},
    {candidate:{...candidate,title:candidate.title.replace('02','01')}},
    {prepare:async()=>({...x.prepared,files:x.prepared.files.slice(1)})},
    {loadDetail:async()=>({...show,endDate:'2027-01-01'})}]){
   assert.equal((await previewRequestCandidate({...options,...delta})).state,'held');
 }
 const discoverCandidates=createRequestCandidateDiscovery({...options,pause:async()=>{},searchReleases:async()=>({state:'candidates',items:[candidate]})});
 let chosen;
 const worker=createAcquisitionRequestProcessor({...options,discoverCandidates,requireReleasePolicy:true,adaptive:true,
   previewCandidate:input=>previewRequestCandidate({...options,...input}),
   submitCandidate:async v=>{chosen=v;return {state:'stopped_observed',attemptId:1};}});
 let result;
 for(let pass=1;pass<=4&&!chosen;pass++)result=await worker({requestId:x.requestId,pass,candidateOffset:result?.nextCandidateOffset,candidateFingerprint:result?.nextCandidateFingerprint});
 assert.ok(chosen,JSON.stringify(result));
 x.state.clock=Date.parse('2026-12-28');
 const added=await submitMissingCandidate({...options,request,detail:show,
   expectedHash:x.hash,searchQuery:chosen.searchQuery??first.searchQuery,episodeIds:targets,plannedFiles:first.files,
   ledger:x.ledger,publicLibraryIds:[102],readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
   prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
   Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
   new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
   qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
 assert.equal(added.state,'stopped_observed',JSON.stringify(added));
 x.useAttempt(added.attemptId);x.reopen();
 const checks={loadDetail:options.loadDetail,releaseQueries,readRelatedTitles:options.readRelatedTitles,offlineLookup};
 oppose=true;
 assert.equal((await x.start(checks)).state,'held');
 assert.equal(x.state.starts,0);
 oppose=false;
 x.reopen();
 const started=await x.start(checks);
 assert.equal(x.state.starts,1,JSON.stringify(started));
});
