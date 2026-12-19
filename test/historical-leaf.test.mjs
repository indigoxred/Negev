import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {longReplacementScope} from './helpers/long-replacement-scope.mjs';
import {readShokoEpisodeFiles} from '../src/availability/shoko-episode-files.mjs';
import {observeImportPair} from '../src/availability/combined-import-activity.mjs';
import {createMetadataLimiter} from '../src/web/metadata-limiter.mjs';
import {collectReplacementAbsence} from '../src/acquisition/collect-replacement-absence.mjs';
import {verifyCachedPositiveCoverage} from '../src/acquisition/verify-cached-positive-coverage.mjs';
import {confirmMissingTargets} from '../src/acquisition/confirm-missing-targets.mjs';

const quiet={state:'quiet_observed',fingerprint:'a'.repeat(64)};
test('a busy reader, a pending import and provider outage are distinct and fail closed',async()=>{
  const limiter=createMetadataLimiter();
  let reads=0;
  const read=async()=>{reads++;return quiet;};
  const run=()=>observeImportPair(limiter,read,read,true);
  assert.deepEqual(await limiter.run(run),{state:'busy',safetyCause:1});
  assert.equal(reads,0);
  for(const [manual,source,cause] of [
    [{state:'busy',reason:'unrecognized_shoko_file'},quiet,13],
    [quiet,{state:'busy'},20],[quiet,{state:'unavailable'},21],
    [{state:'scheduled_unverified'},quiet,12],[quiet,{state:'quiet_observed'},4]]){
    const r=await observeImportPair(limiter,async()=>manual,async()=>source,true);
    assert.equal(r.safetyCause,cause);
    assert.notEqual(r.state,'quiet_observed');
  }
  assert.equal((await run()).state,'quiet_observed');
  assert.equal(reads,2);
});

test('stale links need independently missing leaves, complete scopes, stable imports and current identity',async t=>{
  const root=await mkdtemp(join(await realpath(tmpdir()),'missing-leaf-'));
  const scope=await longReplacementScope({dbPath:join(root,'scope.sqlite'),root,now:Date.now,
    targetEpisodeId:1001,count:3,splitDirectories:true});
  t.after(async()=>{scope.close();await rm(root,{recursive:true,force:true});});
  const target={anidbId:42,episodeId:1001};
  const file={ID:1,Size:123,Updated:'2026-01-01T00:00:00Z',IsIgnored:false,
    Locations:[{FileID:1,ManagedFolderID:2,AbsolutePath:'/shoko/long-show/edition-1/1.mkv',IsAccessible:false}],
    Release:{CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001}]}};
  const request={id:4,status:'held',kind:'series',anidbId:42,episodeIds:[1001]};
  const read=purpose=>readShokoEpisodeFiles({...target,purpose,baseUrl:'http://fixture.invalid',apiKey:'test',
    historical:{ids:[1],mount:{appRoot:'/shoko',localRoot:root}},
    fetchImpl:async url=>Response.json(url.pathname.endsWith('/Episode')?
      {IDs:{ID:201,ParentSeries:21,AniDB:1001,TMDB:{Episode:[]},TvDB:[]},Files:[file]}:{ID:1001,AnimeID:42})});
  const coverage=()=>verifyCachedPositiveCoverage({request,ownedEpisodeIds:[1001],
    cached:{targetCount:1,availableEpisodeIds:[],verifiedTargets:0},
    readShoko:()=>read('availability'),readPublic:async()=>({state:'unknown'})});
  const check=(activity=async()=>quiet)=>confirmMissingTargets({request,episodeIds:[1001],publicLibraryIds:[102],
    readEvidence:input=>collectReplacementAbsence({...input,publicLibraryIds:[102],readImportActivity:activity,
      readEpisode:()=>read('replacement'),readPlex:scope.read})});
  assert.deepEqual((await coverage()).uncertainEpisodeIds,[1001]);
  assert.equal((await check()).state,'held');
  await scope.removeFirst();
  assert.equal((await coverage()).uncertainEpisodeIds,undefined);
  assert.equal((await check(async()=>({state:'busy'}))).reason,'import_activity_unverified');
  scope.setOutages({plex:true});
  assert.equal((await check()).state,'held');
  scope.setOutages({});
  assert.equal((await check()).state,'missing_confirmed');
  scope.reopen();
  assert.equal((await check()).historical,true);
  let n=0;
  assert.equal((await check(async()=>({...quiet,unrelatedPendingKeys:[++n]}))).safetyCause,106);
  file.Locations.push({...file.Locations[0]});
  assert.equal((await check()).state,'held');
  file.Locations.pop();
  scope.clearFirstCard();
  scope.setShow(99);
  assert.equal((await check()).state,'held');
  scope.setShow(21);
  scope.setOutages({plexExact:true});
  assert.equal((await check()).state,'held');
  scope.setOutages({shoko:true});
  assert.equal((await check()).state,'held');
  scope.setOutages({});
  scope.survivingAlternate(true);
  assert.equal((await check()).reason,'target_already_available');
  scope.survivingAlternate(false);
  scope.reopen();
  assert.equal((await check()).state,'missing_confirmed');
  assert.equal((await check(async()=>({state:'busy'}))).reason,'import_activity_unverified');
  await scope.restoreFirst();
  assert.equal((await check()).state,'held');
  assert.deepEqual((await coverage()).uncertainEpisodeIds,[1001]);
});
