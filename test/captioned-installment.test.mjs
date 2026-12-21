import assert from 'node:assert/strict';
import test from 'node:test';
import {previewRequestCandidate} from '../src/acquisition/request-candidate-preflight.mjs';

const files=['Initial D - ESx02 - Sentimental White.mkv','Initial D - ESx01 - Beyond The Impact Blue.mkv',
  'Initial D - Third Stage.mkv'];
const nested=['Extra Stage/cover.jpg','Third Stage/cover.jpg','Extra Stage/'+files[0],'Extra Stage/'+files[1],'Third Stage/'+files[2]];
test('separate catalogue directories with passive artwork keep the exact descriptor paths',async()=>{
 const lookups=[];
 const plan=await previewRequestCandidate({...input(nested),offlineLookup:async({filename})=>{
   lookups.push(filename);return {status:204};
 }});
 assert.equal(plan.state,'preflight',JSON.stringify(plan));
 assert.deepEqual(lookups.sort(),files.slice(0,2).sort());
 assert.deepEqual(plan.files.map(f=>[f.name,f.episodeIds[0]]).sort(),[[nested[3],6988],[nested[2],6989]]);
 assert.deepEqual(plan.filesToExclude,[nested[0],nested[1],nested[4]].map(name=>({name,size:1000})));
 const {evaluateStoppedManifest}=await import('../src/acquisition/evaluate-stopped-manifest.mjs');
 const hash='a'.repeat(40),savePath='/NegevPure/'+hash;
 const check=(priority,allowSelectedPassive=false)=>evaluateStoppedManifest({
   expected:{hash,category:'negev',savePath},saveRoot:'/NegevPure',
   torrent:{hash,save_path:savePath,category:'negev',state:'stoppedDL',progress:0,downloaded:0,auto_tmm:false,force_start:false},
   plannedFileNames:plan.files.map(f=>f.name),excludedFileNames:[nested[4]],allowSelectedPassive,
   files:nested.map((name,index)=>({name,index,size:1000,progress:0,priority:priority[index]}))});
 assert.deepEqual(check([1,1,1,1,1],true).passive.map(x=>x.index),[0,1,4]);
 assert.equal(check([0,0,1,1,1]).state,'held');
 assert.deepEqual(check([0,0,1,1,0]).videos.map(x=>x.index),[2,3]);
 const one=input(nested);
 const request=one.readRequest();
 one.readRequest=()=>({...request,episodeIds:[6989]});
 const single=await previewRequestCandidate(one);
 assert.equal(single.state,"preflight",JSON.stringify(single));
 assert.deepEqual(single.files.map(f=>f.name),[nested[2]]);
 assert.deepEqual(single.filesToExclude.map(f=>f.name),[nested[0],nested[1],nested[3],nested[4]]);
 const mismatch=await previewRequestCandidate({...input(nested),offlineLookup:async({filename})=>
   filename===files[1]?{status:503}:{status:204}});
 assert.equal(mismatch.reason,'provider_unavailable');
 for(const names of [nested.map(s=>s.replace('Extra Stage/','Second Edition/')),nested.map(s=>s.replace('Third Stage/','Extra Stage/')),
   [...nested,'Third Stage/other.mp4'],[...nested,'Extra Stage/File.ass'],nested.map(s=>'../'+s),[...nested,nested[2]]]){
   assert.equal((await previewRequestCandidate(input(names))).state,'held');
 }
});
function input(names=files) {
 const title='Initial D: Extra Stage';
 return {requestId:4,candidate:{title:'[Group] Initial D (Extra Stage and Third Stage) BD 720p x265 Dual Audio',
   guid:'example',indexerId:5,size:3000,sourceQuery:'Initial D Extra Stage'},
   readRequest:()=>({id:4,status:'held',title,kind:'series',anidbId:631,monitorFuture:false,episodeIds:[6988,6989]}),
   loadDetail:async()=>({state:'details',anidbId:631,kind:'series',title,format:'OVA',complete:true,total:2,
     page:1,nextPage:null,restricted:false,episodes:['Beyond Impact Blue...','Sentimental White'].map((title,i)=>
     ({id:6988+i,type:'Episode',number:i+1,title,airDate:'2001-03-22'}))}),
   releaseQueries:async()=>[title,'Initial D Extra Stage'],
   readRelatedTitles:async()=>({state:'related_titles',anidbId:631,items:[
     {anidbId:625,title:'Initial D: Third Stage',relation:'Parent Story'},
     {anidbId:6129,title:'Initial D Extra Stage 2',relation:'Sequel'}]}),
   prepare:async()=>({state:'prepared_stopped',expected:{hash:'a'.repeat(40)},version:'v1',totalBytes:3000,
     files:names.map(name=>({name,size:1000}))}),offlineLookup:async()=>({status:204})};
}
test('two exact captioned OVA episodes beside a different installment select only those episodes',async()=>{
 const result=await previewRequestCandidate(input());
 assert.equal(result.state,'preflight',JSON.stringify(result));
 assert.deepEqual(result.files.map(f=>[f.name,f.episodeIds[0]]).sort(),[[files[1],6988],[files[0],6989]]);
 assert.deepEqual(result.filesToExclude,[{name:files[2],size:1000}]);
});
test('conflicting captions, editions, extra files, missing evidence and incorrect predictions fail closed',async()=>{
 for(const names of [[files[0],files[0],files[2]],files.map(s=>s.replace('02','03')),
    files.map(s=>s.replace('White','Red')),files.map(s=>s.replace('ESx','ETx')),
    [...files,'Other - 01.mkv'],files.map(s=>'Second Edition/'+s)]) {
   assert.equal((await previewRequestCandidate(input(names))).state,'held');
 }
 for(const status of [200,503]){
   const x=await previewRequestCandidate({...input(),offlineLookup:async({filename})=>({status,
     release:{ProviderName:'Offline Importer',OriginalFilename:filename,IsCorrupted:false,ID:'offline://625-10174',
       CrossReferences:[{AnidbAnimeID:625,AnidbEpisodeID:10174,PercentageStart:0,PercentageEnd:100}]}})});
   assert.equal(x.state,'held');
 }
});


import {encode} from './helpers/stopped-pack.mjs';
import {createHash} from 'node:crypto';
import {submitMissingCandidate} from '../src/acquisition/submit-missing-candidate.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
for(const roster of [files,nested])test(roster.length+' entries Auto selects the exact two files and submission re-derives the partition from the descriptor',async()=>{
 const opts=input(roster);
 opts.candidate.size=roster.length*1000;
 Object.assign(opts.candidate,{seeders:6,evidence:'unverified'});
 const info={files:roster.map(f=>({length:1000,path:f.split('/')})),name:'Initial D (Extra Stage and Third Stage)','piece length':16384,pieces:Buffer.alloc(20,97)};
 const expectedHash=createHash('sha1').update(encode(info)).digest('hex');
 let saved;
 const processor=createAcquisitionRequestProcessor({...opts,requireReleasePolicy:true,
  discoverCandidates:async()=>({state:'candidates',requestId:4,anidbId:631,releaseState:'completed',items:[opts.candidate]}),
  previewCandidate:async()=>previewRequestCandidate(opts),submitCandidate:async x=>{saved=x;return {state:'stopped_observed',attemptId:4}}});
 let out;
 for(let pass=1;pass<=5&&!saved;pass++)out=await processor({requestId:4,pass,candidateOffset:out?.nextCandidateOffset??0,candidateFingerprint:out?.nextCandidateFingerprint??null});
 assert.ok(saved,JSON.stringify(out));
 const run=changes=>submitMissingCandidate({...opts,...saved,expectedHash,ledger:{reserve:()=>assert.fail()},publicLibraryIds:[102],now:()=>1,
   readEvidence:async()=>({state:'held',reason:'fixture_absence_gate'}),
   prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[5],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
      Response.json([{...opts.candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/5/download?apikey=syntheticKey&link=abc123&file=abc'}]):
      new Response(encode({info}),{headers:{'content-type':'application/x-bittorrent'}})},
   qbittorrent:{},...changes});
 assert.equal((await run({})).reason,'fixture_absence_gate');
 assert.equal((await run({offlineLookup:async()=>({status:503})})).reason,'provider_unavailable');
 assert.equal((await run({expectedHash:'e'.repeat(40)})).reason,'preflight_torrent_changed');
});

import {startStoppedCandidate} from '../src/acquisition/start-stopped-candidate.mjs';
for(const roster of [files,nested])test(roster.length+' entries Start revalidates the saved compound release against the current episode roster',async()=>{
 const opts=input(roster), plan=await previewRequestCandidate(opts), hash='a'.repeat(40);
 const detail=await opts.loadDetail();
 let probes=0;
 const run=()=>startStoppedCandidate({...opts,loadDetail:async()=>detail,
   saveRoot:'/NegevPure',attemptId:1,expected:{hash,category:'negev',savePath:'/NegevPure/'+hash},
   baseUrl:'http://localhost:8080',sessionId:'a'.repeat(32),verifyStagingRoot:async()=>({state:'verified_staging_root'}),
   readEvidence:async()=>({state:'held',reason:'fixture_end'}),publicLibraryIds:[102],
   fetchImpl:async(url)=>{assert.match(new URL(url).pathname,/info$/);probes++;return new Response(null,{status:503})},
   ledger:{beginStart(){throw Error('unexpected start')},getAttempt:()=>({status:'torrent_observed',torrentHash:hash,
     requestId:4,anidbId:631,episodeIds:[6988,6989]}),
     getFilePlan:()=>plan.files,getTorrentSelection:()=>({torrentHash:hash,files:roster.map(name=>({name,size:1000})),excludedFileNames:[roster.at(-1)]}),
     captionedRelease:()=>opts.candidate.title}});
 const result=await run();
 assert.equal(result.reason,'provider_unavailable');assert.equal(probes,1);
 detail.episodes.reverse().forEach((e,i)=>e.number=i+1);
 assert.equal((await run()).reason,'related_installment_mismatch');
});
