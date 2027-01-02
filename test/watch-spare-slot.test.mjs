import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {openCandidateCheckCache} from '../src/acquisition/candidate-check-cache.mjs';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';

const baseUrl='http://prowlarr.internal:9696';
const row=(guid,n=1)=>({guid,indexerId:7,size:1024,protocol:'torrent',seeders:10,
  title:'[Group] Example S01E0'+n+' 1080p WEB',
  downloadUrl:baseUrl+'/7/download?apikey=fixture&link='+guid+'&file=fixture'});
function setup({indexerIds=[7],tail=[row('late',3)],format='Web',extra=[],last=[],subscription,readCandidateCheck,now}={}){
  const reads=[],episodes=[1,2,3].map(number=>({id:1000+number,type:'Episode',number,title:'Story '+number,airDate:'2026-01-01'}));
  const prefix=Array.from({length:25},(_,i)=>row('prefix'+i));
  const discover=createRequestCandidateDiscovery({
    readRequest:id=>({id,requesterId:1,anidbId:42,kind:'series',episodeIds:[1001,1002,1003],monitorFuture:true,title:'Example',status:'held'}),
    loadDetail:async()=>({state:'details',anidbId:42,kind:'series',restricted:false,title:'Example',format,
      page:1,total:3,complete:true,nextPage:null,episodes,airDate:'2026-01-01',endDate:null,episodeCount:12}),
    pause:async()=>{},readSubscription:()=>subscription,readCandidateCheck,now,
    releaseQueries:async()=>last.length?['Another Example','Final Example']:extra.length?['Another Example']:[],
    searchReleases:input=>searchReleaseCandidates({...input,baseUrl,apiKey:'fixture',indexerIds,includeProxyUrl:true,
      fetchImpl:async u=>{
        const url=new URL(u),term=url.searchParams.get('query');
        reads.push([term,url.searchParams.get('limit')]);
        return Response.json(term==='Example'?[...prefix,...tail]:term==='Another Example'?extra:term==='Final Example'?last:[]);
      }})
  });
  return {prefix,reads,run:(change={})=>discover({requestId:12,searchTargetEpisodeId:1003,
    searchTargetEpisodeIds:[1003],coveredEpisodeIds:[1001,1002],...change})};
}
test('a contradiction changes only the next response within its original lifetime',async t=>{
  let clock=NOW;
  const now=()=>clock;
  const cache=openCandidateCheckCache(':memory:',{now});
  t.after(()=>cache.close());
  const tail=[row('first',3),row('second',3)];
  const {run,reads}=setup({now,tail,readCandidateCheck:cache.get});
  const current=async()=> (await run()).items.find(item=>item.targetedEpisode);
  const first=await current();
  assert.equal(first.guid,'first');
  const request={id:12,anidbId:42,kind:'series',episodeIds:[1001,1002,1003],title:'Example'};
  cache.put({request,candidate:first,result:{state:'held',reason:'shoko_preview_wrong_identity'}});
  clock++;
  const count=reads.length;
  assert.equal((await current()).guid,'first');
  assert.equal(reads.length,count);
  clock=NOW+3600000;
  assert.equal((await current()).guid,'second');
  clock+=3600000;
  tail[0].size++;
  assert.equal((await current()).guid,'first');
  tail[0].size--;
  clock=NOW+6*3600000;
  assert.equal((await current()).guid,'first');
});
for(const prefixHit of [false,true])for(const reason of ['shoko_preview_wrong_identity','provider_unavailable',null]){
  test('watch spare nomination with prefix='+prefixHit+' and earlier check '+reason,async()=>{
    const tail=['first','second','third','fourth'].map(id=>row(id,3));
    const {prefix,run}=setup({tail,readCandidateCheck:({candidate})=>
      reason && ['first','second'].includes(candidate.guid)?{state:'held',reason}:null});
    if(prefixHit)prefix[0]=tail.shift();
    const result=await run();
    assert.deepEqual(result.items.filter(x=>!prefix.some(p=>p.guid===x.guid)).map(x=>x.guid),
      reason==='shoko_preview_wrong_identity'?['third']:prefixHit?[]:['first']);
    assert.equal(result.items.filter(x=>prefix.some(p=>p.guid===x.guid)).length,25);
  });
}
test('spare slot from one broad response does not alter the first 25 or another current target',async()=>{
  const {prefix,reads,run}=setup();
  const result=await run();
  assert.equal(result.items?.length,26,JSON.stringify([result.state,result.reason,reads]));
  assert.equal(result.items.find(x=>x.guid==='late').targetedEpisode,true);
  assert.deepEqual(result.items.filter(x=>x.guid!=='late').map(x=>x.guid),prefix.map(x=>x.guid));
  for(const change of [{coveredEpisodeIds:[]},{searchTargetEpisodeIds:[1002],searchTargetEpisodeId:1002,coveredEpisodeIds:[1001,1003]},
    {recheckAuto:true},{recoveryAttempt:3}]){
    const other=await run(change);
    if(change.recheckAuto)assert.equal(other.items.length,25);else assert.ok(!other.items?.some(x=>x.guid==='late'));
  }
  assert.deepEqual(reads.filter(([q])=>q==='Example'),[['Example','25']]);
});
for(const [reason,override] of Object.entries({
  wrong:{title:'Example S02E03 1080p WEB'},fractional:{title:'Example S01E03.5 1080p WEB'},
  conflicting:{title:'Example S01E03 [S02E03] 1080p WEB'},other:{title:'Other S01E03 1080p WEB'},
  weak:{seeders:0},proxy:{downloadUrl:'http://elsewhere.invalid/'},repeat:{guid:'prefix0'}
}))test('watch hint withheld for '+reason,async()=>{
  const {run}=setup({tail:[{...row('late',3),...override}]});
  const result=await run();
  assert.equal(result.items.length,25);
  assert.ok(result.items.every(x=>x.guid.startsWith('prefix')));
  assert.equal(result.remainingWindow,undefined);
});
test('a long unrelated broad response grants neither descriptor work nor short retries',async()=>{
  const {run}=setup({tail:Array.from({length:390},(_,i)=>row('irrelevant'+i,2))});
  const result=await run();
  assert.equal(result.items.length,25);
  assert.equal(result.remainingWindow,undefined);
  assert.equal(result.nextWatchSegment,undefined);
});

test('a pending broad single must still match this request and its current supply after restart',async()=>{
  const lead=row('lead',3),next=row('next',3);
  const initial=setup({tail:[lead,next]});
  const result=await initial.run();
  assert.ok(result.items.some(x=>x.guid==='lead'));
  assert.equal(result.remainingWindow.length,2);
  const resume=change=>setup({tail:[lead,{...next,...change}]}).run({candidateWindow:result.remainingWindow});
  const current=await resume({});
  assert.deepEqual(current.items.map(x=>x.guid),['next']);
  for(const change of [{seeders:1},{title:'Example S02E03 1080p WEB'},{title:'Example S01E03 [No Subtitles]'},
      {downloadUrl:'http://elsewhere.invalid/'}, {title:'Unrelated S01E03 1080p WEB'}]){
    const updated=await resume(change);
    assert.ok(!updated.items.some(x=>x.guid==='next'));
    assert.equal(updated.remainingWindow,undefined);
  }
});

test('a low-supply broad copy in the tail cannot be masked by an earlier exact hit',async()=>{
  const offer=row('late',3);
  const result=await setup({tail:[{...offer,seeders:0}],extra:[offer]}).run();
  assert.equal(result.items.find(x=>x.guid==='late').seeders,0);
  assert.equal(result.remainingWindow,undefined);
});
test('a second listing cannot reintroduce a conflicting advertised hash in a later window',async()=>{
  const infoHash='a'.repeat(40);
  const first={...row('first',3),infoHash};
  const next={...row('next',3),infoHash:infoHash.toUpperCase(),size:2048};
  for(const options of [{tail:[first,next]},{tail:[next],extra:[first]}]){
    const result=await setup(options).run();
    assert.ok(!result.items.some(x=>x.guid==='next'));
    assert.equal(result.remainingWindow,undefined);
  }
});
for(const n of [24,25])test('spare slot at aggregate '+(25+n),async()=>{
  const extra=Array.from({length:n},(_,i)=>row('alternate'+i));
  const {run}=setup({extra});
  const result=await run();
  assert.equal(result.items.length,50);
  assert.equal(result.items.some(x=>x.guid==='late'),n===24);
});

test('after rotation all originals keep their pages and only the shorter page gains a lead',async()=>{
  const extra=Array.from({length:25},(_,i)=>row('alternate'+i));
  const last=Array.from({length:25},(_,i)=>row('last'+i));
  const {run}=setup({extra,last});
  const baseline=setup({extra,last,tail:[]});
  for(const candidateRound of [15,16,17]){
    const result=await run({candidateRound});
    const prior=await baseline.run({candidateRound});
    assert.equal(prior.items.length,candidateRound===16?50:25);
    assert.deepEqual(result.items.filter(x=>x.guid!=='late'),prior.items);
    assert.equal(result.items.some(x=>x.guid==='late'),prior.items.length<50);
  }
});
test('existing advertised hash and competing target prevent extra nominations',async()=>{
  const infoHash='A'.repeat(40);
  for(const extra of [[{...row('other'),infoHash}],[row('other',3)]]){
    const {run}=setup({extra,tail:[{...row('late',3),infoHash:infoHash.toLowerCase()}]});
    assert.ok(!(await run()).items.some(x=>x.guid==='late'));
  }
});
for(const [title,seeders,added] of [
  ['Other Show S01E03 1080p WEB',10,true],['Example S01E03 1080p WEB',0,true],
  ['Example S01E03 1080p WEB',1,true],['Example - 03 [1080p WEB]',10,false],
  ['Example S01E03 1080p WEB',10,false]
])test('viable earlier lead still takes precedence '+title+' '+seeders,async()=>{
  const {run,prefix}=setup();
  Object.assign(prefix[0],{title,seeders});
  const result=await run();
  assert.equal(result.items.some(x=>x.guid==='late'),added);
  assert.ok(result.items.some(x=>x.guid===prefix[0].guid));
});
for(const strict of [true,false])test('group choice is not extended, strict '+strict,async()=>{
  const {run}=setup({subscription:{strict,group:'Group'}});
  const result=await run();
  assert.ok(!result.items?.some(x=>x.guid==='late'));
});
for(const season of [1,2])test('Web watch uses the explicit catalogue season after an opposing prefix',async t=>{
  const title='Example Season '+season,other=3-season;
  const rows=Array.from({length:25},(_,i)=>release('id'+i,'[Group'+i+'] Example S0'+season+'E05 1080p WEB',[5]));
  rows[0]=release('wrong','[Other] Example S0'+other+'E10 1080p WEB',[10]);
  rows[0].names=['[Other] Example S0'+other+'E10.mkv'];
  const lead=release('late','[New] Example S0'+season+'E10 1080p WEB',[10]);
  lead.names=['[New] Example S0'+season+'E10.mkv'];
  const requested=Array.from({length:10},(_,i)=>i+1);
  const f=await fixture(t,{title,aliases:['Example'],requested,owned:requested.slice(0,9),episodes:10,
    items:[...rows,lead],prediction:true,
    relatedRows:id=>id===42?[{anidbId:43,title:'Example Season '+other,relation:season===1?'Sequel':'Prequel'}]:
      id===43?[{anidbId:42,title,relation:season===1?'Prequel':'Sequel'}]:[],
    searchWith:(input,items)=>searchReleaseCandidates({...input,indexerIds:[3],includeProxyUrl:true,
      baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',fetchImpl:async()=>Response.json(input.query==='Example'?items:[])})});
  f.detail.format='Web';
  await f.run({pass:1,candidateRound:16});
  assert.deepEqual(f.added,['late']);
  f.reopen();
  await f.runStart(1);
  assert.equal(f.started.length,1);
});
for(const variant of ['good','misleading','unavailable','pack'])test('watch reopens and verifies the actual member on a crowded response '+variant,async t=>{
  const requested=Array.from({length:10},(_,i)=>i+1);
  const prefix=Array.from({length:25},(_,i)=>release('id'+i,'[Group'+i+'] Example [S01E0'+(5+i%5)+'] [1080p] [HEVC]',[5+i%5]));
  if(variant==='misleading')prefix[24].names=['Example - 10.mkv'];
  if(variant==='pack')prefix[24].names=['Example - 09.mkv','Example - 10.mkv'];
  const lead=release('late','[New] Example S01E10 1080p WEB',[10]);
  lead.names=['[New] Example - 10.mkv'];
  const calls=[];
  const f=await fixture(t,{requested,owned:requested.slice(0,9),episodes:10,items:[...prefix,lead],
    prediction:name=>name.startsWith('[New]')&&variant!=='good'?{status:200,release:{ProviderName:'Offline Importer',
      IsCorrupted:false,OriginalFilename:name,ID:'offline://42-1009',CrossReferences:[{AnidbAnimeID:42,
      AnidbEpisodeID:1009,PercentageStart:0,PercentageEnd:100}]}}:true,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds:[3],includeProxyUrl:true,
      baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',fetchImpl:async u=>{
        calls.push(input.query);
        assert.equal(new URL(u).searchParams.get('limit'),'25');
        return Response.json(input.query==='Example'?rows:[]);
      }})});
  f.detail.format='Web';
  let candidateOffset=0,candidateFingerprint;
  for(let i=0;i<8;i++){
    const before=f.inspected.length;
    f.setClock(NOW+i*10000);
    const result=await f.run({pass:i+1,candidateRound:16,candidateOffset,candidateFingerprint});
    assert.ok(f.inspected.length-before<=5);
    if(!result.nextCandidateOffset||f.added.length)break;
    candidateOffset=result.nextCandidateOffset;
    candidateFingerprint=result.nextCandidateFingerprint;
  }
  assert.deepEqual(calls,['Example 10','Example']);
  if(variant==='unavailable'){assert.deepEqual(f.added,[]);return;}
  assert.deepEqual(f.added,[variant==='good'?'late':'id24']);
  assert.deepEqual(f.acquisitions.getFilePlan(1).map(file=>file.episodeIds),[[1010]]);
  f.reopen();
  await f.runStart(1);
  assert.equal(f.started.length,1);
});
test('pending watch fallback is scoped to the current response and request',async()=>{
  let expired=false;
  const tail=[row('first',3),{...row('next',3),infoHash:'a'.repeat(40)}];
  const discovery=()=>setup({tail,readCandidateCheck:({candidate})=>!expired && candidate.guid==='first'
    ? {state:'held',reason:'shoko_preview_wrong_identity'} : null});
  const current={candidateRound:17};
  const saved=await discovery().run(current);
  const pendingWatch=saved.watchAlternateKey;
  assert.match(pendingWatch,/^[a-f0-9]{64}$/);
  expired=true;
  const next=async(change={})=>(await discovery().run({...current,pendingWatch,...change})).items.find(x=>x.targetedEpisode)?.guid;
  assert.equal(await next(),'next');
  assert.equal(await next({candidateRound:18}),'first');
  assert.equal(await next({pendingWatch:null}),'first');
  const original=tail[1];
  for(const change of [{title:original.title+' WEB'},{size:1025},{infoHash:'b'.repeat(40)},
      {infoHash:undefined},{seeders:0},{guid:'different'}]){
    tail[1]={...original,...change};
    assert.equal(await next(),'first');
  }
  tail.pop();
  assert.equal(await next(),'first');
});
for(const existing of [true,false])test('an alternate watch hint preserves unseen regulars after reopen '+existing,async t=>{
  const requested=Array.from({length:10},(_,i)=>i+1);
  const prefix=Array.from({length:25},(_,i)=>release('p'+i,'[Team'+i+'] Example S01E05 1080p WEB',[5]));
  if(existing)prefix[19]={...prefix[19],names:['[Current] Example - 10 [ABCD1234].mkv'],fileSize:211000000};
  const wrong=release('wrong','[Alpha] Example S01E10 1080p WEB',[10]);
  const other=release('other','[Beta] Example S01E10 1080p WEB',[10]);
  other.names=['[Beta] Example - 10.mkv'];
  let expired=false;
  const f=await fixture(t,{requested,owned:requested.slice(0,9),episodes:10,items:[...prefix,wrong,other],
    readCandidateCheck:({candidate})=>!expired && candidate.guid==='wrong'?{state:'held',reason:'shoko_preview_wrong_identity'}:null,
    inspectCorrespondence:async({files})=>({state:files[0].name.startsWith('[Current]')?'likely':'filename_prediction',
      files:files.map(file=>({...file,state:file.name.startsWith('[Current]')?'likely':'filename_prediction'}))}),
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds:[3],includeProxyUrl:true,
      baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',fetchImpl:async()=>Response.json(input.query==='Example'?rows:[])})});
  f.detail.format='Web';
  let candidateOffset=0,candidateFingerprint;
  for(let i=0;i<8;i++){
    f.reopen();
    const before=f.inspected.length;
    f.setClock(NOW+i*10000);
    const result=await f.run({pass:i+1,candidateRound:17,candidateOffset,candidateFingerprint});
    expired=true;
    assert.ok(f.inspected.length-before<=5);
    if(f.added.length||!result.nextCandidateOffset)break;
    candidateOffset=result.nextCandidateOffset;
    candidateFingerprint=result.nextCandidateFingerprint;
  }
  assert.deepEqual(f.added,[existing?'p19':'other']);
  f.reopen();
  await f.runStart(1);
  assert.equal(f.started.length,1);
});

for(const variant of ['prefix','overflow','active','no-owner','sidecar','ambiguous','real-primary','bad-follower']){
  test('covered watch lead needs independent proof before inspecting a spare '+variant,async t=>{
    const requested=Array.from({length:10},(_,i)=>i+1);
    const rows=Array.from({length:25},(_,i)=>release('id'+i,'[Group'+i+'] Example S01E05 1080p WEB',[5]));
    const lead=release('lead','[Team] Example S01E10 1080p WEB',[10]);
    lead.names=['[Team] Example - '+(variant==='real-primary'?'10':'09')+'.mkv'];
    if(variant==='sidecar')lead.names.push('[Team] Example - 09.en.ass');
    if(variant==='overflow')rows.push(lead);
    else rows[1]=lead;
    const next=release('spare','[Other] Example S01E10 1080p WEB',[10]);
    next.names=['[Other] Example - 10.mkv'];
    const calls=[];
    const f=await fixture(t,{requested,owned:requested.slice(0,9),episodes:10,items:[...rows,next],
      prediction:name=>name.startsWith('[Team]')&&variant==='ambiguous'?{status:204}:
        name.startsWith('[Other]')&&variant==='bad-follower'?{status:200,release:{ProviderName:'Offline Importer',
          IsCorrupted:false,OriginalFilename:name,ID:'offline://42-1009',CrossReferences:[{AnidbAnimeID:42,
            AnidbEpisodeID:1009,PercentageStart:0,PercentageEnd:100}]}}:true,
      searchWith:(input,list)=>searchReleaseCandidates({...input,indexerIds:[3],includeProxyUrl:true,
        baseUrl:'http://prowlarr:9696/',apiKey:'synthetic',fetchImpl:async()=>{
          calls.push(input.query);
          return Response.json(input.query==='Example'?list:[]);
        }})});
    f.detail.format='Web';
    if(variant!=='no-owner'){
      const a=f.acquisitions,candidate={indexerId:3,guid:'prior'},episodeIds=[1009],hash='a'.repeat(40);
      const {attemptId}=a.reserve({requestId:f.requestId,candidate,episodeIds,nowMs:NOW-100});
      a.bindPreparedTorrent({attemptId,candidate,hash,nowMs:NOW-90});
      const delivery={hash,savePath:'/Shoko',downloadPath:''};
      const file={name:'Example - 09.mkv',size:1000,episodeIds};
      assert.equal(a.recordFilePlan({attemptId,hash,plannedFiles:[file],nowMs:NOW-80}).state,'planned');
      a.beginDispatch({attemptId,delivery,nowMs:NOW-70});
      a.recordTorrent({attemptId,hash,nowMs:NOW-60});
      a.beginStart({attemptId,hash,manifestDigest:'c'.repeat(64),nowMs:NOW-50});
      if(variant!=='active')assert.equal(a.recordNativeCompletion(attemptId,delivery,NOW-40).state,'download_complete');
    }
    f.reopen();
    let candidateOffset=0,candidateFingerprint;
    for(let pass=1;pass<=7;pass++){
      const before=f.inspected.length;
      f.setClock(NOW+(pass-1)*10000);
      const result=await f.run({pass,candidateRound:16,candidateOffset,candidateFingerprint});
      assert.ok(f.inspected.length-before<=5);
      if(!result.nextCandidateOffset||f.added.length)break;
      candidateOffset=result.nextCandidateOffset;
      candidateFingerprint=result.nextCandidateFingerprint;
    }
    assert.deepEqual(calls,['Example 10','Example']);
    const spare=['prefix','overflow'].includes(variant);
    assert.equal(f.inspected.includes('spare'),spare || variant==='bad-follower');
    assert.ok(new Set(f.inspected).size<=50);
    assert.deepEqual(f.added,spare?['spare']:variant==='real-primary'?['lead']:[]);
    if(f.added.length){
      f.reopen();
      await f.runStart(2);
      assert.equal(f.started.length,1);
    }
  });
}

test('a repeated locator keeps contrary v1 evidence without promoting it as a shared identity', async () => {
  const a='a'.repeat(40),b='b'.repeat(40);
  for(const [left,right,checks] of [[a,b,[a,b]],[undefined,b,[b]],[a,undefined,[a]]]){
    const shared=row('same',3);
    const result=await setup({tail:[{...shared,infoHash:left}],extra:[{...shared,infoHash:right}]}).run();
    const hit=result.items.find(item=>item.guid==='same');
    assert.equal(hit.infoHash,undefined);
    assert.deepEqual(hit.v1Checks,checks);
  }
});

test('only one independent matching source can follow a disputed watch listing',async()=>{
  const infoHash='a'.repeat(40);
  const primary={...row('lead',3),infoHash};
  const mirror={...row('other',3),infoHash,indexerId:8,
    downloadUrl:baseUrl+'/8/download?apikey=fixture&link=other&file=fixture'};
  for(const change of [null,{seeders:0},{title:row('wrong',2).title},{size:1025},
    {guid:primary.guid},{infoHash:undefined},{infoHash:'b'.repeat(40)}]){
    const {prefix,run}=setup({indexerIds:[7,8],tail:[{...mirror,...change}]});
    for(let i=1;i<24;i+=2)prefix[i]={...prefix[i],indexerId:8,
      downloadUrl:prefix[i].downloadUrl.replace('/7/download','/8/download')};
    prefix[24]=primary;
    const found=await run();
    assert.deepEqual(found.items.slice(0,25).map(item=>item.guid),prefix.map(item=>item.guid));
    assert.equal(Boolean(found.watchPair?.mirror),!change);
    if(!change){
      assert.equal(found.items.length,25);
      assert.equal(found.watchPair.primary,found.items[24]);
      assert.equal(found.watchPair.follower.guid,'other');
      assert.equal(found.watchMirrors.get('8:other'),infoHash);
    }
  }
});
