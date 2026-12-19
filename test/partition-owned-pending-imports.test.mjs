import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateHandoffEvidence } from '../src/acquisition/handoff-evidence.mjs';
import { partitionOwnedPendingImports } from
  '../src/availability/partition-owned-pending-imports.mjs';

const ed2k = 'A'.repeat(32);
const manifestEvidence = evaluateHandoffEvidence({ anidbId: 42,
  torrentHash: 'b'.repeat(40),
  files: [{ name: 'Show/01.mkv', size: 1000, ed2k,
    anidbFileId: 801, episodeIds: [1001] }], subtitles: [] });
const publishName = `negev-7-${manifestEvidence.digest.slice(0, 16)}`;
const pendingPath = `${publishName}/Show/01.mkv`;
const handoff = { status: 'published_observed', publishName,
  evidenceDigest: manifestEvidence.digest, manifest: manifestEvidence.manifest };
const diskFiles = [{ relativePath: pendingPath, size: 1000 }];
const file = { ID: 51, Size: 1000, SeriesIDs: [],
  Hashes: [{ Type: 'ED2K', Value: ed2k }],
  Locations: [{ ManagedFolderID: 1, RelativePath: pendingPath,
    IsAccessible: true }] };
const shokoPage = { Total: 1, List: [file] };
const options = { diskFiles, shokoPage, managedFolderId: 1,
  getHandoff: (id) => id === 7 ? handoff : null };

test('unrelated missing published directory alongside a pending batch needs exact, stable historical attribution', () => {
  const prefix='negev-8-'+'c'.repeat(16);
  const location={FileID:52,ManagedFolderID:1,RelativePath:'/'+prefix+'/old.mkv',IsAccessible:false};
  const old={...file,ID:52,IsIgnored:false,Updated:'2026-01-01T00:00:00Z',Locations:[location],
    SeriesIDs:[{SeriesID:{AniDB:44},EpisodeIDs:[{AniDB:3001}]}]};
  const manifest={attemptId:8,torrentHash:'c'.repeat(40),holdingPath:'/holding/'+prefix,
    files:[{name:'old.mkv',size:1000,episodeIds:[3001]}]};
  const run=(row={},changes={})=>partitionOwnedPendingImports({...options,nowMs:Date.parse('2026-02-01T00:00:00Z'),
    target:{anidbId:43,episodeIds:[2001]},shokoPage:{Total:2,List:[file,{...old,...row}]},
    getPureMove:()=>({status:'published_observed',manifest}),...changes});
  assert.equal(run().shokoPage.Total,0);
  assert.equal(run().unrelatedPending,1);
  assert.equal(run({},{target:{anidbId:44,episodeIds:[3002]}}).shokoPage.Total,0);
  assert.equal(run({},{target:{anidbId:44,episodeIds:[3001,3002]}}).shokoPage.Total,1);
  for(const change of [{Size:2},{Updated:'2026-02-01T00:00:00Z'},{Hashes:[]},{IsIgnored:true},
      {Locations:[{...location,IsAccessible:true}]},{Locations:[location,location]},
      {Locations:[{...location,RelativePath:'/wrong'}]}, {SeriesIDs:[]}])
    assert.equal(run(change).shokoPage.Total,1);
  for(const change of [{getPureMove:()=>null},{target:{anidbId:44,episodeIds:[3001]}},
      {getPureMove:()=>({status:'prepared',manifest})}]) assert.equal(run({},change).shokoPage.Total,1);
  assert.equal(run({},{diskFiles:[...diskFiles,{relativePath:prefix+'/old.mkv',size:1000}]}).state,'held');
});

test('exact Negev-published pending file is attributable to another target', () => {
  assert.deepEqual(partitionOwnedPendingImports({ ...options,
    target: { anidbId: 43, episodeIds: [2001] } }), {
    state: 'partitioned', diskFiles: [], shokoPage: { Total: 0, List: [] },
    unrelatedPending: 1, unrelatedPendingKeys: [`1:${pendingPath}`],
  });
});

for (const publishedName of [undefined, 'Space.Mercenary.S01E07 [negev-0123456789abcdef01234567].mkv'])
test('published pure move for another episode is not a pending Hotaru import' +
  (publishedName ? ' with a shortened basename' : ''), () => {
  const hash = 'a'.repeat(40);
  const name = 'negev-45-aaaaaaaaaaaaaaaa';
  const path = `Negev/${name}/${publishedName ?? 'Space.Mercenary.S01E07.mkv'}`;
  const manifest = { attemptId: 45, torrentHash: hash,
    holdingPath: `/pure/holding/${name}`,
    files: [{ name: 'Space.Mercenary.S01E07.mkv', size: 1000,
      episodeIds: [7007], ...(publishedName ? { publishedName } : {}) }] };
  const pure = { status: 'published_observed', manifest };
  const input = { diskFiles: [{ relativePath: path, size: 1000 }],
    shokoPage: { Total: 1, List: [{ ID: 91, Size: 1000, SeriesIDs: [],
      Hashes: [{ Type: 'ED2K', Value: ed2k }],
      Locations: [{ ManagedFolderID: 1, RelativePath: path,
        IsAccessible: true }] }] },
    managedFolderId: 1, ownedSubtree: 'Negev',
    getHandoff: () => null, getPureMove: (id) => id === 45 ? pure : null };
  assert.deepEqual(partitionOwnedPendingImports({ ...input,
    target: { anidbId: 19823, episodeIds: [318042] } }), {
    state: 'partitioned', diskFiles: [], shokoPage: { Total: 0, List: [] },
    unrelatedPending: 1, unrelatedPendingKeys: [`1:${path}`],
  });
  assert.deepEqual(partitionOwnedPendingImports({ ...input,
    target: { anidbId: 19823, episodeIds: [7007] } }),
  { state: 'held', reason: 'target_pending_import' });
  assert.equal(partitionOwnedPendingImports({ ...input,
    getPureMove: () => ({ ...pure, status: 'publish_unknown' }),
    target: { anidbId: 19823, episodeIds: [318042] } }).state, 'held');
  for (const changed of [
    { diskFiles: [{ relativePath: path, size: 999 }] },
    { shokoPage: { Total: 1, List: [{ ...input.shokoPage.List[0],
      Hashes: [] }] } },
    { getPureMove: () => ({ ...pure, manifest: { ...manifest,
      torrentHash: 'b'.repeat(40) } }) },
  ]) assert.equal(partitionOwnedPendingImports({ ...input, ...changed,
    target: { anidbId: 19823, episodeIds: [318042] } }).state, 'held');
});

test('Shoko ED2K letter case does not change exact pending attribution', () => {
  const lowerHash = { ...file, Hashes: [{ Type: 'ED2K', Value: ed2k.toLowerCase() }] };
  assert.equal(partitionOwnedPendingImports({ ...options,
    shokoPage: { Total: 1, List: [lowerHash] },
    target: { anidbId: 43, episodeIds: [2001] } }).state, 'partitioned');
  assert.equal(partitionOwnedPendingImports({ ...options,
    shokoPage: { Total: 1, List: [{ ...lowerHash,
      Hashes: [{ Type: 'ED2K', Value: 'B'.repeat(32) }] }] },
    target: { anidbId: 43, episodeIds: [2001] } }).state, 'held');
});

test('a pending file for the requested target remains held', () => {
  assert.deepEqual(partitionOwnedPendingImports({ ...options,
    target: { anidbId: 42, episodeIds: [1001] } }),
  { state: 'held', reason: 'target_pending_import' });
});

test('missing hash, changed size, extra file and unproved publish all hold', () => {
  for (const change of [
    { shokoPage: { Total: 1, List: [{ ...file, Hashes: [] }] } },
    { diskFiles: [{ relativePath: pendingPath, size: 999 }] },
    { diskFiles: [...diskFiles,
      { relativePath: `${publishName}/other.mkv`, size: 10 }] },
    { getHandoff: () => ({ ...handoff, status: 'publish_unknown' }) },
    { getHandoff: () => null },
    { shokoPage: { Total: 0, List: [] } },
  ]) assert.equal(partitionOwnedPendingImports({ ...options, ...change,
    target: { anidbId: 43, episodeIds: [2001] } }).state, 'held');
});
