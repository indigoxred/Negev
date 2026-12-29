import assert from 'node:assert/strict';
import test from 'node:test';
import { searchReleaseCandidates } from '../src/acquisition/prowlarr-search.mjs';
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';
import { compareReleases, primaryPackTitle } from '../src/acquisition/release-preference.mjs';

const config = { baseUrl: 'http://prowlarr.internal:9696', apiKey: 'synthetic-key', indexerIds: [7, 9] };

for(const count of [1001,6000])test('bounded six-indexer aggregate of '+count+' retains fair local selection',async()=>{
 const ids=[1,2,3,4,5,6];const data=Array.from({length:count},(_,i)=>({guid:'r'+i,indexerId:ids[i%6],title:'Example',size:1,protocol:'torrent'}));
 let calls=0;const result=await searchReleaseCandidates({...config,indexerIds:ids,query:'Example',extended:true,limit:200,
  fetchImpl:async()=>{calls++;return Response.json(data);}});
 assert.equal(result.state,'candidates');assert.equal(result.items.length,200);assert.equal(calls,1);
 assert.deepEqual(result.items.slice(0,12).map(x=>x.indexerId),[...ids,...ids]);
});
test('aggregate acceptance retains per-indexer, decoded-byte and every-row bounds',async()=>{
 const ids=[1,2,3,4,5,6],row=i=>({guid:'r'+i,indexerId:1,title:'Example',size:1,protocol:'torrent'});
 const overfull=Array.from({length:1001},(_,i)=>row(i));
 const malformed=Array.from({length:1001},(_,i)=>({...row(i),indexerId:ids[i%6]}));malformed.at(-1).seeders=-1;
 const oversized=Array.from({length:6000},(_,i)=>({...row(i),indexerId:ids[i%6],title:'x'.repeat(500)}));
 for(const data of [overfull,malformed,oversized])assert.deepEqual(await searchReleaseCandidates({...config,indexerIds:ids,query:'Example',extended:true,limit:200,
  fetchImpl:async()=>Response.json(data)}),{state:'unavailable'});
});
test('maximum configured indexer count still has a finite aggregate and local page bound',async()=>{
 const ids=Array.from({length:20},(_,i)=>i+1),data=ids.flatMap(indexerId=>Array.from({length:1000},(_,i)=>({guid:'r'+i,indexerId,title:'E',size:1,protocol:'torrent'})));
 assert.ok(Buffer.byteLength(JSON.stringify(data))<2000000);
 const result=await searchReleaseCandidates({...config,indexerIds:ids,query:'Example',extended:true,limit:200,fetchImpl:async()=>Response.json(data)});
 assert.equal(result.state,'candidates');assert.equal(result.items.length,200);
 assert.deepEqual(result.items.slice(0,20).map(x=>x.indexerId),ids);
});

test('manual search can inspect bounded additional result pages without changing the automatic cap',async()=>{
 const rows=Array.from({length:120},(_,i)=>({guid:`release-${i}`,indexerId:i%2?9:7,
   title:`Example ${i} 1080p`,size:1000,protocol:'torrent',seeders:20}));
 const result=await searchReleaseCandidates({...config,query:'Example',limit:100,extended:true,
   fetchImpl:async()=>Response.json(rows)});
 assert.equal(result.items.length,100);assert.equal(result.items[50].guid,'release-50');
 assert.equal((await searchReleaseCandidates({...config,query:'Example',limit:201,extended:true,
   fetchImpl:async()=>{throw Error('must not search');}})).state,'invalid_query');
});
test('manual paging covers the combined alias union without skipping each query tail',async()=>{
 const queryOrder=[];
 const discover=createRequestCandidateDiscovery({readRequest:()=>({id:1,status:'held',anidbId:42,kind:'series',episodeIds:[101]}),
   loadDetail:async()=>({state:'details',anidbId:42,page:1,total:1,complete:true,nextPage:null,title:'Example Anime',
     kind:'series',restricted:false,episodes:[{id:101,type:'Episode',number:1,title:'First'}]}),
   releaseQueries:async()=>['Other Official Name','Third Official Name'],pause:async()=>{},
   searchReleases:({query,limit=25})=>{
     if(!queryOrder.includes(query))queryOrder.push(query);
     return searchReleaseCandidates({...config,query,limit,extended:limit>50,
       fetchImpl:async()=>Response.json(Array.from({length:80},(_,i)=>({guid:`${query}:${i}`,indexerId:7,
         title:`Example Anime ${i}`,size:1000,protocol:'torrent',seeders:20})))});
   }});
 const ids=[];for(const resultOffset of [0,50,100,150]) {
   const page=await discover({requestId:1,interactive:true,resultOffset});assert.equal(page.state,'candidates',JSON.stringify(page));assert.equal(page.items.length,50);
   ids.push(...page.items.map(c=>c.guid));
 }
 const expected=[];for(let i=0;expected.length<200;i++)for(const q of queryOrder){expected.push(`${q}:${i}`);if(expected.length===200)break;}
 assert.deepEqual(ids,expected);assert.equal(new Set(ids).size,200);
});

test('trusted-filter indexer is preferred by identity while ordinary Nyaa remains eligible', async () => {
  const result = await searchReleaseCandidates({ ...config,
    trustedIndexerIds: [7], query: 'Example Anime',
    fetchImpl: async () => Response.json([
      { guid: 'trusted', indexerId: 7, title: 'Example 1080p',
        size: 1000, protocol: 'torrent', seeders: 8 },
      { guid: 'ordinary', indexerId: 9, title: 'Example 1080p',
        size: 1000, protocol: 'torrent', seeders: 20 },
    ]) });
  assert.deepEqual(result.items.map((item) => item.trusted), [true, undefined]);
  assert.deepEqual(await searchReleaseCandidates({ ...config,
    trustedIndexerIds: [12], query: 'Example Anime',
    fetchImpl: async () => { throw Error('network call'); } }),
  { state: 'invalid_query' });
});

test('uses only read-only search and returns unverified, sanitized candidates', async () => {
  let called;
  const result = await searchReleaseCandidates({ ...config, query: 'Example Anime', fetchImpl: async (url, init) => {
    called = { url, init };
    return { status: 200, text: async () => JSON.stringify([{
      guid: 'release-1', indexerId: 7, title: '[Group] Example Anime - 01', size: 12345,
      protocol: 'torrent', seeders: 4, downloadUrl: 'https://secret.invalid/torrent?key=private',
      magnetUrl: 'magnet:?xt=urn:btih:secret', infoHash: 'a'.repeat(40),
      selectionPolicy:{allowEnglishDub:true,allowUhd:true},
    }]) };
  } });
  const url = new URL(called.url);
  assert.equal(url.pathname, '/api/v1/search');
  assert.equal(url.searchParams.get('query'), 'Example Anime');
  assert.equal(url.searchParams.get('type'), 'search');
  assert.deepEqual(url.searchParams.getAll('indexerIds'), ['7', '9']);
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.has('apikey'), false);
  assert.equal(called.init.method, 'GET');
  assert.equal(called.init.redirect, 'manual');
  assert.equal(called.init.headers['X-Api-Key'], 'synthetic-key');
  assert.deepEqual(result, { state: 'candidates', items: [{
    guid: 'release-1', indexerId: 7, title: '[Group] Example Anime - 01', size: 12345,
    protocol: 'torrent', seeders: 4, evidence: 'unverified',
  }] });
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('private acquisition search retains only a Prowlarr proxy from its own result', async () => {
  const proxy = 'http://prowlarr.internal:9696/7/download?apikey=synthetic-key&link=abc123&file=Example';
  const result = await searchReleaseCandidates({ ...config, query: 'Example Anime',
    includeProxyUrl: true,
    fetchImpl: async () => Response.json([
      { guid: 'good', indexerId: 7, title: 'Example 01', size: 12345,
        protocol: 'torrent', seeders: 8, downloadUrl: proxy },
      { guid: 'bad', indexerId: 9, title: 'Example 02', size: 12345,
        protocol: 'torrent', seeders: 8, downloadUrl: 'https://evil.invalid/download' },
    ]) });
  assert.equal(result.items[0].proxyUrl, proxy);
  assert.equal(result.items[1].proxyUrl, undefined);
});

test('rejects unscoped indexer search and invalid input without a network call', async () => {
  const fetchImpl = async () => { throw Error('must not call'); };
  assert.deepEqual(await searchReleaseCandidates({ ...config, indexerIds: [], query: 'Example', fetchImpl }), { state: 'invalid_query' });
  assert.deepEqual(await searchReleaseCandidates({ ...config, query: 'x', fetchImpl }), { state: 'invalid_query' });
  assert.deepEqual(await searchReleaseCandidates({ ...config, query: 'x'.repeat(121), fetchImpl }), { state: 'invalid_query' });
});

test('holds failed or malformed responses rather than claiming no release exists', async () => {
  for (const response of [
    { status: 503 },
    { status: 200, text: async () => '{}' },
    { status: 200, text: async () => JSON.stringify([{ guid: '', indexerId: 7, title: 'Bad', size: 12 }]) },
    { status: 200, text: async () => JSON.stringify([{ guid: 'x', indexerId: 12, title: 'Other indexer', size: 12 }]) },
  ]) {
    assert.deepEqual(await searchReleaseCandidates({ ...config, query: 'Example', fetchImpl: async () => response }),
      response.status===503 ? {state:'unavailable',status:503} : {state:'unavailable'});
  }
});

test('empty successful result remains provisional because Prowlarr can hide search failures', async () => {
  const result = await searchReleaseCandidates({ ...config, query: 'Example', fetchImpl: async () => ({ status: 200, text: async () => '[]' }) });
  assert.deepEqual(result, { state: 'candidates', items: [], exhaustive: false });
});

test('multi-indexer aggregate may exceed the query limit without hiding valid results', async () => {
  const data = Array.from({ length: 30 }, (_, n) => ({ guid: `g${n}`,
    indexerId: n < 15 ? 7 : 9, title: `Release ${n}`, size: 100 + n,
    protocol: 'torrent' }));
  const result = await searchReleaseCandidates({ ...config, query: 'Example', limit: 25,
    fetchImpl: async () => Response.json(data) });
  assert.equal(result.state, 'candidates');
  assert.equal(result.items.length, 25);
});

test('accepts bounded Prowlarr magnet GUIDs from SubsPlease', async () => {
  const guid = `magnet:?xt=urn:btih:${'a'.repeat(810)}`;
  const item = { guid, indexerId: 9, title: 'Example Anime 01', size: 12345,
    protocol: 'torrent', seeders: 1 };
  const result = await searchReleaseCandidates({ ...config, query: 'Example Anime',
    fetchImpl: async () => Response.json([item]) });
  assert.equal(result.state, 'candidates');
  assert.equal(result.items[0].guid, guid);
  assert.deepEqual(await searchReleaseCandidates({ ...config, query: 'Example Anime',
    fetchImpl: async () => Response.json([{ ...item, guid: `magnet:${'a'.repeat(2100)}` }]) }),
  { state: 'unavailable' });
});

test('a large first indexer response does not hide candidates from a later indexer', async () => {
  const data = [7, 9].flatMap((indexerId) => Array.from({ length: 30 }, (_, n) => ({
    guid: `${indexerId}-${n}`, indexerId, title: `Release ${n}`, size: 100 + n,
    protocol: 'torrent' })));
  const result = await searchReleaseCandidates({ ...config, query: 'Example', limit: 5,
    fetchImpl: async () => Response.json(data) });
  assert.deepEqual(result.items.map((item) => item.indexerId), [7, 9, 7, 9, 7]);
  assert.deepEqual(result.items.map((item) => item.guid), ['7-0', '9-0', '7-1', '9-1', '7-2']);
});

test('an exact episode beyond the raw indexer page is retained and preferred', async () => {
  const data = Array.from({ length: 60 }, (_, n) => ({
    guid: `release-${n}`, indexerId: 7,
    title: n === 53 ? 'Example S01E01 1080p English Subs' :
      n === 54 ? 'Example S01E01 720p English Subs' :
        `Example S01E${String(n + 10).padStart(2, '0')} 1080p`,
    size: 1000 + n, protocol: 'torrent', seeders: n === 53 ? 50 : 5,
  }));
  const search = async (input) => searchReleaseCandidates({ ...config,
    query: 'Example 01', limit: 5, fetchImpl: async () => Response.json(data), ...input });
  const targeted = await search({ targetEpisodeNumber: 1 });
  assert.equal(targeted.state, 'candidates');
  assert.equal(targeted.items[0].guid, 'release-53');
  assert.equal(targeted.items[1].guid, 'release-54');
  const untargeted = await search({});
  assert.equal(untargeted.items[0].guid, 'release-0');
  assert.deepEqual(await search({ targetEpisodeNumber: 0 }), { state: 'invalid_query' });
});

test('bounded Auto retrieval preserves a late eligible pack and exact subscription before paging',async()=>{
 const data=Array.from({length:80},(_,i)=>({guid:'r'+i,indexerId:7,protocol:'torrent',
  title:'[Other] Example - 01 1080p',size:1000,seeders:12}));
 data.push({...data[0],guid:'wanted',title:'[Team] Example - 01 1080p'});
 data.push({...data[0],guid:'pack',title:'[Team] Example S01 01-12 Batch 1080p'});
 for (const [expected,params] of [['pack',{preferSeasonPack:true}],['wanted',{targetEpisodeNumber:1,
   subscription:{group:'Team',strict:true,resolution:1080,audio:'japanese'}}]]){
  const result=await searchReleaseCandidates({...config,query:'Example',...params,fetchImpl:async()=>Response.json(data)});
  assert.equal(result.items.length,25);
  assert.equal(result.items[0].guid,expected);
 }
});

for(const noise of ['Monster 01-12','Other Monster Complete 01-12']){
 test('a full advertised range survives both page limits among '+noise,async()=>{
  const episodes=Array.from({length:74},(_,i)=>({id:1001+i,type:'Episode',number:i+1,title:'Episode '+(i+1)}));
  const detail={state:'details',anidbId:1539,page:1,total:74,episodeCount:74,title:'Monster',kind:'series',
   format:'TV Series',restricted:false,complete:true,nextPage:null,episodes,airDate:'2004-04-07',endDate:'2005-09-28'};
  const request={id:12,requesterId:1,status:'held',kind:'series',anidbId:1539,episodeIds:episodes.map(e=>e.id)};
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>detail,
    now:()=>Date.parse('2026-12-27'),pause:async()=>{},searchReleases:input=>{
     const row={protocol:'torrent',size:10000,indexerId:7,seeders:60};
     const data=Array.from({length:55},(_,i)=>({...row,guid:input.query+i,title:'[Team'+i+'] '+noise+' [1080p]'}));
     data.push({...row,guid:'full',title:'[Target] Monster 01 ~ 74 Complete [1080p]',seeders:14});
     data.push({...row,guid:'weak',title:'[Low] Monster 01-74 Complete [480p]',seeders:14});
     return searchReleaseCandidates({...config,...input,fetchImpl:async()=>Response.json(data)});
    }});
  const result=await discover({requestId:12,searchTargetEpisodeId:1001});
  assert.equal(result.state,'candidates');
  assert.equal(result.items[0].guid,'full');
  assert.equal(result.items.length,50);
 });
}

test('Auto keeps a short standalone title ahead of unrelated packs before both caps',async()=>{
  const episodes=Array.from({length:74},(_,i)=>({id:1001+i,type:'Episode',number:i+1,title:'Episode '+(i+1)}));
  const detail={state:'details',anidbId:1539,page:1,total:74,episodeCount:74,title:'Monster',kind:'series',
    format:'TV Series',restricted:false,complete:true,nextPage:null,episodes,airDate:'2004-04-07',endDate:'2005-09-28'};
  const request={id:12,requesterId:1,status:'held',kind:'series',anidbId:1539,episodeIds:episodes.map(e=>e.id)};
  const noise=['Re:Monster','This Monster Wants To Eat Me','Monster Musume','Other & Monster Season','[Monster] Example'];
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>detail,
    now:()=>Date.parse('2026-12-27'),pause:async()=>{},searchReleases:input=>{
      const row={protocol:'torrent',size:10000,indexerId:7,seeders:190};
      const data=Array.from({length:60},(_,i)=>({...row,guid:input.query+i,
        title:noise[i%noise.length]+' Complete [BD1080p]',primaryTitleHint:true,titleHintMatch:true}));
      data.push({...row,guid:'full',title:'[Team] Monster [Dual Audio 10bit BD1080p][HEVC-x265]',seeders:20});
      data.push({...row,guid:'soft',title:'[Team] Monster 01-74 Complete [480p]',seeders:99});
      data.push({...row,guid:'dead',title:'[Other] Monster 01-74 [BD1080p]',seeders:2});
      return searchReleaseCandidates({...config,...input,fetchImpl:async()=>Response.json(data)});
    }});
  const result=await discover({requestId:12,searchTargetEpisodeId:1001});
  assert.equal(result.state,'candidates');
  assert.equal(result.items[0].guid,'full');
  assert.equal(result.items.length,50);
  assert.ok(result.items.slice(1).every(item=>!item.primaryTitleHint));
});

test('primary-title hints use trusted labels and cannot overrule supply or quality',()=>{
  const scope={titles:['Monster','モンスター'],season:1};
  for (const title of ['Monster (2004) 01 ~ 74 + Extra','[Team] Monster [Dual Audio]',
    'Monster.S01.1080p','[Team] Monster BD1080p','Monster_WEB-DL1080p','モンスター Complete BD1080p']) assert.ok(primaryPackTitle(title,scope),title);
  for (const title of ['Re:Monster','Trailer for Monster','Monster Hunter','[Monster] Other',
    'Monster S02','Monster Season 2','Monster (2004) S02 1080p','Monster Complete Season 2','Monster #8']) assert.ok(!primaryPackTitle(title,scope),title);
  const good={title:'[Group] Example 1080p',seeders:11,size:1000};
  for(const bad of [{...good,seeders:2},{...good,seeders:3},{...good,title:'Example 480p'}])
    assert.ok(compareReleases(good,{...bad,primaryTitleHint:true},{preferSeasonPack:true})<0);
});

test('a crowded page retains an eligible primary pack without placing it above stronger contenders',async()=>{
  const episodes=Array.from({length:74},(_,i)=>({id:1001+i,type:'Episode',number:i+1,title:'Episode '+(i+1)}));
  const detail={state:'details',anidbId:1539,page:1,total:74,episodeCount:74,title:'Monster',kind:'series',
    format:'TV Series',restricted:false,complete:true,nextPage:null,episodes,airDate:'2004-04-07',endDate:'2005-09-28'};
  const request={id:12,requesterId:1,status:'held',kind:'series',anidbId:1539,episodeIds:episodes.map(e=>e.id)};
  for(const [count,seeders,quality,partial] of [[65,5,'BD1080p'],[65,12,'1080p'],[30,4,'BD1080p'],
    [65,2,'BD1080p'],[65,8,'1080p',true],[65,2,'1080p',true]]){
    const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>detail,
      now:()=>Date.parse('2026-12-27'),pause:async()=>{},searchReleases:input=>{
        const row={protocol:'torrent',size:10000,indexerId:7,seeders:160};
        const data=Array.from({length:count},(_,i)=>({...row,guid:input.query+i,
          title:'[T'+i+'] Re:Monster Complete [BD1080p]'}));
        if(partial)data.unshift({...row,guid:'partial',title:'[Other] Monster 01-12 [BD1080p]',seeders:200});
        data.push({...row,guid:'wanted',title:'[Team] Monster '+(partial?'01-74':'Complete')+' ['+quality+']',seeders});
        return searchReleaseCandidates({...config,...input,fetchImpl:async()=>Response.json(data)});
      }});
    const result=await discover({requestId:12,searchTargetEpisodeId:1001});
    assert.equal(result.items.length,50);
    if(partial)assert.equal(result.items[0].guid,'partial');
    else assert.ok(result.items[0].title.includes('Re:Monster'));
    assert.equal(result.items.filter(x=>x.guid==='wanted').length,seeders>=3?1:0);
  }
});

test('retaining an explicit full range preserves the only other primary at the end of a full page',async()=>{
  const data=['[A] Re:Example [BD1080p]','[B] Re:Example [BD1080p]','[C] Example 01-04 [1080p]',
    '[D] Example 01-12 [1080p]'].map((title,i)=>({title,seeders:[100,90,70,8][i],
    indexerId:7,guid:String(i),protocol:'torrent',size:1000}));
  const result=await searchReleaseCandidates({...config,indexerIds:[7],query:'Example',limit:3,
    preferSeasonPack:true,packWindow:{titles:['Example'],count:12,season:1},
    fetchImpl:async()=>Response.json(data)});
  assert.deepEqual(result.items.map(x=>x.guid).sort(),['0','2','3']);
});

test('primary pack recall preserves indexer counts, strict subscriptions and episode browsing',async()=>{
  const page=[];
  for(const indexerId of [7,9]){
    for(let n=0;n<15;n++) page.push({indexerId,guid:indexerId+'-'+n,protocol:'torrent',size:1000,
      title:'[Group] Re:Example S01 [BD1080p]',seeders:120-n});
    page.push({indexerId,guid:indexerId+'-primary',protocol:'torrent',size:1000,
      title:'[Other] Example S01 [1080p]',seeders:5});
  }
  const run=extra=>searchReleaseCandidates({...config,indexerIds:[7,9],query:'Example',limit:6,
    fetchImpl:async()=>Response.json(page),...extra});
  const packs={preferSeasonPack:true,packWindow:{titles:['Example'],count:12,season:1}};
  const normal=await run(packs);
  assert.deepEqual(normal.items.map(x=>x.guid),['7-0','9-0','7-1','9-1','7-primary','9-primary']);
  for(const extra of [{},{...packs,subscription:{group:'Group',strict:true,resolution:1080}}]){
    const result=await run(extra);
    assert.deepEqual(result.items.map(x=>x.guid),['7-0','9-0','7-1','9-1','7-2','9-2']);
  }
});

test('a completed residual sweep retains missing singles inside each indexer share without replacing packs',async()=>{
 const page=[];
 for(const id of [7,9]){
  for(let i=0;i<35;i++)page.push({guid:id+'-'+i,indexerId:id,protocol:'torrent',size:1000,seeders:80-i,title:'[Team] Example S02E02 [1080p]'});
  for(const [suffix,episode,seeders] of [['pack','01-13',4],['low','03',2],['wrong','S01E03',20],['wanted',id===7?'01':'03',8]])
   page.push({guid:id+'-'+suffix,indexerId:id,protocol:'torrent',size:1000,seeders,title:'[Other] Example '+(episode.startsWith('S')?episode:'- '+episode)+' [1080p]'});
 }
 const packWindow={titles:['Example'],count:13,season:2,missingNumbers:[1,3],outsideNumbers:[2,4,5,6,7,8,9,10,11,12,13]};
 for(const indexerIds of [[7,9],[9,7]])for(const strict of [true,false]){
 const result=await searchReleaseCandidates({...config,indexerIds,query:'Example',limit:50,preferSeasonPack:true,packWindow,
  ...(strict?{subscription:{group:'Team',strict:true,resolution:1080}}:{}),fetchImpl:async()=>Response.json(page)});
 for(const id of indexerIds){
  const rows=result.items.filter(i=>i.indexerId===id);
  assert.equal(rows.length,25);
  assert.equal(rows.some(r=>r.guid===id+'-wanted'),!strict);
  assert.equal(rows.some(r=>r.guid===id+'-pack'),!strict);
  assert.ok(rows.every(r=>!r.guid.endsWith('-low')));
 }
 }
});

test('a missing episode keeps a matching installment alongside a stronger ambiguous hit',async()=>{
 for(const prefix of ['','1st Season - ','Season 1 - ','S01E']){
  const items=Array.from({length:70},(_,i)=>({guid:'owned'+i,title:'[Team] Northern Skies 2nd Season - 02 [1080p]',seeders:200-i}));
  items.push({guid:'competitor',title:'[Team] Northern Skies '+(prefix||'- ')+'03 [1080p]',seeders:300},
    {guid:'missing',title:'[Other] Northern Skies 2nd Season - 03 [1080p]',seeders:13});
  const result=await searchReleaseCandidates({...config,indexerIds:[7],query:'Northern Skies',limit:50,
    preferSeasonPack:true,packWindow:{titles:['Northern Skies 2nd Season','Northern Skies'],season:2,count:13,missingNumbers:[1,3],outsideNumbers:[2]},
    fetchImpl:async()=>Response.json(items.map(i=>({...i,protocol:'torrent',indexerId:7,size:1000})))});
  assert.ok(result.items.some(i=>i.guid==='missing'),prefix||'bare');
  assert.ok(result.items.some(i=>i.guid==='competitor'));
 }
});

test('duplicate ranges cannot crowd out a distinct extended run before either cap',async()=>{
 for(const buckets of [1,3])for(const earlier of ['S01 (01-12)','(329-341)','(001-367)','329-341','001-367','[329-341]','(329–341)','S01E01-E12','S01 01-12']){
  const episodes=Array.from({length:14},(_,i)=>({id:1001+i,type:'Episode',number:i+1,title:'Episode '+(i+1)}));
  const detail={state:'details',anidbId:42,page:1,total:14,episodeCount:14,title:'Northern Skies (2018)',kind:'series',
    format:'TV Series',restricted:false,complete:true,nextPage:null,episodes,airDate:'2018-01-01',endDate:'2018-12-31'};
  const request={id:12,requesterId:1,status:'held',kind:'series',anidbId:42,episodeIds:[1013,1014]};
  const row={protocol:'torrent',size:15761540389,indexerId:7};
  const data=Array.from({length:104},(_,i)=>({...row,guid:'old'+i,seeders:190-i,
    title:'[Team'+i+'] Northern Skies '+earlier+' [1080p BD HEVC]'}));
  for(const [guid,stem,suffix,seeders] of [
    ['dead','Northern Skies','1080p',2],['low','Northern Skies','480p',88],
    ['movie','Northern Skies','1080p Movie',87],['foreign','Another Show','1080p',86]
  ])data.push({...row,guid,title:'[Team] '+stem+' (317-367) ['+suffix+']',seeders});
  data.push({...row,guid:'clip',title:'[PV01] Northern Skies (317-367) [1080p BD HEVC]',seeders:28});
  data.push({...row,guid:'huge',title:'[Other] Northern Skies (315-367) [10bit BD1080p][HEVC-x265]',seeders:11,size:122*1024**3});
  data.push({...row,guid:'range',title:'[DB] Northern Skies (317-367) [10bit BD1080p][HEVC-x265]',seeders:3});
  let calls=0;
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>detail,
    now:()=>Date.parse('2026-12-27'),pause:async()=>{},searchReleases:input=>{
      const slot=calls++%buckets;
      return searchReleaseCandidates({...config,...input,fetchImpl:async()=>Response.json(data.filter((_,i)=>i%buckets===slot))});
    }});
  const result=await discover({requestId:12,searchTargetEpisodeId:1013});
  assert.equal(result.state,'candidates',result.reason);assert.equal(result.items.length,50);
  assert.ok(result.items.some(i=>i.guid==='range'),earlier+' '+buckets+' '+calls);
  assert.ok(result.items.every(i=>i.guid.startsWith("old")||["range","huge","clip"].includes(i.guid)));
  assert.equal(new Set(result.items.map(i=>i.guid)).size,50);
 }
});

test('Auto compares equal mirrors and distinct content through real search, cached continuation and final recheck',async()=>{
 const {createAcquisitionRequestProcessor}=await import('../src/acquisition/acquisition-request-processor.mjs');
 for(const count of [1,12])for(const variant of ['tie','byte','peers','predicted byte','predicted peers','unverified byte','unverified peers']){
   const episodes=Array.from({length:count},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Chapter '+(i+1),airDate:'2025-05-02'}));
   const detail={anidbId:42,title:'Northern Skies',kind:'series',format:'TV Series',restricted:false,complete:true,page:1,
     nextPage:null,state:'details',total:count,episodeCount:count,airDate:'2025-05-01',endDate:'2025-05-03',episodes};
   const episodeIds=episodes.map(e=>e.id);
   const request={id:12,requesterId:1,status:'held',kind:'series',anidbId:42,episodeIds,monitorFuture:false};
   const data=Array.from({length:9},(_,i)=>({guid:'mirror-'+i,indexerId:7,protocol:'torrent',size:count*100000000,seeders:10,
     infoHash:(i===8?'b':'a').repeat(40),title:'[Group'+i+'] Northern Skies '+(count===1?'- 01':'Complete 01-12')+' [1080p]'}));
   if(variant.includes('byte'))data[8].size++;
   if(variant.includes('peers')){data.forEach(row=>row.seeders=12);data[8].seeders=11}
   let calls=0,picked;
   const seen=[];
   const base={readRequest:()=>request,loadDetail:async()=>detail,now:()=>Date.parse('2026-12-27')};
   const discover=createRequestCandidateDiscovery({...base,pause:async()=>{},searchReleases:input=>searchReleaseCandidates({
     ...config,...input,includeProxyUrl:true,fetchImpl:async()=>{calls++;return Response.json(data)}})});
   const process=createAcquisitionRequestProcessor({...base,adaptive:true,preferRegisteredCorrespondence:true,requireReleasePolicy:true,
     preferShokoPreview:true,discoverCandidates:discover,previewCandidate:async({candidate:c})=>{
       seen.push(c.guid);
       const named=c.guid==='mirror-8';
       const preview={state:'preflight',requestId:12,anidbId:42,identityTitle:detail.title,completeSeason:count>1,episodeIds,
         shokoPreview:named&&!variant.startsWith('unverified')?'exact':'uncertain',torrentHash:c.infoHash,files:episodeIds.map((id,i)=>({name:(named?'Northern Skies ':'')+'S01E'+String(i+1).padStart(2,'0')+'.mkv',size:100000000,episodeIds:[id]}))};
       if(named&&variant.includes('byte'))preview.files[0].size++;
       if(named&&['byte','peers'].includes(variant))preview.correspondence={files:preview.files.map((file,i)=>({...file,anidbFileId:2000+i,state:'likely'}))};
       return preview;
     },submitCandidate:async input=>{picked=input;return {state:'stopped_observed',attemptId:7}}});
   let result,first;
   for(let pass=1;pass<=12&&!picked;pass++){
     const before=seen.length;
     result=await process({requestId:12,pass,candidateOffset:result?.nextCandidateOffset,candidateFingerprint:result?.nextCandidateFingerprint});
     first??=calls;
     assert.equal(calls,first);
     assert.ok(seen.length-before<=3);
   }
   assert.equal(calls>0,true);
   assert.ok(seen.slice(0,3).includes('mirror-8'),JSON.stringify({count,variant,seen}));
   assert.equal(picked?.candidate.guid,variant.startsWith('unverified')?'mirror-0':'mirror-8',JSON.stringify({count,seen,result}));
   assert.equal(picked.expectedHash,(variant.startsWith('unverified')?'a':'b').repeat(40));
   assert.deepEqual(picked.episodeIds,episodeIds);
 }
});
