import test from 'node:test';
import assert from 'node:assert/strict';
import {previewRequestCandidate} from '../src/acquisition/request-candidate-preflight.mjs';
import {stoppedPack} from './helpers/stopped-pack.mjs';
import {submitMissingCandidate} from '../src/acquisition/submit-missing-candidate.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
const abstain=async()=>({status:204});

for(const anchored of [true,false,"broadcast","covered","sidecars"])test('a complete distinct absolute folder requires a dated catalogue chain or exact target predictions '+anchored,async t=>{
 const arc='Northern Skies. The Return - Final Act';
 const names=[41,42,43,44,45,46].map(n=>{
   const stem=n<43?'Northern Skies':arc;
   return stem+'/[Team]'+stem+'_-_'+n+'_(10bit_BD1080p_x265).mkv';
 });
 const expected=[1045,1046];
 const sides=anchored==='sidecars';
 const wanted=names.slice(-2);
 if(sides){
   const subs=names.slice(-3).map(name=>name.replace('.mkv','.en.ass'));
   names.push(...subs);
   wanted.push(...subs.slice(-2));
 }
 const residual=anchored==='covered'||sides;
 const scope=residual?[1043,1044,...expected]:expected;
 const x=await stoppedPack(t,{anidbId:42,episodeIds:scope,count:names.length,selected:[],reserve:false,fileNames:names,priorityFailure:'none'});
 x.state.clock=Date.UTC(2026,11,28);
 const range = sides ? '[41-46]' : anchored === 'covered' ? '41-46' : '(41-46)';
 const candidate={...x.candidate,title:'[Team] Northern Skies '+range+' [10bit BD1080p][HEVC-x265]',size:names.length*100,seeders:4};
 const detail={anidbId:42,state:'details',kind:'series',format:'TV Series',restricted:false,complete:true,page:1,nextPage:null,total:4,
   title:'Northern Skies (2018)',endDate:'2018-10-08',airDate:'2018-05-01',episodeCount:4,
   episodes:[1,2,3,4].map(number=>({number,id:1042+number,type:'Episode',title:'Episode '+number,airDate:'2018-06-01'}))};
 const request={id:x.requestId,title:detail.title,anidbId:42,episodeIds:expected,status:'held',kind:'series',monitorFuture:false};
 const prior={relation:'Prequel',anidbId:41,title:'Northern Skies'};
 const opts={loadDetail:async()=>detail,releaseQueries:async()=>[detail.title,'Northern Skies: The Return Final Act'],
   readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[prior]}),
   offlineLookup:async({filename})=>{
     const id=1000+Number(filename.match(/_-_(\d+)/)?.[1]);
     return {status:200,release:{ProviderName:'Offline Importer',ID:'offline://42-'+id,OriginalFilename:filename,IsCorrupted:false,
       CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:id,PercentageStart:0,PercentageEnd:100}]}};
   }};
 opts.releaseQueries.aliases=id=>id===42?[detail.title,'Northern Skies: The Return Final Act']:[prior.title];
 const args={...opts,candidate,requestId:x.requestId,readRequest:()=>request,prepare:async()=>x.prepared};
 for(const changes of [{offlineLookup:abstain},{offlineLookup:async()=>({status:503})},
   {offlineLookup:async value=>{const r=await opts.offlineLookup(value);if(value.filename.includes('_46_'))r.release.CrossReferences[0].AnidbAnimeID=41;return r}},
   {readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[{...prior,aliases:[arc]}]})},
   {releaseQueries:async()=>[detail.title]}, {candidate:{...candidate,title:candidate.title.replace('[Team]','[S02E03]')}},
   ...['Other Title','NCOP','45'].map(label=>({prepare:async()=>({...x.prepared,files:x.prepared.files.map((file,i)=>i!==5?file:{...file,name:label==='45'?names[4]:file.name.replace('[Team]'+arc,'[Team]'+label)})})}))]){
    assert.equal((await previewRequestCandidate({...args,...changes})).state,'held');
 }
 for(const change of [
   files=>files.slice(1),
   files=>[...files,{name:'Sub/Extra.ass',size:100}],
   files=>files.map((f,i)=>i===0?{...f,size:65*1024**3}:f),
   files=>files.map((f,i)=>i===0?{...f,name:arc+'/'+f.name.split('/').at(-1)}:f),
   files=>files.map((f,i)=>i===2?{...f,name:f.name.replace('_43_', '_47_')}:f),
 ]){
   const result=await previewRequestCandidate({...args,prepare:async()=>({...x.prepared,files:change(x.prepared.files)})});
   assert.equal(result.state,'held');
 }
 for(const n of sides?[]:[50,51]){
   const extra=Array.from({length:n-6},(_,i)=>({size:100,name:'Northern Skies/[Team]Northern Skies_-_'+(i+1)+'_(BD1080p).mkv'}));
   const files=[...extra,...x.prepared.files.map(f=>({...f,name:f.name.replace(/_-_(\d+)_/,(_,e)=>'_-_'+(+e+n-46)+'_')}))];
   for(const endDate of ['2027-12-28',null,'2018-10-08']){
     let calls=0;
     const result=await previewRequestCandidate({...args,candidate:{...candidate,title:candidate.title.replace('41-46','1-'+n),size:n*100},
       prepare:async()=>({...x.prepared,files,totalBytes:n*100}),loadDetail:async()=>({...detail,endDate,airDate:endDate?detail.airDate:null}),
       offlineLookup:async({filename})=>{calls++;const r=await opts.offlineLookup({filename:filename.replace(/_-_(\d+)_/,(_,e)=>'_-_'+(+e-n+46)+'_')});r.release.OriginalFilename=filename;return r}});
     const blocked=n>50&&endDate!=='2018-10-08';
     assert.equal(result.state,blocked?'held':'preflight',String(n)+' '+endDate+' '+result.reason);
     assert.equal(calls,blocked?0:2);
   }
 }
 const index=id=>id===42?[detail.title,'Northern Skies: The Return Final Act']:[prior.title];
 const queries=aliases=>Object.assign(async()=>[detail.title],{aliases});
 const cold=queries(index);
 const rival=[prior.title,...Array.from({length:35},(_,i)=>'alias '+i)];
 for(const lookup of [
   id=>id===42?index(id):[...rival,arc.toLowerCase()],
   id=>id===42?index(id):[],
   id=>id===42?index(id):null,
   id=>id===42?index(id):['missing main name'],
   id=>{if(id===41)throw Error('unavailable');return index(id)},
 ]) {
   const r=await previewRequestCandidate({...args,releaseQueries:queries(lookup)});
   assert.equal(r.state,'held');
 }

 const preview=await previewRequestCandidate({...args,releaseQueries:cold});
 assert.equal(preview.state,'preflight',preview.reason);
 assert.deepEqual(preview.episodeIds,expected);
 // Anchor independently through the existing dated catalogue. The
 // filename provider is still consulted and can contradict either target.
 const dated={...opts,readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===42?[prior]:[]}),
   loadDetail:async({anidbId})=>anidbId===42?detail:{...detail,title:prior.title,anidbId:41,episodeCount:42,total:42,
      airDate:'2016-01-01',endDate:'2017-12-10',episodes:Array.from({length:42},(_,i)=>({id:2001+i,number:i+1,title:'Earlier '+i,type:'Episode',airDate:'2017-01-01'}))}};
 for(const lookup of [undefined,abstain,async()=>({status:503})]){
   const independent=await previewRequestCandidate({...args,...dated,offlineLookup:lookup});
   assert.equal(independent.state,'preflight',independent.reason);
   assert.deepEqual(independent.episodeIds,expected);
 }
 for(const override of [{offlineLookup:async value=>{const r=await opts.offlineLookup(value);if(value.filename.includes('_46_'))r.release.CrossReferences[0].AnidbAnimeID=41;return r}},
   {offlineLookup:async()=>({status:200,release:{}})},
   ...[{episodeCount:43},{title:'Other'},{endDate:'2027-01-01'}].map(changes=>({loadDetail:async input=>input.anidbId===42?detail:{...await dated.loadDetail(input),...changes}}))]){
   const denied=await previewRequestCandidate({...args,...dated,offlineLookup:abstain,...override});
   assert.equal(denied.state,'held');
 }
 const oldRoster=async({anidbId})=>{
   if(anidbId===42)return detail;
   const year=anidbId===41?2017:2016;
   const total=anidbId===41?22:20;
   return {...detail,anidbId,title:'Northern Skies ('+year+')',total,episodeCount:total,
     airDate:year+'-01-01',endDate:year+'-12-15',episodes:Array.from({length:total},(_,i)=>({
       id:anidbId*100+i,title:'Older '+i,type:'Episode',number:i+1,airDate:year+'-06-01'}))};
 };
 const deep={...dated,offlineLookup:abstain,loadDetail:oldRoster,
    readRelatedTitles:async({anidbId})=>({state:'related_titles',anidbId,items:anidbId===40?[]:[
      {relation:'Prequel',anidbId:anidbId-1,title:(await oldRoster({anidbId:anidbId-1})).title}]}),
    releaseQueries:queries(id=>id===42?index(id):['Northern Skies ('+(1976+id)+')'])};
 const changed=(id,change)=>async input=>{
   const d=await oldRoster(input);
   return input.anidbId!==id?d:{...d,episodes:d.episodes.map((e,i)=>i?e:{...e,...change})};
 };
 const conflict={...deep,releaseQueries:queries(id=>id===40?[...deep.releaseQueries.aliases(id),arc]:deep.releaseQueries.aliases(id))};
 assert.equal((await previewRequestCandidate({...args,...deep})).state,'preflight');
 for(const loadDetail of [changed(40,{id:1045}),changed(41,{airDate:'2015-01-01'}),changed(42,{airDate:'2016-01-01'}),
    changed(40,{airDate:'2016-02-31'}),changed(40,{airDate:'2017-01-01'})]){
   assert.equal((await previewRequestCandidate({...args,...deep,loadDetail})).state,'held');
 }
 assert.equal((await previewRequestCandidate({...args,...conflict})).state,'held');
 if(anchored==='broadcast'||residual){
   for(const slow of ['loadDetail','readRelatedTitles']){
     let slowReads=0;
     const override=async input=>{
       if(input.anidbId!==42){slowReads++;await new Promise(r=>setTimeout(r,85));}
       return deep[slow](input);
     };
     const late=await previewRequestCandidate({...args,...deep,[slow]:override,maxFilenamePreviewMs:45,offlineLookup:undefined});
     assert.equal(late.state,'held');
     assert.equal(late.readerBusy===true,false);
     await new Promise(r=>setTimeout(r,90));
     assert.equal(slowReads,1,slow);
     const denied=await previewRequestCandidate({...args,...deep,[slow]:input=>input.anidbId===42?deep[slow](input):{state:'busy'}});
     assert.equal(denied.readerBusy,true,slow);
   }
   const series=Array.from({length:46},(_,i)=>{
     const n=i+1,aid=n<=20?40:n<=42?41:42,local=n<=20?n:n<=42?n-20:n-42;
     return {ID:5000+n,ShowID:7,EpisodeNumber:local,SeasonNumber:aid-39,IsHidden:false,
       AiredAt:(aid+1976)+'-06-01',AlternateOrderingID:'7',
       Ordering:[{InUse:true,IsPreferred:true,IsDefault:true,OrderingID:'7',SeasonNumber:aid-39,EpisodeNumber:local}],
       CrossReferences:[{AnidbAnimeID:aid,AnidbEpisodeID:1000+n,TmdbShowID:7,TmdbEpisodeID:5000+n,Index:0,Rating:'DateMatches'}]};
   });
   const roster=series.map(row=>({ID:row.CrossReferences[0].AnidbEpisodeID,AnimeID:row.CrossReferences[0].AnidbAnimeID,
     Type:'Episode',EpisodeNumber:row.EpisodeNumber,AirDate:row.AiredAt}));
   const read=async path=>{
     const url=new URL(path,'http://fixture');
     if(path.endsWith('/Series'))return {IDs:{AniDB:42,TMDB:{Show:[7]}}};
     if(url.pathname.endsWith('/Show/7'))return {ID:7,EpisodeCount:46,SeasonCount:3,HiddenEpisodeCount:0,AlternateOrderingID:'7',
       Ordering:[{InUse:true,IsPreferred:true,IsDefault:true,OrderingID:'7'}]};
     const list=path.includes('TMDB/')?series:roster.filter(r=>path.includes('/'+r.AnimeID+'/'));
     return {Total:list.length,List:list};
   };
   opts.readRelatedTitles=Object.assign(async({anidbId})=>({state:'related_titles',anidbId,items:[prior,{relation:'SideStory',anidbId:40,title:prior.title}]}),{broadcast:read});
   opts.offlineLookup=abstain;
   Object.assign(args,opts);
   assert.deepEqual((await previewRequestCandidate(args)).episodeIds,expected);
   for(const patch of [{IsHidden:true},{Ordering:[]},{AiredAt:'2015-01-01'},{CrossReferences:[]},
     {ID:5001},{EpisodeNumber:2},{AlternateOrderingID:'8'},{CrossReferences:series[4].CrossReferences}]){
     const old=series[2];series[2]={...old,...patch};
     assert.equal((await previewRequestCandidate(args)).state,'held',JSON.stringify(patch));
     series[2]=old;
   }
   const {createMetadataLimiter}=await import('../src/web/metadata-limiter.mjs');
   const limiter=createMetadataLimiter();
   let reads=0;
   opts.readRelatedTitles.broadcast=path=>limiter.run(async()=>{
     reads++;
     if(reads===1)await new Promise(resolve=>setTimeout(resolve,60));
     return read(path);
   });
   assert.equal((await previewRequestCandidate({...args,offlineLookup:undefined,maxFilenamePreviewMs:30})).state,'held');
   await new Promise(resolve=>setTimeout(resolve,65));
   assert.equal(reads,1);
   assert.deepEqual((await previewRequestCandidate(args)).episodeIds,expected);
   assert.equal(reads,7);
   opts.readRelatedTitles.broadcast=async()=>({state:'busy'});
   assert.equal((await previewRequestCandidate(args)).readerBusy,true);
   opts.readRelatedTitles.broadcast=read;
   const badDate=roster.at(-1).AirDate;
   roster.at(-1).AirDate='2018-06-02';
   assert.equal((await previewRequestCandidate(args)).state,'held');
   roster.at(-1).AirDate=badDate;
   if(residual){
     // The first sibling aired one day earlier on the broadcast calendar.
     // Every selected target still needs an exact date in both catalogues.
     series[42].AiredAt='2018-05-31';
     request.episodeIds=scope;
     const check=(coveredFolderEpisodeIds,changes={})=>previewRequestCandidate({
       ...args,coveredFolderEpisodeIds,...changes});
     for(const covered of [[],[1044],[1044,1045]]){
       assert.equal((await check(covered)).state,'held','missing first target must enforce date');
     }
     assert.deepEqual((await check([1043,1044])).episodeIds,expected);
     for (const marker of ['(41-46)','[41-46]','41-46','[41 - 46]','(41 – 46)']) {
       const alternate = {...candidate, title:candidate.title.replace(range,marker)};
       assert.deepEqual((await check([1043,1044],{candidate:alternate})).episodeIds,expected,marker);
     }
     for (const marker of ['(41-46]','[41-46)','41-46)','[41-46','41-46 Special','(41-46) [OVA]',
         '[41-46] [01-06]','[42-46]','41-47','41-46.5','[PV01] 41-46']) {
       const alternate = {...candidate, title:candidate.title.replace(range,marker)};
       assert.equal((await check([1043,1044],{candidate:alternate})).state,'held',marker);
     }
     assert.deepEqual((await check([1043])).episodeIds,[1044,...expected]);
     assert.deepEqual((await check([1043,1046])).episodeIds,[1044,1045]);
     assert.equal((await check([])).state,'held');
     if(sides){
       for(const bad of ['Unrelated.ass',names[6],names[6].toUpperCase(),'Subs/'+names[7],names[8].replace('.ass','.exe')]){
         const files=x.prepared.files.map((f,i)=>i===7?{...f,name:bad}:f);
         assert.equal((await check([1043,1044],{prepare:async()=>({...x.prepared,files})})).state,'held',bad);
       }
     }
     const files=x.prepared.files.filter((_,i)=>i!==2);
     assert.equal((await check([1043,1044],{prepare:async()=>({...x.prepared,files})})).state,'held');
     series[42].AiredAt='2018-05-30';
     assert.equal((await check([1043,1044])).state,'held');
     series[42].AiredAt='2018-05-31';
     series[45].AiredAt='2018-05-31';
     assert.equal((await check([1043,1044])).state,'held');
     series[45].AiredAt='2018-06-01';
     args.readPublicCoverage=async()=>({targetCount:4,verifiedTargets:2,availableEpisodeIds:[1043,1044]});
   }
 }else if(anchored){Object.assign(opts,dated,{offlineLookup:undefined});Object.assign(args,opts)}
 const discover=createRequestCandidateDiscovery({...args,pause:async()=>{},today:()=> '2026-12-28',
   searchReleases:async()=>({state:'candidates',items:[candidate]})});
 if(residual){
   let available=[1043,1044],owned=[],uncertain=[],sent,turn;
   const inspect=async()=>{
     const run=createAcquisitionRequestProcessor({...args,discoverCandidates:discover,requireReleasePolicy:true,
       preferShokoPreview:true,preferRegisteredCorrespondence:true,adaptive:true,
       discoveryScope:()=>({owned}),readPublicCoverage:async()=>({targetCount:4,verifiedTargets:available.length,
         availableEpisodeIds:available,uncertainEpisodeIds:uncertain}),
       previewCandidate:input=>previewRequestCandidate({...args,...input}),
       submitCandidate:async input=>{sent=input.episodeIds;return {state:'stopped_observed',attemptId:1};}});
     turn=await run({requestId:x.requestId,pass:1,candidateFingerprint:turn?.nextCandidateFingerprint,
       candidateOffset:turn?.nextCandidateOffset});
   };
   const finish=async ids=>{
     sent=undefined;
     for(let i=0;i<6&&!sent;i++)await inspect();
     assert.deepEqual(sent,ids,JSON.stringify(turn));
   };
   await inspect();
   assert.equal(sent,undefined);
   assert.ok(turn.nextCandidateFingerprint);
   // Resume the same pool after one previously verified episode expires and another arrives.
   available=[1043,1046];
   await finish([1044,1045]);
   available=[1043];
   await finish([1044,1045,1046]);
   available=[1044];
   await finish(undefined);
   available=[1043,1044];
   owned=[1045];
   await finish(undefined);
   owned=[];
   uncertain=[1046];
   await finish(undefined);
   uncertain=[];
   await finish(expected);
   assert.equal(x.state.adds,0);
 }
 let submission;
 let discovery=discover;
 if(anchored==='broadcast'){
   const {createIndirectInstallmentReader}=await import('../src/acquisition/read-related-evidence.mjs');
   const archive=createIndirectInstallmentReader({readArchive:async({anidbId})=>({
     state:'related_titles',anidbId,items:anidbId===41?[
       {relation:'Sequel',anidbId:42,title:detail.title},
       {relation:'Prequel',anidbId:40,title:'Northern Skies\x60'}
     ]:[{relation:'Sequel',anidbId:41,title:prior.title}]})});
   const related=await archive({state:'related_titles',anidbId:42,items:[prior]});
   assert.deepEqual(related.indirectInstallments,[{anidbId:40,title:'Northern Skies\x60'}]);
   args.readRelatedTitles=opts.readRelatedTitles=Object.assign(async()=>related,{broadcast:opts.readRelatedTitles.broadcast});
   const broadcastRange={term:'Northern Skies 46',count:4,priorIds:[40,41]};
   discovery=async input=>({...await discover(input),broadcastRange});
   for(const [title,proof] of [[candidate.title,null],[candidate.title,{...broadcastRange,priorIds:[41]}],
       [candidate.title,{...broadcastRange,term:'Northern Skies 47'}],
       ...['Northern Skies Season 1','Northern Skies (2016)','Northern Skies - OVA'].map(
         name=>[candidate.title.replace('Northern Skies',name),broadcastRange])]){
     let reads=0,observed;
     const run=createAcquisitionRequestProcessor({...args,requireReleasePolicy:true,adaptive:true,
       discoverCandidates:async input=>({...await discover(input),broadcastRange:proof,items:[{...candidate,title}]}),
       previewCandidate:async input=>{reads++;observed=await previewRequestCandidate({...args,...input});return observed;},
       submitCandidate:async()=>assert.fail('unexpected submission')});
     await run({requestId:x.requestId});
     if(title===candidate.title)assert.equal(reads,0,title);
     if(reads)assert.equal(observed?.state,'held',title);
   }
 }
 const worker=createAcquisitionRequestProcessor({...args,discoverCandidates:discovery,requireReleasePolicy:true,
    preferShokoPreview:true,preferRegisteredCorrespondence:true,adaptive:true,
    previewCandidate:input=>previewRequestCandidate({...args,...input}),
    submitCandidate:async input=>{submission=input;return {state:'stopped_observed',attemptId:1};}});
 let turn;
 for(let pass=1;pass<=10&&!submission;pass++)turn=await worker({requestId:x.requestId,pass,candidateFingerprint:turn?.nextCandidateFingerprint,candidateOffset:turn?.nextCandidateOffset});

 assert.ok(submission,JSON.stringify(turn));
 assert.deepEqual(submission.episodeIds,expected);
 const submit=changes=>submitMissingCandidate({...opts,...changes,candidate,request,detail,
 expectedHash:x.hash,searchQuery:submission.searchQuery??preview.searchQuery,episodeIds:submission.episodeIds,plannedFiles:submission.plannedFiles??preview.files,
 requireSeasonPartition:true,requireCompleteSeason:residual,readPublicCoverage:args.readPublicCoverage,ledger:x.ledger,publicLibraryIds:[102],
 readEvidence:x.evidence,authorizeRequest:x.authorizeRequest,now:()=>x.state.clock,
 prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[7],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
 Response.json([{...candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/7/download?apikey=syntheticKey&link=abc123&file=abc'}]):
 new Response(x.bytes,{headers:{'content-type':'application/x-bittorrent'}})},
 qbittorrent:{saveRoot:x.saveRoot,hostPath:'/staging',baseUrl:'http://qbit.invalid/',sessionId:'syntheticSID',fetchImpl:x.fetchImpl,verifyStagingRoot:x.verifyStagingRoot}});
 if(anchored){
   const held=await submit(conflict);
   assert.equal(held.state,'held');
   assert.equal(x.state.adds,0);
 }
 const result=await submit({});
 assert.equal(result.state,'stopped_observed',JSON.stringify(result));
 x.useAttempt(result.attemptId);x.reopen();

 if(anchored){
   const late=await x.start(conflict);
   assert.equal(late.state,'held');
   assert.equal(x.state.starts,0);
 }
 const wrong=await x.start({loadDetail:opts.loadDetail,releaseQueries:queries(id=>id===42?index(id):[...rival,arc]),readRelatedTitles:opts.readRelatedTitles,offlineLookup:opts.offlineLookup});
 assert.equal(wrong.state,'held');
 assert.equal(x.state.starts,0);
 const started=await x.start({loadDetail:opts.loadDetail,releaseQueries:opts.releaseQueries,readRelatedTitles:opts.readRelatedTitles,offlineLookup:opts.offlineLookup});
 assert.equal(x.state.starts,1,JSON.stringify(started));
 assert.deepEqual(x.files.filter(f=>f.priority).map(f=>f.name),wanted);
});

test('absolute numbering requires both pages, preferred ordering and independently complete dated rosters',async()=>{
 const {broadcastScope}=await import('../src/acquisition/absolute-numbering-scope.mjs');
 const date='2017-10-20';
 const order={IsDefault:true,IsPreferred:true,InUse:true,OrderingID:'8'};
 const rows=Array.from({length:502},(_,i)=>{
   const season=i<500?1:2, number=i<500?i+1:i-499;
   return {ID:i+1,IsHidden:false,ShowID:8,SeasonNumber:season,EpisodeNumber:number,AlternateOrderingID:'8',
     Ordering:[{...order,SeasonNumber:season,EpisodeNumber:number}],AiredAt:date,
     CrossReferences:[{TmdbShowID:8,TmdbEpisodeID:i+1,AnidbAnimeID:season,AnidbEpisodeID:i+101,Index:0,Rating:'DateMatches'}]};
 });
 const calls=[];
 const read=async path=>{
   calls.push(path);
   if(path.endsWith('/Series'))return {IDs:{AniDB:2,TMDB:{Show:[8]}}};
   if(path.includes('Show/8?'))return {ID:8,EpisodeCount:502,SeasonCount:2,HiddenEpisodeCount:0,AlternateOrderingID:'8',Ordering:[order]};
   if(path.startsWith('TMDB/'))return {Total:502,List:path.endsWith('page=1')?rows.slice(0,500):rows.slice(500)};
   const season=path.includes('/1/')?1:2;
   const List=rows.filter(r=>r.SeasonNumber===season).map(r=>({ID:r.ID+100,AnimeID:season,AirDate:date,Type:'Episode',EpisodeNumber:r.EpisodeNumber}));
   return {Total:List.length,List};
 };
 const args={read,detail:{anidbId:2},current:[601,602].map(id=>({id,airDate:date})),offset:500,prior:1,requested:[602],uniqueArc:()=>true};
 assert.equal(await broadcastScope(args),true);
 assert.equal(calls.filter(x=>x.endsWith('page=2')).length,1);
 for(const [references,expected] of [[[],true],[undefined,false],[{},false],[[{}],false],[[{AnidbEpisodeID:602}],false]]){
   assert.equal(await broadcastScope({...args,read:async path=>{
     const data=structuredClone(await read(path));
     if(path.includes('Show/8?'))data.EpisodeCount++;
     if(path.startsWith('TMDB/')){
       data.Total++;
       if(path.endsWith('page=2'))data.List.push({ID:503,ShowID:8,SeasonNumber:0,IsHidden:false,CrossReferences:references});
     }
     return data;
   }}),expected);
 }
 for(const mutate of [x=>x.List.pop(),x=>x.Total++,x=>x.List[1].IsHidden=true,
    x=>x.List[0].CrossReferences[0].Rating='FirstAvailable',x=>x.List[0].Ordering[0].IsPreferred=false,
    x=>x.List[0].Ordering.push({...order,OrderingID:'9'}),x=>x.List[1].CrossReferences.push(x.List[0].CrossReferences[0])]){
   assert.equal(await broadcastScope({...args,read:async path=>{
     const data=structuredClone(await read(path));
     if(path.endsWith('page=2'))mutate(data);
     return data;
   }}),false);
 }
});

test('only an exhausted dated gap sweep can borrow an authenticated final coordinate',async()=>{
 const {createRequestCandidateDiscovery}=await import('../src/acquisition/request-candidate-discovery.mjs');
 const date='2017-10-20', title='Northern Skies. (2017)', ids=[601,602];
 const episodes=ids.map((id,i)=>({id,title:'Chapter '+(i+1),number:i+1,type:'Episode',airDate:date}));
 const detail={state:'details',complete:true,page:1,nextPage:null,total:2,episodeCount:2,
   anidbId:2,airDate:date,endDate:date,restricted:false,format:'TV Series',kind:'series',title,episodes};
 const request={id:1,anidbId:2,episodeIds:ids,status:'held',kind:'series',monitorFuture:false,title};
 const aliases=[title,'Northern Skies: Winter','Northern Skies Season 4 (2017)'];
 const order={IsDefault:true,IsPreferred:true,InUse:true,OrderingID:'8'};
 const rows=Array.from({length:502},(_,i)=>{
   const season=i<500?1:2, number=i<500?i+1:i-499;
   return {ID:i+1,IsHidden:false,ShowID:8,SeasonNumber:season,EpisodeNumber:number,AlternateOrderingID:'8',
     Ordering:[{...order,SeasonNumber:season,EpisodeNumber:number}],AiredAt:date,
     CrossReferences:[{TmdbShowID:8,TmdbEpisodeID:i+1,AnidbAnimeID:season,AnidbEpisodeID:i+101,Index:0,Rating:'DateMatches'}]};
 });
 const calls=[];
 const read=async path=>{
   calls.push(path);
   if(path.endsWith('/Series'))return {IDs:{AniDB:2,TMDB:{Show:[8]}}};
   if(path.includes('Show/8?'))return {ID:8,EpisodeCount:502,SeasonCount:2,HiddenEpisodeCount:0,AlternateOrderingID:'8',Ordering:[order]};
   if(path.startsWith('TMDB/'))return {Total:502,List:path.endsWith('page=1')?rows.slice(0,500):rows.slice(500)};
   const season=path.includes('/1/')?1:2;
   const List=rows.filter(r=>r.SeasonNumber===season).map(r=>({ID:r.ID+100,AnimeID:season,AirDate:date,Type:'Episode',EpisodeNumber:r.EpisodeNumber}));
   return {Total:List.length,List};
 };
 const queries=[];
 let at=Date.UTC(2026,1,1),reads=0,broken=false;
 const discover=createRequestCandidateDiscovery({now:()=>at,pause:async()=>{},readRequest:id=>({...request,id}),
   loadDetail:async()=>detail,releaseQueries:async()=>aliases,
   readRelatedTitles:Object.assign(async()=>({state:'related_titles',anidbId:2,
     items:[{relation:'Prequel',anidbId:1,title:'Northern Skies. (2016)'}]}),
     {broadcast:async path=>{reads++;return broken?{state:'busy'}:read(path)}}),
   searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:[]}}});
 const run=async afterGapSearch=>{queries.length=0;const result=await discover({requestId:1,sweepTargets:ids,
   searchTargetEpisodeId:601,afterGapSearch});assert.equal(result.reason,undefined);return [...queries]};
 const normal=await run(false);
 assert.ok(normal.includes(title+' batch'),JSON.stringify(normal));
 assert.equal(reads,0);
 at+=3600_000;
 const absolute='Northern Skies 502';
 const [replacement]=await Promise.all([run(true),discover({requestId:1,sweepTargets:ids,
   searchTargetEpisodeId:601,afterGapSearch:true})]);
 assert.deepEqual(replacement,normal.map(q=>q===title+' batch'?absolute:q));
 assert.equal(reads,6);
 assert.equal(discover.absoluteQuery(request,detail,aliases),absolute);
 assert.equal(discover.absoluteQuery({...request,id:2},detail,aliases),undefined);
 at--;
 assert.equal(discover.absoluteQuery(request,detail,aliases),undefined);
 at++;
 assert.equal(discover.absoluteQuery(request,{...detail,episodes:episodes.slice(1)},aliases),undefined);
 at+=30*60_000;
 queries.length=0;
 await discover({requestId:2,sweepTargets:[602],searchTargetEpisodeId:602,afterGapSearch:true});
 assert.ok(queries.includes(absolute));
 assert.equal(discover.absoluteQuery({...request,id:2},detail,aliases),absolute);
 assert.equal(reads,6);
 at-=30*60_000;
 at+=3600_000;
 await run(true);
 assert.equal(reads,6);
 at+=5*3600_000;
 assert.equal(discover.absoluteQuery(request,detail,aliases),undefined);
 broken=true;
 assert.deepEqual(await run(true),normal);
 assert.equal(reads,7);
 broken=false;
 at+=60_000;
 assert.deepEqual(await run(true),normal);
 assert.equal(reads,7);
 at+=30*60_000;
 assert.deepEqual(await run(true),replacement);
 assert.equal(reads,13);
 discover.invalidateTitle(1);
 at+=3600_000;
 assert.deepEqual(await run(true),replacement);
 discover.invalidateTitle(2);
 assert.equal(discover.absoluteQuery(request,detail,aliases),undefined);
});
