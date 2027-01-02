import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openCandidateCheckCache } from '../src/acquisition/candidate-check-cache.mjs';

const request = { id: 1, anidbId: 42, kind: 'series', episodeIds: [1001] };
const candidate = { indexerId: 7, guid: 'private-candidate-guid', title: 'Example - 01', size: 1000 };

test('store a bounded rejection code and episode separator without the release text',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'negev-title-stop-'));
  const file=path.join(dir,'state.sqlite');
  const cache=openCandidateCheckCache(file);
  try {
    for(const title of ['Title 2nd Season - 10','Title S10E10','Title Season 10 - 10']){
      cache.recordDecision({requestId:1,candidate:{...candidate,title},stage:'inspection',
        outcome:'release_title_mismatch',details:[0,0,0,4,1,0,0,3]});
    }
  } finally {cache.close();}
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const rows=db.prepare('SELECT details_json FROM acquisition_candidate_decisions ORDER BY id').all();
    assert.deepEqual(rows.map(row=>JSON.parse(row.details_json).slice(4)),[
      [0,2,0,10,1,0,0,0,3,1,2,10,0,0],[0,10,0,10,1,1,0,0,3,0,10,10,0,0],[0,10,0,10,1,2,0,0,3,0,10,10,0,0]
    ]);
  } finally {db.close();await rm(dir,{recursive:true,force:true});}
});

test('absolute mapping context survives cache replay', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-mapping-context-'));
  const cache = openCandidateCheckCache(path.join(dir, 'state.sqlite'), { now: () => 100 });
  try {
    const mappingFiles = [{ name: 'Example - 25.mkv', size: 100 }, { name: 'Example - 26.mkv', size: 100 }];
    cache.put({ request, candidate, result: { state: 'preflight', episodeIds: [1001],
      mappingFiles, filesToExclude: [mappingFiles[1]] } });
    assert.deepEqual(cache.get({ request, candidate }).mappingFiles, mappingFiles);
  } finally { cache.close(); await rm(dir, { recursive: true, force: true }); }
});

test('legacy subset previews are refreshed without discarding unrelated cached evidence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-old-context-'));
  const file = path.join(dir, 'state.sqlite');
  const cache = openCandidateCheckCache(file, { now: () => 100 });
  const raw = new DatabaseSync(file);
  try {
    const other = { ...candidate, guid: 'unrelated' };
    cache.put({ request, candidate, result: { state: 'preflight', episodeIds: [1001],
      filesToExclude: [{ name: 'Example - 25.mkv', size: 100 }] } });
    cache.put({ request, candidate: other, result: { state: 'held', reason: 'invalid_metainfo' } });
    for (const revision of [3, 1, undefined]) {
      for (const row of raw.prepare('SELECT cache_key,result_json FROM acquisition_candidate_checks').all()) {
        const result = JSON.parse(row.result_json);
        if (result.state !== 'preflight') continue;
        result._mappingContextRevision = revision;
        raw.prepare('UPDATE acquisition_candidate_checks SET result_json=? WHERE cache_key=?').run(JSON.stringify(result), row.cache_key);
      }
      assert.equal(cache.get({ request, candidate }), null);
      assert.equal(cache.get({ request, candidate: other }).reason, 'invalid_metainfo');
    }
  } finally { raw.close(); cache.close(); await rm(dir, { recursive: true, force: true }); }
});

test('v399 preview decisions are refreshed for season identity and optional clip changes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-v399-preview-'));
  const file = path.join(dir, 'state.sqlite');
  const cache = openCandidateCheckCache(file, { now: () => 101 });
  const raw = new DatabaseSync(file);
  try {
    const cases = [
      ['old-season-ok', { state: 'preflight', episodeIds: [1001], _titleEvidenceRevision: 6 }],
      ['old-scope-mismatch', { state: 'held', reason: 'related_installment_mismatch',
        _relatedGuardRevision: 'trusted-title-season-v9-short-work-coordinates' }],
      ['old-tagged-clip', { state: 'held', reason: 'ambiguous_or_unrequested_video',
        _packSubsetRevision: 'trusted-special-directory-v6-season-partition' }],
    ];
    const keyFor = c => createHash('sha256').update(JSON.stringify([
      'candidate-check-v4-bonuses', request.id, request.anidbId, request.kind, request.episodeIds,
      c.indexerId, request.title, c.guid, c.title, c.size, c.sourceQuery, c.targetEpisodeId,
    ])).digest('hex');
    const insert = raw.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)');
    for (const [guid, old] of cases) {
      const checked = { request, candidate: { ...candidate, guid } };
      insert.run(keyFor(checked.candidate), 42, '[1001]', JSON.stringify(old), 100, 21600100);
      assert.equal(cache.get(checked), null, guid);
      const fresh = { state: 'held', reason: 'invalid_metainfo' };
      cache.put({ ...checked, result: fresh });
      assert.deepEqual(cache.get(checked), fresh);
    }
  } finally { raw.close(); cache.close(); await rm(dir, { recursive: true, force: true }); }
});

test('old subset-pack rejection is reconsidered without flushing unrelated evidence', async () => {
 const dir=await mkdtemp(path.join(tmpdir(),'negev-subset-pack-cache-')),dbPath=path.join(dir,'db.sqlite');
 let cache=openCandidateCheckCache(dbPath,{now:()=>100});
 const positive={...candidate,guid:'positive'},other={...candidate,guid:'other'};
 cache.put({request,candidate:positive,result:{state:'preflight',episodeIds:[1001]}});
 cache.put({request,candidate:other,result:{state:'held',reason:'invalid_metainfo'}});cache.close();
 const key=createHash('sha256').update(JSON.stringify(['candidate-check-v4-bonuses',request.id,request.anidbId,request.kind,[...request.episodeIds],candidate.indexerId,request.title,candidate.guid,candidate.title,candidate.size,candidate.sourceQuery,candidate.targetEpisodeId])).digest('hex');
 const db=new DatabaseSync(dbPath);db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(key,42,'[1001]',JSON.stringify({state:'held',reason:'ambiguous_or_unrequested_video',_packSubsetRevision:'trusted-special-directory-v4-registered-pack'}),100,21600100);db.close();
 cache=openCandidateCheckCache(dbPath,{now:()=>101});try{
 assert.equal(cache.get({request,candidate}),null);assert.equal(cache.get({request,candidate:positive}).state,'preflight');assert.equal(cache.get({request,candidate:other}).reason,'invalid_metainfo');
 const result={state:'held',reason:'ambiguous_or_unrequested_video'};cache.put({request,candidate,result});cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>102});assert.deepEqual(cache.get({request,candidate}),result);
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});

test('v319 wrong-identity negatives recheck once without flushing positives or unrelated negatives', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-offset-cache-')), dbPath = path.join(dir, 'state.sqlite');
  let clock = 100, cache = openCandidateCheckCache(dbPath, { now: () => clock });
  const positive = { ...candidate, guid: 'positive' }, other = { ...candidate, guid: 'unsafe' };
  try {
    cache.put({ request, candidate: positive, result: { state: 'preflight', episodeIds: [1001] } });
    cache.put({ request, candidate: other, result: { state: 'held', reason: 'invalid_metainfo' } });
    cache.close();
    const db = new DatabaseSync(dbPath);
    const key = createHash('sha256').update(JSON.stringify(['candidate-check-v4-bonuses', request.id, request.anidbId,
      request.kind, [...request.episodeIds], candidate.indexerId, request.title, candidate.guid, candidate.title,
      candidate.size, candidate.sourceQuery, candidate.targetEpisodeId])).digest('hex');
    db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(key, 42, '[1001]',
      JSON.stringify({ state: 'held', reason: 'shoko_preview_wrong_identity' }), 100, 21600100);
    const baseline = db.prepare('SELECT cache_key,checked_ms,expires_ms,result_json FROM acquisition_candidate_checks WHERE cache_key<>? ORDER BY cache_key').all(key);
    db.close();
    cache = openCandidateCheckCache(dbPath, { now: () => clock });
    assert.equal(cache.get({ request, candidate }), null, 'old reason alone cannot distinguish a transient evidence failure');
    assert.equal(cache.get({ request, candidate: positive }).state, 'preflight');
    assert.equal(cache.get({ request, candidate: other }).reason, 'invalid_metainfo');
    clock = 200;
    const genuine = { state: 'held', reason: 'shoko_preview_wrong_identity' };
    cache.put({ request, candidate, result: genuine });
    cache.close(); cache = openCandidateCheckCache(dbPath, { now: () => clock });
    assert.deepEqual(cache.get({ request, candidate }), genuine);
    const inspect = new DatabaseSync(dbPath);
    assert.deepEqual(inspect.prepare('SELECT cache_key,checked_ms,expires_ms,result_json FROM acquisition_candidate_checks WHERE cache_key<>? ORDER BY cache_key').all(key), baseline);
    assert.equal(inspect.prepare('SELECT expires_ms FROM acquisition_candidate_checks WHERE cache_key=?').get(key).expires_ms, 200 + 6 * 3600000);
    inspect.close();
    clock = 200 + 6 * 3600000 - 1;
    assert.deepEqual(cache.get({ request, candidate }), genuine);
    clock++;
    assert.equal(cache.get({ request, candidate }), null);
  } finally { cache.close(); await rm(dir, { recursive: true, force: true }); }
});

test('deterministic candidate evidence survives restart without raw GUIDs; transient failures do not', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'negev-candidate-cache-'));
  const dbPath = path.join(dir, 'state.sqlite');
  let clock = 100, cache = openCandidateCheckCache(dbPath, { now: () => clock });
  try {
    const key = { request, candidate };
    cache.put({ ...key, result: { state: 'held', reason: 'shoko_preview_wrong_identity' } });
    cache.close(); cache = openCandidateCheckCache(dbPath, { now: () => clock });
    assert.equal(cache.get(key).reason, 'shoko_preview_wrong_identity');
    assert.equal(cache.get({ ...key, candidate: { ...candidate, size: 999 } }), null);
    cache.put({ ...key, candidate: { ...candidate, guid: 'outage' },
      result: { state: 'held', reason: 'provider_unavailable' } });
    assert.equal(cache.get({ ...key, candidate: { ...candidate, guid: 'outage' } }), null);
    cache.invalidateTarget({ anidbId: 42, episodeId: 1001 });
    assert.equal(cache.get(key), null);
    cache.close();
    assert.equal((await readFile(dbPath)).includes(Buffer.from(candidate.guid)), false);
    cache = openCandidateCheckCache(dbPath, { now: () => clock });
  } finally { cache.close(); await rm(dir, { recursive: true, force: true }); }
});


test('earlier preview-policy rejections are not replayed after the policy changes',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-cache-policy-')),dbPath=path.join(dir,'db.sqlite');let cache=openCandidateCheckCache(dbPath,{now:()=>100});
 try{
  cache.close();const db=new DatabaseSync(dbPath);
  const key=createHash('sha256').update(JSON.stringify(['candidate-check-v1',request.id,request.anidbId,request.kind,[...request.episodeIds],candidate.indexerId,request.title,candidate.guid,candidate.title,candidate.size,candidate.sourceQuery,candidate.targetEpisodeId])).digest('hex');
  db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(key,42,JSON.stringify([1001]),JSON.stringify({state:'held',reason:'shoko_preview_wrong_identity'}),100,21600100);db.close();
  cache=openCandidateCheckCache(dbPath,{now:()=>100});assert.equal(cache.get({request,candidate}),null);
  cache.put({request,candidate,result:{state:'preflight',shokoPreview:'uncertain',shokoPreviewConflict:'absolute_number_offset',episodeIds:[1001]}});
  assert.equal(cache.get({request,candidate}).shokoPreviewConflict,'absolute_number_offset');
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});

test('legacy season-mismatch decisions are reconsidered without flushing other evidence',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-text-season-cache-')),dbPath=path.join(dir,'state.sqlite');let cache=openCandidateCheckCache(dbPath,{now:()=>100});cache.close();
 const legacyKey=c=>createHash('sha256').update(JSON.stringify(['candidate-check-v4-bonuses',request.id,request.anidbId,request.kind,[...request.episodeIds],c.indexerId,request.title,c.guid,c.title,c.size,c.sourceQuery,c.targetEpisodeId])).digest('hex');
 const other={...candidate,guid:'unrelated-cache'},positive={...candidate,guid:'positive-cache'};const db=new DatabaseSync(dbPath);
 for(const [c,result]of [[candidate,{state:'held',reason:'related_installment_mismatch'}],[other,{state:'held',reason:'invalid_metainfo'}],[positive,{state:'preflight',episodeIds:[1001]}]])db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(legacyKey(c),42,'[1001]',JSON.stringify(result),100,21600100);db.close();
 cache=openCandidateCheckCache(dbPath,{now:()=>100});try{
  assert.equal(cache.get({request,candidate}),null);
  assert.equal(cache.get({request,candidate:other}).reason,'invalid_metainfo');
  assert.equal(cache.get({request,candidate:positive}),null,
    'legacy positives also need their checked title and retrieval evidence refreshed');
  const result={state:'held',reason:'related_installment_mismatch'};cache.put({request,candidate,result});
  assert.deepEqual(cache.get({request,candidate}),result);cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>101});assert.deepEqual(cache.get({request,candidate}),result);
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});

test('updated evidence policies refresh old holds and preserve current holds across restart',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-text-episode-cache-')),dbPath=path.join(dir,'state.sqlite');let cache=openCandidateCheckCache(dbPath,{now:()=>100});cache.close();
 const key=c=>createHash('sha256').update(JSON.stringify(['candidate-check-v4-bonuses',request.id,request.anidbId,request.kind,[...request.episodeIds],c.indexerId,request.title,c.guid,c.title,c.size,c.sourceQuery,c.targetEpisodeId])).digest('hex');
 const cases=[['title',{state:'held',reason:'release_title_mismatch'}],['season',{state:'held',reason:'related_installment_mismatch',_relatedGuardRevision:'trusted-title-season-v1'}],['soundtrack',{state:'held',reason:'unsafe_or_unselected_file'}]];
 const db=new DatabaseSync(dbPath);for(const [guid,result]of cases){const c={...candidate,guid};db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(key(c),42,'[1001]',JSON.stringify(result),100,21600100);}db.close();
 cache=openCandidateCheckCache(dbPath,{now:()=>101});try{
  for(const [guid,legacy]of cases){const c={...candidate,guid};assert.equal(cache.get({request,candidate:c}),null,'old '+legacy.reason+' must not hold the saved request');
   const result={state:'held',reason:legacy.reason};cache.put({request,candidate:c,result});assert.deepEqual(cache.get({request,candidate:c}),result);}
  cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>102});for(const [guid,result]of cases)assert.deepEqual(cache.get({request,candidate:{...candidate,guid}}),{state:'held',reason:result.reason});
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});


test('v298 season and video-budget negatives recheck while fresh decisions remain reusable',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-year-pack-cache-')),dbPath=path.join(dir,'state.sqlite');let cache=openCandidateCheckCache(dbPath,{now:()=>100});cache.close();
 const key=c=>createHash('sha256').update(JSON.stringify(['candidate-check-v4-bonuses',request.id,request.anidbId,request.kind,[...request.episodeIds],c.indexerId,request.title,c.guid,c.title,c.size,c.sourceQuery,c.targetEpisodeId])).digest('hex');
 const cases=[['year',{state:'held',reason:'related_installment_mismatch',_relatedGuardRevision:'trusted-title-season-v2'}],['pack',{state:'held',reason:'video_budget_exceeded'}]];
 const db=new DatabaseSync(dbPath);for(const [guid,result]of cases){const c={...candidate,guid};db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(key(c),42,'[1001]',JSON.stringify(result),100,21600100);}db.close();
 cache=openCandidateCheckCache(dbPath,{now:()=>101});try{
  for(const [guid,old]of cases){const c={...candidate,guid};assert.equal(cache.get({request,candidate:c}),null);cache.put({request,candidate:c,result:{state:'held',reason:old.reason}});}
  cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>102});
  for(const [guid,old]of cases)assert.deepEqual(cache.get({request,candidate:{...candidate,guid}}),{state:'held',reason:old.reason});
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});

 test('v317 rechecks legacy provider-derived title rejection once across reopen',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-provider-cache-')),dbPath=path.join(dir,'state.sqlite');let cache=openCandidateCheckCache(dbPath,{now:()=>100});cache.close();
 const key=createHash('sha256').update(JSON.stringify(['candidate-check-v4-bonuses',request.id,request.anidbId,request.kind,[...request.episodeIds],candidate.indexerId,request.title,candidate.guid,candidate.title,candidate.size,candidate.sourceQuery,candidate.targetEpisodeId])).digest('hex');
 const db=new DatabaseSync(dbPath);db.prepare('INSERT INTO acquisition_candidate_checks VALUES(?,?,?,?,?,?)').run(key,42,'[1001]',JSON.stringify({state:'held',reason:'release_title_mismatch',_titleIdentityRevision:'literal-season-title-v9-corroborated-alias'}),100,21600100);db.close();
 cache=openCandidateCheckCache(dbPath,{now:()=>101});try{assert.equal(cache.get({request,candidate}),null);cache.put({request,candidate,result:{state:'held',reason:'provider_unavailable'}});assert.equal(cache.get({request,candidate}),null);cache.put({request,candidate,result:{state:'held',reason:'release_title_mismatch'}});cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>102});assert.deepEqual(cache.get({request,candidate}),{state:'held',reason:'release_title_mismatch'});}finally{cache.close();await rm(dir,{recursive:true,force:true});}
 });

test('new broad provenance rechecks legacy targeted rejection while preserving unrelated evidence across reopen',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-broad-cache-')),dbPath=path.join(dir,'state.sqlite');
 const narrow={...candidate,sourceQuery:'Example 01',targetEpisodeId:1001},broad={...narrow,broadSourceQuery:'Example'};
 let cache=openCandidateCheckCache(dbPath,{now:()=>100});try{
  cache.put({request,candidate:narrow,result:{state:'held',reason:'targeted_result_wrong_episode'}});
  cache.put({request,candidate,result:{state:'held',reason:'shoko_preview_wrong_identity'}});
  cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>101});
  assert.equal(cache.get({request,candidate:broad}),null);
  assert.equal(cache.get({request,candidate:narrow}).reason,'targeted_result_wrong_episode');
  assert.equal(cache.get({request,candidate}).reason,'shoko_preview_wrong_identity');
  cache.put({request,candidate:broad,result:{state:'preflight',episodeIds:[1001]}});
  cache.close();cache=openCandidateCheckCache(dbPath,{now:()=>102});assert.equal(cache.get({request,candidate:broad}).state,'preflight');
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});

test('legacy positive title evidence refreshes after restart without clearing unrelated negatives', async () => {
 const dir=await mkdtemp(path.join(tmpdir(),'negev-title-evidence-')),file=path.join(dir,'db.sqlite');
 let cache=openCandidateCheckCache(file,{now:()=>100});
 const other={...candidate,guid:'negative'};
 const result={state:'preflight',identityTitle:'Example',searchQuery:'Example',episodeIds:[1001]};
 cache.put({request,candidate,result});
 cache.put({request,candidate:other,result:{state:'held',reason:'invalid_metainfo'}});
 cache.close();
 const raw=new DatabaseSync(file);
 const row=raw.prepare("SELECT cache_key,result_json FROM acquisition_candidate_checks WHERE json_extract(result_json,'$.state')='preflight'").get();
 const legacy={...JSON.parse(row.result_json),_titleEvidenceRevision:13};
 raw.prepare('UPDATE acquisition_candidate_checks SET result_json=? WHERE cache_key=?').run(JSON.stringify(legacy),row.cache_key);
 const negative=raw.prepare("SELECT * FROM acquisition_candidate_checks WHERE json_extract(result_json,'$.state')='held'").get();
 raw.close();cache=openCandidateCheckCache(file,{now:()=>101});
 try {
  assert.equal(cache.get({request,candidate}),null);
  assert.equal(cache.get({request,candidate:other}).reason,'invalid_metainfo');
  cache.put({request,candidate,result});cache.close();cache=openCandidateCheckCache(file,{now:()=>102});
  assert.deepEqual(cache.get({request,candidate}),result);
  const read=new DatabaseSync(file,{readOnly:true});
  try {assert.deepEqual(read.prepare("SELECT * FROM acquisition_candidate_checks WHERE json_extract(result_json,'$.state')='held'").get(),negative);}finally{read.close();}
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});
test('inspection coordinates contain no provider strings or release group',async()=>{
 const {inspectionCoordinates}=await import('../src/acquisition/candidate-check-cache.mjs');
 assert.deepEqual(inspectionCoordinates('[S09] Family (2026 2 Cour) S02E13'),[2026,2,2,13]);
 assert.deepEqual(inspectionCoordinates('Family - 34'),[0,0,0,34]);
});
test('diagnostics never interpret a suffix or release group as a season',async()=>{
 const {inspectionCoordinates}=await import('../src/acquisition/candidate-check-cache.mjs');
 assert.deepEqual(inspectionCoordinates('[Test] Series - 10 [1080p]'),[0,0,0,10]);
 assert.deepEqual(inspectionCoordinates('[S09] Series.S02E13.1080p'),[0,2,0,13]);
 assert.deepEqual(inspectionCoordinates('[Test] 名前 (2026 第2クール) - 03'),[2026,0,2,3]);
});

test('only compound labels with pre-folder rejections need fresh evidence', async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-caption-')), file=path.join(dir,'db.sqlite');
 const cache=openCandidateCheckCache(file);
 t.after(async()=>{raw.close();cache.close();await rm(dir,{recursive:true,force:true});});
 const raw=new DatabaseSync(file);

 for(const [guid,title,reason] of [
    ['local','[Group] Example 2nd Season Part 2 - 11','release_title_mismatch'],
    ['serial','[Group] Example S02E23','related_installment_mismatch']]){
   const item={...candidate,guid,title},verdict={state:'held',reason};
   cache.put({request,candidate:item,result:verdict});
   raw.exec("UPDATE acquisition_candidate_checks SET result_json=json_remove(result_json,'$._courPolicy')");
   assert.equal(cache.get({request,candidate:item}),null);
   cache.put({request,candidate:item,result:verdict});
   assert.deepEqual(cache.get({request,candidate:item}),verdict);
 }
 const mixed={...candidate,guid:'mixed',title:'[Group] Example (Extra Stage and Third Stage) BD'};
 const result={state:'held',reason:'release_title_mismatch'};
 for(const c of [candidate,mixed])cache.put({request,candidate:c,result});
 raw.exec("UPDATE acquisition_candidate_checks SET result_json=json_remove(result_json,'$._captionFolders')");
 assert.equal(cache.get({request,candidate:mixed}),null);
 assert.deepEqual(cache.get({request,candidate}),result);
 cache.put({request,candidate:mixed,result});
 assert.deepEqual(cache.get({request,candidate:mixed}),result);
});

test('single mapping hint requires unchanged scope, descriptor and unexpired evidence after restart',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-owned-single-'));
 const file=path.join(dir,'state.sqlite');
 const scope={...request,episodeIds:[1001,1002]},torrentHash='a'.repeat(40);
 const files=[{name:'Example - 01.mkv',size:1000,episodeIds:[1001]}];
 const result={state:'preflight',files,episodeIds:[1001],torrentHash};
 const prior=openCandidateCheckCache(file,{now:()=>1});
 const numbering='[[1001,1],[1002,2]]';
 prior.rememberSingle({request:scope,candidate,result,numbering});
 prior.close();
 let ms=1801000;
 const cache=openCandidateCheckCache(file,{now:()=>ms});
 t.after(async()=>{cache.close();await rm(dir,{recursive:true,force:true})});
 const prepared={expected:{hash:torrentHash},files};
 const input={request:scope,candidate,prepared,numbering};
 assert.equal(cache.singleTarget(input),1001);
 ms=0;assert.equal(cache.singleTarget(input),undefined);ms=1801000;
 for(const changed of [{numbering:'[[1001,2],[1002,1]]'},{candidate:{...candidate,title:'Other'}},{candidate:{...candidate,size:1200}},
  {prepared:{...prepared,expected:{hash:'b'.repeat(40)}}},{prepared:{...prepared,files:[...files,...files]}},
  {request:{...scope,episodeIds:[1001,1002,1003]}},{request:{...scope,id:44}}])
   assert.equal(cache.singleTarget({...input,...changed}),undefined);
 ms=3600001;
 assert.equal(cache.singleTarget(input),undefined);
});

test('a late preview cannot restore a deleted mapping, including after reopen',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-late-preview-'));
 const file=path.join(dir,'state.sqlite');
 let ms=100;
 let cache=openCandidateCheckCache(file,{now:()=>ms});
 t.after(async()=>{cache.close();await rm(dir,{recursive:true,force:true})});
 const input={request,candidate,result:{state:'preflight',episodeIds:[1001]}};
 for(const invalidate of [()=>cache.invalidateTitle(42),()=>cache.invalidateTarget({anidbId:42,episodeId:1001})]){
   const generation=cache.generation(42);
   invalidate();
   cache.put({...input,generation});cache.close();
   cache=openCandidateCheckCache(file,{now:()=>ms});
   assert.equal(cache.get(input),null);
 }
 const generation=cache.generation(42);
 cache.invalidateTitle(43);
 cache.put({...input,generation});
 assert.equal(cache.get(input).state,'preflight');
 ms=99;assert.equal(cache.get(input),null);
});

test('bounded inspection retains comparison and timing without the release, URL or GUID',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-inspect-'));
 const file=path.join(dir,'state.sqlite');
 const cache=openCandidateCheckCache(file);
 try {
   const descriptor=[28,26,2,90000,0,0];
   const values=[26,1440,6,9,2,0,2,1924];
   cache.recordDecision({requestId:1,candidate,stage:'inspection',outcome:'preflight',
     descriptor,details:[...Array(18).fill(0),...values]});
   const db=new DatabaseSync(file,{readOnly:true});
   try {
     const row=db.prepare('SELECT * FROM acquisition_candidate_decisions').get();
     assert.deepEqual(JSON.parse(row.details_json).slice(27),[...values,...descriptor]);
     assert.doesNotMatch(JSON.stringify(row),/private-candidate-guid|Example/);
   } finally {db.close();}
 } finally {cache.close();await rm(dir,{recursive:true,force:true});}
});

test('recent successful decisions survive noisy retries within the original per-request and total bounds',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-receipts-'));
 const pathDb=path.join(dir,'state.sqlite');
 const cache=openCandidateCheckCache(pathDb);
 try{
   const save=(requestId,outcome)=>cache.recordDecision({requestId,stage:'submit',candidate,outcome,
     details:[1,requestId,null,null,1002,0,1,1080,5,37,2,0]});
   for(let i=0;i<26;i++)save(1,'stopped_observed');
   for(let i=0;i<50;i++)save(1,'candidate_changed');
   const seed=new DatabaseSync(pathDb);
   try{
     seed.exec(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<1500)
       INSERT INTO acquisition_candidate_decisions SELECT NULL,2+n%50,'query',NULL,'candidates','[]',n FROM rows`);
   }finally{seed.close()}
   save(51,'submit_unavailable');
 }finally{cache.close()}
 const db=new DatabaseSync(pathDb,{readOnly:true});
 try{
   const count=where=>db.prepare('SELECT count(*) n FROM acquisition_candidate_decisions '+where).get().n;
   assert.equal(count(''),1536);
   assert.equal(count("WHERE outcome='stopped_observed'"),26);
   assert.ok(count('WHERE request_id=1')<=36);
 }finally{db.close();await rm(dir,{recursive:true,force:true})}
});

test('reopened season windows retain only bounded numeric keys without titles or GUIDs',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-window-')),file=path.join(dir,'db.sqlite');
 let cache=openCandidateCheckCache(file,{now:()=>100});
 const secret='secret-location';
 const listing={indexerId:9,guid:'https://example.invalid/'+secret,title:'Private Name'};
 const key=parseInt(createHash('sha256').update(JSON.stringify([listing.indexerId,listing.guid])).digest('hex').slice(0,12),16);
 try{
   for(let i=0;i<6;i++){
     cache.recordDecision({requestId:1,stage:'window',outcome:'season_candidates',
       details:[1,i,0,300,1,key,...Array(300).fill(secret)]});
   }
   cache.recordDecision({requestId:1,stage:'inspection',outcome:'release_title_mismatch',candidate:listing});
   cache.close();cache=openCandidateCheckCache(file,{now:()=>101});
   const db=new DatabaseSync(file,{readOnly:true});
   try{
     const rows=db.prepare("SELECT * FROM acquisition_candidate_decisions ORDER BY id").all();
     assert.equal(rows.length,5);
     assert.ok(!JSON.stringify(rows).includes(secret));
     assert.ok(!JSON.stringify(rows).includes('Private Name'));
     const first=JSON.parse(rows[0].details_json);
     assert.equal(first.length,261);
     assert.equal(first[1],2);
     assert.equal(first[5],parseInt(rows.at(-1).candidate_key.slice(0,12),16));
     assert.ok(first.slice(6).every(v=>v===null));
   }finally{db.close()}
 }finally{cache.close();await rm(dir,{recursive:true,force:true})}
});

test('a numeric title hold is retained only with the fresh descriptor that produced it',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-inspect-')),file=path.join(dir,'state.sqlite');
 const cache=openCandidateCheckCache(file);
 try{
   const descriptor=[6,6,0,4000,0,0],titleHold=[3,6,6,7,12,6,0];
   for(const [hit,shape] of [[0,titleHold],[1,titleHold],[0,[...titleHold.slice(1),'raw title']]]){
     cache.recordDecision({requestId:1,stage:'inspection',outcome:'release_title_mismatch',candidate,
       details:[hit,...Array(17).fill(0)],descriptor,titleHold:shape});
   }
   const db=new DatabaseSync(file,{readOnly:true});
   try{
     const rows=db.prepare('SELECT details_json FROM acquisition_candidate_decisions ORDER BY id').all();
     assert.deepEqual(rows.map(r=>JSON.parse(r.details_json).slice(27)),[[...descriptor,...titleHold],[],descriptor]);
   }finally{db.close()}
 }finally{cache.close();await rm(dir,{recursive:true,force:true})}
});

test('an unavailable title stamp cannot seed a reusable hold or positive',async()=>{
 const cache=openCandidateCheckCache(':memory:');
 const scope={request:{...request,episodeIds:[1001,1002]},candidate};
 try{
   for(const result of [{state:'held',reason:'release_title_mismatch'},
       {state:'preflight',episodeIds:[1001],torrentHash:'a'.repeat(40)}]){
     for(const titleContext of [null,undefined,'malformed']){
       cache.put({...scope,titleContext,result});
       assert.equal(cache.get({...scope,titleContext:'b'.repeat(64)}),null);
     }
   }
   // Older versions had no context field. Keep their original lifetime.
   cache.put({...scope,result:{state:'held',reason:'release_title_mismatch'}});
   assert.equal(cache.get({...scope,titleContext:'b'.repeat(64)}).reason,'release_title_mismatch');
 }finally{cache.close()}
});

test('a prior stamp without a canonical title cannot match a return to the saved name',async()=>{
 const {candidateTitleContext}=await import('../src/acquisition/candidate-check-cache.mjs');
 const aliases=['Northern Skies (2026)','Winter Story (2026)'];
 const related={state:'related_titles',anidbId:42,items:[]};
 const previous=createHash('sha256').update(JSON.stringify([42,aliases,[],[],[]])).digest('hex');
 const cache=openCandidateCheckCache(':memory:');
 try{
   for(const [i,title] of aliases.entries()){
     const scope={request:{...request,title,episodeIds:[1001,1002]},candidate};
     const stamp=candidateTitleContext(42,aliases,related,{},title);
     const other=candidateTitleContext(42,aliases,related,{},aliases[1-i]);
     const result=i?{state:'preflight',episodeIds:[1001]}:{state:'held',reason:'release_title_mismatch'};
     cache.put({...scope,titleContext:previous,result});
     assert.equal(cache.get({...scope,titleContext:previous}).state,result.state);
     assert.equal(cache.get({...scope,titleContext:stamp}),null);
     cache.put({...scope,titleContext:stamp,result});
     assert.equal(cache.get({...scope,titleContext:stamp}).state,result.state);
     assert.equal(cache.get({...scope,titleContext:other}),null);
   }
 }finally{cache.close()}
});

test('only fresh ambiguous singles retain a validated shape across reopen',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-inspect-')),file=path.join(dir,'state.sqlite');
 try{
   const cache=openCandidateCheckCache(file);
   const base=[1,1,0,4000,0,0];
   try{
     for(const [hit,shape,outcome='ambiguous_or_unrequested_video'] of
       [[0,4],[1,2],[0,'unsafe'],[0,6],[0,2,'unavailable'],[0,0]]){
       cache.recordDecision({requestId:1,stage:'inspection',outcome,candidate,
         details:[hit,...Array(17).fill(0)],descriptor:[...base,shape]});
     }
   }finally{cache.close()}
   const db=new DatabaseSync(file,{readOnly:true});
   try{
     const rows=db.prepare('SELECT details_json FROM acquisition_candidate_decisions ORDER BY id').all();
     assert.deepEqual(rows.map(r=>JSON.parse(r.details_json).slice(27)),[[...base,4],[],base,base,base,base]);
   }finally{db.close()}
 }finally{await rm(dir,{recursive:true,force:true})}
});

test('cached turns preserve the last fresh diagnostic per hold without displacing distinct current inspections',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-holds-')),file=path.join(dir,'state.sqlite');
 try{
   for(const hit of [0,1]){
     const cache=openCandidateCheckCache(file);
     try{
       for(let pass=0;pass<(hit?12:1);pass++)for(let i=0;i<24;i++){
         if(hit&&pass<11&&i<6)continue;
         const listing={...candidate,guid:'private-key-'+i};
         cache.recordDecision({requestId:1,stage:'inspection',candidate:listing,
           outcome:i<8?'ambiguous_or_unrequested_video':'release_title_mismatch',
           details:[hit,...Array(17).fill(0)],descriptor:[1,1,0,4000,0,0,3],
           titleHold:[6,1,1,2,2,0,2]});
       }
     }finally{cache.close()}
   }
   const db=new DatabaseSync(file,{readOnly:true});
   try{
     const rows=db.prepare('SELECT candidate_key,details_json FROM acquisition_candidate_decisions ORDER BY id DESC').all();
     assert.equal(rows.length,64);
     assert.equal(new Set(rows.slice(0,24).map(r=>r.candidate_key)).size,24);
     const counts=rows.map(r=>JSON.parse(r.details_json));
     assert.ok(counts.slice(0,24).every(c=>c[0]===1&&c.length===27));
     assert.equal(counts.filter(c=>c[0]===0&&c[33]===3).length,8);
     assert.equal(counts.filter(c=>c[0]===0&&c[33]===6).length,16);
   }finally{db.close()}
 }finally{await rm(dir,{recursive:true,force:true})}
});

test('old ambiguity reopens only for eligible named first-season single captions',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-ambiguity-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'checks.sqlite');
 const cases=[
  ['Example S01E02',true],['Example S01E1 [720p]',true],
  ['Example S01E002 [1080p WEB-DL]',true],['Example S01E02 [2160p]',true],
  ['Example S01E00'],['Example S01E01 S01E02'],['Example Complete S01E02'],
  ['Example S02E02'],['Example S01E02-E04'],['Example S01E02 [S02]'],
  ['Example S01E02 [1080p] [Batch]'],['[Group] Example S01E02'],['Example - 02'],
  ['Example S01E02',false,{monitorFuture:true}],['Example S01E02',false,{kind:'movie'}],
  ['Example S01E02',false,{episodeIds:[1001]}],['Example S01E02',false,{},'no_requested_video'],
  ['Example S01E02',false,{},'release_title_mismatch']
 ].map(([title,miss=false,scope={},reason='ambiguous_or_unrequested_video'],i)=>({
  input:{request:{...request,episodeIds:[1001,1002],title:'Example',monitorFuture:false,...scope},
   candidate:{...candidate,guid:'upgrade-'+i,title}},result:{state:'held',reason},miss
 }));
 let cache=openCandidateCheckCache(file,{now:()=>100});
 for(const {input,result} of cases)cache.put({...input,result});
 cache.close();
 const db=new DatabaseSync(file);
 db.exec("UPDATE acquisition_candidate_checks SET result_json=json_set(result_json,'$._packSubsetRevision','trusted-special-directory-v7-tagged-title') WHERE json_extract(result_json,'$.reason')='ambiguous_or_unrequested_video'");
 db.close();
 cache=openCandidateCheckCache(file,{now:()=>101});
 try{
  for(const {input,result,miss} of cases){
   assert.deepEqual(cache.get(input),miss?null:result,input.candidate.guid);
   if(miss)cache.put({...input,result});
  }
 }finally{cache.close();}
 cache=openCandidateCheckCache(file,{now:()=>102});
 try{for(const {input,result} of cases)assert.deepEqual(cache.get(input),result);}
 finally{cache.close();}
});

for(const stream of [false,true])test('only reconsider prior contracted regular title holds once after upgrade '+stream,async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'negev-subtitle-')), file=path.join(dir,'cache.sqlite');
  let cache=openCandidateCheckCache(file,{now:()=>101});
  t.after(async()=>{cache.close();await rm(dir,{recursive:true,force:true});});
  const label=stream?'[Group] Blue and Red S01E02 1080p NF WEB-DL DUAL AAC2.0 H.264 (Sky Legend: Blue & Red, Dual-Audio, Multi-Subs)':'[Group] Blue and Red S01E02 1080p NF WEB-DL DUAL AAC2.0 H.264 (Sky Legend: Blue & Red, Multi-Subs)';
  const rows=[label,label.replace('Red S','Reds S'),label.replace('02 ','02-E06 '),label.split(' (')[0]]
    .map(title=>({request:{...request,episodeIds:[1001,1002]},candidate:{...candidate,title},
      result:{state:'held',reason:'release_title_mismatch'}}));
  for(const row of rows)cache.put(row);
  const db=new DatabaseSync(file);
  const revision=stream?'registered-subtitle-v1':'literal-season-title-v10-named-marker';
  db.prepare("UPDATE acquisition_candidate_checks SET result_json=json_set(result_json,'$._titleIdentityRevision',?) WHERE json_extract(result_json,'$._titleIdentityRevision')=?").run(revision,stream?'regular-subtitle-v1':'registered-subtitle-v1');
  db.close();
  assert.equal(cache.get(rows[0]),null);
  for(const row of rows.slice(1))assert.deepEqual(cache.get(row),row.result);
  cache.put(rows[0]);cache.close();cache=openCandidateCheckCache(file,{now:()=>102});
  assert.deepEqual(cache.get(rows[0]),rows[0].result);
});

test('reopen refuses a fractional positive without clearing unaffected previews',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'negev-fraction-'));
 const file=path.join(dir,'test.sqlite');
 let cache=openCandidateCheckCache(file,{now:()=>100});
 try{
  for(const name of ['S01E01.5','S01E01.1080p']){
   cache.put({request,candidate:{...candidate,guid:name},result:{state:'preflight',episodeIds:[1001],
     files:[{name:name+'.mkv',size:1000,episodeIds:[1001]}]}});
  }
  cache.close();cache=openCandidateCheckCache(file,{now:()=>101});
  assert.equal(cache.get({request,candidate:{...candidate,guid:'S01E01.5'}}),null);
  assert.equal(cache.get({request,candidate:{...candidate,guid:'S01E01.1080p'}}).state,'preflight');
 }finally{cache.close();await rm(dir,{recursive:true,force:true});}
});

test('cached selected files obey the current quality profile without touching excluded files',()=>{
 const cache=openCandidateCheckCache(':memory:');
 try{
   const hd={name:'Example - 01 [1080p].mkv',size:1000,episodeIds:[1001]};
   const uhd={...hd,name:'Example - 01 [3840 × 2160].mkv'};
   const store=file=>cache.put({request,candidate,result:{state:'preflight',episodeIds:[1001],
     files:[file],filesToExclude:[file===uhd?hd:uhd]}});
   store(uhd);
   assert.equal(cache.get({request,candidate})?.reason,'outside_quality_profile');
   assert.equal(cache.get({request,candidate:{...candidate,selectionPolicy:{allowUhd:true}}})?.state,'preflight');
   store(hd);
   assert.equal(cache.get({request,candidate})?.state,'preflight');
 }finally{cache.close()}
});

test('a historical comparison retries only its verified pack after reopen',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'negev-retry-'));
  const file=path.join(dir,'state.sqlite');
  let cache=openCandidateCheckCache(file);
  try {
    const input={request:{...request,episodeIds:[1001,1002]},candidate};
    const hash='a'.repeat(40);
    const result={state:'preflight',episodeIds:[1001,1002],torrentHash:hash,
      correspondence:{state:'previously_verified',files:[]}};
    cache.put({...input,result});
    cache.close();
    cache=openCandidateCheckCache(file);
    assert.equal(cache.get({...input,refreshVerifiedHash:'b'.repeat(40)}).state,'preflight');
    assert.equal(cache.get({...input,refreshVerifiedHash:hash}),null);
    assert.equal(cache.get(input).torrentHash,hash);
    cache.put({...input,result:{...result,correspondence:{state:'likely',files:[]}}});
    assert.equal(cache.get({...input,refreshVerifiedHash:hash}).correspondence.state,'likely');
    cache.put({...input,result:{state:'held',reason:'release_title_mismatch'}});
    assert.equal(cache.get({...input,refreshVerifiedHash:hash}).state,'held');
  } finally {cache.close();await rm(dir,{recursive:true,force:true});}
});

for (const advertised of [false,true]) test('only the next focused watch can defer a confirmed single after restart, advertised='+advertised,async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'watch-single-'));
  const db=path.join(dir,'checks.sqlite');
  const hash='c'.repeat(40), offer={...candidate,...(advertised?{infoHash:hash}:{})};
  const file={name:'Example - 01.mkv',size:1000,episodeIds:[1001]};
  const prepared={expected:{hash},files:[file]};
  let now=100,cache=openCandidateCheckCache(db,{now:()=>now});
  t.after(async()=>{cache.close();await rm(dir,{recursive:true,force:true})});
  const input={request:{...request,monitorFuture:true,episodeIds:[1001,1002]},candidate:offer,numbering:'roster'};
  let owner=21;
  const watch={round:8,owner:id=>id===1001?owner:undefined};
  const result={state:'preflight',episodeIds:[1001],files:[file],torrentHash:hash,shokoPreview:'exact'};
  cache.put({...input,result});
  cache.rememberSingle({...input,watch,result});
  cache.close();cache=openCandidateCheckCache(db,{now:()=>now});
  const lookup=(change={})=>cache.singleTarget({...input,prepared:advertised?null:prepared,watch:{...watch,round:9},...change});
  now=99;assert.equal(lookup(),undefined);
  for(const elapsed of [3599999,3600000,3600001,7199999]){
    now=100+elapsed;
    assert.equal(cache.get(input),null);
    assert.equal(lookup(),1001);
  }
  for(const round of [8,10,15])assert.equal(lookup({watch:{...watch,round}}),undefined);
  assert.equal(lookup({watch:undefined}),undefined);
  assert.equal(lookup({numbering:'updated'}),undefined);
  assert.equal(lookup({request:{...input.request,episodeIds:[1001,1002,1003]}}),undefined);
  assert.equal(lookup({candidate:{...offer,infoHash:'b'.repeat(40)}}),undefined);
  assert.equal(lookup({prepared:{...prepared,expected:{hash:'a'.repeat(40)}}}),undefined);
  assert.equal(lookup({prepared:{...prepared,files:[file,file]}}),undefined);
  if(!advertised)assert.equal(lookup({prepared:null}),undefined);
  owner=22;assert.equal(lookup(),undefined);
  owner=undefined;assert.equal(lookup(),undefined);
  owner=21;now++;assert.equal(lookup(),undefined);
  for(const change of [{shokoPreview:'uncertain'},{seasonPartition:true},
    {filesToExclude:[file]},{bonusFiles:[file]},{files:[file,file]}]){
    cache.rememberSingle({...input,watch,result:{...result,...change}});
    assert.equal(lookup(),undefined);
  }
  cache.rememberSingle({...input,watch,result});
  assert.equal(lookup(),1001);
  cache.invalidateTarget({anidbId:42,episodeId:1001});
  assert.equal(lookup(),undefined);
  cache.rememberSingle({...input,watch:{...watch,round:14},result});
  const broad={...watch,round:15,writeOnly:true};
  assert.equal(lookup({watch:broad}),undefined);
  cache.rememberSingle({...input,watch:broad,result});
  assert.equal(lookup({watch:{...watch,round:16}}),1001);
  assert.equal(lookup({watch:{...watch,round:17}}),undefined);
});

test('folded v1 veto evidence isolates previously reusable previews', t => {
  const cache=openCandidateCheckCache(':memory:',{now:()=>100});
  t.after(()=>cache.close());
  const checked={...candidate,v1Checks:['a'.repeat(40)]};
  cache.put({request,candidate,result:{state:'preflight',episodeIds:[1001]}});
  assert.equal(cache.get({request,candidate}).state,'preflight');
  assert.ok(!cache.get({request,candidate:checked}));
});
