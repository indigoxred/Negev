import { ed2kBuffer } from '../src/identity/ed2k.mjs';
import { withRescanPublicProof } from './helpers/rescan-public-proof.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, stat, rename, utimes, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { processShokoRescan as runShokoRescan } from '../src/acquisition/process-shoko-rescan.mjs';
import { openShokoRescanLedger } from '../src/acquisition/shoko-rescan-ledger.mjs';
import { createAcquisitionStageProcessors } from '../src/acquisition/acquisition-stage-processors.mjs';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';
import { probePureMovedFile } from '../src/acquisition/observe-pure-move-import.mjs';

const processShokoRescan = options => runShokoRescan(withRescanPublicProof(options));

for (const aliasFrom of ['second episode', 'basename']) {
  test('moved-file recovery detects a competing ID nominated only by ' + aliasFrom, async () => {
    const x = await fixture({ count: 1, episodesPerFile: 2 });
    try {
      const [video] = x.files;
      const anime = path.join(x.root, 'Anime');
      const basename = path.posix.basename(video.name);
      const moved = path.join(anime, basename);
      const sourcePath = `/pure/Import/negev-${x.attemptId}-${'a'.repeat(16)}/${video.name}`;
      await mkdir(anime);
      await rename(path.join(x.root, 'original.mkv'), moved);
      await link(moved, path.join(anime, 'duplicate.mkv'));
      const providerRow = (ID, filePath) => ({
        ID, Size: video.size,
        Locations: [{ AbsolutePath: filePath, IsAccessible: true }],
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 },
          EpisodeIDs: video.episodeIds.map(AniDB => ({ AniDB })) }],
      });
      const first = providerRow(81, `/pure/Anime/${basename}`);
      const second = providerRow(82, '/pure/Anime/duplicate.mkv');
      const initial = aliasFrom === 'basename' ? [{
        ...first, Locations: [{ AbsolutePath: sourcePath, IsAccessible: false }],
      }] : [];
      const nowMs = 1_000_000;
      const [item] = x.rescan.listDue({ nowMs });
      const result = await processShokoRescan({ item, ledger: x.rescan, nowMs,
        importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
        readQueue: async () => ({ state: 'queue_idle_unverified' }),
        readFile: async input => input.sourcePath === sourcePath ? initial
          : aliasFrom === 'basename' ? [providerRow(82, `/pure/Anime/${basename}`)] : [],
        findFileIds: async ({ episodeId }) => aliasFrom === 'second episode' && episodeId === video.episodeIds[1]
          ? [81, 82] : [81],
        readFileById: async ({ fileId }) => fileId === 81 ? first
          : aliasFrom === 'basename' ? providerRow(82, `/pure/Anime/${basename}`) : second,
        rescan: async () => assert.fail('unexpected rescan'),
        verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
      });
      assert.equal(result.state, 'rescan_unresolved');
      assert.equal(x.rescan.getFile(x.attemptId, video.name), null);
    } finally { await x.close(); }
  });
}

for (const nomination of ['ambiguous', 'original only', 'empty', 'unavailable', 'over limit']) {
  test(`a basename match requires complete episode nominations: ${nomination}`, async () => {
    const x = await fixture({ count: 1 });
    let ledger = x.rescan;
    try {
      const [video] = x.files;
      const basename = path.posix.basename(video.name);
      const anime = path.join(x.root, 'Anime');
      const published = path.join(anime, basename);
      await mkdir(anime);
      await rename(path.join(x.root, 'original.mkv'), published);
      if (nomination === 'ambiguous') await link(published, path.join(anime, 'renamed.mkv'));
      const rows = new Map([[81, basename], [82, 'renamed.mkv']].map(([id, name]) => [id, {
        ID: id, Size: video.size, Locations: [{ AbsolutePath: `/pure/Anime/${name}`, IsAccessible: true }],
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
      }]));
      let clock = 1_000_000;
      let episodeReads = 0;
      let result;
      for (let turn = 0; turn < 9; turn++) {
        const [item] = ledger.listDue({ nowMs: clock });
        if (!item) break;
        result = await processShokoRescan({ item, ledger, nowMs: clock, now: () => clock,
          importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
          readQueue: async () => ({ state: 'queue_idle_unverified' }),
          readFile: async ({ sourcePath }) => sourcePath === `/${basename}` ? [rows.get(81)] : [],
          findFileIds: async () => {
            episodeReads++;
            if (nomination === 'unavailable') throw new Error('provider unavailable');
            if (nomination === 'over limit') return Array.from({ length: 11 }, (_, index) => 81 + index);
            if (nomination === 'empty') return [];
            return nomination === 'original only' ? [81] : [81, 82];
          },
          readFileById: async ({ fileId }) => {
            clock += 8100;
            return rows.get(fileId);
          },
          rescan: async () => assert.fail('unexpected rescan'),
          verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
        });
        ledger.close();
        ledger = openShokoRescanLedger(x.dbPath);
        clock += 60_000;
      }
      assert.ok(episodeReads > 0);
      if (['original only', 'empty'].includes(nomination)) {
        assert.equal(result.state, 'linked');
        assert.equal(ledger.getFile(x.attemptId, video.name)?.fileId, 81);
      } else if (nomination === 'ambiguous') {
        assert.equal(result.state, 'rescan_unresolved');
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
      } else {
        assert.equal(result.reason, 'shoko_provider_unavailable');
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
      }
    } finally {
      ledger.close(); x.moves.close(); x.acquisition.close();
      await rm(x.root, { recursive: true, force: true });
    }
  });
}

for (const scenario of [
  { name: 'a previously missed ID gains the published hardlink', initiallyLinked: false,
    mutate: true, firstProbeMs: 8100, expected: 'rescan_unresolved' },
  { name: 'a previous positive ID loses its published hardlink', initiallyLinked: true,
    mutate: true, firstProbeMs: 8100, expected: 'linked' },
  { name: 'a new competing ID appears in the episode during a retry', expand: true,
    firstProbeMs: 8100, expected: 'rescan_unresolved' },
  { name: 'two slow candidate probes reach a unique decision', initiallyLinked: false,
    firstProbeMs: 2100, expected: 'linked' },
  { name: 'two slow candidate probes reach an ambiguous decision', initiallyLinked: true,
    firstProbeMs: 2100, expected: 'rescan_unresolved' },
]) {
  test(scenario.name, async () => {
    const x = await fixture({ count: 1 });
    let ledger = x.rescan;
    try {
      const [video] = x.files;
      const anime = path.join(x.root, 'Anime');
      const first = path.join(anime, 'first.mkv');
      const second = path.join(anime, 'second.mkv');
      const third = path.join(anime, 'third.mkv');
      await mkdir(anime);
      await rename(path.join(x.root, 'original.mkv'), second);
      if (scenario.initiallyLinked) await link(second, first);
      if (scenario.expand) await link(second, third);
      const rows = new Map([first, second, third].map((filePath, index) => [81 + index, {
        ID: 81 + index,
        Size: video.size,
        Locations: [{ AbsolutePath: '/pure/Anime/' + path.basename(filePath), IsAccessible: true }],
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
      }]));
      let result;
      let clock = 1_000_000;
      let scans = 0;
      for (let turn = 0; turn < 12; turn++) {
        const [item] = ledger.listDue({ nowMs: clock });
        if (!item) break;
        result = await processShokoRescan({ item, ledger, nowMs: clock, now: () => clock,
          importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
          readQueue: async () => ({ state: 'queue_idle_unverified' }),
          readFile: async () => [],
          findFileIds: async () => scenario.expand && turn > 0 ? [81, 82, 83] : [81, 82],
          readFileById: async ({ fileId }) => rows.get(fileId),
          probeImpl: async input => {
            const observed = await probePureMovedFile(input);
            clock += (scenario.mutate || scenario.expand) && turn > 0 ? 0 : scenario.firstProbeMs;
            return observed;
          },
          rescan: async () => { scans++; return { state: 'accepted' }; },
          verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
        });
        if (turn === 0 && scenario.mutate) {
          if (scenario.initiallyLinked) await rm(first);
          else await link(second, first);
        }
        ledger.close();
        ledger = openShokoRescanLedger(x.dbPath);
        clock += 60_000;
      }
      assert.equal(result.state, scenario.expected);
      assert.equal(ledger.getFile(x.attemptId, video.name)?.fileId,
        scenario.expected === 'linked' ? 82 : undefined);
      assert.equal(scans, 0);
    } finally {
      ledger.close(); x.moves.close(); x.acquisition.close();
      await rm(x.root, { recursive: true, force: true });
    }
  });
}

test('an earlier ID is re-read if its reported path changes during a provider retry', async () => {
  const x = await fixture({ count: 1 });
  let ledger = x.rescan;
  try {
    const [video] = x.files;
    const anime = path.join(x.root, 'Anime');
    const real = path.join(anime, 'real.mkv');
    const alias = path.join(anime, 'alias.mkv');
    await mkdir(anime);
    await rename(path.join(x.root, 'original.mkv'), real);
    await link(real, alias);
    let clock = 1_000_000;
    let result;
    for (let turn = 0; turn < 7; turn++) {
      const [item] = ledger.listDue({ nowMs: clock });
      if (!item) break;
      result = await processShokoRescan({ item, ledger, nowMs: clock, now: () => clock,
        importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
        readQueue: async () => ({ state: 'queue_idle_unverified' }),
        readFile: async () => [],
        findFileIds: async () => [81, 82],
        readFileById: async ({ fileId }) => {
          clock += 8100;
          const name = fileId === 82 ? 'real.mkv' : turn === 0 ? 'old.mkv' : 'alias.mkv';
          return { ID: fileId, Size: video.size,
            Locations: [{ AbsolutePath: '/pure/Anime/' + name, IsAccessible: true }],
            SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
          };
        },
        rescan: async () => assert.fail('unexpected rescan'),
        verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
      });
      ledger.close();
      ledger = openShokoRescanLedger(x.dbPath);
      clock += 60_000;
    }
    assert.equal(result.state, 'rescan_unresolved');
    assert.equal(ledger.getFile(x.attemptId, video.name), null);
  } finally {
    ledger.close(); x.moves.close(); x.acquisition.close();
    await rm(x.root, { recursive: true, force: true });
  }
});

test('an ambiguous decision rechecks a positive path that disappears during the competing probe', async () => {
  const x = await fixture({ count: 1 });
  try {
    const [video] = x.files;
    const anime = path.join(x.root, 'Anime');
    const original = path.join(anime, 'renamed.mkv');
    const alias = path.join(anime, 'alias.mkv');
    await mkdir(anime);
    await rename(path.join(x.root, 'original.mkv'), original);
    await link(original, alias);
    for (let turn = 0; turn < 3; turn++) {
      const nowMs = 1_000_000 + 60_000 * turn;
      const [item] = x.rescan.listDue({ nowMs });
      if (!item) break;
      await processShokoRescan({ item, ledger: x.rescan, nowMs,
        importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
        readQueue: async () => ({ state: 'queue_idle_unverified' }),
        readFile: async () => [],
        findFileIds: async () => [81, 82],
        readFileById: async ({ fileId }) => ({ ID: fileId, Size: video.size,
          Locations: [{ AbsolutePath: '/pure/Anime/' + (fileId === 81 ? 'alias.mkv' : 'renamed.mkv'),
            IsAccessible: true }],
          SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
        }),
        probeImpl: async input => {
          if (input.filePath === original) await rm(alias, { force: true });
          return probePureMovedFile(input);
        },
        rescan: async () => assert.fail('unexpected rescan'),
        verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
      });
    }
    assert.equal(x.rescan.getAttemptStatus(x.attemptId), 'done');
    assert.equal(x.rescan.getFile(x.attemptId, video.name)?.fileId, 82);
  } finally {
    await x.close();
  }
});

for (const mode of ['linked', 'ambiguous', 'wrong_inode', 'competing_hardlink']) {
  test('physical probe continuation across restart: ' + mode, async () => {
    const x = await fixture({ count: 1 });
    let ledger = x.rescan;
    try {
      const [video] = x.files;
      const name = path.basename(video.name);
      const real = path.join(x.root, 'Anime', name);
      await mkdir(path.dirname(real));
      await rename(path.join(x.root, 'original.mkv'), real);
      const row = { ID: 81, Size: video.size,
        Locations: [`/pure/Old/${name}`, `/pure/Anime/${name}`].map(AbsolutePath => ({ AbsolutePath, IsAccessible: true })),
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }] };
      const early = path.join(x.root, 'Old', name);
      const rows = ['ambiguous', 'competing_hardlink'].includes(mode) ? [
        mode === 'competing_hardlink' ? { ...row, Locations: row.Locations.slice(0, 1) } : row,
        { ...row, ID: 82, Locations: row.Locations.slice(1) },
      ] : [row];
      const paths = [];
      let result;
      for (let retry = 0; retry < 3; retry++) {
        const nowMs = 1_000_000 + 120_000 * retry;
        let clock = nowMs;
        const [item] = ledger.listDue({ nowMs });
        if (!item) break;
        result = await processShokoRescan({ item, ledger, nowMs, now: () => clock,
          importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
          readQueue: async () => ({ state: 'queue_idle_unverified' }),
          readFile: async ({ sourcePath }) => sourcePath === '/' + name ? rows : [],
          probeImpl: async ({ filePath }) => {
            paths.push(filePath);
            if (filePath !== real) {
              if (retry > 0 && mode === 'competing_hardlink') {
                const actual = await stat(filePath, { bigint: true });
                return { state: 'candidate', candidateKey: `${actual.dev}:${actual.ino}:${actual.size}:${actual.mtimeNs}` };
              }
              clock += 2001; return { state: 'missing' };
            }
            return { state: 'candidate', candidateKey: `${video.dev}:${mode === 'wrong_inode' ? '0' : video.ino}:${video.size}:${video.mtimeNs}` };
          },
          rescan: async () => assert.fail('unexpected rescan'),
          verifyPlex: async () => ({ state: 'available', fileId: 81 }),
        });
        ledger.close();
        ledger = openShokoRescanLedger(x.dbPath);
        if (retry === 0 && mode === 'competing_hardlink') {
          await mkdir(path.dirname(early));
          await link(real, early);
        }
      }
      assert.equal(result.state, ['ambiguous', 'competing_hardlink'].includes(mode)
        ? 'rescan_unresolved' : mode === 'linked' ? 'linked' : 'awaiting_shoko');
      assert.equal(paths[0], early);
      assert.equal(paths[1], real);
      assert.equal(ledger.getFile(x.attemptId, video.name)?.fileId, mode === 'linked' ? 81 : undefined);
    } finally {
      ledger.close(); x.moves.close(); x.acquisition.close();
      await rm(x.root, { recursive: true, force: true });
    }
  });
}

for (const reviewFirst of [false, true]) {
test(`a ${reviewFirst ? 'reviewed' : 'changing moved'} candidate yields to the next pack member across restarts`, async () => {
  const x = await fixture({ count: 2, physicalFileCount: 2 });
  let ledger = x.rescan;
  try {
    const [first, second] = x.files;
    const anime = path.join(x.root, 'Anime');
    const sibling = path.join(anime, path.basename(second.name));
    await mkdir(anime);
    await rename(path.join(x.root, 'original-2.mkv'), sibling);
    const row = (video, fileId, names) => ({
      ID: fileId, Size: video.size,
      Locations: names.map(name => ({ AbsolutePath: '/pure/Anime/' + name, IsAccessible: true })),
      SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 },
        EpisodeIDs: [{ AniDB: video.episodeIds[0] }] }],
    });
    let clock = 1_000_000;
    let scans = 0;
    for (let turn = 0; turn < 5; turn++) {
      const [item] = ledger.listDue({ nowMs: clock });
      await processShokoRescan({ item, ledger, nowMs: clock, now: () => clock,
        importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
        readQueue: async () => ({ state: 'queue_idle_unverified' }),
        readFile: async ({ sourcePath }) => {
          if (reviewFirst && sourcePath.endsWith(`/${first.name}`)) {
            return [81, 82].map(fileId => ({ ...row(first, fileId, []),
              Locations: [{ AbsolutePath: sourcePath, IsAccessible: true }] }));
          }
          if (sourcePath !== '/' + path.basename(second.name)) return [];
          if (reviewFirst) clock += 8100;
          return [row(second, 83, [path.basename(second.name)])];
        },
        findFileIds: async ({ episodeId }) => episodeId === 1001 ? [81, 82] : [],
        readFileById: async ({ fileId }) => fileId === 83
          ? row(second, 83, [path.basename(second.name)])
          : row(first, fileId, [`changing-${fileId}-${turn}.mkv`]),
        probeImpl: async input => {
          const observed = await probePureMovedFile(input);
          if (input.filePath !== sibling) clock += 8100;
          return observed;
        },
        rescan: async () => { scans++; return { state: 'accepted' }; },
        verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
      });
      ledger.close();
      ledger = openShokoRescanLedger(x.dbPath);
      clock += reviewFirst ? 300_000 : 60_000;
    }
    assert.equal(ledger.getFile(x.attemptId, first.name), null);
    assert.equal(ledger.getFile(x.attemptId, second.name)?.fileId, 83);
    assert.equal(ledger.getAttemptStatus(x.attemptId), reviewFirst ? 'review' : 'pending');
    assert.equal(scans, 0);
  } finally {
    ledger.close(); x.moves.close(); x.acquisition.close();
    await rm(x.root, { recursive: true, force: true });
  }
});
}

for (const scenario of ['old_first','incoming_first','only_old_public','offline_sibling',
  'unreadable_sibling','truncated_path','provider_failure','wrong_link','location_revision',
  'source_moved_duplicate','source_present_duplicate','source_moved_unique',
  'source_present_unique','source_episode_unavailable','source_restart_duplicate',
  'source_legacy_plex_duplicate','source_plex_resume','source_plex_resume_changed',
  'source_plex_resume_competitor','source_plex_resume_slow','source_same_turn_duplicate','source_same_turn_plex_changed']) {
  test(`production rescan adapter retains exact physical recovery evidence: ${scenario}`,async()=>{
    const x=await fixture({count:1});
    try {
      const video=x.files[0],dir=path.join(x.root,'Anime');await mkdir(dir);
      const source = scenario.startsWith('source_');
      const duplicate = scenario.endsWith('_duplicate');
      const restartSource = scenario === 'source_restart_duplicate';
      const lateSource = scenario === 'source_same_turn_duplicate';
      const legacyPlex = scenario === 'source_legacy_plex_duplicate';
      const resumePlex = scenario.startsWith('source_plex_resume');
      const resumeChanged = scenario === 'source_plex_resume_changed';
      const resumeSlow = scenario === 'source_plex_resume_slow';
      const resumeCompetitor = scenario === 'source_plex_resume_competitor';
      const mutateInPlex = scenario === 'source_same_turn_plex_changed';
      const sourcePath = `/pure/Import/negev-${x.attemptId}-${'a'.repeat(16)}/${video.name}`;
      const sourcePresent = scenario.startsWith('source_present_');
      const localSource = path.join(x.root, ...sourcePath.split('/').slice(2));
      const imported = path.join(dir, 'renamed.mkv');
      if (sourcePresent) await mkdir(path.dirname(localSource), { recursive: true });
      await rename(path.join(x.root, 'original.mkv'), sourcePresent ? localSource : imported);
      if (sourcePresent) await link(localSource, imported);
      if (duplicate) await link(imported, path.join(dir, 'alias.mkv'));
      await writeFile(path.join(dir,'old.mkv'),Buffer.alloc(video.size,2));
      const changesLocation = scenario === 'location_revision';
      if (changesLocation) await link(path.join(dir, 'renamed.mkv'), path.join(dir, 'alias.mkv'));
      const paths=scenario==='incoming_first'?['/pure/Anime/renamed.mkv','/pure/Anime/old.mkv']:
        ['/pure/Anime/old.mkv','/pure/Anime/renamed.mkv'];
      const raw={ID:81,Size:video.size,IsIgnored:false,
        Hashes:[{Type:'ED2K',Value:'A'.repeat(32)}],
        Release:{ID:`anidb://${'A'.repeat(32)}+${video.size}`,ProviderName:'AniDB',
          ReleaseURI:'https://anidb.net/file/800',FileSize:video.size,IsCorrupted:false,
          Hashes:[{Type:'ED2K',Value:'A'.repeat(32)}],
          CrossReferences:[{AnidbAnimeID:42,AnidbEpisodeID:1001,PercentageStart:0,PercentageEnd:100}]},
        Locations:[...(source ? [sourcePath] : []), ...paths]
          .map(AbsolutePath=>({FileID:81,AbsolutePath,IsAccessible:true})),
        SeriesIDs:[{SeriesID:{ID:99,AniDB:scenario==='wrong_link'?43:42},EpisodeIDs:[{AniDB:1001}]}]};
      const sibling = { ...raw, ID: 82, Locations: [
        { FileID: 82, AbsolutePath: duplicate || resumeCompetitor ? '/pure/Anime/alias.mkv' : '/pure/offline.mkv',
          IsAccessible: duplicate || resumeCompetitor },
        ...(restartSource || lateSource ? [{ FileID: 82, AbsolutePath: sourcePath, IsAccessible: true }] : []),
      ] };
      let episodeReads = 0, sourceReads = 0, basenameReads = 0, clock = 1_000_000;
      const currentFile = fileId => {
        if (!changesLocation) return fileId === 81 ? raw : sibling;
        const name = fileId === 82 ? 'renamed.mkv' : episodeReads > 1 ? 'alias.mkv' : 'old.mkv';
        return { ...raw, ID: fileId, Locations: [{ FileID: fileId,
          AbsolutePath: `/pure/Anime/${name}`, IsAccessible: true }] };
      };
      const shoko={state:'ok',complete:true,shokoEpisodeId:555,shokoSeriesId:99,
        files:[{fileId:81,anidbId:42,anidbFileId:800,episodeIds:[1001],coverage:[{episodeId:1001,start:0,end:100}],
          size:video.size,sourcePaths:paths}]};
      const part=(name,id)=>({cardType:'episode',itemGuid:'tv.plex.agents.custom.shoko://episode/e555',
        showGuid:'tv.plex.agents.custom.shoko://show/99',libraryId:102,ratingKey:500,partId:id,mediaId:id,
        partIndex:0,partCount:1,size:video.size,plexPath:'/plex/Anime/'+name});
      const plex={state:'ok',complete:true,parts:[part('old.mkv',900),
        ...(scenario==='only_old_public'?[]:[part('renamed.mkv',901)])]};
      let scans=0,exactReads=0;const proofs=[];const noop=async()=>null;
      const requests=openRequestLedger(x.dbPath);
      try {
        const stages=ledger=>createAcquisitionStageProcessors({requests,acquisitions:x.acquisition,
          handoffs:{getHandoff:()=>null},pureMode:true,pureMoves:x.moves,shokoRescans:ledger,
          discoverCandidates:noop,previewCandidate:noop,loadDetail:noop,releaseQueries:noop,
          readEvidence:noop,readPublicCoverage:noop,realpathImpl:noop,verifyShokoSource:async()=>({state:'verified_shoko_source'}),
          stagingHostPath:'/staging',qbitStagingRoot:'/Downloads/negev',holdingRoot:'/holding',
          importRoot:path.join(x.root,'Import'),verifyStagingRoot:noop,
          verifyHandoffMounts:async()=>({state:'mounted_handoff_roots'}),ensureImportRoot:async()=>({state:'import_child_ready'}),
          publicSections:{episode:[102],movie:[]},prowlarr:{baseUrl:'http://prowlarr/',apiKey:'synthetic',indexerIds:[7]},
          shoko:{baseUrl:'http://shoko/',apiKey:'synthetic',providerId:'AniDB'},
          shokoMount:{appRoot:'/pure',localRoot:x.root},now:()=>clock,
          providerFetchImpl:async(url,options)=>{
            if(options.method==='POST'){scans++;throw Error('already linked files must not be rescanned');}
            if(url.pathname==='/api/v3/File/PathEndsWith') {
              const lookup = url.searchParams.get('path');
              if (restartSource && lookup === sourcePath && ++sourceReads === 1) clock += 8100;
              if (resumePlex && lookup === '/' + path.basename(video.name) && (++basenameReads === 2 || resumeSlow && basenameReads > 2)) clock += 8100;
              return Response.json(source && lookup === sourcePath
                ? [raw, ...((restartSource && clock >= 1_060_000 || lateSource && exactReads > 0) ? [sibling] : [])] :
                scenario==='truncated_path' && lookup==='/' + path.basename(video.name)
                  ? Array.from({length:100},(_,index)=>({...raw,ID:81+index})) : []);
            }
            if (url.pathname === '/api/v3/File/81' || url.pathname === '/api/v3/File/82') {
              exactReads++;
              const fileId = Number(url.pathname.split('/').at(-1));
              if (changesLocation) clock += 8100;
              return fileId === 81 || scenario === 'offline_sibling' || changesLocation || duplicate || resumeCompetitor
                ? Response.json(currentFile(fileId)) : new Response(null, { status: 503 });
            }
            if (url.pathname === '/api/v3/Episode/AniDB/1001/Episode') {
              episodeReads++;
              return ['provider_failure', 'source_episode_unavailable'].includes(scenario)
                ? new Response(null, { status: 503 }) :
                Response.json({ IDs: { ID: 555, ParentSeries: 99, AniDB: 1001 }, Files: [currentFile(81),
                  ...(duplicate && !restartSource && !lateSource || resumeCompetitor && clock >= 1_060_000 ||
                    ['offline_sibling', 'unreadable_sibling', 'location_revision'].includes(scenario)
                    ? [currentFile(82)] : [])] });
            }
            throw Error('Unexpected read '+url.pathname);
          },observePublicTarget:async target=>{proofs.push(target);const proof=await observeKnownCardAvailability({target,shoko,plex,
            publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:x.root},plexMount:{appRoot:'/plex',localRoot:x.root}});
            if(mutateInPlex){await writeFile(imported,Buffer.alloc(video.size,9));await utimes(imported,1700000000,1700000000);}
            return proof;}});
        if(mutateInPlex){
          const [item]=x.rescan.listDue({nowMs:clock});
          const result=await stages(x.rescan).processRescan({item});
          assert.notEqual(result.state,'linked');
          assert.equal(x.rescan.listReviewNeeded()[0].reason,'shoko_file_changed');
          assert.equal(proofs.length,1);
          return;
        }
        if (changesLocation) {
          let result;
          for (let turn = 0; turn < 14; turn++) {
            const ledger = openShokoRescanLedger(x.dbPath);
            try {
              const [item] = ledger.listDue({ nowMs: clock });
              if (!item) break;
              result = await stages(ledger).processRescan({ item });
              if (result.state === 'rescan_unresolved') break;
            } finally { ledger.close(); }
            clock += 60_000;
          }
          assert.equal(result.state, 'rescan_unresolved');
          assert.ok(episodeReads > 2);
          assert.equal(x.rescan.getFile(x.attemptId, video.name), null);
          assert.equal(scans, 0);
          return;
        }
        if (resumePlex) {
          const [item] = x.rescan.listDue({ nowMs: clock });
          await stages(x.rescan).processRescan({ item });
          assert.equal(x.rescan.getFile(x.attemptId, video.name)?.fileId, 81);
          assert.equal(proofs.length, 0);
          if (resumeChanged) {
            await writeFile(imported, Buffer.alloc(video.size, 9));
            await utimes(imported, 1700000000, 1700000000);
          }
          if (resumeCompetitor) await link(imported, path.join(dir, 'alias.mkv'));
          clock += 60_000;
          const ledger = openShokoRescanLedger(x.dbPath);
          try {
            const [resumed] = ledger.listDue({ nowMs: clock });
            let outcome = await stages(ledger).processRescan({ item: resumed });
            if (resumeCompetitor && outcome.state === 'awaiting_shoko') {
              clock += 60_000;
              outcome = await stages(ledger).processRescan({ item: ledger.listDue({ nowMs: clock })[0] });
            }
            if (resumeChanged) assert.notEqual(outcome.state, 'linked');
            else assert.equal(outcome.state, resumeCompetitor ? 'rescan_unresolved' : 'linked');
          } finally { ledger.close(); }
          assert.ok(episodeReads >= 3, 'the resumed proof must reread current nominations');
          assert.equal(proofs.length, resumeChanged || resumeCompetitor ? 0 : 1);
          assert.equal(scans, 0);
          return;
        }
        if (legacyPlex) {
          const prior = { attemptId: x.attemptId, fileName: video.name, fileId: 81, nowMs: 940_000 };
          x.rescan.observeFile(prior);
          x.rescan.markLinked(prior);
          x.rescan.saveSweep({ attemptId: x.attemptId, progress: { fileIndex: 0,
            resume: { phase: 'plex', episodeIndex: 0, fileId: 81 } }, nextDueMs: clock, nowMs: 940_000 });
        }
        if (restartSource || legacyPlex || lateSource) {
          let result;
          for (let turn = 0; turn < 5; turn++) {
            const ledger = openShokoRescanLedger(x.dbPath);
            try {
              const [item] = ledger.listDue({ nowMs: clock });
              if (!item) break;
              result = await stages(ledger).processRescan({ item });
              if (result.state === 'rescan_unresolved') break;
            } finally { ledger.close(); }
            clock += 60_000;
          }
          assert.equal(result.state, 'rescan_unresolved');
          assert.equal(x.rescan.getAttemptStatus(x.attemptId), 'review');
          assert.equal(x.rescan.getFile(x.attemptId, video.name)?.fileId, legacyPlex ? 81 : undefined);
          assert.equal(proofs.length, 0);
          assert.equal(scans, 0);
          return;
        }
        const result=await stages(x.rescan).processRescan({item:x.rescan.listDue({nowMs:clock})[0]});
        if (duplicate) {
          assert.equal(result.state, 'rescan_unresolved');
          assert.equal(x.rescan.getAttemptStatus(x.attemptId), 'review');
          assert.equal(x.rescan.getFile(x.attemptId, video.name), null);
          assert.equal(exactReads, 2);
          assert.equal(proofs.length, 0);
          assert.equal(scans, 0);
          return;
        }
        if (scenario === 'source_episode_unavailable') {
          assert.equal(result.reason, 'shoko_provider_unavailable');
          assert.equal(x.rescan.getFile(x.attemptId, video.name), null);
          assert.equal(proofs.length, 0);
        }
        const succeeds=['old_first','incoming_first','offline_sibling',
          'source_moved_unique','source_present_unique'].includes(scenario);
        assert.equal(result.state,succeeds?'linked':scenario==='only_old_public'?'awaiting_plex':scenario==='wrong_link'?'awaiting_shoko':'held',JSON.stringify(result));
        assert.equal(scans,0);
        assert.equal(x.rescan.getAttemptStatus(x.attemptId),succeeds?'done':'pending');
        if(succeeds){assert.equal(exactReads,scenario==='offline_sibling'?2:1);assert.equal(proofs[0].fileId,81);
          assert.equal(proofs[0].storageKey,`${video.dev}:${video.ino}:${video.size}`);}
      } finally {requests.close();}
    } finally {await x.close();}
  });
}

async function fixture({ policyBeforeAttempt = true, publishedMs = 209, count = 12,
  episodesPerFile = 1,
  physicalFileCount = 1, publicationProof = false, publishedName } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-rescan-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const submitted = requests.submit({ requesterId: 1, requestKey: 'pack',
    nowMs: 100, intent: { state: 'ready', anidbId: 42,
      kind: 'series', monitorFuture: false,
      episodeIds: Array.from({ length: count * episodesPerFile }, (_, i) => 1001 + i) } });
  requests.close();
  const acquisition = openAcquisitionLedger(dbPath);
  const moves = openPureMoveLedger(dbPath);
  let rescan = policyBeforeAttempt ? openShokoRescanLedger(dbPath) : null;
  const hash = 'a'.repeat(40);
  const candidate = { indexerId: 7, guid: 'pack' };
  const files = Array.from({ length: count }, (_, i) => ({
    name: `group/episode-${String(i + 1).padStart(2, '0')}.mkv`,
    size: 1000 + i, episodeIds: Array.from({ length: episodesPerFile }, (_, j) => 1001 + i * episodesPerFile + j),
    dev: '1', ino: String(i + 2), mtimeNs: '3', ...(i === 0 && publishedName ? { publishedName } : {}),
  }));
  const { attemptId } = acquisition.reserve({ requestId: submitted.requestId,
    candidate, episodeIds: files.flatMap((file) => file.episodeIds),
    evidencePolicy: 'first_time_permissive', nowMs: 200 });
  acquisition.bindPreparedTorrent({ attemptId, candidate, hash, nowMs: 201 });
  acquisition.recordFilePlan({ attemptId, hash,
    plannedFiles: files.map(({ name, size, episodeIds }) => ({
      name, size, episodeIds })), nowMs: 202 });
  acquisition.beginDispatch({ attemptId, nowMs: 203 });
  acquisition.recordTorrent({ attemptId, hash, nowMs: 204 });
  acquisition.beginStart({ attemptId, hash,
    manifestDigest: 'c'.repeat(64), nowMs: 205 });
  for (let i = 0; i < physicalFileCount; i++) {
    const original = path.join(root, i ? `original-${i + 1}.mkv` : 'original.mkv');
    await writeFile(original, Buffer.alloc(files[i].size, i + 1));
    await utimes(original, 1700000000, 1700000000);
    const physical = await stat(original, { bigint: true });
    Object.assign(files[i], { dev: String(physical.dev), ino: String(physical.ino),
      mtimeNs: String(physical.mtimeNs) });
  }
  moves.recordIntent({ attemptId, torrentHash: hash,
    stagingRoot: path.join(root, 'staging', hash),
    holdingPath: path.join(root, 'holding',
      `negev-${attemptId}-${hash.slice(0, 16)}`),
    files, nowMs: 206 });
  moves.markPrepared({ attemptId, nowMs: 207 });
  moves.beginPublish({ attemptId, nowMs: 208, registrations: publicationProof ?
    files.map((file,i)=>({name:file.name,ed2k:ed2kBuffer(Buffer.alloc(file.size,i+1))})) : [] });
  moves.markPublished({ attemptId, nowMs: publishedMs });
  rescan ??= openShokoRescanLedger(dbPath);
  return { root, dbPath, acquisition, moves, rescan, attemptId, files,
    close: async () => { rescan.close(); moves.close(); acquisition.close();
      await rm(root, { recursive: true, force: true }); } };
}


for (const prior of [null,'observed','dispatched','linked','unresolved']) {
  test('another inode cannot gain recovery ownership after restart: '+(prior??'first adoption'),async t=>{
    const x=await fixture();let ledger=x.rescan;
    try {
      const file=x.files[0],original=path.join(x.root,'original.mkv'),alternate=path.join(x.root,'Anime',path.basename(file.name));
      await mkdir(path.dirname(alternate));await writeFile(alternate,Buffer.alloc(file.size,2));await utimes(alternate,1700000000,1700000000);
      assert.notEqual((await stat(original,{bigint:true})).ino,(await stat(alternate,{bigint:true})).ino);
      assert.equal((await stat(original,{bigint:true})).mtimeNs,(await stat(alternate,{bigint:true})).mtimeNs);
      const physical=await stat(original,{bigint:true});
      if(prior){ledger.observeFile({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:300209});
        if(prior!=='observed')ledger.beginDispatch({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:360209});
        if(prior==='unresolved')ledger.markUnresolved({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:660209});
        if(prior==='linked')ledger.markLinked({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:360210});}
      ledger.close();ledger=openShokoRescanLedger(x.dbPath);
      const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
      let calls=0;
      const result=await processShokoRescan({item,ledger,importRoot:path.join(x.root,'Import'),shokoMount:{localRoot:x.root,appRoot:'/pure'},nowMs:1000000,
        readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async({sourcePath})=>sourcePath==='/'+path.basename(file.name)?[{ID:81,Size:file.size,Created:new Date(209).toISOString(),Locations:[{AbsolutePath:'/pure/Anime/'+path.basename(file.name),IsAccessible:true}],SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:file.episodeIds[0]}]}]}]:[],
        rescan:async()=>{calls++;return{state:'accepted'}},verifyPlex:async()=>({state:'available',fileId:81})});
      assert.notEqual(result.state,'linked');assert.notEqual(ledger.getAttemptStatus(x.attemptId),'done');assert.equal(calls,0);
      if(!prior)assert.equal(ledger.getFile(x.attemptId,file.name),null);
    }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
  });
}

for(const mode of ['moved','published','separate-source','ambiguous','missing-identity','wrong-prior-id','unconfirmed-rescan','stale-ambiguous','stale-wrong-prior-id','wrong-source-occupant']){
  test('durable physical attribution: '+mode,async()=>{
    const x=await fixture();let ledger=x.rescan;
    try{
      const file=x.files[0],importRoot=path.join(x.root,'Import');
      const child='negev-'+x.attemptId+'-'+('a'.repeat(16));
      const atSource=['published','separate-source','unconfirmed-rescan'].includes(mode);
      const destination=atSource?path.join(importRoot,child,...file.name.split('/')):path.join(x.root,'Anime',path.basename(file.name));
      await mkdir(path.dirname(destination),{recursive:true});await rename(path.join(x.root,'original.mkv'),destination);
      const sourcePath=mode==='separate-source'?'/pure/.handoff/Import/'+child+'/'+file.name:
        '/pure/'+path.relative(x.root,destination).split(path.sep).join('/');
      if(['wrong-prior-id','stale-wrong-prior-id'].includes(mode))ledger.observeFile({attemptId:x.attemptId,fileName:file.name,fileId:82,nowMs:300209});
      ledger.close();ledger=openShokoRescanLedger(x.dbPath);
      const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
      if(mode==='missing-identity')delete item.manifest.files[0].ino;
      const shokoFile={ID:81,Size:file.size,Created:new Date(209).toISOString(),Locations:[{AbsolutePath:sourcePath,IsAccessible:true}],
        SeriesIDs:mode==='unconfirmed-rescan'?[]:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:file.episodeIds[0]}]}]};
      const originalSource='/pure/Import/'+child+'/'+file.name;
      if(mode.startsWith('stale-'))shokoFile.Locations.unshift({AbsolutePath:originalSource,IsAccessible:false});
      if(mode==='wrong-source-occupant'){
        const occupant=path.join(importRoot,child,...file.name.split('/'));
        await mkdir(path.dirname(occupant),{recursive:true});await writeFile(occupant,Buffer.alloc(file.size,2));
      }
      let calls=0;
      const options={item,ledger,importRoot,shokoMount:{localRoot:x.root,appRoot:'/pure'},
        ...(mode==='separate-source'?{shokoSourcePath:'/pure/.handoff'}:{}),
        readQueue:async()=>({state:'queue_idle_unverified'}),
        readFile:async({sourcePath:query})=>{
          if(mode==='wrong-source-occupant'&&query===originalSource)return [{...shokoFile,ID:99,Locations:[{AbsolutePath:originalSource,IsAccessible:true}]}];
          return (query===sourcePath||(mode.startsWith('stale-')&&query===originalSource)||(!atSource&&query==='/'+path.basename(file.name)))?
            ['ambiguous','stale-ambiguous'].includes(mode)?[shokoFile,{...shokoFile,ID:82}]:[shokoFile]:[];
        },
        rescan:async()=>{calls++;throw Error('uncertain response')},verifyPlex:async()=>({state:'available',fileId:81})};
      const result=await processShokoRescan({...options,nowMs:1000000});
      if(mode==='unconfirmed-rescan'){
        assert.equal(result.state,'observed');assert.equal((await processShokoRescan({...options,nowMs:1060000})).state,'rescan_unconfirmed');
        ledger.close();ledger=openShokoRescanLedger(x.dbPath);shokoFile.SeriesIDs=[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:file.episodeIds[0]}]}];
        assert.equal((await processShokoRescan({...options,ledger,nowMs:1120000})).state,'linked');assert.equal(calls,1);
        assert.deepEqual(ledger.listEvents({attemptId:x.attemptId}).map(e=>e.event),['observed','dispatch','unconfirmed','linked']);
      }else{
        assert.equal(result.state,['moved','published','separate-source'].includes(mode)?'linked':mode==='missing-identity'?'held':['wrong-prior-id','stale-wrong-prior-id','wrong-source-occupant'].includes(mode)?'awaiting_shoko':'rescan_unresolved');
        assert.equal(calls,0);
      }
      assert.equal((await stat(destination)).size,file.size,'all checks preserve usable files');
    }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
  });
}
for(const sourceLookup of ['empty','stale-location']) for (const prior of [null,'observed','dispatched','linked','unresolved']) {
  test('old Shoko record identifies exact physical file after '+sourceLookup+' source lookup: '+(prior??'first adoption'),async t=>{
    const x=await fixture({publishedMs:100000});let ledger=x.rescan;
    try {
      const file=x.files[0],original=path.join(x.root,'original.mkv'),alternate=path.join(x.root,'Anime',path.basename(file.name));
      await mkdir(path.dirname(alternate));await rename(original,alternate);
      if(prior){ledger.observeFile({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:300209});
        if(prior!=='observed')ledger.beginDispatch({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:360209});
        if(prior==='unresolved')ledger.markUnresolved({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:660209});
        if(prior==='linked')ledger.markLinked({attemptId:x.attemptId,fileName:file.name,fileId:81,nowMs:360210});}
      ledger.close();ledger=openShokoRescanLedger(x.dbPath);
      const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
      let calls=0;
      const result=await processShokoRescan({item,ledger,importRoot:path.join(x.root,'Import'),shokoMount:{localRoot:x.root,appRoot:'/pure'},nowMs:1000000,
        readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async({sourcePath})=>(sourceLookup==='stale-location'||sourcePath==='/'+path.basename(file.name))?[{ID:81,Size:file.size,Created:new Date(0).toISOString(),Locations:[{AbsolutePath:'/pure/Import/negev-'+x.attemptId+'-'+('a'.repeat(16))+'/'+file.name,IsAccessible:false},{AbsolutePath:'/pure/Anime/'+path.basename(file.name),IsAccessible:true}],SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:file.episodeIds[0]}]}]}]:[],
        rescan:async()=>{calls++;return{state:'accepted'}},verifyPlex:async()=>({state:'available',fileId:81})});
      assert.equal(result.state,'linked');assert.equal(ledger.getAttemptStatus(x.attemptId),'done');assert.equal(calls,0);
      assert.equal(ledger.getFile(x.attemptId,file.name).fileId,81);assert.equal((await stat(alternate)).size,file.size);
    }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
  });
}

for(const publishedPublic of [true,false]) test('recovery proves its journalled version among public copies after reopen: '+publishedPublic,async()=>{
 const x=await fixture();let ledger=x.rescan;
 try{
 const video=x.files[0],dest=path.join(x.root,'Anime',path.basename(video.name)),other=path.join(x.root,'Anime','old.mkv');
 await mkdir(path.dirname(dest));await rename(path.join(x.root,'original.mkv'),dest);await writeFile(other,Buffer.alloc(video.size,2));
 ledger.close();ledger=openShokoRescanLedger(x.dbPath);
 const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
 const source='/pure/Anime/'+path.basename(video.name);
 const {observeKnownCardAvailability}=await import('../src/availability/known-card-availability.mjs');
 const files=[{fileId:82,sourcePaths:['/pure/Anime/old.mkv']},{fileId:81,sourcePaths:[source]}].map(file=>({...file,anidbId:42,anidbFileId:file.fileId,episodeIds:[1001],coverage:[{episodeId:1001,start:0,end:100}],size:video.size}));
 const part=remote=>({cardType:'episode',itemGuid:'tv.plex.agents.custom.shoko://episode/e555',showGuid:'tv.plex.agents.custom.shoko://show/99',libraryId:102,
   ratingKey:500,partId:remote.endsWith('/old.mkv')?900:901,mediaId:remote.endsWith('/old.mkv')?900:901,
   partIndex:0,partCount:1,size:video.size,plexPath:remote});
 const options={item,ledger,importRoot:path.join(x.root,'Import'),shokoMount:{appRoot:'/pure',localRoot:x.root},nowMs:1000000,
 readQueue:async()=>({state:'queue_idle_unverified'}),
 readFile:async({sourcePath})=>sourcePath==='/'+path.basename(video.name)?[{ID:81,Size:video.size,Locations:[{AbsolutePath:source,IsAccessible:true}],SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:1001}]}]}]:[],
 rescan:async()=>{throw Error('must not rescan linked file')},
 verifyPlex:async target=>observeKnownCardAvailability({target:{...target,kind:'series'},shoko:{state:'ok',complete:true,shokoEpisodeId:555,shokoSeriesId:99,files},plex:{state:'ok',complete:true,parts:[part('/plex/Anime/old.mkv'),...(publishedPublic?[part('/plex/Anime/'+path.basename(video.name))]:[])]},publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:x.root},plexMount:{appRoot:'/plex',localRoot:x.root}})};
 const result=await processShokoRescan(options);
 assert.equal(result.state,publishedPublic?'linked':'awaiting_plex');
 ledger.close();ledger=openShokoRescanLedger(x.dbPath);
 assert.equal(ledger.getAttemptStatus(x.attemptId),publishedPublic?'done':'pending');
 if(!publishedPublic){assert.equal((await processShokoRescan({...options,ledger,nowMs:1060000})).state,'awaiting_plex');}
 }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
});

for (const prior of [false,true]) for (const wrongInode of [false,true]) test(`renamed publication uses exact episode nomination and physical identity (prior=${prior}, wrongInode=${wrongInode})`,async()=>{
 const x=await fixture();let ledger=x.rescan;
 try{
  const video=x.files[0],dest=path.join(x.root,'Anime','A newly renamed title.mkv');
  await mkdir(path.dirname(dest));
  if(wrongInode)await writeFile(dest,Buffer.alloc(video.size,2));
  else await rename(path.join(x.root,'original.mkv'),dest);
  if(prior)ledger.observeFile({attemptId:x.attemptId,fileName:video.name,fileId:81,nowMs:300209});
  ledger.close();ledger=openShokoRescanLedger(x.dbPath);
  const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
  const raw={ID:81,Size:video.size,Locations:[{AbsolutePath:'/pure/Anime/A newly renamed title.mkv',IsAccessible:true}],
    SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:1001}]}]};
  let scans=0,nominations=0;
  const result=await processShokoRescan({item,ledger,importRoot:path.join(x.root,'Import'),shokoMount:{localRoot:x.root,appRoot:'/pure'},nowMs:1000000,
    readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async()=>[],
    readFileById:async({fileId})=>{assert.equal(fileId,81);nominations++;return raw;},
    findFileIds:async({anidbId,episodeId})=>{assert.equal(anidbId,42);assert.equal(episodeId,1001);return [81];},
    rescan:async()=>{scans++;return{state:'accepted'}},verifyPlex:async()=>({state:'available',fileId:81})});
  assert.equal(result.state,wrongInode?'awaiting_shoko':'linked',JSON.stringify(result));
  if(!wrongInode){assert.equal(ledger.getAttemptStatus(x.attemptId),'done');assert.equal(ledger.getFile(x.attemptId,video.name).fileId,81);}
  assert.ok(nominations>0);assert.equal(scans,0);assert.equal((await stat(dest)).size,video.size);
 }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
});

for(const control of ['complete','reversed','gap','other_copy'])test(`rescan recovery recognizes its non-first multipart physical witness: ${control}`,async()=>{
 const x=await fixture();let ledger=x.rescan;
 try{
  const video=x.files[0],dest=path.join(x.root,'Anime',path.basename(video.name)),first=path.join(x.root,'Anime','part-one.mkv'),other=path.join(x.root,'Anime','other-copy.mkv');
  await mkdir(path.dirname(dest));await rename(path.join(x.root,'original.mkv'),dest);await writeFile(first,Buffer.alloc(500,1));await writeFile(other,Buffer.alloc(video.size,2));
  ledger.close();ledger=openShokoRescanLedger(x.dbPath);const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
  const source='/pure/Anime/'+path.basename(video.name);
  const {observeKnownCardAvailability}=await import('../src/availability/known-card-availability.mjs');
  const files=[{fileId:82,sourcePaths:['/pure/Anime/part-one.mkv'],size:500,range:[0,control==='gap'?49:50]},
   {fileId:81,sourcePaths:[source],size:video.size,range:[50,100]}].map(f=>({...f,anidbId:42,anidbFileId:f.fileId,episodeIds:[1001],coverage:[{episodeId:1001,start:f.range[0],end:f.range[1]}]}));
  const parts=files.map((f,i)=>({cardType:'episode',itemGuid:'tv.plex.agents.custom.shoko://episode/e555',showGuid:'tv.plex.agents.custom.shoko://show/99',libraryId:102,ratingKey:500,partId:90+i,mediaId:700,partIndex:control==='reversed'?1-i:i,partCount:2,size:f.size,plexPath:f.fileId===82?'/plex/Anime/part-one.mkv':'/plex/Anime/'+(control==='other_copy'?'other-copy.mkv':path.basename(video.name))}));
  let scans=0;
  const result=await processShokoRescan({item,ledger,importRoot:path.join(x.root,'Import'),shokoMount:{appRoot:'/pure',localRoot:x.root},nowMs:1000000,
   readQueue:async()=>({state:'queue_idle_unverified'}),
   readFile:async({sourcePath})=>sourcePath==='/'+path.basename(video.name)?[{ID:81,Size:video.size,Locations:[{AbsolutePath:source,IsAccessible:true}],SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:1001}]}]}]:[],
   rescan:async()=>{scans++;throw Error('no rescan of a linked file');},
   verifyPlex:async target=>observeKnownCardAvailability({target:{...target,kind:'series'},shoko:{state:'ok',complete:true,shokoEpisodeId:555,shokoSeriesId:99,files},plex:{state:'ok',complete:true,parts},publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:x.root},plexMount:{appRoot:'/plex',localRoot:x.root}})});
  assert.equal(result.state,control==='complete'?'linked':'awaiting_plex',JSON.stringify(result));assert.equal(scans,0);
  assert.equal(ledger.getAttemptStatus(x.attemptId),control==='complete'?'done':'pending');
 }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
});

test('same Shoko ID does not attribute another public inode to the published copy',async()=>{
 const x=await fixture();let ledger=x.rescan;
 try{
  const video=x.files[0],dest=path.join(x.root,'Anime',path.basename(video.name)),other=path.join(x.root,'Anime','old-copy.mkv');
  await mkdir(path.dirname(dest));await rename(path.join(x.root,'original.mkv'),dest);await writeFile(other,Buffer.alloc(video.size,2));
  ledger.close();ledger=openShokoRescanLedger(x.dbPath);const item=ledger.listDue({nowMs:1000000})[0];item.manifest.files=[item.manifest.files[0]];
  const source='/pure/Anime/'+path.basename(video.name),paths=[source,'/pure/Anime/old-copy.mkv'];
  const {observeKnownCardAvailability}=await import('../src/availability/known-card-availability.mjs');
  const result=await processShokoRescan({item,ledger,importRoot:path.join(x.root,'Import'),shokoMount:{appRoot:'/pure',localRoot:x.root},nowMs:1000000,
   readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async({sourcePath})=>sourcePath==='/'+path.basename(video.name)?[{ID:81,Size:video.size,Locations:paths.map(AbsolutePath=>({AbsolutePath,IsAccessible:true})),SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:1001}]}]}]:[],rescan:async()=>{throw Error('no rescan')},
   verifyPlex:async target=>observeKnownCardAvailability({target:{...target,kind:'series'},shoko:{state:'ok',complete:true,shokoEpisodeId:555,shokoSeriesId:99,files:[{fileId:81,anidbId:42,anidbFileId:81,episodeIds:[1001],coverage:[{episodeId:1001,start:0,end:100}],size:video.size,sourcePaths:paths}]},plex:{state:'ok',complete:true,parts:[{cardType:'episode',itemGuid:'tv.plex.agents.custom.shoko://episode/e555',showGuid:'tv.plex.agents.custom.shoko://show/99',libraryId:102,ratingKey:500,partId:90,size:video.size,plexPath:'/plex/Anime/old-copy.mkv'}]},publicLibraryIds:[102],shokoMount:{appRoot:'/pure',localRoot:x.root},plexMount:{appRoot:'/plex',localRoot:x.root}})});
  assert.equal(result.state,'awaiting_plex',JSON.stringify(result));assert.equal(ledger.getAttemptStatus(x.attemptId),'pending');
 }finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true});}
});

for (const knownId of [false, true]) {
  test('a resumed moved lookup refreshes a ' + (knownId ? 'known competitor’s changed path' : 'new basename competitor'), async () => {
    const x = await fixture({ count: 1 });
    let ledger = x.rescan;
    try {
      const [video] = x.files;
      const basename = path.posix.basename(video.name);
      const published = path.join(x.root, 'Anime', basename);
      const competitor = path.join(x.root, 'Competitor', basename);
      await mkdir(path.dirname(published));
      await mkdir(path.dirname(competitor));
      await rename(path.join(x.root, 'original.mkv'), published);
      const row = (id, dirs) => ({
        ID: id, Size: video.size,
        Locations: dirs.map(dir => ({ AbsolutePath: '/pure/' + dir + '/' + basename, IsAccessible: true })),
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
      });
      const original = row(81, ['Missing', 'Anime']);
      const alternate = row(82, ['Competitor']);
      let exactAlternate = row(82, ['Previous location']);
      let clock = 1_000_000;
      let expanded = false;
      let episodePending = false;
      let readsOverlapped = false;
      const tick = () => processShokoRescan({
        item: ledger.listDue({ nowMs: clock })[0], ledger, nowMs: clock, now: () => clock,
        importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
        readQueue: async () => ({ state: 'queue_idle_unverified' }),
        readFile: async ({ sourcePath }) => {
          if (sourcePath !== '/' + basename) return [];
          if (!expanded) return [original];
          readsOverlapped ||= episodePending;
          exactAlternate = alternate;
          return [original, alternate];
        },
        findFileIds: async () => {
          episodePending = true;
          await Promise.resolve();
          episodePending = false;
          return { fileIds: knownId ? [81, 82] : [81], fingerprint: 'a'.repeat(64) };
        },
        readFileById: async ({ fileId }) => fileId === 81 ? original : exactAlternate,
        probeImpl: async input => {
          const result = await probePureMovedFile(input);
          if (!expanded && path.dirname(input.filePath).endsWith('Missing')) clock += 2_100;
          return result;
        },
        rescan: async () => assert.fail('ambiguous observation must not dispatch'),
        verifyPlex: async () => assert.fail('ambiguous observation must not reach Plex'),
      });
      assert.equal((await tick()).reason, 'shoko_recovery_continuation');
      assert.equal(ledger.getFile(x.attemptId, video.name), null);
      ledger.close();
      ledger = openShokoRescanLedger(x.dbPath);
      await link(published, competitor);
      expanded = true;
      clock += 120_000;
      assert.equal((await tick()).reason, 'shoko_recovery_continuation');
      assert.equal(readsOverlapped, true);
      assert.equal(ledger.getFile(x.attemptId, video.name), null);
      clock += 120_000;
      assert.equal((await tick()).state, 'rescan_unresolved');
      assert.equal(ledger.getFile(x.attemptId, video.name), null);
      assert.equal(ledger.getAttemptStatus(x.attemptId), 'review');
    } finally {
      ledger.close(); x.moves.close(); x.acquisition.close();
      await rm(x.root, { recursive: true, force: true });
    }
  });
}

for (const [scenario, addHardlink, slowLast, lateHardlink, shortMisses, slowDirectory] of [
  ['reaches later locations after restarting through two slow batches', false, false],
  ['rechecks a directory that gains a hardlink', true, false],
  ['continues after the last negative itself exhausts the turn', false, true],
  ['rechecks a hardlink added after the last negative exhausted the turn', true, true],
  ['rejects a hardlink introduced during the last positive probe', true, false, 'positive'],
  ['rejects a hardlink introduced during the last source-absence check', true, false, 'source'],
  ['waits when the source reappears during the last positive probe', false, false, 'source-return'],
  ['detects a hardlink even with coarse directory timestamps', true, false, 'positive', true],
  ['closes the final ambiguity check with one quick negative', true, false, 'positive', true],
  ['links normally with one quick negative and no competitor', false, false, null, true],
  ['finishes after restarting with a consistently slow directory', false, false, null, false, true],
  ['detects a late hardlink after restarting with a consistently slow directory', true, false, 'positive', false, true],
]) {
  test('bounded final Shoko recheck ' + scenario, async () => {
    const x = await fixture({ count: 1 });
    let ledger = x.rescan;
    const originalLstat = fs.lstat;
    try {
      const [video] = x.files;
      const name = path.basename(video.name);
      const published = path.join(x.root, 'Anime', name);
      await mkdir(path.dirname(published));
      await rename(path.join(x.root, 'original.mkv'), published);
      const dirs = Array.from({ length: shortMisses ? 1 : slowDirectory ? 9 : 17 }, (_, i) => 'Miss-' + i);
      const firstMiss = path.join(x.root, dirs[0], name);
      const firstMissDirectory = path.dirname(firstMiss);
      await mkdir(firstMissDirectory);
      const frozenDirectory = scenario.includes('coarse directory')
        ? await originalLstat(firstMissDirectory,{bigint:true}) : null;
      const competingDirectories = new Set(dirs.map(dir => path.join(x.root, dir)));
      const row = (id, directories) => ({
        ID: id, Size: video.size,
        Locations: directories.map(dir => ({ AbsolutePath: '/pure/' + dir + '/' + name, IsAccessible: true })),
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
      });
      const rows = [row(81, ['Anime']), row(82, dirs)];
      let timeMs = 1_000_000;
      const lastLocation = path.join(x.root, dirs.at(-1), name);
      if (slowDirectory) await mkdir(path.dirname(lastLocation));
      const secondSlowLocation = shortMisses ? null : path.join(x.root, dirs[8], name);
      let lastProbes = 0;
      let positiveProbes = 0;
      let linkedDuringCheck = false;
      let activeDirectoryReads = 0;
      let maxDirectoryReads = 0;
      const raceAt = async step => {
        if (linkedDuringCheck) return;
        if (lateHardlink === 'source-return' && step === 'positive') {
          const source = path.join(x.root, 'Import', 'negev-' + x.attemptId + '-' + 'a'.repeat(16),
            ...video.name.split('/'));
          await mkdir(path.dirname(source), { recursive: true });
          await link(published, source);
        } else if (lateHardlink === step) await link(published, slowDirectory ? lastLocation : firstMiss);
        else return;
        linkedDuringCheck = true;
      };
      fs.lstat = async (file, ...args) => {
        if (frozenDirectory && file === firstMissDirectory) return frozenDirectory;
        if (positiveProbes === 2 && file.startsWith(path.join(x.root, 'Import') + path.sep)) {
          await raceAt('source');
        }
        if (slowDirectory ? file === firstMissDirectory :
          !shortMisses && (file === firstMiss || file === secondSlowLocation)) timeMs += 2_100;
        if (file === lastLocation) {
          lastProbes++;
          if (slowLast) timeMs += 8_100;
        }
        if (!competingDirectories.has(file)) return originalLstat(file, ...args);
        maxDirectoryReads = Math.max(maxDirectoryReads, ++activeDirectoryReads);
        try { return await originalLstat(file, ...args); }
        finally { activeDirectoryReads--; }
      };
      syncBuiltinESMExports();
      const tick = async () => {
        const result = await processShokoRescan({
          item: ledger.listDue({ nowMs: timeMs })[0], ledger, nowMs: timeMs, now: () => timeMs,
          importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
          readQueue: async () => ({ state: 'queue_idle_unverified' }),
          readFile: async ({ sourcePath }) => sourcePath === '/' + name ? rows : [],
          findFileIds: async () => ({ fileIds: [81, 82], fingerprint: 'a'.repeat(64) }),
          readFileById: async ({ fileId }) => rows.find(row => row.ID === fileId),
          probeImpl: async ({ filePath }) => {
            if (filePath === published && ++positiveProbes === 2) await raceAt('positive');
            try {
              const actual = await stat(filePath, { bigint: true });
              return { state: 'candidate', candidateKey: [actual.dev, actual.ino, actual.size, actual.mtimeNs].join(':') };
            } catch (error) {
              if (error.code === 'ENOENT') return { state: 'missing' };
              throw error;
            }
          },
          rescan: async () => assert.fail('unexpected rescan'),
          verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }),
        });
        ledger.close();
        ledger = openShokoRescanLedger(x.dbPath);
        timeMs += 120_000;
        return result;
      };
      if (!shortMisses) {
        assert.equal((await tick()).reason, 'shoko_recovery_continuation');
        assert.equal(lastProbes, 0);
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
        if (addHardlink && !slowLast && !lateHardlink) await link(published, firstMiss);
        if (!slowDirectory) assert.equal((await tick()).reason, 'shoko_recovery_continuation');
      }
      let result = await tick();
      if (slowLast) {
        assert.equal(result.reason, 'shoko_recovery_continuation');
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
        if (addHardlink) await link(published, firstMiss);
        result = await tick();
      }
      assert.equal(lastProbes, 1);
      if (slowDirectory) assert.ok(maxDirectoryReads <= 8, `started ${maxDirectoryReads} directory reads at once`);
      if (lateHardlink === 'source-return') {
        assert.equal(linkedDuringCheck, true);
        assert.equal(result.reason, 'shoko_processing');
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
      } else if (addHardlink) {
        if (lateHardlink) assert.equal(linkedDuringCheck, true);
        assert.equal(result.reason, 'shoko_recovery_continuation');
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
        result = await tick();
        assert.equal(result.state, 'rescan_unresolved');
        assert.equal(ledger.getFile(x.attemptId, video.name), null);
      } else {
        assert.equal(result.state, 'linked');
        assert.equal(ledger.getFile(x.attemptId, video.name)?.fileId, 81);
      }
    } finally {
      fs.lstat = originalLstat;
      syncBuiltinESMExports();
      ledger.close(); x.moves.close(); x.acquisition.close();
      await rm(x.root, { recursive: true, force: true });
    }
  });
}

test('a shortened publication uses its physical basename while retaining its original rescan key', async () => {
  const publishedName = 'group/episode-01 [negev-0123456789abcdef01234567].mkv';
  const x = await fixture({ count: 1, publishedName });
  try {
    const [file] = x.files;
    const basename = path.posix.basename(publishedName);
    const anime = path.join(x.root, 'Anime');
    await mkdir(anime);
    await rename(path.join(x.root, 'original.mkv'), path.join(anime, basename));
    const lookups = [];
    const [item] = x.rescan.listDue({ nowMs: 1000000 });
    assert.equal(item.manifest.files[0].publishedName, publishedName);
    const result = await processShokoRescan({ item, ledger: x.rescan, nowMs: 1000000,
      importRoot: path.join(x.root, 'Import'), shokoMount: { localRoot: x.root, appRoot: '/pure' },
      readQueue: async () => ({ state: 'queue_idle_unverified' }),
      readFile: async ({ sourcePath }) => {
        lookups.push(sourcePath);
        return sourcePath === '/' + basename ? [{ ID: 81, Size: file.size,
          Locations: [{ AbsolutePath: '/pure/Anime/' + basename, IsAccessible: true }],
          SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }],
        }] : [];
      },
      rescan: async () => assert.fail('already linked'),
      verifyPlex: async ({ fileId }) => ({ state: 'available', fileId }) });
    assert.equal(result.state, 'linked', JSON.stringify(result));
    assert.ok(lookups.includes('/' + basename));
    assert.ok(lookups.some(value => value.startsWith('/pure/Import/') && value.endsWith(publishedName)));
    assert.equal(x.rescan.getFile(x.attemptId, file.name).fileId, 81);
    assert.equal(x.rescan.getFile(x.attemptId, publishedName), null);
  } finally { await x.close(); }
});
for (const variant of ['exact', 'different bytes', 'competing ID', 'source still present', 'changed during Plex']) {
  test('registered Shoko relocation: ' + variant, async () => {
    const x = await fixture({ count: 1 });
    try {
      const [video] = x.files;
      const content = Buffer.alloc(video.size, 1);
      const basename = path.basename(video.name);
      const moved = path.join(x.root, 'Anime', basename);
      const importRoot = path.join(x.root, 'Import');
      const original = path.join(x.root, 'original.mkv');
      await mkdir(path.dirname(moved));
      await writeFile(moved, variant === 'different bytes' ? Buffer.alloc(video.size, 2) : content);
      await utimes(moved, 1700000000, 1700000000);
      const physical = await stat(moved, { bigint: true });
      assert.notEqual(String(physical.ino), video.ino);
      if (variant === 'source still present') {
        const source = path.join(importRoot, 'negev-' + x.attemptId + '-' + 'a'.repeat(16), ...video.name.split('/'));
        await mkdir(path.dirname(source), { recursive: true });
        await rename(original, source);
      } else {
        await rm(original);
      }
      const file = { ID: 81, Size: video.size,
        Locations: [{ AbsolutePath: '/pure/Anime/' + basename, IsAccessible: true }],
        SeriesIDs: [{ SeriesID: { ID: 4, AniDB: 42 }, EpisodeIDs: [{ AniDB: 1001 }] }] };
      let plexReads = 0;
      let result;
      for (let nowMs = 1_000_000; nowMs <= 1_120_000; nowMs += 60_000) {
        const [item] = x.rescan.listDue({ nowMs });
        if (!item) break;
        item.manifest.files[0].registeredEd2k = ed2kBuffer(content);
        result = await runShokoRescan({ item, ledger: x.rescan, nowMs,
          importRoot, shokoMount: { localRoot: x.root, appRoot: '/pure' },
          readQueue: async () => ({ state: 'queue_idle_unverified' }),
          readFile: async ({ sourcePath }) => sourcePath === '/' + basename ? [file] : [],
          findFileIds: async () => variant === 'competing ID' ? [81, 82] : [81],
          readFileById: async ({ fileId }) => ({ ...file, ID: fileId }),
          rescan: async () => assert.fail('unexpected rescan'),
          verifyPlex: async ({ fileId, storageKey }) => {
            plexReads++;
            assert.equal(storageKey, [physical.dev, physical.ino, physical.size].join(':'));
            if (variant === 'changed during Plex') await writeFile(moved, Buffer.alloc(video.size, 2));
            return { state: 'available', fileId, proof: { fileId, storageKey } };
          },
        });
      }
      if (variant === 'exact') {
        assert.equal(result.state, 'linked');
        assert.equal(x.rescan.getAttemptStatus(x.attemptId), 'done');
      } else {
        assert.notEqual(result.state, 'linked');
        assert.notEqual(x.rescan.getAttemptStatus(x.attemptId), 'done');
      }
      assert.equal(plexReads, ['exact', 'changed during Plex'].includes(variant) ? 1 : 0);
    } finally { await x.close(); }
  });
}

const positions = [12,25].flatMap(n=>Array.from({length:n},(_,i)=>[n,false,i]));
for(let [count,delayed,mixed='all'] of [[1,false],[2,false],[3,false],[2,true],[25,false],
  ...positions,[25,false,'none'],[25,true,0],[25,false,'even'],[12,false,'even']]){
await test(`relocated pack ${count} delayed=${delayed} moved=${mixed}`,async()=>{
const x=await fixture({count,physicalFileCount:count,publicationProof:true});let ledger=x.rescan;
try{
await mkdir(path.join(x.root,'Anime'));let files=[],reads=[],hashes=[];
for(let [i,v] of x.files.entries()){
let b=path.basename(v.name),p=path.join(x.root,'Anime',b),data=Buffer.alloc(v.size,i+1);
const original=path.join(x.root,i?'original-'+(i+1)+'.mkv':'original.mkv');
if(mixed==='all'||mixed===i||(mixed==='even'&&i%2===0)){
  await writeFile(p,data);await utimes(p,1700000000,1700000000);await rm(original);
}else await rename(original,p);
hashes.push(ed2kBuffer(data));
files.push({ID:i+81,Size:v.size,Locations:[{AbsolutePath:'/pure/Anime/'+b,IsAccessible:true}],SeriesIDs:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:1001+i}]}]})}

let result,turns=0,calls=0,firstProof=null;const start=performance.now();
for(let j=0;j<75;j++){let nowMs=1000000+j*60000;let [item]=ledger.listDue({nowMs});if(!item)break;
turns++;
assert.deepEqual(item.manifest.files.map(v=>v.registeredEd2k),hashes);
result=await runShokoRescan({item,ledger,nowMs,importRoot:path.join(x.root,'Import'),shokoMount:{localRoot:x.root,appRoot:'/pure'},readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async({sourcePath})=>(calls++,files).filter(f=>'/'+path.basename(f.Locations[0].AbsolutePath)===sourcePath),findFileIds:async({episodeId})=>(calls++,[episodeId-920]),readFileById:async({fileId})=>(calls++,files[fileId-81]),rescan:async()=>assert.fail(),verifyPlex:async({fileId,storageKey})=>{firstProof??=turns;reads.push(fileId);return delayed&&j<5&&fileId===81?{state:'unknown'}:{state:'available',fileId,proof:{fileId,storageKey}}}});
if(j===0||mixed!=='all'){ledger.close();ledger=openShokoRescanLedger(x.dbPath)}
}
if (mixed==='all' && !delayed) {
  if(count===25) {
    assert.ok(turns<=20, 'bounded small-file pack must progress across restart');
    assert.ok(calls<=600);
  }
  console.log({count,turns,calls,firstProof,plex:reads.length,elapsedMs:Math.round(performance.now()-start)});
}
assert.equal(result.state,'linked');assert.equal(new Set(reads).size,count);if(delayed)assert.ok(reads.indexOf(82)<4);assert.ok(reads.length<=count*3+8);
}finally{if(ledger!==x.rescan)ledger.close();if(ledger===x.rescan)await x.close();else{x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true})}}
});
}
test('a review preserves digest work but clears prior nomination progress',async()=>{
  const x=await fixture({count:1});
  try{
    const digests=[[0,{name:'sample'}]];
    x.rescan.endAttempt({attemptId:x.attemptId,review:true,nowMs:1000000,digests});
    assert.deepEqual(x.rescan.getSweep(x.attemptId),{fileIndex:0,digests});
  }finally{await x.close()}
});

test('private review identifies a failed third file and never guesses on a pack-wide hold',async()=>{
 const x=await fixture({count:3,physicalFileCount:3});
 const {openHandoffPublishQueue}=await import('../src/acquisition/handoff-publish-queue.mjs');
 const queue=openHandoffPublishQueue(x.dbPath,{pureMode:true}), db=new DatabaseSync(x.dbPath);
 try{
  db.prepare("UPDATE pure_move_intents SET status='prepared' WHERE attempt_id=?").run(x.attemptId);
  let nowMs=1_000_000;
  for(const fileIndex of [2,2,1,null]){
    const receipt=queue.claimNext({nowMs});
    assert.equal(queue.recordResult({...receipt,checkedMs:nowMs,state:'held',reason:'extra_identity_unavailable',
      detailReason:'registry_no_matching_digest',fileIndex}).state,'recorded');
    const result=x.acquisition.privateImportReview(x.attemptId);
    assert.equal(result.episodeId,fileIndex===null?null:1001+fileIndex);
    if(fileIndex===1)assert.equal(result.run,1);
    nowMs=result.nextDueMs;
  }
 }finally{db.close();queue.close();await x.close()}
});

for(const [scenario,indices,expected] of [
 ['legacy single',[null,null,null,null,null,0],[1,2,3,4,5,6]],
 ['mount interruption',[0,0,'mount',0],[1,2,2,3]],
 ['unknown pack',[null,null,0],[1,2,1]],
 ['changed file',[1,'mount',2],[1,1,1]]
])test('registration continuity '+scenario,async()=>{
 const count=scenario==='legacy single'?1:3;
 const x=await fixture({count,physicalFileCount:count});
 const {openHandoffPublishQueue}=await import('../src/acquisition/handoff-publish-queue.mjs');
 const db=new DatabaseSync(x.dbPath);
 try{
 db.prepare("UPDATE pure_move_intents SET status='prepared' WHERE attempt_id=?").run(x.attemptId);
 let nowMs=1000000;const runs=[];
 for(const fileIndex of indices){
 const queue=openHandoffPublishQueue(x.dbPath,{pureMode:true});
 try{
 const receipt=queue.claimNext({nowMs});
 const reason=fileIndex==='mount'?{reason:'handoff_mount_unavailable'}:
 {reason:'extra_identity_unavailable',detailReason:'registry_no_matching_digest',fileIndex};
 assert.equal(queue.recordResult({...receipt,checkedMs:nowMs,state:'held',...reason}).state,'recorded');
 const status=x.acquisition.privateImportReview(x.attemptId);
 if(fileIndex==='mount')assert.equal(status.fileNumber,null);
 runs.push(status.run);nowMs=status.nextDueMs;
 }finally{queue.close()}
 }
 assert.deepEqual(runs,expected);
 }finally{db.close();await x.close()}
});
