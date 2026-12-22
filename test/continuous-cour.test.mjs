const clipVariants=['Opening.Theme.TV.Size','Ending.Credits.Alternate','OP.Creditless','Textless.Opening.TV.Version','Opening.Theme.Song.TV.Size','Ending.No.Credits','NCED.2.TV.Size','Promotional.Video.2','OP2.Clean','PV.01'];
import assert from 'node:assert/strict';
import test from 'node:test';
import {previewRequestCandidate} from '../src/acquisition/request-candidate-preflight.mjs';
import {inspectionCoordinates} from '../src/acquisition/candidate-check-cache.mjs';

const base='Example Family', title=base+' (2026 2 Cour)';

test('a dated cour, exact unique caption, release group and episode can corroborate an empty prediction', async()=>{
 const label='[Team] Example Family S02E13 1080p DSNP WEB-DL AAC2.0 H.264 (Another Family, Multi-Subs)';
 const name='Example.Family.S02E13.First.Meeting.1080p.DSNP.WEB-DL.JPN.AAC2.0.H.264.MSubs-Team.mkv';
 const run=async(filename=name,status=204,duplicate=false,heading=false)=>{
   const opts=input(label,filename), load=opts.loadDetail;
   opts.loadDetail=async args=>{const d=await load(args);d.episodes[0].title='First Meeting';
     if(duplicate)d.episodes[1].title='First Meeting';return d;};
   opts.releaseQueries=async({anidbId})=>anidbId===42?[title,'Another Family (2026 2 Cour)',
     ...(heading?['Example: Family (2026 2 Cour)']:[])]:[relation.title,...relation.aliases];
   opts.offlineLookup=async()=>status===200?{status,release:{ProviderName:'Offline Importer',ID:'offline://41-4101',
     OriginalFilename:filename,IsCorrupted:false,CrossReferences:[{AnidbAnimeID:41,AnidbEpisodeID:4101,PercentageStart:0,PercentageEnd:100}]}}:{status};
   const result=await previewRequestCandidate(opts);
   if(result.state==='preflight'){
     const submit=await submission(opts);
     assert.equal((await submit.run({plannedFiles:[{name:filename,size:1000,episodeIds:[4202]}]})).reason,'file_plan_mismatch');
     assert.equal(submit.reads(),1);
   }
   return result;
 };
 const ok=await run();
 assert.equal(ok.state,'preflight',JSON.stringify(ok));
 assert.equal(ok.shokoPreview,'uncertain');
 assert.deepEqual(ok.episodeIds,[4201]);
 assert.equal(ok.seasonPartition,true);
 assert.equal((await run(name,200)).reason,'shoko_preview_wrong_identity');
 assert.equal((await run(name,503)).reason,'provider_unavailable');
 assert.equal((await run(name,204,true)).state,'held');
 const repeated=name.replace('First','Example.First');
 assert.equal((await run(repeated)).state,'held');
 assert.equal((await run(repeated,204,false,true)).state,'preflight');
 for(const bad of ['Other.Show','Trailer','First.Meeting.OVA','E15','Episode.1'])
   assert.equal((await run(name.replace('First.Meeting',bad))).state,'held');
 for(const bad of ['Other','Team.S03E01','Team.Movie'])assert.equal((await run(name.replace('Team',bad))).state,'held');
});
function season(anidbId,title,n=12) {
 return {state:'details',anidbId,kind:'series',format:'TV Series',title,restricted:false,complete:true,page:1,nextPage:null,total:n,
 episodes:Array.from({length:n},(_,i)=>({id:anidbId*100+i+1,type:'Episode',number:i+1,title:'Episode '+(i+1),
 airDate:'2026-'+(anidbId===42?'10':'04')+'-'+String(i+1).padStart(2,'0')}))};
}
const relation={anidbId:41,title:base+' (2026)',aliases:[base+' Season 2'],relation:'Prequel'};
export function input(label='[Team] Example Family S02E13 [1080p]',name=label+'.mkv'){
 return {requestId:4,candidate:{title:label,guid:'example',indexerId:5,size:1000,sourceQuery:base},
 readRequest:()=>({id:4,status:'held',kind:'series',anidbId:42,monitorFuture:true,episodeIds:[4201,4202]}),
 loadDetail:async({anidbId:id})=>season(id,id===42?title:relation.title),
 releaseQueries:async({anidbId:id})=>id===42?[title]:[relation.title,...relation.aliases],
 readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[relation]}),
 prepare:async()=>({state:'prepared_stopped',expected:{hash:'a'.repeat(40)},version:'v1',totalBytes:1000,files:[{name,size:1000}]}),
 offlineLookup:async({filename})=>({status:200,release:{ProviderName:'Offline Importer',IsCorrupted:false,
 OriginalFilename:filename,ID:'offline://42-4201',CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:4201,PercentageStart:0,PercentageEnd:100}]}})};
}
test('continuous second cour single passes only with exact independent filename evidence',async()=>{
 const opts=input();let reads=0;
 const x=await previewRequestCandidate({...opts,offlineLookup:async o=>{reads++;return opts.offlineLookup(o)}});
 assert.equal(x.state,'preflight',x.reason);assert.deepEqual(x.episodeIds,[4201]);assert.equal(reads,1);assert.ok(x.seasonPartition);
});
test('continuous number provider failure must retry',async()=>{
 assert.equal((await previewRequestCandidate({...input(),offlineLookup:async()=>({status:503})})).reason,'provider_unavailable');
});
test('a season-like word ending in e does not supply a coordinate',()=>{
 assert.deepEqual(inspectionCoordinates('Example Season 10 - 09'),[0,10,0,9]);
 assert.deepEqual(inspectionCoordinates('Example - 10 [1080p]'),[0,0,0,10]);
 assert.equal(inspectionCoordinates('Example S10')[3],0);
 assert.equal(inspectionCoordinates('Example - 10')[1],0);
});
test('a season word before an episode separator cannot borrow the episode number',()=>{
 for(const episode of [9,10,11,12]){
  assert.deepEqual(inspectionCoordinates('Family 2nd Season - '+episode),[0,2,0,episode]);
  assert.deepEqual(inspectionCoordinates('Family Season - '+episode),[0,0,0,episode]);
 }
 assert.deepEqual(inspectionCoordinates('Family Season 10 - 10'),[0,10,0,10]);
 assert.deepEqual(inspectionCoordinates('Family Season-2 - 10'),[0,2,0,10]);
 assert.deepEqual(inspectionCoordinates('Family 3rd Season - 01'),[0,3,0,1]);
});
test('diagnose rejected cour labels without fetching or accepting them',async()=>{
 for(const [label,reason] of [['Example Family 2nd Season - 10',3],
  ['Example Family S02E13 [S03E13]',4],['Example Family S02E13 - Other',5],
  ['Unrelated S02E13',6],['[S03E13] Example Family S02E13',2]]){
  let gate,reads=0;
  const result=await previewRequestCandidate({...input(label),prepare:async()=>{reads++;throw Error()},
   onTitleGate:(...values)=>{gate=values}});
  assert.equal(result.reason,'release_title_mismatch',label);
  assert.equal(reads,0);assert.equal(gate[2],reason,label);
 }
});
for(const label of ['Example Family S02E01','Example Family S03E13','Example Family S02E14','Example Family S02E15','Example Family S02E13-14','Example Family 2025 S02E13','Example Family OVA S02E13','Example Family S02E13 S02E14','Example Family S02E13 Special','Different Family S02E13'])
 test('hold ambiguous or conflicting '+label,async()=>assert.equal((await previewRequestCandidate(input(label))).state,'held'));
async function submission(opts){
 const {encode}=await import('./helpers/stopped-pack.mjs');
 const {submitMissingCandidate}=await import('../src/acquisition/submit-missing-candidate.mjs');
 const {createHash}=await import('node:crypto');
 const name=(await opts.prepare()).files[0].name;
 const info={length:1000,name,'piece length':16384,pieces:Buffer.alloc(20,97)};
 const expectedHash=createHash('sha1').update(encode(info)).digest('hex');
 let reads=0;
 const run=async changes=>submitMissingCandidate({...opts,request:opts.readRequest(),detail:await opts.loadDetail({anidbId:42}),
  searchQuery:base,episodeIds:[4201],plannedFiles:[{name,size:1000,episodeIds:[4201]}],
  expectedHash,requireSeasonPartition:true,ledger:{},publicLibraryIds:[102],now:()=>1,
  prowlarr:{baseUrl:'http://prowlarr.internal:9696/',apiKey:'syntheticKey',indexerIds:[5],fetchImpl:async url=>new URL(url).pathname.endsWith('/search')?
   Response.json([{...opts.candidate,protocol:'torrent',downloadUrl:'http://prowlarr.internal:9696/5/download?apikey=syntheticKey&link=abc123&file=abc'}]):
   new Response(encode({info}),{headers:{'content-type':'application/x-bittorrent'}})},
  qbittorrent:{},offlineLookup:async x=>{reads++;return opts.offlineLookup(x)},...changes});
 return {run,name,reads:()=>reads};
}
test('submission rebuilds the continuous plan against current evidence before reservation',async()=>{
 const {run,reads,name}=await submission(input());
 assert.equal((await run({expectedHash:'b'.repeat(40)})).reason,'preflight_torrent_changed');
 assert.equal((await run({offlineLookup:async()=>({status:503})})).reason,'provider_unavailable');
 assert.equal((await run({readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]})})).reason,'related_installment_mismatch');
 assert.equal((await run({plannedFiles:[{name,size:1000,episodeIds:[4202]}]})).reason,'file_plan_mismatch');
 assert.equal(reads(),1);
});
test('ambiguous ancestry, unsafe files and provider conflicts never get an offset exemption',async()=>{
 const x=input(),p=await x.prepare();
 for(const change of [
  {readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[relation,relation]})},
  {loadDetail:async o=>({...await x.loadDetail(o),format:'OVA'})},
  {loadDetail:async o=>({...await x.loadDetail(o),format:'ONA'})},
  {prepare:async()=>({...p,files:[...p.files,...p.files]})},
  {releaseQueries:async()=>[title,base+' (2025 2 Cour)']},
  {offlineLookup:async()=>({status:204})},
  {offlineLookup:async o=>{const r=await x.offlineLookup(o);r.release.CrossReferences[0].AnidbAnimeID=41;return r}},
  {inspectCorrespondence:async()=>({state:'contradicted'})},
 ])assert.equal((await previewRequestCandidate({...x,...change})).state,'held');
});
test('third cour follows two unique edges, ignoring interspersed specials',async()=>{
 const x=input('Example Family S02E25');
 const name=id=>id===42?base+' (2026 3 Cour)':id===41?title:relation.title;
 const result=await previewRequestCandidate({...x,
   loadDetail:async({anidbId:id})=>{const d=season(id,name(id));if(id===40)d.episodes.forEach(e=>e.airDate=e.airDate.replace('-04','-01'));
     d.episodes.unshift({type:'Special',number:1,id:999,title:'Other'});d.total++;return d},
   readRelatedTitles:async({anidbId:id})=>({state:'related_titles',anidbId:id,items:[{anidbId:id-1,title:name(id-1),relation:'Prequel'}]}),
   releaseQueries:async({anidbId:id})=>[name(id),...(id===40?relation.aliases:[])]});
 assert.equal(result.state,'preflight',result.reason);
});
const plain=base+' S02E13';
const conflicts=['[S02E14]','[S03E13]','[E14]','(13-14)','[S02E13-E14]','[Another Series S03E20]',
 '[S02E13]','[Season 3]','(14)','[13~14]','[OVA 1]','[Another Series]','[1080p E14]','[S02E14v2]','[13–14]'];
for(const tag of conflicts)for(const where of ['listing','file','both']){
 test('continuous rejects '+where+' '+tag,async()=>{
 const bad=plain+' '+tag;
 const x=input(where==='file'?plain:bad,(where==='listing'?plain:bad)+'.mkv');
 const result=await previewRequestCandidate(x);
 assert.equal(result.state,'held',result.reason);
 });
}
for(const tag of ['S03E20','E14','13-14','OVA','S03','Another Series S03E20'])
 test('leading contradiction '+tag,async()=>{
 const x=input('['+tag+'] '+plain);
 assert.equal((await previewRequestCandidate(x)).state,'held');
 });
for(const label of ['[Team-Subs] '+plain+'v2 [1080p] [HEVC x265 10-bit] [Dual Audio AAC 2.0] [E14AB123]',
 '[Group] '+plain+' (WEB-DL 1920x1080 H.264 E-AC-3 5.1) [v2] [12345678]',
 '[SubsPlease] '+plain+' [1080p][ABCDEF12]'])
 test('technical release metadata '+label,async()=>{
 const x=input(label);
 const result=await previewRequestCandidate(x);
 assert.equal(result.state,'preflight',result.reason);
 });
for(const tag of conflicts.slice(0,6))for(const where of ['listing','file','both'])test('submission independently rejects '+where+' '+tag,async()=>{
 const bad=plain+' '+tag;
 const x=input(where==='file'?plain:bad,(where==='listing'?plain:bad)+'.mkv');
 const {run,reads}=await submission(x);
 const r=await run({});assert.equal(r.state,'held');assert.equal(reads(),0);
});
test('diagnostics require token boundaries and ignore hexadecimal checksum digits',()=>{
 for(const label of ['Example HEVC [AE10BCDE]','Example H.265 [ABCDE123]','Series E10ABC','Series [E1234567]'])
  assert.deepEqual(inspectionCoordinates(label),[0,0,0,0]);
 assert.deepEqual(inspectionCoordinates('Series - 10 [S10ABCDF]'),[0,0,0,10]);
 assert.deepEqual(inspectionCoordinates('Series S02E13v2 [ABCDEF12]'),[0,2,0,13]);
 assert.deepEqual(inspectionCoordinates('Series S10E10'),[0,10,0,10]);
});
test('cour trace records actual stopping point without changing the decision',async()=>{
 for(const mode of ['outage','file','accepted','observer']){
  const stages=[];
  const opts=input();
  const result=await previewRequestCandidate({...opts,
   onCourProgress:(n,id)=>{if(mode==='observer')throw Error();stages.push([n,id]);},
   ...(mode==='file'?{prepare:async()=>({ ...await opts.prepare(),files:[{name:plain+' [E14].mkv',size:1000}]})}:{}),
   ...(mode==='outage'?{offlineLookup:async()=>({status:503})}:{})});
  if(mode==='observer'){assert.equal(result.state,'preflight');continue;}
  assert.deepEqual(stages.map(a=>a[0]),mode==='file'?[1,2,3]:mode==='outage'?[1,2,3,4,5]:[1,2,3,4,5,7]);
  if(mode!=='file')assert.equal(stages.at(-1)[1],4201);
  assert.equal(result.state,mode==='accepted'?'preflight':'held');
 }
});

for (const suffix of [
  '1080p DSNP WEB-DL AAC2.0 H.264 (Another Family, Multi-Subs)',
  '1080p DSNP WEB-DL AAC 2.0 H.264 | Another Family 2nd Season Part 2',
  'First Meeting 1080p DSNP WEB-DL AAC2.0 H.264 (Another Family 2nd Season, Multi-Subs)',
]) test('corroborated continuous alias '+suffix,async()=>{
  const label=plain+' '+suffix;
  const opts=input(label);
  opts.releaseQueries=async({anidbId})=>anidbId===42?[title,'Another Family (2026 2 Cour)']:[relation.title,...relation.aliases];
  const load=opts.loadDetail;
  opts.loadDetail=async args=>{const d=await load(args);d.episodes[0].title='First Meeting';return d;};
  assert.equal((await previewRequestCandidate(opts)).state,'preflight');
  for(const conflict of ['Other Show','Another Family S03E02','Another Family OVA','Another Family Part 3']){
    const bad=label.replace('Another Family',conflict);
    assert.equal((await previewRequestCandidate({...opts,candidate:{...opts.candidate,title:bad}})).state,'held');
    assert.equal((await previewRequestCandidate({...opts,prepare:input(bad).prepare})).state,'held');
  }
  if(suffix.includes('First Meeting')){
    for(const bad of ['Second Meeting','Recap','S02E14','Movie']){
      const candidate={...opts.candidate,title:label.replace('First Meeting',bad)};
      assert.equal((await previewRequestCandidate({...opts,candidate})).state,'held');
    }
  }
});

test('explicit season plus cour needs matching local episode, family, ancestry and descriptor',async()=>{
 const label='[Erai-raws] Example Family 2nd Season Part 2 - 01 [1080p DSNP WEBRip HEVC AAC][MultiSub][0C3B8C6A]';
 const run=(l=label,file=l+'.mkv',changes={})=>previewRequestCandidate({...input(l,file),offlineLookup:async()=>({status:204}),...changes});
 for(const spelling of ['2nd Season Part 2','Season 2 Cour 2','S02.Part.02','2nd Season 2nd Cour']){
   const result=await run(label.replace('2nd Season Part 2',spelling));
   assert.equal(result.state,'preflight',JSON.stringify(result));
   assert.deepEqual(result.episodeIds,[4201]);
 }
 for(const bad of ['2nd Season','1st Season Part 2','Season 2 Part 1','2rd Season Part 2','Season 2 Part 3','Season 2 Part 2 OVA','Season 2 Part 2 Recap','Season 2 Part 2 Special','Season 2 Part 2 Movie']){
   assert.equal((await run(label.replace('2nd Season Part 2',bad))).state,'held',bad);
 }
 for(const file of [label.replace('01 ','02 '),label.replace('Part 2','Part 3'),label.replace('Erai','Other'),label.replace('Example','Other')])
   assert.equal((await run(label,file+'.mkv')).state,'held');
 assert.equal((await run(label,undefined,{offlineLookup:async()=>({status:503})})).reason,'provider_unavailable');
 assert.equal((await run(label,undefined,{readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]})})).state,'held');
 const opts=input(label);opts.offlineLookup=async()=>({status:204});
 const s=await submission(opts);
 assert.equal((await s.run({plannedFiles:[{name:s.name,size:1000,episodeIds:[4202]}]})).reason,'file_plan_mismatch');
});

test('generic caption requires a verified run of matching published episodes and a distinct next file',async()=>{
 const label='[Team] Example Family S02E16 1080p (Another Family, Multi-Subs)';
 const filename=(n,t)=>'Example.Family.S02E'+n+'.'+t+'.1080p.JPN.AAC2.0.MSubs-Team.mkv';
 const opts=input(label,filename(16,'Fresh.Caption')),load=opts.loadDetail;
 opts.loadDetail=async args=>{const d=await load(args);
   if(args.anidbId===42)['Apple Tree','Big Tree','Small Tree'].forEach((t,i)=>d.episodes[i].title=t);return d;};
 opts.readRequest=()=>({id:4,status:'held',kind:'series',anidbId:42,monitorFuture:true,episodeIds:[4204]});
 opts.releaseQueries=async({anidbId})=>anidbId===42?[title,'Another Family (2026 2 Cour)']:[relation.title,...relation.aliases];
 opts.offlineLookup=async()=>({status:204});
 const prior=['Apple.Tree','Big.Tree','Small.Tree'].map((v,i)=>filename(i+13,v));
 const run=(rows,changes={})=>previewRequestCandidate({...opts,readCourHistory:()=>rows,...changes});
 assert.equal((await run(prior)).state,'preflight');
 for(const rows of [[],prior.slice(1),prior.map(s=>s.replace('Team','Other')),prior.map(s=>s.replace('14','15')),prior.map(s=>s.replace('Tree','Soup'))])
   assert.equal((await run(rows)).state,'held');
 for(const text of ['Example.Wedding.Anniversary.Wars','Operation.Search.for.the.Eldest.Son','Opening.Credits','Creditless.Ending','Opening.Theme.Song','Ending.Theme.Song','NCOP.Version.One','Creditless.Opening.Version','Ending.Credits.Version',...clipVariants]){
   const result=await run(prior,{prepare:input(label,filename(16,text)).prepare,loadDetail:async args=>{
     const d=await opts.loadDetail(args);
     if(args.anidbId===41)d.episodes[2].title='Operation Search for the Eldest Son';
     else d.episodes[6].title='Wedding Anniversary Wars';
     return d;
   },releaseQueries:async args=>[...await opts.releaseQueries(args),...(args.anidbId===42?['Example: Family (2026 2 Cour)']:[])]});
   assert.equal(result.state,'held',text);
 }
 for(const text of ['Apple.Tree','Special','Recap','Episode.4','OVA','Trailer','Movie'])
   assert.equal((await run(prior,{prepare:input(label,filename(16,text)).prepare})).state,'held');
 assert.equal((await run(prior,{offlineLookup:async()=>({status:503})})).reason,'provider_unavailable');
});

import {stoppedPack} from './helpers/stopped-pack.mjs';
for(const label of ['[Team] Example Family 2nd Season Part 2 - 01 [1080p][MultiSub]',
 '[Team] Example Family S02E13 [1080p]']){
 test('a partition is re-verified after stopped Add and restart at Start '+label,async t=>{
   const x=await stoppedPack(t,{count:1,selected:[1],singleName:label+'.mkv',monitorFuture:true,exactSingle:true});
   const opts=input(label),read=opts.loadDetail;
   const loadDetail=async args=>{const d=await read(args);if(args.anidbId===42)d.episodes[0].id=1001;return d;};
   const offlineLookup=async obj=>{
     if(label.includes('Part'))return {status:204};
     const r=await opts.offlineLookup(obj);r.release.CrossReferences[0].AnidbEpisodeID=1001;r.release.ID='offline://42-1001';return r;
   };
   x.ledger.rememberCaptionedRelease(x.attemptId,label);
   const add=await x.submit();assert.equal(x.state.adds,1,JSON.stringify(add));
   x.reopen();
   const run=changes=>x.start({loadDetail,releaseQueries:opts.releaseQueries,offlineLookup,readRelatedTitles:opts.readRelatedTitles,...changes});
   const bad=await run({readRelatedTitles:async()=>({state:'related_titles',anidbId:42,items:[]})});
   assert.equal(x.state.starts,0,JSON.stringify(bad));
   const result=await run();assert.equal(x.state.starts,1,JSON.stringify(result));
 });
}

function consecutive(){
 const label='[Team] Example Family S02E17 1080p (Another Family, Multi-Subs)';
 const filename=(n,t)=>'Example.Family.S02E'+n+'.'+t+'.1080p.JPN.AAC2.0.H.264.MSubs-Team.mkv';
 const opts=input(label),load=opts.loadDetail;
 opts.loadDetail=async args=>{const d=await load(args);
   (args.anidbId===42?['First Tree','Big Tree','Small Tree']:['Find the Eldest Son']).forEach((t,i)=>d.episodes[i].title=t);return d;};
 opts.readRequest=()=>({id:4,status:'held',kind:'series',anidbId:42,monitorFuture:true,episodeIds:[4205]});
 opts.releaseQueries=async({anidbId})=>anidbId===42?[title,'Another Family (2026 2 Cour)','Example: Family (2026 2 Cour)']:[relation.title,...relation.aliases];
 const prior=['Big.Tree','Small.Tree','Fresh.Caption'].map((v,i)=>filename(i+14,v));
 const run=async(text,status=204,changes={})=>previewRequestCandidate({...opts,prepare:input(label,filename(17,text)).prepare,
   readCourHistory:()=>prior,offlineLookup:async o=>{
    if(status!==200)return {status};
    const r=await opts.offlineLookup(o);r.release.CrossReferences[0].AnidbEpisodeID=4205;r.release.ID='offline://42-4205';return r;
   },...changes});
 return {run,prior};
}
test('consecutive placeholders allow verified history and independent exact predictions',async()=>{
 const {run,prior}=consecutive();
 assert.equal((await run('Next.Caption',200,{readCourHistory:()=>[]})).state,'preflight');
 assert.equal((await run('Next.Caption')).state,'preflight');
 assert.equal((await run('Next.Caption',503)).reason,'provider_unavailable');
 assert.equal((await run('Next.Caption',204,{readCourHistory:()=>prior.slice(1)})).state,'held');
 assert.equal((await run('Next.Caption',204,{readCourHistory:()=>prior.map(f=>f.replace('Team','Other'))})).state,'held');
 assert.equal((await run('Next.Caption',204,{offlineLookup:input().offlineLookup})).state,'held');
 for(const t of ['Fresh.Caption','Example.Opening.Credits','Example.Small.Tree','Find.the.Eldest.Son','Opening.Credits','Creditless.Ending','Opening.Theme.Song','Ending.Theme.Song','NCOP.Version.One','Creditless.Opening.Version','Ending.Credits.Version',...clipVariants])
  assert.equal((await run(t)).state,'held',t);
});

function rangeFixture(){
 const opts=input('[Team] Example Family S02E13-24 [1080p]');
 const files=Array.from({length:12},(_,i)=>({name:'[Team] Example Family S02E'+(i+13)+' [1080p].mkv',size:1000+i}));
 const prepare=opts.prepare,request=opts.readRequest,lookup=opts.offlineLookup;
 opts.readRequest=()=>({...request(),monitorFuture:false,episodeIds:[4201,4203,4212]});
 opts.prepare=async()=>({...await prepare(),files,totalBytes:files.reduce((n,f)=>n+f.size,0)});
 opts.offlineLookup=async o=>{
   const r=await lookup(o),id=4201+files.findIndex(f=>f.name.split('/').at(-1)===o.filename);
   r.release.CrossReferences[0].AnidbEpisodeID=id;r.release.ID='offline://42-'+id;return r;
 };
 return {opts,files};
}
test('continuous cour range selects only the requested subset with exact predictions',async()=>{
 const {opts}=rangeFixture(),seen=[];
 const r=await previewRequestCandidate({...opts,offlineLookup:o=>{seen.push(o.filename);return opts.offlineLookup(o)}});
 assert.equal(r.state,'preflight',JSON.stringify(r));
 assert.deepEqual(r.episodeIds,[4201,4203,4212]);assert.equal(seen.length,3);
 assert.equal(r.files.length,3);assert.equal(r.filesToExclude.length,9);
});
test('continuous pack rejects competing files, a gap, a different edition and bad lookup',async()=>{
 for(const bad of ['duplicate','gap','edition','outage','empty','wrong']){
  const {opts,files}=rangeFixture();
  if(bad==='duplicate')files[1].name=files[0].name;
  if(bad==='gap')files.pop();
  if(bad==='edition')files[2].name=files[2].name.replace('Family','Family OVA');
  if(bad==='outage'||bad==='empty')opts.offlineLookup=async()=>({status:bad==='empty'?204:503});
  if(bad==='wrong')opts.offlineLookup=input().offlineLookup;
  const result=await previewRequestCandidate(opts);
  assert.equal(result.state,'held',bad);
 }
});

test('continuous selective pack rechecks after priority interruption and restart',async t=>{
 const {opts,files}=rangeFixture();
 const x=await stoppedPack(t,{count:12,selected:[1,3,12],fileNames:files.map(f=>f.name)});
 const loadDetail=async args=>{const d=await opts.loadDetail(args);
   if(args.anidbId===42)d.episodes.forEach((e,i)=>e.id=1001+i);return d;};
 const offlineLookup=async o=>{
    const r=await opts.offlineLookup(o),ref=r.release.CrossReferences[0];
    ref.AnidbEpisodeID-=3200;r.release.ID='offline://42-'+ref.AnidbEpisodeID;return r;
 };
 x.ledger.rememberCaptionedRelease(x.attemptId,opts.candidate.title);
 const add=await x.submit();assert.equal(x.state.adds,1,JSON.stringify(add));
 x.reopen();
 const run=lookup=>x.start({loadDetail,releaseQueries:opts.releaseQueries,offlineLookup:lookup,readRelatedTitles:opts.readRelatedTitles});
 await run(opts.offlineLookup);assert.equal(x.state.starts,0);
 const result=await run(offlineLookup);assert.equal(x.state.starts,1,JSON.stringify(result));
 assert.deepEqual(x.files.map(f=>f.priority),[1,0,1,0,0,0,0,0,0,0,0,1]);
});

for(const text of ['Example.Wedding.Anniversary.Wars','Operation.Search.for.the.Eldest.Son','Opening.Credits','Creditless.Ending','Opening.Theme.Song','Ending.Theme.Song','NCOP.Version.One','Creditless.Opening.Version','Ending.Credits.Version',...clipVariants]){
 test('recheck blocks a stale stopped reservation at Start for '+text,async t=>{
   const label='[Team] Example Family S02E16 1080p (Another Family, Multi-Subs)';
   const filename=n=>'Example.Family.S02E'+n+'.1080p.JPN.AAC2.0.H.264.MSubs-Team.mkv';
   const x=await stoppedPack(t,{count:1,selected:[1],singleName:filename('16.'+text),monitorFuture:true,exactSingle:true});
   const opts=input(label);
   const loadDetail=async args=>{
     const d=await opts.loadDetail(args);
     if(args.anidbId===42){
       ['One Tree','Two Tree','Wedding Anniversary Wars'].forEach((n,i)=>d.episodes[i].title=n);
       d.episodes[3].id=1001;
     }else d.episodes[2].title='Operation Search for the Eldest Son';
     return d;
   };
   x.ledger.rememberCaptionedRelease(x.attemptId,label);
   await x.submit();assert.equal(x.state.adds,1);
   x.reopen();
   x.ledger.courHistory=()=>['13.One.Tree','14.Two.Tree','15.Wedding.Anniversary.Wars'].map(filename);
   const result=await x.start({loadDetail,releaseQueries:async args=>args.anidbId===42?
     [title,'Another Family (2026 2 Cour)','Example: Family (2026 2 Cour)']:opts.releaseQueries(args),
     offlineLookup:async()=>({status:204}),readRelatedTitles:opts.readRelatedTitles});
   assert.equal(x.state.starts,0,JSON.stringify(result));
   assert.equal(result.reason,clipVariants.slice(6).includes(text)?'file_wrong_identity':'related_installment_mismatch');
 });
}

for(const type of ['cover','subtitle','nested','orphan','unsafe']){
 test('continuous pack companion '+type,async()=>{
  const {opts,files}=rangeFixture();
  if(type==='nested')for(const file of files)file.name='Example Family S02E13-24/'+file.name;
  if(type==='subtitle'){
   for(const i of [0,1])files.push({name:'Subs/'+files[i].name.replace('.mkv','.en.srt'),size:120});
  }else files.push({name:type==='orphan'?'other.srt':type==='unsafe'?'x.exe':'Cover.jpg',size:100});
  const r=await previewRequestCandidate(opts);
  if(['orphan','unsafe'].includes(type))return assert.equal(r.state,'held');
  assert.equal(r.state,'preflight',r.reason);assert.deepEqual(r.episodeIds,[4201,4203,4212]);
  if(type==='subtitle')assert.deepEqual(r.subtitles.map(s=>s.name),[files[12].name]);
 });
}
