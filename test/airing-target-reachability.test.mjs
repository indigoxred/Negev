import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';

const baseUrl='http://prowlarr:9696/';
const sources=n=>Array.from({length:Math.max(2,Math.ceil(n/25))},(_,i)=>i+3);
const population=(n,indexerIds)=>Array.from({length:n},(_,i)=>{
  const label='[Group'+(100+i)+'] Example ';
  return {...release('offer'+i,label+'S01E03 WEB 1080p'),
    names:[label+'- '+(i===n-1?'03':'02')+'.mkv'],
    fileSize:200000000+i,seeders:80-Math.floor(i/indexerIds.length),indexerId:indexerIds[i%indexerIds.length]};
});

for(const [n,mode] of [...[25,26,49,50,51,100,101,200,201].map(n=>[n,'default']),
    [26,'single'],[100,'moved'],[100,'gone'],[100,'zero'],[201,'none'],[40,'policy'],
    [201,'shrink'],[201,'broad-shrink'],[201,'shrink-none'],[201,'shrink-wrong'],
    [202,'shrink'],[202,'broad-shrink'],
    [201,'shrink-reverse'],[201,'shrink-interrupted'],[201,'shrink-withdraw'],
    [201,'shrink-late'],[201,'shrink-partial'],[201,'shrink-zero'],[201,'shrink-dub'],
    [26,'broad'],[101,'broad'],[201,'broad'],[26,'overlap'],[100,'overlap'],[201,'overlap'],[100,'both'],
    [51,'broad-single'],[26,'broad-dash'],[26,'broad-e'],
    [26,'broad-two'],[100,'broad-two'],[200,'broad-two'],[201,'broad-two'],[26,'broad-two-dash'],[26,'broad-two-overlap'],
    [26,'broad-two-other'],[26,'broad-two-covered'],[26,'broad-two-wrong']])
test('targeted watch reachability across '+n+' listings, '+mode,async t=>{
  const indexerIds=sources(n),items=population(n,indexerIds),limits=new Set();
  if(n===202){
    // Remove a rival from the same source as offer 201. The only valid
    // member moves into the retained 200 while a second segment still exists.
    items[200].names=['[Group300] Example - 03.mkv'];
    items[201].names=['[Group301] Example - 02.mkv'];
  }
  const multi=mode.startsWith('broad-two');
  const negative=['shrink-none','shrink-wrong','shrink-withdraw','shrink-late','shrink-zero','shrink-dub','zero','gone','none','broad-two-other','broad-two-covered','broad-two-wrong'].includes(mode);
  if(multi)for(const item of items.slice(0,-1))item.names[0]=item.names[0].replace('02.mkv','01.mkv');
  if(mode==='broad-two-covered')items.at(-1).names[0]='[Group125] Example - 01.mkv';
  if(mode==='broad-two-other')items.at(-1).title='[Group125] Example S01E04 WEB 1080p';
  if(mode==='broad-two-wrong')items.at(-1).title='[Group125] Example S02E03 WEB 1080p';
  if(mode.endsWith('-dash'))items.at(-1).title='[Group125] Example - 03 [1080p] [Multi-Subs]';
  if(mode==='broad-e')items.at(-1).title='[Group125] Example E03 WEB [1080p]';
  if(mode==='shrink-wrong')items.at(-1).names=['[Group300] Example S02E03.mkv'];
  if(mode==='none'||mode==='shrink-none')items.at(-1).names=['[Group300] Example - 02.mkv'];
  if(mode==='policy'){
    // Fourteen apparent matches just beyond the first provider page. The exclusion
    // is visible either in the listing, or only in the selected file.
    const tags=['Subtitles: None','Subtitles: Signs Only','Subtitles: English Signs and Songs Only',
      'Signs & Songs Only','Subtitles: No English',
      'Subs: English (Signs Only), Spanish','Subtitles: Spanish, English (No Dialogue)'];
    for(const [i,row] of items.slice(25,-1).entries()){
      const tag=' ['+tags[i%tags.length]+']';
      row.names[0]=row.names[0].replace('02.mkv','03'+(i<tags.length?'':tag.replace(': ',' - '))+'.mkv');
      if(i<tags.length)row.title+=tag;
    }
  }
  let at=NOW,queue,worker,windows=0,exhausted=false,interrupted=false;
  const completed=new Set();
  const f=await fixture(t,{native:true,episodes:3,requested:mode.endsWith('single')?[3]:[1,2,3],
    owned:multi?[1]:[1,2],indexerIds,items,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        const params=new URL(url).searchParams;
        limits.add(params.get('limit'));
        if(windows){
          if(mode.includes('shrink'))rows=rows.filter((_,i)=>i!==200%indexerIds.length);
          if(mode==='shrink-reverse')rows.reverse();
          if((mode==='shrink-interrupted'||mode==='shrink-partial'&&windows>=3) && !interrupted && params.get('query')==='Example'){
            interrupted=true;
            return new Response(null,{status:503});
          }
          if(windows>=2){
            if(mode==='shrink-withdraw'||mode==='shrink-late'&&windows>=4)rows=rows.slice(0,-1);
            if(mode==='shrink-zero')rows[rows.length-1]={...rows.at(-1),seeders:0};
            if(mode==='shrink-dub')rows[rows.length-1]={...rows.at(-1),title:rows.at(-1).title+' [English Audio Only]'};
          }
          if(mode==='gone')rows=rows.slice(0,-1);
          if(mode==='zero'||mode==='moved')rows=rows.map((row,i)=>i===n-1?{...row,seeders:mode==='zero'?0:125}:row);
        }
        const broad=mode.startsWith('broad');
        const query=params.get('query');
        const answer=query==='Example 03'&&mode.endsWith('overlap')?rows.slice(0,-1):
          query==='Example 03'&&!broad?rows:
          query==='Example'&&(broad||mode==='overlap'||mode==='both')?rows:[];
        return Response.json(answer.map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/download','/'+row.indexerId+'/download')})));
      }})});
  f.detail.format='TV Series';
  f.cleanup(()=>queue.close());
  // Stress cases may need more than 75 worker turns at the unchanged
  // inspection budget. Keep the shorter bound for the ordinary samples.
  const turns=n>101?110:75;
  for(let turn=0;turn<turns && !f.added.length;turn++){
    if(turn%5===0 || queue?.getResult(f.requestId)?.reason==='candidate_window_exhausted'){
      if(turn){queue.close();f.reopen();}
      queue=openAcquisitionRequestQueue(f.dbPath);
      worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)});
    }
    const inspected=f.inspected.length;
    f.setClock(at);
    await worker.runOnce();
    assert.ok(f.inspected.length-inspected<=5);
    if(mode.includes('shrink'))for(const guid of f.inspected.slice(inspected))
      assert.ok(!completed.has(guid),'restarted completed prefix '+guid);
    const result=queue.getResult(f.requestId);
    if(result?.reason==='candidate_window_exhausted' && result.nextDueMs>at){
      windows++;
      for(const guid of f.inspected)completed.add(guid);
      const keys=queue.getCandidateWindow(f.requestId);
      assert.ok(keys.length>1 && keys.length<=801 && keys.every(k=>/^[a-f0-9]{64}$/.test(k)));
      // A bare title supplies 25 first, then a full saved window. Only
      // complete continuations qualify. The segmented 201 stays at 60s.
      const continued=windows>1 && ((n===200 && mode==='default') ||
        (n===101 && mode==='broad') || (mode==='broad-two' && [100,200].includes(n)));
      if(mode==='broad-two' && n===100)assert.equal(keys.length,windows===1?76:26);
      assert.equal(result.nextDueMs-at,continued?15000:60000);
    }
    if(!f.added.length){
      if(result?.nextDueMs>at+60000 && negative){
        assert.equal(result.reason,'no_safe_release');
        assert.equal(queue.getCandidateWindow(f.requestId),null);
        exhausted=true;
        break;
      }
      assert.ok(!result?.nextDueMs || result.nextDueMs<=at+60000,'unexpected full sweep delay before known tail');
      at=Math.max(at+15000,result?.nextDueMs??0);
    }
  }
  if(['shrink-interrupted','shrink-partial'].includes(mode))assert.ok(interrupted);
  // A newly visible row in a partial response can be rechecked once
  // when the complete provider answer returns.
  if(mode.includes('shrink'))assert.ok(f.inspected.length-new Set(f.inspected).size<=(interrupted?1:0));
  assert.deepEqual([...limits],['25']);
  if(negative){
    assert.ok((windows || multi) && exhausted);
    assert.deepEqual(f.added,[]);
    assert.deepEqual(f.started,[]);
    return;
  }
  const winner=n===202?items[200]:items.at(-1);
  assert.deepEqual(f.added,[winner.guid],'distinct inspections '+new Set(f.inspected).size);
  assert.deepEqual(f.acquisitions.getFilePlan(1).map(x=>x.episodeIds),[[1003]]);
  if(n>50 && new Set(f.inspected).size>50)assert.ok(windows);
  f.reopen();
  await f.runStart(1);
  assert.deepEqual(f.started,[winner.guid]);
  assert.deepEqual(f.startPriorities[0].filter(x=>x.priority).map(x=>x.name),winner.names);
});

test('tail caching, current coverage and provider bounds are independent of other search modes',async()=>{
  const reads=[],queryNotes=[];
  let clock=NOW,preference=null;
  const indexerIds=sources(51);
  const input={requestId:9,searchTargetEpisodeId:1003,coveredEpisodeIds:[1001,1002]};
  const episodes=[1,2,3].map(number=>({id:1000+number,number,type:'Episode',title:'Story '+number,airDate:'2026-01-01'}));
  const discover=createRequestCandidateDiscovery({
    now:()=>clock,pause:async()=>{},readSubscription:()=>preference,
    readRequest:id=>({id,requesterId:1,anidbId:42,kind:'series',episodeIds:[1001,1002,1003],monitorFuture:true,title:'Example',status:'held'}),
    loadDetail:async()=>({state:'details',anidbId:42,kind:'series',restricted:false,title:'Example',format:'TV Series',
      page:1,total:3,complete:true,nextPage:null,episodes,airDate:'2026-01-01',endDate:null,episodeCount:12}),
    recordDecision:x=>{if(x.stage==='query')queryNotes.push(x.details);},
    searchReleases:input=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        if(new URL(url).searchParams.get('query')!=='Example 03')return Response.json([]);
        reads.push(Boolean(input.includeRemaining));
        return Response.json(population(51,indexerIds).map(r=>({...r,protocol:'torrent',size:r.fileSize})));
      }})
  });
  const first=await discover(input);
  assert.equal(first.items.length,50);
  assert.equal(first.remainingWindow.length,2);
  const second=await discover({...input,candidateWindow:first.remainingWindow});
  assert.equal(second.items.length,1);
  assert.ok(!first.items.some(i=>i.guid===second.items[0].guid));
  for(const override of [{requestId:10},{candidateRound:1},{coveredEpisodeIds:[1001]}]){
    const fresh=await discover({...input,candidateWindow:first.remainingWindow,...override});
    assert.equal(fresh.items.length,override.candidateRound?5:50);
    assert.equal(fresh.items.length+fresh.remainingWindow.length-1,51);
  }
  assert.deepEqual(reads,[true]);
  assert.equal((await discover({...input,recheckAuto:true})).items.length,25);
  preference={group:'Rain',strict:false};
  assert.equal((await discover(input)).items.length,25);
  preference=null;
  clock+=300001;
  await discover(input);
  assert.deepEqual(reads,[true,false,true]);
  assert.ok(queryNotes.some(x=>x[0]===25&&x[1]===51&&x[2]===1));
});

for(const mode of ['same','size','title','group','false-ad','swapped','other','first-unavailable',
    'prefix-same','prefix-unavailable','prefix-unknown','prefix-false','prefix-size','prefix-title','prefix-same-index'])test('broad mirror '+mode,async t=>{
  const prefix=mode.startsWith('prefix-');
  const indexerIds=[3,4],items=population(prefix?26:27,indexerIds),a=items.at(-2),b=items.at(-1);
  const weak=mode==='first-unavailable' || prefix && mode!=='prefix-same';
  a.title=b.title;
  a.seeders=b.seeders+1;
  a.fileSize=b.fileSize;
  a.names=b.names;
  if(mode==='prefix-same-index')b.indexerId=a.indexerId;
  if(mode.endsWith('size'))a.fileSize++;
  if(mode.endsWith('title'))a.title+=' [Other]';
  if(mode==='group')a.title=a.title.replace('Group126','Different');
  if(mode==='swapped')a.names=['[Group126] Example - 03 [Other].mkv'];
  if(mode==='other')b.names=['[Group126] Example - 03 [Other].mkv'];
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],indexerIds,items,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        const hash=['false-ad','prefix-false'].includes(mode)?'a'.repeat(40):f.records.at(mode==='other'?-2:-1).metadata.hash;
        return Response.json(new URL(url).searchParams.get('query')==='Example'?
          rows.map((row,i)=>({...row,downloadUrl:row.downloadUrl.replace('/3/','/'+row.indexerId+'/'),
            ...(i>=items.length-2?{infoHash:hash}:{}),
            ...(weak&&i===items.length-2?{seeders:mode==='prefix-unknown'?undefined:0}:{})})):[]);
      }})});
  f.detail.format='TV Series';
  let at=NOW;
  const queue=openAcquisitionRequestQueue(f.dbPath);
  f.cleanup(()=>queue.close());
  const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)});
  for(let turn=0;turn<30&&!f.added.length;turn++){
    f.setClock(at);
    const inspected=f.inspected.length;
    await worker.runOnce();
    assert.ok(f.inspected.length-inspected<=5);
    const result=queue.getResult(f.requestId);
    if(result?.nextDueMs>at+60000)break;
    at=Math.max(at+15000,result?.nextDueMs??0);
  }
  const mirrors=new Set(f.inspected.filter(id=>[a.guid,b.guid].includes(id)));
  const disputed=['false-ad','swapped'].includes(mode);
  if(disputed)assert.deepEqual([...mirrors],[a.guid,b.guid]);
  else assert.ok(mirrors.size<=1);
  if(['size','title','group','false-ad','prefix-false','prefix-size','prefix-title','prefix-same-index'].includes(mode)){
    assert.deepEqual(f.added,[]);
    return;
  }
  assert.equal(f.added.length,1);
  if(disputed)assert.deepEqual(f.added,[b.guid]);
  else assert.deepEqual([...mirrors],[weak?b.guid:a.guid]);
  if(prefix && weak)assert.equal(f.inspected.filter(id=>id===b.guid).length,1);
  assert.equal(f.acquisitions.getAttempt(1).torrentHash,f.records.at(mode==='other'?-2:-1).metadata.hash);
  f.reopen();
  await f.runStart(1);
  assert.deepEqual(f.started,f.added);
});

for(const exact of [true,false])test('a strict subscription keeps exact group precedence, matching group '+exact,async t=>{
  const indexerIds=sources(100),items=population(100,indexerIds);
  const calls=[];
  const f=await fixture(t,{native:true,feed:true,episodes:3,requested:[1,2,3],owned:[1,2],indexerIds,items,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        calls.push(input);
        return Response.json(new URL(url).searchParams.get('query')==='Example 03'?
          rows.map(row=>({...row,downloadUrl:row.downloadUrl.replace('/3/','/'+row.indexerId+'/')})):[]);
      }})});
  f.detail.format='TV Series';
  f.requests.updateReleasePreference(f.requestId,0,{group:exact?'Group199':'Other',strict:true,
    audio:'japanese',resolution:1080,knownEpisodeIds:[1001,1002,1003],createdMs:NOW-50000},NOW-50000);
  f.reopen();
  const result=await f.run({pass:1,candidateRound:0});
  assert.ok(calls.length && calls.every(input=>input.subscription?.strict&&input.includeRemaining&&input.remainingRound===0));
  if(!exact)assert.equal(result.reason,'preferred_group_wait');
  assert.deepEqual(f.added,exact?['offer99']:[]);
  if(exact){f.reopen();await f.runStart(1);}
  assert.deepEqual(f.started,f.added);
});

for(const [size,mode] of [
  ...['covered','disputed','both','split','wrong','withdrawn','all-bad'].map(m=>[m==='split'?31:32,m]),
  [76,'disputed'],[77,'disputed'],[77,'wrong'],[77,'withdrawn'],[77,'all-bad'],[78,'first']
])
test('independent mirror pairs keep their own evidence across a watch restart: '+size+' '+mode,async t=>{
  const indexerIds=sources(size),items=population(size,indexerIds);
  const [a,b,c,d]=items.slice(-4);
  Object.assign(b,{title:a.title,fileSize:a.fileSize});
  Object.assign(c,{title:d.title,fileSize:d.fileSize});
  a.seeders=8;
  b.seeders=7;
  if(mode==='both'||mode==='first')b.names=['[Group128] Example - 03.mkv'];
  if(mode==='wrong')d.names=['[Group131] Example S02E03.mkv'];
  let withdrawn=false;
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],indexerIds,items,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        if(new URL(url).searchParams.get('query')!=='Example')return Response.json([]);
        const first=mode==='covered'?f.records.at(-4).metadata.hash:
          mode==='both'||mode==='first'?f.records.at(-3).metadata.hash:'a'.repeat(40);
        const second=mode==='all-bad'||mode==='first'?'b'.repeat(40):f.records.at(-1).metadata.hash;
        return Response.json(rows.map(row=>({...row,
          downloadUrl:row.downloadUrl.replace('/3/','/'+row.indexerId+'/'),
          ...(row.guid===a.guid||row.guid===b.guid?{infoHash:first}:{}),
          ...(row.guid===c.guid||row.guid===d.guid?{infoHash:second}:{}),
          ...(withdrawn && row.guid===d.guid?{seeders:0}:{})})));
      }})});
  f.detail.format='TV Series';
  let at=NOW;
  for(let turn=0;turn<45 && !f.added.length;turn++){
    if(turn)f.reopen();
    f.setClock(at);
    const queue=openAcquisitionRequestQueue(f.dbPath);
    const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)});
    const before=f.inspected.length;
    try{
      await worker.runOnce();
      assert.ok(f.inspected.length-before<=5);
      if(mode==='withdrawn' && f.inspected.includes(c.guid))withdrawn=true;
      const result=queue.getResult(f.requestId);
      if(result?.nextDueMs>at+60000)break;
      at=Math.max(at+15000,result?.nextDueMs??0);
    }finally{queue.close();}
  }
  assert.ok(f.inspected.includes(a.guid) && f.inspected.includes(c.guid));
  if(mode==='covered')assert.ok(!f.inspected.includes(b.guid));
  if(mode==='withdrawn')assert.ok(withdrawn && !f.inspected.includes(d.guid));
  if(['wrong','withdrawn','all-bad'].includes(mode)){
    assert.deepEqual(f.added,[]);
    return;
  }
  assert.deepEqual(f.added,[mode==='both'||mode==='first'?b.guid:d.guid]);
  if(mode==='both')assert.ok(!f.inspected.includes(d.guid));
  f.reopen();
  await f.runStart(1);
  assert.deepEqual(f.started,f.added);
});

for(const mode of ['targeted','broad','prefix','full','reorder','restore','gone','changed','unchanged','ordinary','wrong-season','withdrawn','bad-subs','bad-hash','same-source','ambiguous'])
test('only a verified conflict permits an independent later watch source: '+mode,async t=>{
  // Four ordinary replies. The first source is inspected on a saved
  // page and the second is outside the last query's first 25 entries.
  const crowded=['full','reorder','restore','gone','changed'].includes(mode);
  const indexerIds=[3,4,5],items=population(crowded?102:27,indexerIds);
  const first=items[crowded?76:0],last=items.at(-1);
  if(mode==='full')Object.assign(first,{title:last.title,fileSize:last.fileSize});
  let resumed=false;
  if(mode==='same-source')first.indexerId=last.indexerId;
  if(mode==='wrong-season')last.names=['[Group126] Example S02E03.mkv'];
  if(mode==='bad-subs')last.names=['[Group126] Example - 03 [English Signs Only].mkv'];
  if(mode==='ordinary')items[7].names=['[Group107] Example - 03.mkv'];
  const terms=new Map();
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],
    indexerIds,items,aliases:['Example','Alternate Example'],
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        const term=new URL(url).searchParams.get('query');
        if(!terms.has(term))terms.set(term,terms.size);
        const hash=mode==='unchanged'?f.records[0].metadata.hash:
          mode==='bad-hash'?'b'.repeat(40):f.records.at(-1).metadata.hash;
        const current=rows.filter((row,i)=>terms.get(term)===(crowded?Math.min(3,Math.floor(i/25)):
          i===0 && mode!=='prefix'?(mode==='broad'?2:0):3));
        if(resumed && mode==='reorder')current.reverse();
        return Response.json(current.filter(row=>!(resumed && mode==='gone' && row.guid===last.guid))
          .map(row=>({...row,downloadUrl:row.downloadUrl.replace('/3/','/'+row.indexerId+'/'),
            infoHash:resumed && row.guid===last.guid && mode==='changed'?'c'.repeat(40):
              row.guid===first.guid && !(resumed && mode==='restore') || row.guid===last.guid ||
              mode==='ambiguous' && row.guid===items[1].guid?hash:
              f.records[Number(row.guid.slice(5))].metadata.hash,
            ...(mode==='withdrawn' && f.inspected.length && row.guid===last.guid?{seeders:0}:{})})));
      }})});
  f.detail.format='TV Series';
  let at=NOW;
  for(let turn=0;turn<(crowded?56:15) && !f.added.length;turn++){
    if(turn)f.reopen();
    if(f.inspected.includes(first.guid))resumed=true;
    f.setClock(at);
    const queue=openAcquisitionRequestQueue(f.dbPath);
    const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)});
    const before=f.inspected.length;
    try{
      await worker.runOnce();
      assert.ok(f.inspected.length-before<=5);
      const result=queue.getResult(f.requestId);
      if(result?.nextDueMs>at+60000)break;
      at=Math.max(at+15000,result?.nextDueMs??0);
    }finally{queue.close();}
  }
  assert.ok(f.inspected.includes(first.guid));
  const winner=mode==='ordinary'?items[7]:['targeted','broad','prefix','full','reorder','restore'].includes(mode)?last:null;
  assert.deepEqual(f.added,winner?[winner.guid]:[]);
  if(['ordinary','unchanged','withdrawn','same-source','ambiguous'].includes(mode))
    assert.ok(!f.inspected.includes(last.guid));
  if(winner){
    assert.equal(f.inspected.length,new Set(f.inspected).size);
    f.reopen();
    await f.runStart(1);
  }
  assert.deepEqual(f.started,f.added);
});

for(const mode of ['first','second','reorder','restore','withdraw','changed','same','third','bad','wrong','subs','ordinary','unknown'])
test('independent broad tail sources after ordinary watch inspection: '+mode,async t=>{
  const indexerIds=[3,4,5], items=population(56,indexerIds);
  const first=items[28], last=items[55];
  if(mode==='first'){
    first.names=['[Group128] Example - 03.mkv'];
    last.names=['[Group155] Example - 02.mkv'];
  }
  if(mode!=='same')[items[53].indexerId,last.indexerId]=[last.indexerId,items[53].indexerId];
  if(mode==='wrong')last.names=['[Group155] Example S02E03.mkv'];
  if(mode==='subs')last.names=['[Group155] Example - 03 [English Signs Only].mkv'];
  if(mode==='ordinary')items[12].names=['[Group112] Example - 03.mkv'];
  let resumed=false;
  const terms=new Map();
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],items,indexerIds,
    aliases:['Example','Alternate Example'],prediction:mode!=='unknown',
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        const term=new URL(url).searchParams.get('query');
        if(!terms.has(term))terms.set(term,terms.size);
        const hash=mode==='first'?f.records[28].metadata.hash:
          mode==='bad'?'c'.repeat(40):f.records[55].metadata.hash;
        // Two short targeted replies, then two broad terms with a pair in their tails.
        const current=rows.filter((row,i)=>terms.get(term)===(i<2?i:i<29?2:3));
        if(resumed && mode==='reorder')current.reverse();
        return Response.json(current.filter(row=>!(resumed && mode==='withdraw' && row.guid===last.guid))
          .map(row=>{
            const i=Number(row.guid.slice(5));
            let infoHash=f.records[i].metadata.hash;
            if(i===28 && !(resumed && mode==='restore') || i===55 || mode==='third' && i===27)infoHash=hash;
            if(i===55 && resumed && mode==='changed')infoHash='d'.repeat(40);
            return {...row,infoHash,downloadUrl:row.downloadUrl.replace('/3/','/'+row.indexerId+'/')};
          }));
      }})});
  f.detail.format='TV Series';
  let at=NOW;
  for(let turn=0;turn<35 && !f.added.length;turn++){
    if(turn)f.reopen();
    resumed=f.inspected.includes(first.guid);
    f.setClock(at);
    const queue=openAcquisitionRequestQueue(f.dbPath);
    const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:args=>f.run(args)});
    const before=f.inspected.length;
    try{
      await worker.runOnce();
      assert.ok(f.inspected.length-before<=5);
      const result=queue.getResult(f.requestId);
      if(result?.nextDueMs>at+60000)break;
      at=Math.max(at+15000,result?.nextDueMs??0);
    }finally{queue.close();}
  }
  const winner=mode==='ordinary'?items[12]:mode==='first'?first:
    ['second','reorder','restore'].includes(mode)?last:null;
  assert.deepEqual(f.added,winner?[winner.guid]:[]);
  if(['ordinary','same','third'].includes(mode))assert.ok(!f.inspected.includes(first.guid));
  if(['second','reorder','restore','changed','withdraw'].includes(mode))assert.ok(resumed);
  if(winner){
    assert.equal(new Set(f.inspected).size,f.inspected.length);
    f.reopen();
    await f.runStart(1);
  }
  assert.deepEqual(f.started,f.added);
});

for(const [n,mode] of [
  [101,'reordered'],[101,'spare'],[102,'full'],[102,'prior'],[102,'busy'],[102,'stale'],[102,'denied'],[103,'early'],[104,'two'],
  [104,'prefix'],[104,'first-good'],[101,'withdraw'],[102,'changed'],
  [104,'subs'],[104,'bad'],[150,'capacity'],[150,'empty']])
test('deferred watch pair '+n+' '+mode,async t=>{
  const indexerIds=[3,4,5], items=population(n,indexerIds);
  // Two single-row targeted replies. Each broad term then has at most
  // 25 listings per indexer. The ordinary pool ends on 49, 50 or 1.
  const boundary=n===150?76:52;
  const first=items[51], last=items.at(-1);
  if(mode==='empty'||mode==='denied')last.names=['[Group249] Example - 02.mkv'];
  if(first.indexerId===last.indexerId)[items[n-2].indexerId,last.indexerId]=[last.indexerId,items[n-2].indexerId];
  const extra=mode==='prefix'?4:50;
  if(mode==='first-good')last.names=['[Group203] Example - 02.mkv'];
  if(mode==='first-good')items[n-2].names=['[Group202] Example - 03.mkv'];
  if(mode==='subs')last.names=['[Group'+(100+n-1)+'] Example - 03 [English Signs Only].mkv'];
  let resumed=false;
  const terms=new Map();
  const f=await fixture(t,{native:true,episodes:3,requested:[1,2,3],owned:[1,2],items,indexerIds,
    aliases:['Example','Alternate Example'],prediction:true,
    searchWith:(input,rows)=>searchReleaseCandidates({...input,indexerIds,includeProxyUrl:true,
      apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
        const term=new URL(url).searchParams.get('query');
        if(!terms.has(term))terms.set(term,terms.size);
        if(mode==='reordered' && resumed)rows=[...rows.slice(0,52),...rows.slice(52).reverse()];
        return Response.json(rows.filter((row,i)=>terms.get(term)===(i<2?i:i<boundary?2:3))
          .filter(row=>!(resumed && mode==='withdraw' && row.guid===last.guid))
          .map(row=>{
            const i=Number(row.guid.slice(5));
            let infoHash=f.records[i].metadata.hash;
            if(n===150 && i>=51 && i<76)infoHash=f.records[i+74].metadata.hash;
            else if(i===51 || i===n-1)infoHash=mode==='bad'?'a'.repeat(40):f.records[n-1].metadata.hash;
            if(i===extra && n===104)infoHash=f.records[n-2].metadata.hash;
            if(i===n-1 && resumed && mode==='changed')infoHash='d'.repeat(40);
            return {...row,infoHash,downloadUrl:row.downloadUrl.replace('/3/','/'+row.indexerId+'/')};
          }));
      }})});
  f.detail.format='TV Series';
  let at=NOW, ended=false, deadline=null;
  for(let turn=0;turn<80 && !f.added.length;turn++){
    if(turn)f.reopen();
    resumed=f.inspected.length>=n-2;
    f.setClock(at);
    const queue=openAcquisitionRequestQueue(f.dbPath);
    const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,processRequest:async args=>{
      const outcome=await f.run(mode==='busy'?{...args,idleWindow:()=>false}:args);
      if(mode==='stale' && outcome.remainingWindow?.length===3)at+=285000;
      return outcome;
    }});
    const before=f.inspected.length;
    try{
      await worker.runOnce();
      assert.ok(f.inspected.length-before<=5);
      const result=queue.getResult(f.requestId);
      if(n<=102 && result.reason==='candidate_window_exhausted' && result.nextDueMs>at &&
          queue.getCandidateWindow(f.requestId)?.length===3){
        deadline=at+60000;
        assert.equal(result.nextDueMs,deadline);
        if(mode==='prior'){
          const {requestId}=f.requests.submit({requesterId:1,requestKey:'prior',nowMs:at,
            intent:{state:'ready',anidbId:400,kind:'series',monitorFuture:false,episodeIds:[9011]}});
          const claim=queue.claimNext({priorityRequestId:requestId,nowMs:at});
          queue.recordResult({...claim,state:'held',reason:'request_fully_available',checkedMs:at});
          const candidate={indexerId:7,guid:'prior'},hash='1'.repeat(40);
          const ledger=f.acquisitions;
          const {attemptId}=ledger.reserve({requestId,candidate,episodeIds:[9011],nowMs:at});
          ledger.bindPreparedTorrent({attemptId,candidate,hash,nowMs:at});
          ledger.recordFilePlan({attemptId,hash,plannedFiles:[{name:'1.mkv',size:10,episodeIds:[9011]}],nowMs:at});
          ledger.beginDispatch({attemptId,nowMs:at});
          assert.equal(ledger.recordTorrent({attemptId,hash,nowMs:at}).state,'torrent_observed');
        }
        if(['prior','busy','stale','spare','full','denied'].includes(mode)){
          at+=14999;
          f.setClock(at);
          assert.equal((await worker.runOnce()).results.length,0);
          f.setClock(++at);
          const idle=await worker.runOnce();
          if(['prior','busy','stale'].includes(mode))assert.equal(idle.results.length,0);
          else{
            assert.equal(idle.results[0]?.spareDue,deadline);
            if(mode==='denied'){
              assert.ok(queue.getResult(f.requestId).nextDueMs>=deadline+3600000);
              ended=true;
              break;
            }
          }
        }
      }
      if(result?.nextDueMs>at+60000){ended=true;break;}
      at=Math.max(at+15000,result?.nextDueMs??0);
    }finally{queue.close();}
  }

  if(n<=102)assert.ok(deadline);
  if(mode==='denied')assert.ok(ended);
  const winner=['denied','withdraw','changed','subs','bad','empty'].includes(mode)?null:mode==='first-good'?items[n-2]:last;
  assert.deepEqual(f.added,winner?[winner.guid]:[]);
  if(winner){
    assert.equal(new Set(f.inspected).size,f.inspected.length);
    f.reopen();
    await f.runStart(mode==='prior'?2:1);
  }
  assert.deepEqual(f.started,f.added);
});
