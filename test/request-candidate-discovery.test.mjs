import assert from 'node:assert/strict';
import test from 'node:test';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';

const request = { id: 12, requesterId: 1, anidbId: 1234, kind: 'series',
  episodeIds: [1001], status: 'held' };
const detail = { state: 'details', anidbId: 1234, page: 1, total: 1,
  title: 'Canonical Anime', kind: 'series', restricted: false,
  complete: true, nextPage: null,
  episodes: [{ id: 1001, number: 1, type: 'Episode', title: 'First' }] };

test('identical simultaneous lookups share only the provider read and retain separate decisions', async () => {
  const decisions = [], reads = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: id => ({ ...request, id, requesterId: id }),
    loadDetail: async () => detail, pause: async () => {},
    recordDecision: entry => decisions.push(entry),
    searchReleases: async input => {
      reads.push(JSON.stringify(input));
      return {state:'candidates',items:[{indexerId:2,guid:'original',title:'Canonical Anime S01E01',seeders:5,evidence:'unverified'}]};
    }
  });
  const run = id => discover({requestId:id,searchTargetEpisodeId:1001});
  const [a,b] = await Promise.all([run(12),run(13)]);
  assert.deepEqual([a.requestId,b.requestId],[12,13]);
  assert.equal(a.items[0].guid,'original');
  a.items[0].guid = 'mutated';
  assert.equal(b.items[0].guid,'original');
  assert.equal((await run(14)).items[0].guid,'original');
  assert.equal(new Set(reads).size,2);
  assert.equal(reads.length,2);
  for(const [id,source] of [[12,[0,0]],[13,[0,1]],[14,[1,0]]]){
    const rows=decisions.filter(d=>d.requestId===id && d.stage==='query');
    assert.equal(rows.length,reads.length);
    for(const row of rows)assert.deepEqual(row.details.slice(2),source);
  }
  assert.deepEqual(decisions.filter(x=>x.stage==='search').map(x=>x.requestId).sort(),[12,13,14]);
});

test('a wake during a delayed provider reply prevents reuse of the stale reply', async () => {
  const delayed = Promise.withResolvers(), began = Promise.withResolvers();
  let calls = 0;
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail:async () => detail, pause:async()=>{},
    searchReleases:async () => {
      const first = ++calls === 1;
      if(first){began.resolve();await delayed.promise;}
      return {state:'candidates',items:[{indexerId:2,guid:first?'old':'new',title:'Canonical Anime S01E01',seeders:5,evidence:'unverified'}]};
    }
  });
  const run=()=>discover({requestId:12,searchTargetEpisodeId:1001});
  const old=run();
  await began.promise;
  discover.invalidateTitle(1234);
  const fresh=run();
  await new Promise(resolve=>setImmediate(resolve));
  delayed.resolve();
  const [prior,current]=await Promise.all([old,fresh]);
  assert.equal(current.items[0].guid,'new');
  assert.deepEqual((await run()).items.map(x=>x.guid),['new']);
  assert.equal(prior.reason,'release_search_incomplete');
  assert.equal(calls,3);
});

test('an overlapping failed read is forgotten and a different AniDB identity never shares a result', async () => {
  let calls=0, fail=true;
  const discover=createRequestCandidateDiscovery({
    readRequest:id=>({...request,id,anidbId:id===14?1235:1234}),loadDetail:async({anidbId})=>({...detail,anidbId}),
    pause:async()=>{},searchReleases:async()=>{
      calls++;
      if(fail)throw new Error('interrupted');
      return {state:'candidates',items:[{indexerId:2,guid:'new',title:'Canonical Anime S01E01',seeders:5,evidence:'unverified'}]};
    }
  });
  const run=id=>discover({requestId:id,searchTargetEpisodeId:1001});
  const failures=await Promise.all([run(12),run(13)]);
  assert.ok(failures.every(r=>r.reason==='release_search_unavailable'));
  assert.equal(calls,2);
  fail=false;
  assert.equal((await run(12)).items.length,1);
  assert.equal(calls,4);
  assert.equal((await run(14)).items.length,1);
  assert.equal(calls,6);
});

test('a rejected obsolete search cannot replace a newer season or send its remaining queries', async () => {
  const began=Promise.withResolvers(), delayed=Promise.withResolvers();
  let calls=0;
  const discover=createRequestCandidateDiscovery({
    readRequest:()=>request,loadDetail:async()=>detail,pause:async()=>{},
    searchReleases:async()=>{
      if (++calls===1) { began.resolve(); return delayed.promise; }
      return {state:'candidates',items:[]};
    }
  });
  const run=()=>discover({requestId:12,searchTargetEpisodeId:1001});
  const old=run(); await began.promise;
  discover.invalidateTitle(1234);
  delayed.reject(new Error('late error'));
  assert.equal((await old).reason,'release_search_incomplete');
  assert.equal(calls,1);
  await run();
  assert.equal(calls,3);
});

test('a waiter during title invalidation cannot repopulate a season window or affect other titles', async () => {
  let calls=0, generation=1;
  const began=Promise.withResolvers(), delayed=Promise.withResolvers();
  const roster=Array.from({length:12},(_,i)=>({id:1001+i,number:1+i,type:'Episode',title:'Regular'}));
  const discover=createRequestCandidateDiscovery({
    readRequest:id=>({...request,id,anidbId:id===51?1235:1234,episodeIds:roster.map(e=>e.id)}),
    loadDetail:async({anidbId})=>({...detail,anidbId,format:'TV Series',total:12,episodeCount:12,
      airDate:'2020-01-01',endDate:'2020-12-01',episodes:roster}),
    now:()=>1000,pause:async()=>{},
    searchReleases:async()=>{
      const g=generation;
      if(++calls===1){ began.resolve(); await delayed.promise; }
      return {state:'candidates',items:[{indexerId:1,guid:'v'+g,title:'Canonical Anime S01E01-E12 1080p',seeders:10,evidence:'unverified'}]};
    }
  });
  const run=requestId=>discover({requestId,searchTargetEpisodeId:1001});
  const old=run(12),waiting=run(13);
  await began.promise;
  const other=await run(51);
  generation=2; discover.invalidateTitle(1234);
  const next=await run(12);
  delayed.resolve();
  for (const res of await Promise.all([old,waiting])) assert.equal(res.reason,'release_search_incomplete');
  assert.equal(next.items[0].guid,'v2');
  const before=calls;
  assert.equal((await run(12)).items[0].guid,'v2');
  assert.equal(other.items[0].guid,'v1');
  assert.equal((await run(51)).items[0].guid,'v1');
  assert.equal(calls,before);
});

test('airing queries include bounded cour-neutral retrieval hints without approving another season',async()=>{
 const seen=[];
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,monitorFuture:true}),
  loadDetail:async()=>({...detail,title:'Canonical Anime (2026 2 Cour)'}),
  releaseQueries:()=>['Other Official Name (2026 2 Cour)'],pause:async()=>{},
  searchReleases:async({query})=>{
    seen.push(query);
    return {state:'candidates',items:query==='Canonical Anime'?[{indexerId:3,guid:'other-season',title:'Canonical Anime S01E01',seeders:1,evidence:'unverified'}]:[]};
  }});
 const result=await discover({requestId:12,searchTargetEpisodeId:1001});
 assert.ok(seen.includes('Canonical Anime')&&seen.includes('Other Official Name')&&seen.length<=16,JSON.stringify(seen));
 assert.ok(result.items.every(i=>i.evidence==='unverified'));
});

test('Auto can retrieve older standalone story releases behind noisy season results', async () => {
  const releases = Array.from({ length: 31 }, (_, i) => ({ indexerId: 7, guid: `noise-${i}`,
    title: `Canonical Anime S07E${String(i + 1).padStart(2, '0')} [BD 1080p]`, seeders: 1,
    evidence: 'unverified' }));
  releases.push({ indexerId: 7, guid: 'exact-story', title: 'Canonical Anime: Snow Day OVA [BD 1080p]',
    seeders: 9, evidence: 'unverified' });
  for (const [format, monitorFuture, isStory] of [
    ['OVA', false, true], ['Web', false, true], ['TV', false, false], ['Web', true, false],
  ]) {
    const limits = [];
    const discover = createRequestCandidateDiscovery({ readRequest: () => ({ ...request, monitorFuture }),
      loadDetail: async () => ({ ...detail, title: 'Canonical Anime: Snow Day', format }),
      pause: async () => {}, searchReleases: async ({ limit = 25 }) => {
        limits.push(limit);
        return { state: 'candidates', items: releases.slice(0, limit) };
      } });
    const result = await discover({ requestId: 12, searchTargetEpisodeId: 1001 });
    assert.equal(result.items.some(item => item.guid === 'exact-story' && item.evidence === 'unverified'), isStory, format);
    assert.ok(limits.length > 0 && limits.length <= 16 && limits.every(limit => limit === (isStory ? 50 : 25)));
  }
});

test('a single verified season remainder gets one bounded DVD pack search', async () => {
  const queries = [];
  const titles = Array.from({ length: 50 }, (_, i) => ({ indexerId: 9, guid: `wide-${i}`,
    title: `Canonical Anime 1080p Batch [${i}]`, seeders: 100, evidence: 'unverified' }));
  const discover = createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: [1001, 1002] }),
    loadDetail: async () => ({ ...detail, title: 'Canonical Anime (2009)', total: 2,
      airDate: '2009-01-01', endDate: '2009-01-08', episodes: [
      { ...detail.episodes[0], airDate: '2009-01-01' },
      { id: 1002, number: 2, type: 'Episode', title: 'Second', airDate: '2009-01-08' }] }),
    pause: async () => {}, searchReleases: async ({ query, targetEpisodeNumber }) => {
      queries.push(query);
      if (query !== 'Canonical Anime 01 DVD') return { state: 'candidates', items: titles };
      assert.equal(targetEpisodeNumber, 1);
      return { state: 'candidates', items: [{ indexerId: 9, guid: 'dvd', seeders: 3,
        title: 'Canonical Anime Season 1 + OVA [DVD]', evidence: 'unverified' },
        ...Array.from({ length: 49 }, (_, i) => ({ indexerId: 9, guid: `dead-${i}`,
          title: `Canonical Anime DVD Batch ${i}`, seeders: 0, evidence: 'unverified' }))] };
    },
  });
  const normal = await discover({ requestId: 12, searchTargetEpisodeId: 1001 });
  assert.ok(normal.items.every(item => item.guid !== 'dvd'));
  assert.ok(!queries.some(query => query.endsWith(' DVD')));
  const refined = await discover({ requestId: 12, searchTargetEpisodeId: 1001, refineResidual: true });
  assert.equal(refined.items.length, 50);
  const candidate = refined.items.find(item => item.guid === 'dvd');
  assert.equal(candidate?.sourceQuery, 'Canonical Anime 01 DVD');
  assert.equal(candidate.targetEpisodeId, 1001);
  assert.equal(candidate.evidence, 'unverified');
  assert.equal(queries.filter(query => query.endsWith(' DVD')).length, 1);
  assert.ok(!queries.includes('Canonical Anime (2009) 01 DVD'));
  assert.equal(refined.items.filter(item => item.guid.startsWith('wide-')).length, 49);
});

test('a failed optional DVD search keeps ordinary candidates and cannot prove an empty search', async () => {
  const run = includeCandidate => createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: [1001, 1002] }),
    loadDetail: async () => ({ ...detail, total: 2, airDate: '2009-01-01', endDate: '2009-01-08', episodes: [
      { ...detail.episodes[0], airDate: '2009-01-01' },
      { id: 1002, number: 2, type: 'Episode', title: 'Second', airDate: '2009-01-08' }] }),
    pause: async () => {}, searchReleases: async ({ query }) => {
      if (query.endsWith(' DVD')) throw new Error('Optional query failed');
      return { state: 'candidates', items: includeCandidate ? [{ indexerId: 9,
        guid: 'baseline', title: 'Canonical Anime 480p', seeders: 5, evidence: 'unverified' }] : [] };
    },
  })({ requestId: 12, searchTargetEpisodeId: 1001, refineResidual: true });
  const result = await run(true);
  assert.equal(result.state, 'candidates', JSON.stringify(result));
  assert.deepEqual(result.items.map(item => item.guid), ['baseline']);
  assert.notEqual(result.searchIncomplete, true);
  assert.deepEqual(await run(false), { state: 'held', reason: 'release_search_incomplete' });
});

test('the named Special and generic format searches are shared by Auto and Manual discovery', async () => {
  const queries = [];
  const discover = createRequestCandidateDiscovery({ readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: 'Canonical Anime: Second Story',
      episodes: [{ id: 1001, number: 2, type: 'Special', title: 'Afternoon in Town' }] }),
    pause: async () => {}, searchReleases: async ({ query, targetEpisodeNumber }) => {
      assert.equal(targetEpisodeNumber, null);
      queries.push(query);
      return { state: 'candidates', items: [] };
    } });
  for (const interactive of [false, true]) {
    await discover({ requestId: 12, interactive });
    assert.ok(queries.includes('Canonical Anime Afternoon in Town'));
    assert.ok(queries.includes('Canonical Anime Picture Drama'));
    assert.ok(queries.length <= 8);
    queries.length = 0;
  }
});

test('interactive search bounds queries and a custom phrase cannot become identity evidence',async()=>{
  const queries=[];
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>detail,
    releaseQueries:async()=>['Another official name','Another alias','Third alias','Fourth alias'],pause:async()=>{},
    searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:[{guid:query,indexerId:1,
      title:'Canonical Anime - 01',evidence:'unverified'}]};}});
  assert.ok((await discover({requestId:12,interactive:true})).items.length<=4);
  assert.ok(queries.length<=4);queries.length=0;
  const result=await discover({requestId:12,interactive:true,query:'Canonical Anime 1080p'});
  assert.ok(queries.includes('Canonical Anime 1080p'));assert.ok(queries.every(q=>q.endsWith(' 1080p')));assert.ok(queries.length<=4);assert.equal(result.items[0].sourceQuery,undefined);
  assert.equal((await discover({requestId:12,query:'untrusted'})).reason,'invalid_request');
});

test('overlapping fuzzy queries preserve the later correct episode evidence', async () => {
  const discover = createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: [1001, 1002, 1003] }),
    loadDetail: async () => ({ ...detail, total: 3,
      episodes: [1, 2, 3].map((number) => ({ id: 1000 + number,
        number, type: 'Episode', title: `Episode ${number}` })) }),
    pause: async () => {},
    searchReleases: async () => ({ state: 'candidates', items: [{
      indexerId: 7, guid: 'overlapping', title: 'Canonical Anime - 03 1080p',
      evidence: 'unverified' }] }),
  });
  const result = await discover({ requestId: 12,
    searchTargetEpisodeIds: [1001, 1002, 1003] });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].targetedEpisode, true);
  assert.equal(result.items[0].targetEpisodeId, 1003);
  assert.equal(result.items[0].sourceQuery, 'Canonical Anime 03');
});

test('repeated candidate pages reuse successful queries instead of searching the same titles again', async () => {
  let calls = 0;
  const discover = createRequestCandidateDiscovery({ readRequest: () => request,
    loadDetail: async () => detail, pause: async () => {},
    searchReleases: async () => { calls++; return { state: 'candidates', items: [{
      indexerId: 7, guid: 'same', title: 'Canonical Anime - 01', evidence: 'unverified' }] }; } });
  await discover({ requestId: 12 }); await discover({ requestId: 12 });
  assert.equal(calls, 1);
});

test('a ten-episode request bounds query fanout while checking every canonical episode and broad aliases', async () => {
  const queries = [];
  const episodes = Array.from({ length: 10 }, (_, i) => ({
    id: 1001 + i, number: i + 1, type: 'Episode', title: String(i + 1) }));
  const discover = createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: episodes.map(item => item.id) }),
    loadDetail: async () => ({ ...detail, total: 10, episodes }),
    releaseQueries: async () => ['English Name', 'Another Alias', 'Last Alias'],
    pause: async () => {}, searchReleases: async ({ query }) => {
      queries.push(query); return { state: 'candidates', items: [] };
    } });
  await discover({ requestId: 12, searchTargetEpisodeIds: episodes.map(item => item.id) });
  assert.ok(queries.length <= 16);
  for (let i = 1; i <= 10; i++) assert.ok(queries.includes(`Canonical Anime ${String(i).padStart(2, '0')}`));
  assert.ok(queries.includes('English Name'));
});

test('correct evidence beyond the visible cap upgrades an already visible release', async () => {
  const discover = createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: [1001, 1002] }),
    loadDetail: async () => ({ ...detail, total: 2,
      episodes: [1, 2].map((number) => ({ id: 1000 + number,
        number, type: 'Episode', title: `Episode ${number}` })) }),
    pause: async () => {},
    searchReleases: async ({ query }) => ({ state: 'candidates',
      items: Array.from({ length: 50 }, (_, index) => ({ indexerId: 7,
        guid: query.endsWith('01') && index === 0 || query.endsWith('02') && index === 49
          ? 'overlap' : `${query}:${index}`,
        title: 'Canonical Anime - 02 1080p', evidence: 'unverified' })) }),
  });
  const result = await discover({ requestId: 12, searchTargetEpisodeIds: [1001, 1002] });
  assert.equal(result.items.length, 50);
  const item = result.items.find((item) => item.guid === 'overlap');
  assert.equal(item.targetedEpisode, true);
  assert.equal(item.targetEpisodeId, 1002);
  assert.equal(item.sourceQuery, 'Canonical Anime 02');
});

test('marks a historically completed series for full-season preference', async () => {
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, airDate: '2016-04-05',
      endDate: '2016-06-28' }),
    searchReleases: async () => ({ state: 'candidates', items: [] }),
  });
  assert.equal((await discover({ requestId: 12 })).releaseState, 'completed');
});

test('discovers candidates for an existing exact request without authorizing them', async () => {
  const queries = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => detail,
    searchReleases: async (input) => { queries.push(input); return { state: 'candidates', items: [
      { guid: 'candidate-1', title: 'Canonical Anime 01', evidence: 'unverified' }] }; },
  });
  assert.deepEqual(await discover({ requestId: 12 }), {
    state: 'candidates', requestId: 12, anidbId: 1234,
    items: [{ guid: 'candidate-1', title: 'Canonical Anime 01',
      evidence: 'unverified', sourceQuery: 'Canonical Anime' }],
    exhaustive: false,
  });
  assert.deepEqual(queries, [{ query: 'Canonical Anime', targetEpisodeNumber: null }]);
});

test('a failed alias search marks a surviving candidate set incomplete', async () => {
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail: async () => detail,
    releaseQueries: async () => ['Official English'],
    pause: async () => {},
    searchReleases: async ({ query }) => query === 'Official English'
      ? { state: 'unavailable' }
      : { state: 'candidates', items: [{
        indexerId: 7, guid: 'low-quality',
        title: 'Canonical Anime - 01 720p',
        evidence: 'unverified' }] },
  });
  const found = await discover({ requestId: 12 });
  assert.equal(found.state, 'candidates');
  assert.equal(found.searchIncomplete, true);
  assert.deepEqual(found.failedQueries, ['Official English']);
});

test('an empty partial search reports provider uncertainty, not no releases', async () => {
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail: async () => detail,
    releaseQueries: async () => ['Official English'], pause: async () => {},
    searchReleases: async ({ query }) => query === 'Official English'
      ? { state: 'unavailable' } : { state: 'candidates', items: [] },
  });
  assert.deepEqual(await discover({ requestId: 12 }), {
    state: 'held', reason: 'release_search_incomplete',
  });
});

test('a catalogue year does not hide same-title Airing releases', async () => {
  const queries = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: 'Ice Wall (2026)' }),
    pause: async () => {},
    searchReleases: async ({ query }) => {
      queries.push(query);
      return { state: 'candidates', items: query === 'Ice Wall'
        ? [{ indexerId: 7, guid: 'episode', title: 'Ice Wall S02E01',
          evidence: 'unverified' }] : [] };
    },
  });
  const result = await discover({ requestId: 12 });
  assert.deepEqual(queries, ['Ice Wall (2026)', 'Ice Wall']);
  assert.deepEqual(result.items.map((item) => item.guid), ['episode']);
});

test('a missing episode search reaches older releases without losing title aliases', async () => {
  const queries = [];
  const targetNumbers = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail: async () => detail,
    releaseQueries: async () => ['Official English'],
    pause: async () => {},
    searchReleases: async ({ query, targetEpisodeNumber }) => {
      queries.push(query);
      targetNumbers.push(targetEpisodeNumber);
      return { state: 'candidates', items: Array.from({ length: 25 }, (_, i) => ({
        indexerId: 7, guid: `${query}-${i}`,
        title: query === 'Canonical Anime 01'
          ? `Canonical Anime - ${i === 1 ? '08' : '01'} WEB 1080p release ${i}`
          : `${query} release ${i}`,
        evidence: 'unverified' })) };
    },
  });
  const found = await discover({ requestId: 12, searchTargetEpisodeId: 1001 });
  assert.deepEqual(queries, ['Canonical Anime 01', 'Official English 01',
    'Canonical Anime', 'Official English']);
  assert.deepEqual(targetNumbers, [1, 1, null, null]);
  assert.equal(found.items.length, 50);
  for (const query of queries) {
    assert.ok(found.items.some((item) => item.sourceQuery === query));
  }
  assert.ok(found.items[0].title.startsWith('Canonical Anime - 01'));
  assert.equal(found.items[0].targetedEpisode, true);
  assert.equal(found.items.find((item) => item.guid === 'Canonical Anime 01-1')
    .targetedEpisode, false);
  assert.equal(found.items[0].sourceQuery, 'Canonical Anime 01');
  assert.equal(found.items[0].targetEpisodeId, 1001);
  assert.equal(found.items.find((item) =>
    item.title.startsWith('Canonical Anime release')).targetedEpisode, undefined);
  assert.equal(found.items.find((item) =>
    item.title.startsWith('Official English release')).sourceQuery,
  'Official English');
});

test('one airing search checks every bounded missing episode before reporting no releases', async () => {
  const searches = [];
  const multiRequest = { ...request, episodeIds: [1001, 1002, 1003] };
  const multiDetail = { ...detail, total: 3, episodes: [
    { id: 1001, number: 1, type: 'Episode', title: 'First' },
    { id: 1002, number: 2, type: 'Episode', title: 'Second' },
    { id: 1003, number: 3, type: 'Episode', title: 'Third' },
  ] };
  const discover = createRequestCandidateDiscovery({
    readRequest: () => multiRequest, loadDetail: async () => multiDetail,
    pause: async () => {},
    searchReleases: async ({ query, targetEpisodeNumber }) => {
      searches.push([query, targetEpisodeNumber]);
      return { state: 'candidates', items: query === 'Canonical Anime 03'
        ? [{ indexerId: 7, guid: 'third-episode',
          title: 'Canonical Anime - 03 1080p', evidence: 'unverified' }] : [] };
    },
  });
  const found = await discover({ requestId: 12,
    searchTargetEpisodeIds: [1001, 1002, 1003] });
  assert.equal(found.state, 'candidates', JSON.stringify(found));
  assert.deepEqual(searches.slice(0, 3), [
    ['Canonical Anime 01', 1], ['Canonical Anime 02', 2],
    ['Canonical Anime 03', 3]]);
  assert.equal(found.items[0].guid, 'third-episode');
  assert.equal(found.items[0].targetEpisodeId, 1003);
});

test('a long official title searches its short main title for the exact episode', async () => {
  const japanese = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu';
  const longTitle = `${japanese}: ${'Long subtitle '.repeat(12)}`;
  const queries = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: longTitle }),
    releaseQueries: async () => ['Magic Repo Man'],
    pause: async () => {},
    searchReleases: async ({ query }) => {
      queries.push(query);
      return { state: 'candidates', items: query === `${japanese} 01` ?
        [{ indexerId: 7, guid: 'strong-1080',
          title: '[Group] Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01 1080p',
          seeders: 239, evidence: 'unverified' }] : [] };
    },
  });
  const found = await discover({ requestId: 12, searchTargetEpisodeId: 1001 });
  assert.equal(queries[0], `${japanese} 01`);
  assert.equal(found.items[0].guid, 'strong-1080');
  assert.equal(found.items[0].targetEpisodeId, 1001);
  assert.equal(found.items[0].targetedEpisode, true);
});

test('a punctuation-tolerant same-title query finds seeded 1080p when the exact prefix misses it', async () => {
  const japanese = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu';
  const longTitle = `${japanese}: ${'Long subtitle '.repeat(12)}`;
  const searches = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: longTitle }),
    releaseQueries: async () => ['Magic Repo Man'],
    pause: async () => {},
    searchReleases: async ({ query }) => {
      searches.push(query);
      return { state: 'candidates', items:
        query === 'Kashita Maryoku wa 01'
          ? [{ indexerId: 7, guid: 'seeded-1080',
            title: '[SubsPlease] Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01 (1080p)',
            seeders: 239, evidence: 'unverified' }]
          : query === `${japanese} 01`
            ? [{ indexerId: 7, guid: 'weak-480',
              title: '[SubsPlease] Kashita Maryoku wa Revo Barai de Kyousei Choushuu - 01 (480p)',
              seeders: 1, evidence: 'unverified' }]
            : [] };
    },
  });
  const found = await discover({ requestId: 12, searchTargetEpisodeId: 1001 });
  assert.ok(searches.includes('Kashita Maryoku wa 01'));
  assert.ok(found.items.some((item) => item.guid === 'seeded-1080' &&
    item.targetEpisodeId === 1001 && item.targetedEpisode === true));
});

test('a broad result naming the exact episode gets the same target priority', async () => {
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail: async () => detail,
    pause: async () => {},
    searchReleases: async ({ query }) => ({ state: 'candidates', items:
      query === 'Canonical Anime 01'
        ? [{ indexerId: 7, guid: 'weak',
          title: 'Canonical Anime - 01 WEB 720p', seeders: 1,
          evidence: 'unverified' }]
        : [{ indexerId: 7, guid: 'strong',
          title: 'Canonical Anime - 01 WEB 1080p', seeders: 100,
          evidence: 'unverified' }] }),
  });
  const found = await discover({ requestId: 12,
    searchTargetEpisodeId: 1001 });
  assert.equal(found.items.find((item) => item.guid === 'strong')
    .targetedEpisode, true);
  assert.equal(found.items.find((item) => item.guid === 'strong')
    .sourceQuery, 'Canonical Anime');
});

test('an episode search cannot use a target outside the saved request', async () => {
  let searches = 0;
  const discover = createRequestCandidateDiscovery({ readRequest: () => request,
    loadDetail: async () => detail,
    searchReleases: async () => { searches++; return { state: 'candidates', items: [] }; } });
  assert.deepEqual(await discover({ requestId: 12, searchTargetEpisodeId: 9999 }),
    { state: 'held', reason: 'invalid_request' });
  assert.equal(searches, 0);
});

test('does not search for missing, changed, restricted or incomplete identity', async () => {
  for (const [existing, observation, reason] of [
    [null, detail, 'request_missing'],
    [request, { ...detail, anidbId: 9999 }, 'detail_unavailable'],
    [request, { ...detail, kind: 'movie' }, 'identity_changed'],
    [request, { ...detail, restricted: null }, 'restricted_or_unverified'],
    [request, { ...detail, episodes: [{ ...detail.episodes[0], id: 9999 }] }, 'target_missing'],
    [request, { state: 'detail_pending', anidbId: 1234 }, 'detail_unavailable'],
    [request, { state: 'busy' }, 'metadata_reader_busy'],
  ]) {
    let searches = 0;
    const discover = createRequestCandidateDiscovery({ readRequest: () => existing,
      loadDetail: async () => observation,
      searchReleases: async () => { searches++; throw Error('must not search'); } });
    assert.deepEqual(await discover({ requestId: 12 }), { state: 'held', reason });
    assert.equal(searches, 0);
  }
});

test('indexer outage and zero results never mean no release exists', async () => {
  for (const indexer of [{ state: 'unavailable' }, { state: 'candidates', items: [] }]) {
    const discover = createRequestCandidateDiscovery({ readRequest: () => request,
      loadDetail: async () => detail, searchReleases: async () => indexer });
    const result = await discover({ requestId: 12 });
    assert.equal(result.state, indexer.state === 'candidates' ? 'candidates' : 'held');
    if (result.state === 'candidates') assert.equal(result.exhaustive, false);
  }
});

test('searches verified same-ID aliases with a bounded pace and deduplicates releases', async () => {
  const queries = [];
  const waits = [];
  const shared = { indexerId: 7, guid: 'same', title: 'Shared', evidence: 'unverified' };
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request, loadDetail: async () => detail,
    releaseQueries: async ({ anidbId }) => {
      assert.equal(anidbId, 1234);
      return ['Canonical Anime', 'Official English', 'Official English',
        'x'.repeat(121)];
    },
    pause: async (ms) => { waits.push(ms); },
    searchReleases: async ({ query }) => {
      queries.push(query);
      return { state: 'candidates', items: query === 'Canonical Anime'
        ? [shared] : [shared, { indexerId: 7, guid: 'english',
          title: 'Official English 01', evidence: 'unverified' }] };
    },
  });
  const found = await discover({ requestId: 12 });
  assert.deepEqual(queries, ['Canonical Anime', 'Official English']);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(found.items.map((item) => item.guid), ['same', 'english']);
  assert.equal(found.exhaustive, false);
});

test('a long canonical title can search a short verified same-ID alias', async () => {
  const searched = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: 'L'.repeat(121) }),
    releaseQueries: async ({ anidbId }) => {
      assert.equal(anidbId, 1234);
      return ['Short Alias'];
    },
    searchReleases: async ({ query }) => {
      searched.push(query);
      return { state: 'candidates', items: [] };
    },
  });
  assert.equal((await discover({ requestId: 12 })).state, 'candidates');
  assert.deepEqual(searched, ['Short Alias']);
});

test('a long canonical title without a valid same-ID alias never searches', async () => {
  let searches = 0;
  const discover = createRequestCandidateDiscovery({
    readRequest: () => request,
    loadDetail: async () => ({ ...detail, title: 'L'.repeat(121) }),
    releaseQueries: async () => ['X', 'Y'.repeat(121)],
    searchReleases: async () => { searches++; return { state: 'candidates', items: [] }; },
  });
  assert.deepEqual(await discover({ requestId: 12 }),
    { state: 'held', reason: 'query_too_long' });
  assert.equal(searches, 0);
});

test('interactive filters apply before pagination and reuse the bounded provider window', async () => {
  const calls=[];
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>detail,pause:async()=>{},
    searchReleases:async input=>{calls.push(input);return {state:'candidates',items:Array.from({length:120},(_,i)=>({indexerId:7,guid:String(i),title:`Canonical Anime - ${i+1} ${i<60?'720p':'1080p'}`,evidence:'unverified'}))};}});
  const filters={quality:'bd1080',audio:'japanese'};
  const first=await discover({requestId:12,interactive:true,filters});
  assert.equal(first.items.length,50);assert.equal(first.filteredOut,60);assert.equal(first.items[0].guid,'60');assert.equal(first.nextOffset,50);
  const second=await discover({requestId:12,interactive:true,filters,resultOffset:50});
  assert.equal(second.items.length,10);assert.equal(second.nextOffset,null);assert.equal(calls.length,1);assert.equal(calls[0].limit,200);
});

test('a catalogue-year-only manual refinement searches both literal and yearless same-ID names',async()=>{
 const queries=[];const discover=createRequestCandidateDiscovery({readRequest:()=>request,
 loadDetail:async()=>({...detail,title:'Canonical Anime (2025)'}),pause:async()=>{},
 searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:[]};}});
 await discover({requestId:12,interactive:true,query:'Canonical Anime 2025'});
 assert.deepEqual(queries,['Canonical Anime 2025','Canonical Anime']);
 queries.length=0;
 await discover({requestId:12,interactive:true,query:'Unrelated Anime 2025'});
 assert.deepEqual(queries,['Unrelated Anime 2025']);
});

test('manual group refinements search same-ID alternate names without losing the group',async()=>{
 const queries=[];const discover=createRequestCandidateDiscovery({readRequest:()=>request,
 loadDetail:async()=>({...detail,title:'Canonical Anime (2025)'}),releaseQueries:async()=>['Official English Title','Other Canonical Spelling'],pause:async()=>{},
 searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:[]};}});
 await discover({requestId:12,interactive:true,query:'Canonical Anime Anime Time'});
 assert.ok(queries.includes('Official English Title Anime Time'));assert.ok(queries.every(query=>query.endsWith(' Anime Time')));assert.ok(queries.length<=4);
});

const completedDetail={...detail,airDate:'2016-04-05',endDate:'2016-06-28'};
const manualFilters={quality:'bd1080',audio:'japanese_dual',packsOnly:true};

test('a completed one-episode request shows Manual Pick listings with franchise numbering by default', async () => {
  const listing = { indexerId: 7, guid: 'special', title: 'Canonical Anime - 25 (OVA) 1080p',
    evidence: 'unverified' };
  const discover = createRequestCandidateDiscovery({ readRequest: () => request,
    loadDetail: async () => completedDetail, pause: async () => {},
    searchReleases: async () => ({ state: 'candidates', items: [listing] }) });
  const result = await discover({ requestId: 12, interactive: true,
    filters: { quality: 'bd1080', audio: 'japanese_dual' } });
  assert.equal(result.items[0].guid, listing.guid);
});

test('a completed numbered season searches its explicit Season spelling for packs', async () => {
  const calls = [];
  const candidate = { indexerId: 7, guid: 'complete-fifth-season',
    title: 'Bungo Stray Dogs S05 Complete WEB 1080p', seeders: 24, evidence: 'unverified' };
  const discover = createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: [1001, 1002] }),
    loadDetail: async () => ({ ...completedDetail, title: 'Bungo Stray Dogs 5',
      total: 2, episodeCount: 2,
      episodes: [...detail.episodes, { id: 1002, number: 2, type: 'Episode', title: 'Second' }] }),
    releaseQueries: async () => ['Bungou Stray Dogs (2023) TV'],
    pause: async () => {},
    searchReleases: async ({ query }) => {
      calls.push(query);
      return { state: 'candidates', items: query === 'Bungo Stray Dogs Season 5' ? [candidate] : [] };
    },
  });
  const result = await discover({ requestId: 12 });
  assert.ok(calls.includes('Bungo Stray Dogs Season 5'));
  assert.ok(calls.includes('Bungo Stray Dogs 5 batch'));
  assert.ok(calls.length <= 16);
  assert.equal(result.items[0].guid, candidate.guid);
  assert.equal(result.items[0].sourceQuery, 'Bungo Stray Dogs Season 5');
});

test('completed Manual Pick supplements the capped broad window with batches and deduplicates before pagination',async()=>{
 const calls=[];
 const release=(guid,title)=>({indexerId:7,guid,title,seeders:10,evidence:'unverified'});
 const base=[...Array.from({length:198},(_,i)=>release(`episode-${i}`,`Canonical Anime - ${i+1} 1080p`)),
  release('base-jp','[Group] Canonical Anime 01-24 1080p'),
  release('base-dual','[Group] Canonical Anime Complete BD 1080p Dual Audio')];
 const batch=[base[198],base[199],
  release('subsplus','[SubsPlus+] Canonical Anime S01 Batch 1080p'),
  release('subsplease','[SubsPlease] Canonical Anime 01-24 Unofficial Batch 1080p')];
 const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>completedDetail,
  releaseQueries:async()=>['English Alias','Second Alias','Third Alias'],pause:async()=>{},
  searchReleases:async input=>{calls.push(input);return {state:'candidates',items:input.query.endsWith(' batch')?batch:base};}});
 const found=await discover({requestId:12,interactive:true,filters:manualFilters});
 assert.deepEqual(calls.map(call=>call.query),['Canonical Anime','English Alias','Second Alias','Third Alias','Canonical Anime batch','English Alias batch','Second Alias batch','Third Alias batch']);
 assert.ok(calls.every(call=>call.limit===200&&call.targetEpisodeNumber===null));
 assert.equal(found.state,'candidates');
 assert.deepEqual(found.items.map(item=>item.guid).sort(),['base-dual','base-jp','subsplease','subsplus']);
 assert.equal(found.filteredOut,198);assert.equal(found.nextOffset,null);assert.equal(found.exhaustive,false);
 assert.equal(found.searchIncomplete,undefined);
 const repeated=await discover({requestId:12,interactive:true,filters:manualFilters});
 assert.deepEqual(repeated.items,found.items);assert.equal(calls.length,8);
});

test('batch supplementation preserves manual group refinements, skips existing batch terms and obeys the query length bound',async()=>{
 for(const [phrase,expected] of [
  ['Canonical Anime Anime Time',['Canonical Anime Anime Time','English Alias Anime Time','Canonical Anime Anime Time batch','English Alias Anime Time batch']],
  ['Canonical Anime BATCH',['Canonical Anime BATCH','English Alias BATCH']],
  ['x'.repeat(120),['x'.repeat(120)]],
 ]){
  const queries=[];
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>completedDetail,
   releaseQueries:async()=>['English Alias'],pause:async()=>{},
   searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:[]};}});
  await discover({requestId:12,interactive:true,filters:manualFilters,query:phrase});
  assert.deepEqual(queries,expected);assert.ok(queries.every(query=>query.length<=120));
 }
});

test('batch supplementation leaves single-target background searches, airing and explicit episode browsing unchanged',async()=>{
 for(const [observation,options] of [
  [completedDetail,{}],
  [completedDetail,{interactive:true,filters:{...manualFilters,packsOnly:false}}],
  [{...detail,airDate:'2016-04-05'},{interactive:true,filters:manualFilters}],
 ]){
  const queries=[];
  const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>observation,pause:async()=>{},
   searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:[]};}});
  await discover({requestId:12,...options});assert.deepEqual(queries,['Canonical Anime']);
 }
});

test('a failed batch supplement returns existing packs as incomplete and can recover on retry',async()=>{
 const calls=[];let batchFails=true;
 const pack={indexerId:7,guid:'pack',title:'Canonical Anime Complete 1080p',evidence:'unverified'};
 const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>completedDetail,pause:async()=>{},
  searchReleases:async({query})=>{calls.push(query);if(query.endsWith(' batch')&&batchFails)throw Error('indexer unavailable');
   return {state:'candidates',items:[query.endsWith(' batch')?{...pack,guid:'extra'}:pack]};}});
 const found=await discover({requestId:12,interactive:true,filters:manualFilters});
 assert.equal(found.state,'candidates');assert.deepEqual(found.items.map(item=>item.guid),['pack']);
 assert.equal(found.searchIncomplete,true);assert.deepEqual(found.failedQueries,['Canonical Anime batch']);
 batchFails=false;
 const retried=await discover({requestId:12,interactive:true,filters:manualFilters});
 assert.equal(retried.items.length,2);assert.equal(retried.searchIncomplete,undefined);
 assert.deepEqual(calls,['Canonical Anime','Canonical Anime batch','Canonical Anime batch']);
});

test('supplemental batches remain stable across filtered pages without repeating provider searches',async()=>{
 const queries=[];
 const batches=Array.from({length:65},(_,i)=>({indexerId:7,guid:`batch-${i}`,
  title:`[Group] Canonical Anime Batch 1080p release ${i}`,seeders:100-i,evidence:'unverified'}));
 const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>completedDetail,pause:async()=>{},
  searchReleases:async({query})=>{queries.push(query);return {state:'candidates',items:query.endsWith(' batch')?batches:
   [{indexerId:7,guid:'episode',title:'Canonical Anime - 01 1080p',evidence:'unverified'},batches[64]]};}});
 const first=await discover({requestId:12,interactive:true,filters:manualFilters});
 const second=await discover({requestId:12,interactive:true,filters:manualFilters,resultOffset:50});
 assert.deepEqual(first.items.map(item=>item.guid),Array.from({length:50},(_,i)=>`batch-${i}`));
 assert.deepEqual(second.items.map(item=>item.guid),Array.from({length:15},(_,i)=>`batch-${50+i}`));
 assert.equal(first.nextOffset,50);assert.equal(second.nextOffset,null);
 assert.equal(first.filteredOut,1);assert.equal(second.filteredOut,1);
 assert.deepEqual(queries,['Canonical Anime','Canonical Anime batch']);
});

test('an unavailable batch supplement with no matching broad results reports uncertainty',async()=>{
 const discover=createRequestCandidateDiscovery({readRequest:()=>request,loadDetail:async()=>completedDetail,pause:async()=>{},
  searchReleases:async({query})=>query.endsWith(' batch')?{state:'unavailable'}:
   {state:'candidates',items:[{indexerId:7,guid:'episode',title:'Canonical Anime - 01 1080p',evidence:'unverified'}]}});
 assert.deepEqual(await discover({requestId:12,interactive:true,filters:manualFilters}),
  {state:'held',reason:'release_search_incomplete'});
});

test('mixed explicit Special and regular number one retain their distinct retrieval evidence',async()=>{
 const queries=[];const special={guid:'special',indexerId:1,title:'Canonical Anime S00E01 1080p',evidence:'unverified'};
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:[1001,2001]}),loadDetail:async()=>({...detail,total:2,episodes:[...detail.episodes,{id:2001,number:1,type:'Special',title:'OVA'}]}),pause:async()=>{},searchReleases:async({query})=>{queries.push(query);return{state:'candidates',items:[special]}}});
 const found=await discover({requestId:12,searchTargetEpisodeId:1001,searchTargetEpisodeIds:[1001,2001]});
 assert.equal(found.state,'candidates');assert.ok(queries.length>0);assert.equal(found.items[0].targetEpisodeId,undefined,'S00E01 must never become regular episode01');
});

test('empty-search receipt requires the full bounded set and preserves the oldest cached query time', async () => {
  let clock = 1_000, failAlias = true;
  const calls = [];
  const discover = createRequestCandidateDiscovery({ readRequest: () => request,
    loadDetail: async () => detail, releaseQueries: async () => ['Alternate Anime'],
    now: () => clock, pause: async () => { clock += 1; },
    searchReleases: async ({ query }) => {
      calls.push(query);
      if (failAlias && query === 'Alternate Anime') return { state: 'unavailable' };
      return { state: 'candidates', items: [] };
    },
  });
  assert.deepEqual(await discover({ requestId: 12 }),
    { state: 'held', reason: 'release_search_incomplete' });
  assert.deepEqual(calls, ['Canonical Anime', 'Alternate Anime']);
  failAlias = false;
  clock = 2_000;
  const receipt = await discover({ requestId: 12 });
  assert.equal(receipt.emptyQuerySinceMs, 1_000);
  assert.equal(receipt.exhaustive, false);
  assert.deepEqual(calls, ['Canonical Anime', 'Alternate Anime', 'Alternate Anime']);

  clock = 23_000;
  assert.equal((await discover({ requestId: 12 })).emptyQuerySinceMs, 23_000);
});

test('generic batch hints keep the exact DVD remainder query within the Auto-Pick cap', async () => {
  const searches = [];
  const discover = createRequestCandidateDiscovery({
    readRequest: () => ({ ...request, episodeIds: [1001, 1002] }),
    loadDetail: async () => ({ ...detail, title: 'Canonical Anime (2009)', total: 2,
      episodeCount: 2, airDate: '2009-01-01', endDate: '2009-01-08', episodes: [
        { ...detail.episodes[0], airDate: '2009-01-01' },
        { id: 1002, number: 2, type: 'Episode', title: 'Second', airDate: '2009-01-08' },
      ] }),
    releaseQueries: async () => ['Official Name', 'Other Official Name', 'Third Official Name'],
    pause: async () => {},
    searchReleases: async search => {
      searches.push(search);
      return { state: 'candidates', items: search.query === 'Canonical Anime 01 DVD' ? [{
        indexerId: 7, guid: 'exact-dvd-remainder', title: 'Canonical Anime Season 1 + Extras DVD',
        seeders: 15, evidence: 'unverified',
      }] : [] };
    },
  });
  const result = await discover({ requestId: 12, searchTargetEpisodeId: 1001, refineResidual: true });
  assert.ok(searches.some(row => row.query === 'Canonical Anime batch'));
  assert.ok(searches.some(row => row.query === 'Canonical Anime 01 DVD' && row.targetEpisodeNumber === 1));
  assert.ok(searches.length <= 16);
  assert.equal(result.items[0]?.sourceQuery, 'Canonical Anime 01 DVD');
});

test('unchanged monitored discovery reuses empty buckets across continuations but not interactive or expired searches',async()=>{
 let clock=1000,reads=0;
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,monitorFuture:true}),
   loadDetail:async()=>detail,releaseQueries:()=>['Other Official Name'],pause:async()=>{},now:()=>clock,
   searchReleases:async({query})=>{reads++;return {state:'candidates',items:query==='Canonical Anime'?
    [{indexerId:3,guid:'one',title:'Canonical Anime - 01',seeders:10,evidence:'unverified'}]:[]};}});
 const run=()=>discover({requestId:12,searchTargetEpisodeId:1001});
 await run();const first=reads;assert.ok(first>0);
 for(let i=1;i<8;i++){clock+=30000;await run();}
 assert.equal(reads,first);
 await discover({requestId:12,interactive:true,query:"Other Official Name"});assert.ok(reads>first);
 const before=reads;clock+=310000;await run();assert.equal(reads,before+first);
});

test('same empty recovery window discovery reuses empty buckets across continuations but not interactive or expired searches',async()=>{
 let clock=1000,reads=0;
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,monitorFuture:false}),
   loadDetail:async()=>detail,releaseQueries:()=>['Other Official Name'],pause:async()=>{},now:()=>clock,
   searchReleases:async({query})=>{reads++;return {state:'candidates',items:query==='Canonical Anime'?
    [{indexerId:3,guid:'one',title:'Canonical Anime - 01',seeders:10,evidence:'unverified'}]:[]};}});
 const run=()=>discover({requestId:12,searchTargetEpisodeId:1001,recoveryAttempt:72});
 await run();const first=reads;assert.ok(first>0);
 for(let i=1;i<8;i++){clock+=30000;await run();}
 assert.equal(reads,first);
 await discover({requestId:12,recoveryAttempt:73,searchTargetEpisodeId:1001});assert.ok(reads>first);
 clock+=30000;
 const prior=reads;
 await discover({requestId:12,interactive:true,query:"Other Official Name"});assert.ok(reads>prior);
 const before=reads;clock+=310000;await run();assert.equal(reads,before+first);
});

test('two-file empty recovery rotates episode hints without rerunning unchanged negative aliases',async()=>{
 let clock=1000;
 const calls=[];
 const discover=createRequestCandidateDiscovery({
   readRequest:()=>({...request,episodeIds:[1001,1002]}),
   loadDetail:async()=>({...detail,total:2,episodes:[...detail.episodes,{id:1002,type:'Episode',number:2,title:'Second'}]}),
   releaseQueries:()=>['Other Official Name'],pause:async()=>{},now:()=>clock,
   searchReleases:async({query})=>{calls.push(query);return {state:'candidates',items:query==='Canonical Anime'?
    [{indexerId:3,guid:'one',title:'Canonical Anime - 01',seeders:10,evidence:'unverified'}]:[]};}});
 const run=id=>discover({requestId:12,searchTargetEpisodeId:id,searchTargetEpisodeIds:[1001,1002],recoveryAttempt:72});
 await run(1001);clock+=120000;await run(1002);
 assert.equal(calls.filter(q=>q==='Other Official Name').length,1,JSON.stringify(calls));
});

test('same movie Auto pass can reuse a small recent positive page without repolling', async()=>{
  const calls=[];
  let clock=Date.parse('2026-12-27T06:02:00Z');
  const discover=createRequestCandidateDiscovery({
    readRequest:id=>({...request,id,kind:'movie'}),loadDetail:async()=>({...detail,kind:'movie',format:'Movie'}),
    now:()=>clock,pause:async()=>{},
    searchReleases:async({query,limit=25})=>{
      calls.push([query,limit]);
      return {state:'candidates',items:[{guid:'fixture',title:'Canonical Anime 1080p',indexerId:1,seeders:37,evidence:'unverified'}]};
    }
  });
  const wide=await discover({requestId:12,interactive:true});
  assert.equal(wide.items.length,1);
  const initial=calls.length;
  assert.ok(initial);
  clock+=12_000;
  const worker=await discover({requestId:12});
  assert.equal(worker.items[0].guid,'fixture');
  assert.equal(calls.length,initial);
  clock+=9_000;
  await discover({requestId:12});
  assert.equal(calls.length,initial*2);
});

test('completed season keeps empty alias buckets only within the same populated sweep',async()=>{
 let clock=Date.parse('2026-12-27'),reads=0;
 const discover=createRequestCandidateDiscovery({readRequest:id=>({...request,id,episodeIds:[1001,1002]}),
   loadDetail:async()=>({...completedDetail,total:2,episodes:[...detail.episodes,{id:1002,number:2,type:'Episode',title:'Second'}]}),
   releaseQueries:()=>['Other Official Name'],pause:async()=>{},now:()=>clock,
   searchReleases:async({query})=>{reads++;return {state:'candidates',items:query==='Canonical Anime'?
    [{indexerId:3,guid:'one',title:'Canonical Anime 01-02',seeders:10,evidence:'unverified'}]:[]};}});
 const run=requestId=>discover({requestId,searchTargetEpisodeId:1001});
 assert.equal((await run(12)).items.length,1);
 const first=reads;assert.ok(first>1);
 clock+=200_000;await run(12);assert.equal(reads,first);
 clock+=20_000;await run(13);assert.ok(reads>first);
 const before=reads;clock+=310_000;await run(12);assert.equal(reads,before+first);
});

for (const [caseName,count,id] of [['different request',1,13],['full worker window',25,12],['empty page',0,12]]) {
 test('movie discovery does not borrow interactive results for '+caseName,async()=>{
   const calls=[];
   const discover=createRequestCandidateDiscovery({
     readRequest:id=>({...request,id,kind:'movie'}),
     loadDetail:async()=>({...detail,kind:'movie',format:'Movie'}),
     pause:async()=>{},searchReleases:async({limit=25})=>{
       calls.push(limit);
       return {state:'candidates',items:Array.from({length:count},(_,i)=>({
         guid:'movie'+i,title:'Canonical Anime 1080p',indexerId:1,seeders:37,evidence:'unverified'}))};
     }});
   await discover({requestId:12,interactive:true});
   const initial=calls.length;
   await discover({requestId:id});
   assert.ok(initial>0 && calls.slice(initial).includes(25));
 });
}

test('completed residual episodes retain distinct singles before the window cap',async()=>{
 for(const count of [49,70,72])for(const reverse of [false,true]){
 const missing=count!==70?[1,3]:[1,3,5,7];
 const title='Northern Skies 2nd Season', episodes=Array.from({length:13},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson',airDate:'2025-03-12'}));
 const make=(n,i,seeds)=>({indexerId:7,guid:'g'+i,title:'[Team'+i+'] '+title+' - '+String(n).padStart(2,'0')+' [1080p]',seeders:seeds,evidence:'unverified'});
 const owned=Array.from({length:count},(_,i)=>make(2*(i%6+1),i,100+i));
 const wanted=missing.map(n=>make(n,1000+n,15-n));
 const ids=missing.map(n=>1000+n);
 let calls=0;
 const sources={readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id),monitorFuture:false}),
 loadDetail:async()=>({...detail,title,episodes,total:13,episodeCount:13,format:'TV Series',airDate:'2025-01-01',endDate:'2025-03-12'}),
 releaseQueries:()=>reverse?['Northern Skies S2',title]:[title,'Northern Skies S2'],pause:async()=>{},today:()=> '2026-12-28',
 searchReleases:async()=>({state:'candidates',items:[...(++calls%2?owned.slice(0,50-wanted.length):owned.slice(wanted.length-50)),...wanted]})};
 if(count===72){
   const rows=[...owned,...wanted].map((item,i)=>({...item,indexerId:i%2?9:7,protocol:'torrent',size:1000}));
   sources.searchReleases=options=>searchReleaseCandidates({baseUrl:'http://prowlarr.internal:9696',apiKey:'synthetic-key',
     indexerIds:reverse?[9,7]:[7,9],limit:50,...options,fetchImpl:async()=>{calls++;return Response.json(rows)}});
 }
 const discover=createRequestCandidateDiscovery(sources);
 const args={requestId:12,sweepTargets:ids,searchTargetEpisodeIds:ids,searchTargetEpisodeId:ids[0]};
 const result=await discover(args);
 assert.equal(result.items.length,50);
 for(const w of wanted)assert.ok(result.items.some(i=>i.guid===w.guid),w.guid);
 const original=calls;
 assert.ok(original>0 && original<=16);
 assert.deepEqual((await discover(args)).items.map(i=>i.guid),result.items.map(i=>i.guid));assert.equal(calls,original);
 const visited=new Set();
 const run=createAcquisitionRequestProcessor({...sources,discoverCandidates:discover,adaptive:true,requireReleasePolicy:true,maxPreflights:5,
 readPublicCoverage:async()=>({targetCount:13,verifiedTargets:0,availableEpisodeIds:[]}),
 discoveryScope:()=>({owned:episodes.map(e=>e.id).filter(id=>!ids.includes(id))}),
 previewCandidate:async({candidate})=>{visited.add(candidate.guid);return {state:'held',reason:'shoko_preview_wrong_identity'}},
 submitCandidate:async()=>assert.fail('a listing hint cannot authorize submission')});
 let turn;
 for(let pass=1;pass<=12;pass++)turn=await run({requestId:12,pass,candidateFingerprint:turn?.nextCandidateFingerprint,candidateOffset:turn?.nextCandidateOffset});
 for(const w of wanted)assert.ok(visited.has(w.guid),JSON.stringify([turn,visited.size,w.guid]));
 assert.equal(calls,original);
 }
});

test('only complete provider pages can span residual target changes during the original listing lifetime',async()=>{
 const title='Northern Skies 2nd Season';
 const episodes=Array.from({length:13},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson',airDate:'2025-03-12'}));
 const ids=episodes.map(e=>e.id);
 for(const count of [13,50,52]){
  const rows=Array.from({length:count},(_,i)=>({guid:'g'+i,indexerId:7,protocol:i>=13&&count===52?'usenet':'torrent',size:1000,
    title:'[Team] '+title+' - '+String(1+i%13).padStart(2,'0')+' [1080p]',seeders:20}));
  let clock=Date.parse('2026-12-28'),calls=0;
  const discover=createRequestCandidateDiscovery({now:()=>clock,readRequest:()=>({...request,episodeIds:ids,monitorFuture:false}),
   loadDetail:async()=>({...detail,title,episodes,total:13,episodeCount:13,format:'TV Series',airDate:'2025-01-01',endDate:'2025-03-12'}),
   releaseQueries:()=>[title,'Northern Skies S2'],pause:async()=>{},today:()=> '2026-12-28',
   searchReleases:options=>searchReleaseCandidates({baseUrl:'http://prowlarr.internal:9696',apiKey:'synthetic-key',
    indexerIds:[7],limit:50,...options,fetchImpl:async()=>{calls++;return Response.json(rows)}})});
  const read=n=>discover({requestId:12,sweepTargets:ids.slice(0,n),searchTargetEpisodeId:ids[0]});
  await read(13);
  const initial=calls;
  assert.ok(initial>0);
  for(let n=12;n>=2;n--){clock+=20000;await read(n)}
  assert.equal(calls,count===13?initial:12*initial);
  clock+=81000;
  await read(3);
  assert.ok(calls>initial);
 }
});

for(const prefix of ['2nd Season','Part 2','2nd Cour',''])
test('both caps keep alternate leads without inferring an offset behind '+prefix,async()=>{
 const title='Northern Skies 2nd Season', episodes=Array.from({length:13},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson',airDate:'2025-03-12'}));
 const row=(i,caption)=>({indexerId:7,guid:'g'+i,title:'[Team'+i+'] '+caption+' [1080p]',seeders:200-i,protocol:'torrent',size:1000});
 const owned=Array.from({length:70},(_,i)=>row(i,('Northern Skies '+prefix).trim()+' - '+String(2+i%11).padStart(2,'0')));
 const leads=['Northern Skies - 01','Northern Skies Part 2 - 01','Northern Skies S02E01',
   'Northern Skies 2nd Season - 01','Northern Skies 2nd Cour - 01','Northern Skies - 13','Northern Skies S01E13'].map((t,i)=>row(170+i,t));
 let calls=0;
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id),monitorFuture:false}),
 loadDetail:async()=>({...detail,title,episodes,total:13,episodeCount:13,format:'TV Series',airDate:'2025-01-01',endDate:'2025-03-12'}),
 releaseQueries:()=>['Northern Skies',title],pause:async()=>{},today:()=> '2026-12-28',
 searchReleases:options=>searchReleaseCandidates({baseUrl:'http://prowlarr.internal:9696',apiKey:'synthetic-key',
   indexerIds:[7],limit:50,...options,fetchImpl:async()=>{calls++;return Response.json([...owned,...leads])}})});
 const args={requestId:12,sweepTargets:[1001],searchTargetEpisodeIds:[1001],searchTargetEpisodeId:1001};
 const result=await discover(args);
 assert.equal(result.items.length,50);
 for(const l of leads)assert.ok(result.items.some(i=>i.guid===l.guid),l.title);
 const n=calls;await discover(args);assert.equal(calls,n);
});

test('Auto preserves bounded redacted evidence of the last discovery stage for each listing',async()=>{
 const {createHash}=await import('node:crypto');
 const key=item=>parseInt(createHash('sha256').update(JSON.stringify([item.indexerId,item.guid])).digest('hex').slice(0,12),16);
 const episodes=Array.from({length:14},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson',airDate:'2025-03-12'}));
 const pool=Array.from({length:105},(_,i)=>({indexerId:7,guid:'private-token-'+i,
   title:'[Team'+i+'] Northern Skies (329-341) [1080p]',seeders:120-i,protocol:'torrent',size:1000}));
 for(const parts of [1,3]){
   let calls=0;const receipts=[];
   const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:[1013,1014],monitorFuture:false}),
     loadDetail:async()=>({...detail,title:'Northern Skies',episodes,total:14,episodeCount:14,format:'TV Series',airDate:'2025-01-01',endDate:'2025-03-12'}),
     releaseQueries:()=>['Northern Skies','Other Skies'],pause:async()=>{},today:()=> '2026-12-28',
     recordDecision:d=>{if(d.stage==='window')receipts.push(d)},
     searchReleases:input=>searchReleaseCandidates({baseUrl:'http://prowlarr.internal:9696',apiKey:'synthetic-key',indexerIds:[7],...input,
       fetchImpl:async()=>{const slot=calls++%parts;return Response.json(pool.filter((_,i)=>i%parts===slot))}})});
   const found=await discover({requestId:12,sweepTargets:[1013,1014]});
   assert.equal(found.items.length,50);
   assert.equal(receipts.length,1);
   const {details}=receipts[0];
   // Both layouts retain the other 55 identities for a later page.
   assert.equal(found.remainingWindow.length,56);
   assert.deepEqual(details.slice(0,5),[0,0,0,55,50]);
   assert.deepEqual(new Set(details.slice(5)),new Set(pool.map(key)));
   assert.deepEqual(details.slice(-50),found.items.map(key));
   assert.doesNotMatch(JSON.stringify(receipts),/token|Northern|http/);
 }
});

test('season evidence reports recovered first cuts, clipping and empty turns without authorizing a listing',async()=>{
 const episodes=Array.from({length:12},(_,i)=>({id:1001+i,number:i+1,type:'Episode',title:'Lesson',airDate:'2025-03-12'}));
 const pool=Array.from({length:400},(_,i)=>({indexerId:7,guid:'only-'+i,
   title:'[Team'+i+'] Northern Skies (21-32) [1080p]',seeders:500-i,protocol:'torrent',size:1000}));
 const receipts=[];
 let calls=0,sets=[[...pool.slice(0,51)],pool.slice(50,51)];
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:episodes.map(e=>e.id),monitorFuture:false}),
   loadDetail:async()=>({...detail,title:'Northern Skies',episodes,total:12,episodeCount:12,format:'TV Series',airDate:'2025-01-01',endDate:'2025-03-12'}),
   releaseQueries:()=>['Northern Skies','Other Skies'],pause:async()=>{},today:()=> '2026-12-28',
   recordDecision:d=>{if(d.stage==='window')receipts.push(d.details)},
   searchReleases:input=>searchReleaseCandidates({baseUrl:'http://prowlarr.internal:9696',apiKey:'synthetic-key',indexerIds:[7],...input,
     fetchImpl:async()=>Response.json(sets[calls++%sets.length])})});
 const single=async()=>{
   discover.invalidateTitle(request.anidbId);
   return discover({requestId:12,sweepTargets:[1001,1002]});
 };
 const first=await single();
 assert.deepEqual(receipts.at(-1).slice(0,5),[0,0,0,1,50]);
 assert.ok(first.items.every(x=>x.evidence==='unverified'));
 sets=[pool];
 const crowded=await single();
 assert.equal(crowded.remainingWindow.length,151);
 assert.deepEqual(receipts.at(-1).slice(0,5),[1,200,0,150,50]);
 assert.equal(receipts.at(-1).length,261);
 sets=[[]];
 await single();
 assert.deepEqual(receipts.at(-1),[0,0,0,0,0]);
});

test('incomplete residual or uninstrumented capped pages never imply complete discovery',async()=>{
 const episodes=Array.from({length:12},(_,i)=>({id:1001+i,type:'Episode',number:i+1,title:'Lesson'}));
 for(const mode of ['clean','failed refinement','preview']){
   const receipts=[];
   const discover=createRequestCandidateDiscovery({
     readRequest:id=>({...request,id,episodeIds:episodes.map(e=>e.id),monitorFuture:false,preview:id===42}),
     loadDetail:async()=>({...detail,title:'Canonical Anime',episodes,total:12,episodeCount:12,format:'TV Series',airDate:'2021-01-01',endDate:'2021-05-05'}),
     pause:async()=>{},recordDecision:x=>{if(x.stage==='window')receipts.push(x.details)},
     searchReleases:async({query,windowKey,limit=25})=>{
       if(mode==='failed refinement' && query.endsWith('DVD'))return {state:'unavailable',status:503};
       const items=Array.from({length:limit},(_,i)=>({indexerId:3,guid:'row-'+i,
         title:'Canonical Anime S01E02 [1080p]',seeders:7,evidence:'unverified'}));
       return {state:'candidates',items,...(windowKey?{cut:{keys:[],truncated:false}}:{})};
     }});
   const invoke=requestId=>discover({requestId,searchTargetEpisodeId:1002,refineResidual:true,sweepTargets:[1002]});
   if(mode==='preview')await invoke(42);
   assert.equal((await invoke(43)).items.length,50);
   assert.equal(receipts.at(-1)[0],Number(mode!=='clean'),mode);
 }
});

test('automatic continuation uses current answers and resets on changed targets or replaced results',async()=>{
 const ids=[1001,1002];
 const show={...detail,total:2,episodeCount:2,format:'TV Series',airDate:'2018-01-01',endDate:'2018-01-08',
   episodes:[...detail.episodes,{id:1002,number:2,type:'Episode',title:'Second'}]};
 const pool=Array.from({length:60},(_,i)=>({indexerId:3,guid:'opaque-'+i,title:'Canonical Anime Batch 1080p',
   size:2000000,seeders:90-i,evidence:'unverified'}));
 const run=(rows,candidateWindow,sweepTargets=ids)=>{
   let calls=0;
   const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:ids}),
    loadDetail:async()=>show,pause:async()=>{},searchReleases:async()=>{
     const offset=calls++*30;
     return {state:'candidates',items:rows.slice(offset,offset+30)};
    }});
   return discover({requestId:12,sweepTargets,candidateWindow});
 };
 const first=await run(pool);
 assert.equal(first.items.length,50);
 assert.equal(first.remainingWindow.length,11);
 assert.ok(first.remainingWindow.every(key=>/^[a-f0-9]{64}$/.test(key)));
 const changed=pool.map((item,i)=>({...item,seeders:i===59?112:item.seeders,
    size:i===58?12345:item.size,downloadUrl:'current'})).reverse();
 const second=await run(changed,first.remainingWindow);
 assert.equal(second.items.length,9);
 assert.equal(second.items.at(-1).seeders,112);
 assert.ok(second.items.every(item=>item.downloadUrl==='current'&&item.size!==12345));
 const fresh=await run(changed,first.remainingWindow,[1002]);
 assert.equal(fresh.items.length,50);
 assert.equal(fresh.items[0].seeders,112);
 const replaced=await run(pool.map(item=>({...item,guid:'new-'+item.guid})),first.remainingWindow);
 assert.equal(replaced.items.length,50);
 assert.ok(replaced.items.every(item=>item.guid.startsWith('new-')));
});

test('continuation never spills more than 800 additional digests or promotes overflow into the fair prefix',async()=>{
 const ids=[1001,1002];
 const show={...detail,total:2,episodeCount:2,format:'TV Series',airDate:'2018-01-01',endDate:'2018-01-08',
   episodes:[...detail.episodes,{id:1002,number:2,type:'Episode',title:'Second'}]};
 const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:ids}),
  loadDetail:async()=>show,pause:async()=>{},releaseQueries:()=>['Canonical Anime','Another Canonical Anime','Canonical Series'],
  searchReleases:async({query,includeRemaining})=>{
   assert.equal(includeRemaining,true);
   const rows=Array.from({length:200},(_,i)=>({indexerId:3,guid:query+'-'+i,title:'Canonical Anime Batch 1080p',
     size:2000000,seeders:i<50?10:100,evidence:'unverified'}));
   return {state:'candidates',items:rows.slice(0,50),remainingItems:rows.slice(50)};
  }});
 const first=await discover({requestId:12,sweepTargets:ids});
 assert.equal(first.items.length,50);
 assert.ok(first.items.every(item=>item.seeders===10));
 assert.equal(first.remainingWindow.length,801);
 assert.equal(new Set(first.remainingWindow).size,801);
});

test('only a focused complete watch reads memos, the broad rotation can record fresh evidence',async()=>{
  const current={...request,title:detail.title,monitorFuture:true,episodeIds:[1001,1002]};
  const tv={...detail,format:'TV Series',total:2,episodes:[...detail.episodes,
    {id:1002,number:2,type:'Episode',title:'Second'}]};
  for(const [round,count,interrupted,closed,expected] of [
    [6,1,false,false,1002],[7,1,false,false,undefined],[8,1,false,false,1002],
    [9,51,false,false,undefined],[9,1,true,false,undefined],[9,1,false,true,undefined],
    [7,51,false,false],[7,1,true,false],[15,1,false,true]
  ]){
    let queries=0;
    const discover=createRequestCandidateDiscovery({
      readRequest:()=>({...current,watchClosed:closed}),loadDetail:async()=>tv,
      releaseQueries:async()=>['Alias Anime'],pause:async()=>{},
      searchReleases:async({query})=>interrupted && !queries++?{state:'held',reason:'provider_unavailable'}:
        {state:'candidates',items:Array.from({length:Math.min(count,17)},(_,i)=>({
          indexerId:1,guid:(count>50?query:'old')+i,title:'Canonical Anime S01E01 [2026] 1080p',seeders:10,evidence:'unverified'}))}
    });
    const result=await discover({requestId:12,candidateRound:round,coveredEpisodeIds:[1001],searchTargetEpisodeId:1002});
    assert.equal(result.state,'candidates',JSON.stringify({round,count,interrupted,reason:result.reason}));
    assert.equal(result.focusedWatchTarget,expected,JSON.stringify([round,count,interrupted,closed]));
    assert.equal(result.broadWatchTarget,round===7 && count===1 && !interrupted ? 1002 : undefined);
    if(round===7)assert.equal(result.deferredSingles,undefined);
  }
});

test('episodic Web watches can reuse exact inspection evidence but never defer by caption',async()=>{
  const old={id:1001,number:1,type:'Episode',title:'First'};
  const second={id:1002,number:2,type:'Episode',title:'Second'};
  for(const [format,round,prior,expected] of [
    ['Web',9,old,1002],['Web',15,old],['Web',9,null],['Web',9,{...old,type:'Special'}],
    ['Web',9,{...old,editionAlias:true}],['OVA',9,old],['Movie',9,old],['TV Special',9,old],[null,9,old]
  ]){
    const episodes=prior?[prior,second]:[second];
    const discover=createRequestCandidateDiscovery({
      readRequest:()=>({...request,title:detail.title,monitorFuture:true,episodeIds:episodes.map(e=>e.id)}),
      loadDetail:async()=>({...detail,format,episodes,total:episodes.length}),
      releaseQueries:async()=>['Alias Anime'],pause:async()=>{},
      searchReleases:async()=>({state:'candidates',items:[{indexerId:1,guid:'old',
        title:'[Group] Canonical Anime - 01 [1080p AMZN WEB-DL AVC EAC3][MultiSub][1234ABCD]',
        seeders:10,evidence:'unverified'}]})
    });
    const result=await discover({requestId:12,candidateRound:round,coveredEpisodeIds:[1001],searchTargetEpisodeId:1002});
    assert.equal(result.state,'candidates');
    assert.equal(result.focusedWatchTarget,expected,JSON.stringify([format,round,prior]));
    assert.equal(result.broadWatchTarget,round===15?1002:undefined);
    assert.equal(result.deferredSingles,undefined);
    assert.equal(result.items.length,1);
  }
});

test('only the current correction can surface a matching overflow hash before the fair cut',async()=>{
  const hash='c'.repeat(40),other='d'.repeat(40);
  const show={...detail,total:2,episodeCount:2,format:'TV Series',airDate:'2018-01-01',endDate:'2018-01-08',
    episodes:[...detail.episodes,{id:1002,number:2,type:'Episode',title:'Second'}]};
  let calls=0;
  const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:[1001,1002]}),
    loadDetail:async()=>show,pause:async()=>{},releaseQueries:()=>['Canonical Anime','Another Canonical Anime'],
    searchReleases:async({includeRemaining})=>{
      calls++;
      assert.equal(includeRemaining,true);
      const rows=Array.from({length:74},(_,i)=>({indexerId:3,guid:'key'+i,title:'Canonical Anime S01E01 [1080p]',
        ...(i>=67 && i!==72?{infoHash:hash}:i===72?{infoHash:other}:{}),
        size:200000000,seeders:i<50?70:10,evidence:'unverified'}));
      return {state:'candidates',items:rows.slice(0,50),remainingItems:rows.slice(50)};
    }});
  const input={requestId:12,sweepTargets:[1001],searchTargetEpisodeId:1001};
  const ordinary=await discover(input);
  const after=calls;
  assert.ok(after>0);
  assert.equal(ordinary.items.length,50);
  assert.ok(ordinary.items.every(row=>!row.infoHash));
  const approved={...input,correction:{episodeId:1001,hash}};
  const first=await discover({...approved,candidateWindow:ordinary.remainingWindow});
  assert.equal(first.items.length,50);
  assert.ok(first.items.slice(0,6).every(row=>row.infoHash===hash));
  assert.ok(!first.items[6].infoHash);
  const tail=await discover({...approved,candidateWindow:first.remainingWindow});
  assert.equal(new Set([...first.items,...tail.items].map(row=>row.guid)).size,74);
  assert.equal(tail.items.filter(row=>row.infoHash===hash).length,0);
  const changed=await discover({...input,correction:{episodeId:1001,hash:other},candidateWindow:first.remainingWindow});
  assert.equal(changed.items[0].infoHash,other);
  for(const correction of [null,{episodeId:1002,hash},{episodeId:1001,hash:'bad'}]){
    const current=await discover({...input,correction});
    assert.deepEqual(current.items,ordinary.items);
  }
  assert.equal(calls,after);
});

for (const reverse of [false,true])test('correction uses only corroborated ordinal retrieval within the current answer '+reverse,async()=>{
  const title='Northern Castle! (2018)',other='Pale Fortress! (2018)',alternate='northern castle 2nd season';
  const names=reverse?[other,title]:[title,other];
  const show={...detail,title:names[0],total:2,episodeCount:2,format:'TV Series',airDate:'2018-01-01',endDate:'2018-01-08',
    episodes:[...detail.episodes,{id:1002,number:2,type:'Episode',title:'Second'}]};
  const hash='c'.repeat(40),queries=[];
  let aliases=[alternate,'Pale Fortress Season 2',alternate.toUpperCase()];
  const releaseQueries=Object.assign(async()=>names,{aliases:id=>id===1234?aliases:[]});
  const discover=createRequestCandidateDiscovery({readRequest:()=>({...request,episodeIds:[1001,1002]}),
    loadDetail:async()=>show,pause:async()=>{},releaseQueries,
    searchReleases:async({query})=>{
      queries.push(query);
      return {state:'candidates',items:query===alternate?[{indexerId:3,guid:'key',infoHash:hash,
        title:'[Team] Northern Castle 2nd Season - 02 [1080p]',size:200000000,seeders:6,evidence:'unverified'}]:[]};
    }});
  const input={requestId:12,sweepTargets:[1002],searchTargetEpisodeId:1002};
  const approved={...input,correction:{episodeId:1002,hash}};
  await discover(input);
  assert.ok(queries.length>0 && !queries.includes(alternate));
  const result=await discover(approved);
  assert.equal(result.items[0].sourceQuery,alternate);
  assert.equal(queries.filter(q=>q===alternate).length,1);
  assert.ok(queries.length<=16);
  aliases=['Northern Castle 3rd Season',alternate];
  assert.ok(!(await discover(approved)).items?.length);
});
