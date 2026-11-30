import assert from 'node:assert/strict';
import test from 'node:test';
import { readShokoOneFile } from '../src/availability/shoko-one-file.mjs';

const base = { baseUrl: 'http://shoko.internal:8111', apiKey: 'synthetic-key', fileId: 10 };
const json = (value) => new Response(JSON.stringify(value), { status: 200 });

test('event-triggered read checks only the exact Shoko file ID', async () => {
  const result = await readShokoOneFile({ ...base, fetchImpl: async (url, init) => {
    assert.equal(url.pathname, '/api/v3/File/10');
    assert.deepEqual(url.searchParams.getAll('include'), ['XRefs,ReleaseInfo']);
    assert.equal(init.method, 'GET');
    return json({ ID: 10, Updated: '2026-10-31T00:00:00Z',
      SeriesIDs: [{ SeriesID: { AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }] });
  } });
  assert.deepEqual(result, { state: 'file', item: {
    fileId: 10, updated: '2026-10-31T00:00:00Z', state: 'linked',
    pairs: [{ anidbId: 42, episodeId: 1001 }],
  } });
});

test('404, wrong file ID, and provider outage never assert deletion', async () => {
  assert.deepEqual(await readShokoOneFile({ ...base,
    fetchImpl: async () => new Response('', { status: 404 }) }),
  { state: 'unavailable' });
  assert.deepEqual(await readShokoOneFile({ ...base,
    fetchImpl: async () => json({ ID: 11, Updated: '2026-10-31T00:00:00Z', SeriesIDs: [] }) }),
  { state: 'unavailable' });
  await assert.rejects(readShokoOneFile({ ...base, fileId: 0,
    fetchImpl: async () => { throw new Error('must not fetch'); } }), TypeError);
});

test('optional exact path evidence comes only from accessible same-ID Shoko locations',async()=>{const result=await readShokoOneFile({...base,includePaths:true,fetchImpl:async()=>json({ID:10,Updated:'2026-10-31T00:00:00Z',SeriesIDs:[],Locations:[{FileID:10,ManagedFolderID:2,RelativePath:'/incoming.mkv',IsAccessible:true},{FileID:11,ManagedFolderID:2,RelativePath:'/wrong.mkv',IsAccessible:true},{FileID:10,ManagedFolderID:2,RelativePath:'/offline.mkv',IsAccessible:false}]})});assert.deepEqual(result.observedPaths,[{ManagedFolderID:2,RelativePath:'incoming.mkv'}]);});

for(const status of [404,401,503])test(`optional missing-ID result distinguishes ${status} without asserting availability absence`,async()=>{
 const result=await readShokoOneFile({...base,includeMissing:true,fetchImpl:async()=>new Response('',{status})});
 assert.deepEqual(result,status===404?{state:'not_found',fileId:10}:{state:'unavailable'});
});
