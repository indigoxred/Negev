import { withRescanPublicProof } from './helpers/rescan-public-proof.mjs';
import { openAcquisitionPipeline } from '../src/acquisition/acquisition-pipeline.mjs';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { processShokoRescan as runShokoRescan } from '../src/acquisition/process-shoko-rescan.mjs';
import { openShokoRescanLedger } from '../src/acquisition/shoko-rescan-ledger.mjs';

// Control-flow tests inject filesystem evidence; real journal/filesystem tests
// live in shoko-rescan-physical-attribution.test.mjs.
const processShokoRescan = options => runShokoRescan(withRescanPublicProof({...options,
  item:{...options.item,manifest:{...options.item.manifest,files:options.item.manifest.files.map(file=>
    ({...file,dev:'1',ino:'2',mtimeNs:'3'}))}},
  probeImpl:async ({expectedSize})=>({state:'candidate',candidateKey:`1:2:${expectedSize}:3`})}));

async function fixture({ policyBeforeAttempt = true, physicalRoute } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-rescan-'));
  const dbPath = path.join(root, 'state.sqlite');
  const requests = openRequestLedger(dbPath);
  const submitted = requests.submit({ requesterId: 1, requestKey: 'pack',
    nowMs: 100, intent: { state: 'ready', anidbId: 42,
      kind: 'series', monitorFuture: false,
      episodeIds: Array.from({ length: 12 }, (_, i) => 1001 + i) } });
  requests.close();
  const acquisition = openAcquisitionLedger(dbPath);
  const moves = openPureMoveLedger(dbPath);
  let rescan = policyBeforeAttempt ? openShokoRescanLedger(dbPath) : null;
  const hash = 'a'.repeat(40);
  const candidate = { indexerId: 7, guid: 'pack' };
  const files = Array.from({ length: 12 }, (_, i) => ({
    name: `group/episode-${String(i + 1).padStart(2, '0')}.mkv`,
    size: 1000 + i, episodeIds: [1001 + i],
    dev: '1', ino: String(i + 2), mtimeNs: '3',
  }));
  if (physicalRoute) {
    const file = files[0];
    const name = physicalRoute === 'basename' ? path.posix.basename(file.name) : 'renamed.mkv';
    const directory = path.join(root, 'Library', '81');
    await mkdir(directory, {recursive:true});
    const target = path.join(directory, name);
    await writeFile(target, Buffer.alloc(file.size));
    const physical = await stat(target, {bigint:true});
    Object.assign(file, {dev:String(physical.dev), ino:String(physical.ino), mtimeNs:String(physical.mtimeNs)});
  }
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
  moves.recordIntent({ attemptId, torrentHash: hash,
    stagingRoot: path.join(root, 'staging', hash),
    holdingPath: path.join(root, 'holding',
      `negev-${attemptId}-${hash.slice(0, 16)}`),
    files, nowMs: 206 });
  moves.markPrepared({ attemptId, nowMs: 207 });
  moves.beginPublish({ attemptId, nowMs: 208 });
  moves.markPublished({ attemptId, nowMs: 209 });
  rescan ??= openShokoRescanLedger(dbPath);
  return { root, dbPath, acquisition, moves, rescan, attemptId, files,
    close: async () => { rescan.close(); moves.close(); acquisition.close();
      await rm(root, { recursive: true, force: true }); } };
}

test('a slow rescan yields the turn and advances past the timed-out member across restart', async () => {
  const saved = await fixture();
  let reopened;
  try {
    let clock = 400_000;
    const lookup = [];
    const run = (ledger) => processShokoRescan({ item: ledger.listDue({ nowMs: clock })[0],
      ledger, importRoot: path.join(saved.root, 'import'),
      shokoMount: { localRoot: saved.root, appRoot: '/import' }, nowMs: clock, now: () => clock,
      readQueue: async () => ({ state: 'queue_idle_unverified' }),
      readFile: async ({ sourcePath }) => {
        lookup.push(sourcePath);
        clock += 10_000;
        throw Error('fixture provider timed out');
      },
      rescan: async () => { throw Error('no rescan expected'); },
      verifyPlex: async () => { throw Error('no public lookup expected'); },
    });
    assert.equal((await run(saved.rescan)).reason, 'shoko_provider_unavailable');
    assert.equal(lookup.length, 1);
    assert.ok(lookup[0].endsWith(saved.files[0].name));
    reopened = openShokoRescanLedger(saved.dbPath);
    clock += 60_000;
    assert.equal((await run(reopened)).reason, 'shoko_provider_unavailable');
    assert.equal(lookup.length, 2);
    assert.ok(lookup[1].endsWith(saved.files[1].name));
    assert.equal(reopened.getAttemptStatus(saved.attemptId), 'pending');
  } finally {
    reopened?.close();
    await saved.close();
  }
});

test('a provider outage after a conflicting pack member leaves the identity reason in review', async () => {
  const saved = await fixture();
  try {
    const clock = 400_000;
    const result = await processShokoRescan({ item: saved.rescan.listDue({ nowMs: clock })[0],
      ledger: saved.rescan, importRoot: path.join(saved.root, 'import'),
      shokoMount: { localRoot: saved.root, appRoot: '/import' }, nowMs: clock,
      readQueue: async () => ({ state: 'queue_idle_unverified' }),
      readFile: async ({ sourcePath }) => {
        if (!sourcePath.endsWith(saved.files[0].name)) throw Error('fixture provider unavailable');
        return [{ ID: 81, Size: saved.files[0].size,
          Locations: [{ AbsolutePath: sourcePath, IsAccessible: true }],
          SeriesIDs: [{ SeriesID: { ID: 7, AniDB: 99 }, EpisodeIDs: [{ AniDB: 1001 }] }] }];
      },
      rescan: async () => { throw Error('no rescan expected'); },
      verifyPlex: async () => { throw Error('no public lookup expected'); },
    });
    assert.equal(result.state, 'rescan_unresolved');
    assert.equal(saved.rescan.listReviewNeeded()[0].reason, 'shoko_identity_conflict');
  } finally { await saved.close(); }
});

for (const queueAvailable of [true, false]) {
  test(`a slow ${queueAvailable ? 'idle queue permits its paired send' : 'failed queue yields without a send'}`, async () => {
    const saved = await fixture();
    try {
      let clock = 400_000;
      const ledger = saved.rescan;
      const video = saved.files[0];
      ledger.observeFile({ attemptId: saved.attemptId, fileName: video.name, fileId: 81, nowMs: 300_209 });
      const calls = [];
      const result = await processShokoRescan({ item: ledger.listDue({ nowMs: clock })[0],
        ledger, importRoot: path.join(saved.root, 'import'),
        shokoMount: { localRoot: saved.root, appRoot: '/import' }, nowMs: clock, now: () => clock,
        readFile: async ({ sourcePath }) => {
          assert.ok(sourcePath.endsWith(video.name));
          calls.push('file');
          return [{ ID: 81, Size: video.size, SeriesIDs: [],
            Locations: [{ AbsolutePath: sourcePath, IsAccessible: true }] }];
        },
        readQueue: async () => {
          calls.push('queue');
          clock += 8500;
          if (!queueAvailable) throw Error('fixture queue timed out');
          return { state: 'queue_idle_unverified' };
        },
        rescan: async ({ fileId }) => {
          calls.push('send');
          assert.equal(fileId, 81);
          assert.equal(ledger.getFile(saved.attemptId, video.name).status, 'dispatched');
          return { state: 'accepted' };
        },
        verifyPlex: async () => { assert.fail('no public lookup expected'); },
      });
      assert.deepEqual(calls, queueAvailable ? ['file', 'queue', 'send'] : ['file', 'queue']);
      assert.equal(result.state, queueAvailable ? 'rescan_requested' : 'awaiting_shoko');
      assert.equal(ledger.getFile(saved.attemptId, video.name).status, queueAvailable ? 'dispatched' : 'observed');
    } finally { await saved.close(); }
  });
}

test('a turn cutoff cannot turn partly checked moved candidates into a unique Shoko match', async () => {
  const saved = await fixture();
  try {
    let clock = 400_000;
    const item = saved.rescan.listDue({ nowMs: clock })[0];
    const video = item.manifest.files[0];
    const matches = [81, 82].map(fileId => ({ ID: fileId, Size: video.size,
      Locations: [{ AbsolutePath: `/import/Library/${fileId}/${path.posix.basename(video.name)}`,
        IsAccessible: true }],
      SeriesIDs: [{ SeriesID: { ID: 7, AniDB: 42 }, EpisodeIDs: [{ AniDB: video.episodeIds[0] }] }] }));
    const result = await runShokoRescan({ item, ledger: saved.rescan,
      importRoot: path.join(saved.root, 'import'),
      shokoMount: { localRoot: saved.root, appRoot: '/import' }, nowMs: clock, now: () => clock,
      readQueue: async () => ({ state: 'queue_idle_unverified' }),
      readFile: async ({ sourcePath }) => sourcePath.includes('/Library/') ||
        sourcePath.includes('/negev-') ? [] : matches,
      probeImpl: async () => {
        clock += 10_000;
        return { state: 'candidate',
          candidateKey: `${video.dev}:${video.ino}:${video.size}:${video.mtimeNs}` };
      },
      rescan: async () => { throw Error('no rescan expected'); },
      verifyPlex: async () => { throw Error('no public lookup expected'); },
    });
    assert.notEqual(result.state, 'linked');
    assert.equal(saved.rescan.getFile(saved.attemptId, video.name), null);
  } finally { await saved.close(); }
});

for (const route of ['basename', 'renamed unique', 'renamed ambiguous']) {
  test(`slow successful discovery resumes through ${route} after reopening`, async () => {
    const saved = await fixture({physicalRoute:route});
    let ledger = saved.rescan;
    try {
      let clock = 400_000;
      const reads = [];
      const item = ledger.listDue({ nowMs: clock })[0];
      const video = item.manifest.files[0];
      const matching = (fileId, name) => ({ ID: fileId, Size: video.size,
        Locations: [{ AbsolutePath: `/import/Library/${fileId}/${name}`, IsAccessible: true }],
        SeriesIDs: [{ SeriesID: { ID: 7, AniDB: 42 },
          EpisodeIDs: [{ AniDB: video.episodeIds[0] }] }] });
      const slow = (what, result) => {
        reads.push(what);
        clock += 8500;
        return result;
      };
      let result;
      for (let turn = 0; turn < 8; turn++) {
        result = await runShokoRescan(withRescanPublicProof({
          item: { ...item, manifest: { ...item.manifest, files: [video] } }, ledger,
          importRoot: path.join(saved.root, 'import'),
          shokoMount: { localRoot: saved.root, appRoot: '/import' }, nowMs: clock, now: () => clock,
          readFile: async ({ sourcePath }) => sourcePath.includes('/negev-') ? slow('source', []) :
            slow('basename', route === 'basename' ? [matching(81, path.posix.basename(video.name))] : []),
          findFileIds: async () => slow('episode', [81, 82]),
          readFileById: async ({ fileId }) => slow(fileId, matching(fileId,
            route === 'basename' && fileId === 81 ? path.posix.basename(video.name) : 'renamed.mkv')),
          readQueue: async () => ({ state: 'queue_idle_unverified' }),
          probeImpl: async ({ filePath }) => route !== 'renamed ambiguous' && filePath.includes(`${path.sep}82${path.sep}`)
            ? { state: 'held' } : { state: 'candidate',
              candidateKey: `${video.dev}:${video.ino}:${video.size}:${video.mtimeNs}` },
          rescan: async () => { throw Error('no rescan expected'); },
          verifyPlex: async () => slow('public', { state: 'available', fileId: 81 }),
        }));
        if (['linked', 'rescan_unresolved'].includes(result.state)) break;
        if (ledger !== saved.rescan) ledger.close();
        ledger = openShokoRescanLedger(saved.dbPath);
        clock += 60_000;
      }
      const expected = {
        basename: ['source', 'basename', 'episode', 81, 82, 81, 'episode', 'basename', 'public'],
        'renamed unique': ['source', 'basename', 'episode', 81, 82, 81, 'episode', 'basename', 'public'],
        'renamed ambiguous': ['source', 'basename', 'episode', 81, 82, 81, 'episode', 'basename'],
      };
      assert.deepEqual(reads, expected[route]);
      assert.equal(result.state, route === 'renamed ambiguous' ? 'rescan_unresolved' : 'linked');
      if (route === 'renamed ambiguous') {
        assert.equal(ledger.getFile(saved.attemptId, video.name), null);
        assert.equal(ledger.listReviewNeeded()[0].reason, 'shoko_identity_ambiguous');
      } else {
        assert.equal(ledger.getFile(saved.attemptId, video.name).fileId, 81);
      }
    } finally {
      if (ledger !== saved.rescan) ledger.close();
      await saved.close();
    }
  });
}

test('a watched source that reappears invalidates saved moved discovery', async () => {
  const saved = await fixture();
  try {
    let clock = 400_000;
    let sourceReads = 0;
    const item = saved.rescan.listDue({ nowMs: clock })[0];
    const video = item.manifest.files[0];
    const importRoot = path.join(saved.root, 'import');
    const run = () => runShokoRescan({
      item: { ...item, manifest: { ...item.manifest, files: [video] } },
      ledger: saved.rescan, importRoot,
      shokoMount: { localRoot: saved.root, appRoot: '/import' }, nowMs: clock, now: () => clock,
      readFile: async ({ sourcePath }) => {
        assert.match(sourcePath, /\/negev-/);
        sourceReads++;
        clock += 8500;
        return sourceReads === 1 ? [] : [{
          ID: 81, Size: video.size + 1,
          Locations: [{ AbsolutePath: sourcePath, IsAccessible: true }],
        }];
      },
      readQueue: async () => { assert.fail('no queue observation expected'); },
      rescan: async () => { assert.fail('no rescan expected'); },
      verifyPlex: async () => { assert.fail('no public lookup expected'); },
    });
    assert.equal((await run()).state, 'awaiting_shoko');
    const source = path.join(importRoot, `negev-${item.attemptId}-${item.manifest.torrentHash.slice(0, 16)}`,
      ...video.name.split('/'));
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, 'unrelated replacement');
    clock += 60_000;
    assert.equal((await run()).reason, 'shoko_file_mismatch');
    assert.equal(sourceReads, 2);
    assert.equal(saved.rescan.getFile(saved.attemptId, video.name), null);
  } finally { await saved.close(); }
});

test('a season pack journals independent one-shot rescans across restart', async () => {
  const saved = await fixture();
  let rescan = saved.rescan;
  try {
    const due = rescan.listDue({ nowMs: 300_209, limit: 20 });
    assert.equal(rescan.isEnrolled(saved.attemptId), true);
    assert.equal(rescan.getAttemptStatus(saved.attemptId), null);
    assert.equal(due.length, 1);
    assert.equal(due[0].attemptId, saved.attemptId);
    assert.equal(due[0].manifest.files.length, 12);
    assert.equal(rescan.observeFile({ attemptId: saved.attemptId,
      fileName: saved.files[2].name, fileId: 81,
      nowMs: 300_209 }).state, 'observed');
    assert.equal(rescan.getAttemptStatus(saved.attemptId), 'pending');
    assert.equal(rescan.beginDispatch({ attemptId: saved.attemptId,
      fileName: saved.files[2].name, fileId: 81,
      nowMs: 359_999 }).state, 'held');
    assert.equal(rescan.beginDispatch({ attemptId: saved.attemptId,
      fileName: saved.files[2].name, fileId: 81,
      nowMs: 360_209 }).state, 'dispatched');
    rescan.close();
    rescan = openShokoRescanLedger(saved.dbPath);
    assert.equal(rescan.beginDispatch({ attemptId: saved.attemptId,
      fileName: saved.files[2].name, fileId: 82,
      nowMs: 360_210 }).state, 'held');
    assert.equal(rescan.beginDispatch({ attemptId: saved.attemptId,
      fileName: saved.files[2].name, fileId: 81,
      nowMs: 360_210 }).state, 'held');
    assert.equal(rescan.markLinked({ attemptId: saved.attemptId,
      fileName: saved.files[2].name, fileId: 81,
      nowMs: 360_211 }).state, 'linked');
    assert.equal(rescan.observeFile({ attemptId: saved.attemptId,
      fileName: saved.files[4].name, fileId: 82,
      nowMs: 360_212 }).state, 'observed');
    assert.equal(rescan.getFile(saved.attemptId, saved.files[2].name).status,
      'linked');
    assert.equal(rescan.getFile(saved.attemptId, saved.files[4].name).status,
      'observed');
  } finally {
    rescan.close(); saved.moves.close(); saved.acquisition.close();
    await rm(saved.root, { recursive: true, force: true });
  }
});

test('unresolved files remain recorded and finished attempts leave the sweep', async () => {
  const saved = await fixture();
  try {
    saved.rescan.observeFile({ attemptId: saved.attemptId,
      fileName: saved.files[0].name, fileId: 91, nowMs: 300_209 });
    saved.rescan.beginDispatch({ attemptId: saved.attemptId,
      fileName: saved.files[0].name, fileId: 91, nowMs: 360_209 });
    assert.equal(saved.rescan.markUnresolved({ attemptId: saved.attemptId,
      fileName: saved.files[0].name, fileId: 91,
      nowMs: 660_209 }).state, 'unresolved');
    saved.rescan.delayAttempt({ attemptId: saved.attemptId,
      nextDueMs: 720_209, nowMs: 660_210 });
    assert.equal(saved.rescan.listDue({ nowMs: 700_000 }).length, 0);
    assert.equal(saved.rescan.listDue({ nowMs: 720_209 }).length, 1);
    saved.rescan.endAttempt({ attemptId: saved.attemptId,
      review: true, nowMs: 720_210 });
    assert.equal(saved.rescan.listDue({ nowMs: 900_000 }).length, 0);
    assert.equal(saved.rescan.listDue({ nowMs: 1_020_210 }).length, 1);
    saved.rescan.endAttempt({attemptId:saved.attemptId,review:false,nowMs:1_020_211});
    assert.equal(saved.rescan.listReviewNeeded().length,0);
    assert.equal(saved.rescan.getFile(saved.attemptId,
      saved.files[0].name).status, 'unresolved');
  } finally { await saved.close(); }
});

test('an existing active import predating the policy can be reconciled without a new download', async () => {
  const saved = await fixture({ policyBeforeAttempt: false });
  try {
    assert.equal(saved.rescan.isEnrolled(saved.attemptId), true);
    assert.equal(saved.rescan.listDue({ nowMs: 900_000 }).length, 1);
  } finally { await saved.close(); }
});


test('recovery classification persists across restart and clears with proof',async()=>{
 const saved=await fixture();let ledger=saved.rescan;try{
 ledger.recordObservation({attemptId:saved.attemptId,state:'awaiting_plex',reason:'plex_publication_pending',nowMs:300209});
 ledger.close();ledger=openShokoRescanLedger(saved.dbPath);
 assert.equal(ledger.getObservation(saved.attemptId).reason,'plex_publication_pending');
 ledger.endAttempt({attemptId:saved.attemptId,review:true,nowMs:300210});
 ledger.recordObservation({attemptId:saved.attemptId,state:'linked',reason:'playable',nowMs:700000});
 ledger.endAttempt({attemptId:saved.attemptId,review:false,nowMs:700000});
 assert.equal(ledger.listReviewNeeded().length,0);
 }finally{ledger.close();saved.moves.close();saved.acquisition.close();await rm(saved.root,{recursive:true,force:true});}
});


test('retry scheduling cannot clear an existing review without exact playback success',async()=>{
 const saved=await fixture();try{
 saved.rescan.endAttempt({attemptId:saved.attemptId,review:true,nowMs:300209});
 saved.rescan.delayAttempt({attemptId:saved.attemptId,nextDueMs:420209,nowMs:360209});
 assert.equal(saved.rescan.getAttemptStatus(saved.attemptId),'review');
 assert.equal(saved.rescan.listReviewNeeded().length,1);
 saved.rescan.endAttempt({attemptId:saved.attemptId,review:false,nowMs:420209});
 assert.equal(saved.rescan.listReviewNeeded().length,0);
 }finally{await saved.close();}
});

test('Shoko review lists only attempts with active claims and retains the historical journal', async () => {
  const saved = await fixture();
  const db = new DatabaseSync(saved.dbPath);
  try {
    const { rescan, attemptId, files } = saved;
    const item = { attemptId, fileName: files[0].name, fileId: 81 };
    rescan.observeFile({ ...item, nowMs: 300209 });
    rescan.recordObservation({ attemptId, state: 'unresolved',
      reason: 'shoko_unrecognized_file', nowMs: 300210 });
    rescan.endAttempt({ attemptId, review: true, nowMs: 300210 });
    assert.deepEqual(rescan.listReviewNeeded().map(row => row.attemptId), [attemptId]);
    const events = rescan.listEvents({ attemptId });
    assert.equal(events.length, 1);

    const setActive = db.prepare('UPDATE acquisition_target_claims SET active=? WHERE attempt_id=?');
    setActive.run(0, attemptId);
    assert.deepEqual(rescan.listReviewNeeded(), []);
    assert.equal(rescan.getAttemptStatus(attemptId), 'review');
    assert.equal(rescan.getObservation(attemptId).reason, 'shoko_unrecognized_file');
    assert.deepEqual(rescan.listEvents({ attemptId }), events);

    setActive.run(1, attemptId);
    assert.deepEqual(rescan.listReviewNeeded().map(row => row.attemptId), [attemptId]);
  } finally {
    db.close();
    await saved.close();
  }
});


test('urgent recovery can lead historical backfill while ordinary turns retain age ordering',async()=>{
 const saved=await fixture();let d;try{const requests=openRequestLedger(saved.dbPath);const urgent=requests.submit({requesterId:2,requestKey:'urgent',nowMs:400000000,intent:{state:'ready',anidbId:43,kind:'series',monitorFuture:false,episodeIds:saved.files.flatMap(f=>f.episodeIds)}});requests.close();d=new DatabaseSync(saved.dbPath);const id=Number(d.prepare(`INSERT INTO acquisition_attempts(request_id,anidb_id,indexer_id,candidate_digest,status,torrent_hash,created_ms,updated_ms) SELECT ?,anidb_id+1,indexer_id,?,status,torrent_hash,400000000,400000000 FROM acquisition_attempts WHERE id=?`).run(urgent.requestId,'b'.repeat(64),saved.attemptId).lastInsertRowid);
 d.prepare('INSERT INTO acquisition_target_claims(attempt_id,anidb_id,episode_id,active) SELECT ?,anidb_id+1,episode_id,active FROM acquisition_target_claims WHERE attempt_id=?').run(id,saved.attemptId);
 d.prepare('INSERT INTO pure_move_intents SELECT ?,torrent_hash,manifest_digest,manifest_json,status,400000000,400000000 FROM pure_move_intents WHERE attempt_id=?').run(id,saved.attemptId);
 d.prepare("INSERT INTO shoko_rescan_attempts VALUES(?,'review',400300000,400300000)").run(id);d.close();d=null;
 assert.equal(saved.rescan.listDue({nowMs:400600000,limit:1,preferUrgent:true})[0].attemptId,id);
 assert.equal(saved.rescan.listDue({nowMs:400600000,limit:1,preferUrgent:false})[0].attemptId,saved.attemptId);
 }finally{d?.close();await saved.close();}
});


test('dispatch evidence remains independent of the overwritten final row and survives restart',async()=>{const x=await fixture();let ledger=x.rescan;try{const input={attemptId:x.attemptId,fileName:x.files[0].name,fileId:81};ledger.observeFile({...input,nowMs:300209});ledger.beginDispatch({...input,nowMs:360209});ledger.recordDispatchResult({...input,result:'accepted',nowMs:360210});ledger.markLinked({...input,nowMs:360211});ledger.close();ledger=openShokoRescanLedger(x.dbPath);assert.equal(ledger.getFile(x.attemptId,input.fileName).status,'linked');assert.deepEqual(ledger.listEvents({attemptId:x.attemptId}).map(e=>[e.event,e.observedMs]),[['observed',300209],['dispatch',360209],['accepted',360210],['linked',360211]]);assert.equal(ledger.beginDispatch({...input,nowMs:360212}).state,'held');assert.equal(ledger.listEvents({attemptId:x.attemptId}).length,4);}finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true})}});


test('actual recovery worker retains one outbound receipt and later exact success after restart',async()=>{const x=await fixture();let ledger=x.rescan,linked=false,calls=0,clock=300209;try{const item=ledger.listDue({nowMs:clock})[0];const options={item,importRoot:path.join(x.root,'source','Negev'),shokoMount:{localRoot:x.root,appRoot:'/pure'},now:()=>clock,readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async({sourcePath})=>{const index=x.files.findIndex(f=>sourcePath.endsWith(f.name));const f=x.files[index];return[{ID:81+index,Size:f.size,Locations:[{AbsolutePath:sourcePath,IsAccessible:true}],SeriesIDs:index===0&&!linked?[]:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:f.episodeIds[0]}]}]}]},rescan:async({fileId})=>{assert.equal(fileId,81);assert.equal(ledger.listEvents({attemptId:x.attemptId}).filter(e=>e.event==='dispatch').length,1);calls++;clock+=5;return{state:'accepted'}},verifyPlex:async({episodeId})=>({state:'available',fileId:81+episodeId-1001})};
assert.equal((await processShokoRescan({...options,ledger,nowMs:clock})).state,'observed');clock=360209;assert.equal((await processShokoRescan({...options,ledger,nowMs:clock})).state,'rescan_requested');assert.equal(calls,1);ledger.close();ledger=openShokoRescanLedger(x.dbPath);linked=true;clock=420209;assert.equal((await processShokoRescan({...options,ledger,nowMs:clock})).state,'linked');assert.equal(calls,1);const events=ledger.listEvents({attemptId:x.attemptId}).filter(e=>e.fileName===x.files[0].name);assert.deepEqual(events.map(e=>e.event),['observed','dispatch','accepted','linked']);assert.equal(events[2].observedMs,360214);assert.equal(events[3].observedMs,420209);}finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true})}});

test('old linked schema gains the event table without fabricating a historical dispatch',async()=>{const x=await fixture();let ledger=x.rescan;try{const input={attemptId:x.attemptId,fileName:x.files[0].name,fileId:81};ledger.observeFile({...input,nowMs:300209});ledger.markLinked({...input,nowMs:300210});ledger.close();const old=new DatabaseSync(x.dbPath);old.exec('DROP TABLE shoko_rescan_events');old.close();ledger=openShokoRescanLedger(x.dbPath);assert.deepEqual(ledger.listEvents({attemptId:x.attemptId}),[]);assert.equal(ledger.getFile(x.attemptId,input.fileName).status,'linked');ledger.markLinked({...input,nowMs:300211});assert.deepEqual(ledger.listEvents({attemptId:x.attemptId}),[]);}finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true})}});

import { requestShokoFileRescan as sendRescan } from '../src/acquisition/request-shoko-file-rescan.mjs';
for(const status of [200,503])test('HTTP rescan '+status+' observes again without double send after restart',async()=>{const x=await fixture();let ledger=x.rescan,linked=false,calls=0,clock=300209;try{const item=ledger.listDue({nowMs:clock})[0];const options={item,importRoot:path.join(x.root,'source','Negev'),shokoMount:{localRoot:x.root,appRoot:'/pure'},now:()=>clock,readQueue:async()=>({state:'queue_idle_unverified'}),readFile:async({sourcePath})=>{const index=x.files.findIndex(f=>sourcePath.endsWith(f.name));const f=x.files[index];return[{ID:81+index,Size:f.size,Locations:[{AbsolutePath:sourcePath,IsAccessible:true}],SeriesIDs:index===0&&!linked?[]:[{SeriesID:{ID:4,AniDB:42},EpisodeIDs:[{AniDB:f.episodeIds[0]}]}]}]},rescan:async({fileId})=>{assert.equal(fileId,81);assert.equal(ledger.listEvents({attemptId:x.attemptId}).filter(e=>e.event==='dispatch').length,1);return sendRescan({baseUrl:'http://localhost',apiKey:'isolated',fileId,fetchImpl:async(url,options)=>{assert.equal(options.method,'POST');assert.equal(url.pathname,'/api/v3/File/81/Rescan');calls++;clock+=5;return new Response(null,{status})}})},verifyPlex:async({episodeId})=>({state:'available',fileId:81+episodeId-1001})};
assert.equal((await processShokoRescan({...options,ledger,nowMs:clock})).state,'observed');clock=360209;assert.equal((await processShokoRescan({...options,ledger,nowMs:clock})).state,status===200?'rescan_requested':'rescan_unconfirmed');assert.equal(calls,1);ledger.close();ledger=openShokoRescanLedger(x.dbPath);linked=true;clock=420209;assert.equal((await processShokoRescan({...options,ledger,nowMs:clock})).state,'linked');assert.equal(calls,1);const events=ledger.listEvents({attemptId:x.attemptId}).filter(e=>e.fileName===x.files[0].name);assert.deepEqual(events.map(e=>e.event),['observed','dispatch',status===200?'accepted':'unconfirmed','linked']);assert.equal(events[2].observedMs,360214);assert.equal(events[3].observedMs,420209);}finally{ledger.close();x.moves.close();x.acquisition.close();await rm(x.root,{recursive:true,force:true})}});
test('Admin hides a superseded recognition warning only while every original file has newer exact proof', async () => {
  const saved = await fixture();
  let reader;
  try {
    const { rescan, attemptId, files, dbPath } = saved;
    for (const [i,file] of files.entries()) {
      const item = { attemptId, fileName:file.name, fileId:81+i };
      rescan.observeFile({...item, nowMs:300209});
      rescan.beginDispatch({...item, nowMs:360210});
      assert.equal(rescan.markUnresolved({...item, nowMs:400210}).state,'unresolved');
    }
    rescan.recordObservation({attemptId,state:'unresolved',reason:'shoko_unrecognized_file',nowMs:400211});
    rescan.endAttempt({attemptId,review:true,nowMs:400211});
    const events=rescan.listEvents({attemptId});
    let last;
    reader=openShokoRescanLedger(dbPath, {currentProof:({fileId,anidbId,episodeId})=>{
      assert.equal(anidbId,42);
      assert.equal(fileId,episodeId-1001+81);
      return episodeId===1012 ? last : {state:'available',verifiedAtMs:410000};
    }});
    for (last of [undefined,{state:'unknown'},{state:'previously_available',verifiedAtMs:410000},
      {state:'available',verifiedAtMs:400211}]) assert.equal(reader.listReviewNeeded().length,1);
    last={state:'available',verifiedAtMs:410000};
    assert.deepEqual(reader.listReviewNeeded({limit:1}),[]);
    assert.equal(rescan.getAttemptStatus(attemptId),'review');
    assert.deepEqual(rescan.listEvents({attemptId}),events);
    last={state:'unknown'};
    assert.equal(reader.listReviewNeeded().length,1);
    assert.equal(rescan.listReviewNeeded().length,1);
  } finally { reader?.close(); await saved.close(); }
});

for (const reason of ['shoko_relocation_digest_mismatch', 'published_file_outside_tree',
  'shoko_source_outside_mount', 'shoko_identity_conflict', 'shoko_file_changed',
  'shoko_identity_ambiguous', 'shoko_link_lost']) {
  test(`Admin preserves ${reason} through routine recognition and newer exact availability`, async () => {
    const saved = await fixture();
    const { rescan, attemptId, files, dbPath } = saved;
    let reader;
    try {
      for (const [i, file] of files.entries()) {
        const item = { attemptId, fileName: file.name, fileId: 81 + i };
        rescan.observeFile({...item, nowMs: 300209});
        rescan.beginDispatch({...item, nowMs: 360210});
        rescan.markUnresolved({...item, nowMs: 400210});
      }
      rescan.recordObservation({attemptId, state: 'review', reason, nowMs: 401000});
      rescan.endAttempt({attemptId, review: true, nowMs: 401000});
      for (const [i, routine] of ['shoko_unrecognized_file', 'shoko_metadata_missing',
        'registration_unconfirmed'].entries()) {
        rescan.recordObservation({attemptId, state: 'review', reason: routine, nowMs: 401000 + i});
      }
      reader = openShokoRescanLedger(dbPath, {currentProof: () =>
        ({state: 'available', verifiedAtMs: 410000})});
      assert.equal(reader.listReviewNeeded()[0]?.reason, reason);
      assert.equal(reader.getObservation(attemptId).observedMs, 401000);
      // Neither an isolated observation nor an incomplete sweep resolves attribution.
      rescan.recordObservation({attemptId, state: 'linked', reason: 'playable', nowMs: 420000});
      assert.equal(reader.getObservation(attemptId).reason, reason);
      assert.equal(rescan.endAttempt({attemptId, review: false, nowMs: 420001}).state, 'held');
      assert.equal(reader.getAttemptStatus(attemptId), 'review');
      for (const [i, file] of files.entries()) {
        rescan.markLinked({attemptId, fileName: file.name, fileId: 81 + i, nowMs: 500000});
      }
      assert.equal(reader.listReviewNeeded()[0]?.reason, reason);
      rescan.endAttempt({attemptId, review: false, nowMs: 500001});
      assert.deepEqual(reader.listReviewNeeded(), []);
      assert.equal(reader.getObservation(attemptId).reason, 'playable');
    } finally { reader?.close(); await saved.close(); }
  });
}

test('a rejected publication manifest cannot inherit an older suppressible review reason', async () => {
  const saved = await fixture();
  const { rescan, attemptId, acquisition, dbPath } = saved;
  let pipeline;
  try {
    rescan.recordObservation({attemptId, state:'review', reason:'registration_unconfirmed', nowMs:400000});
    rescan.endAttempt({attemptId, review:true, nowMs:400000});
    pipeline = openAcquisitionPipeline({dbPath, acquisitions:acquisition, pureMode:true,
      qbBaseUrl:'http://qb', sessionGate:{get:assert.fail,invalidate:assert.fail},
      processRequest:assert.fail, processStart:assert.fail, processCompletion:assert.fail,
      processPublish:assert.fail, processRescan:assert.fail, now:() => 700000,
      shokoRescans:{...rescan, listDue:() => [{attemptId,manifest:null}]}});
    await pipeline.initialize();
    const result = await pipeline.tickRecovery();
    assert.equal(result.reason,'shoko_rescan_manifest_invalid');
    assert.equal(rescan.listReviewNeeded()[0]?.reason,result.reason);
  } finally { await pipeline?.close(); await saved.close(); }
});

test('fresh recovery leads historical reviews without starving oldest-first maintenance', async ()=>{
 const x=await fixture(),db=new DatabaseSync(x.dbPath);
 try {
  const nowMs=400600000;
  const sample=[];
  for(const n of [0,10,50,100,300]){
   const add=db.prepare(`INSERT INTO acquisition_attempts(request_id,anidb_id,indexer_id,candidate_digest,status,torrent_hash,created_ms,updated_ms)
    SELECT request_id,anidb_id+?,indexer_id,?,status,torrent_hash,200,200 FROM acquisition_attempts WHERE id=?`);
   for(let i=sample.at(-1)?.n??0;i<n;i++){
    const id=Number(add.run(i+1,(i+1).toString(16).padStart(64,'0'),x.attemptId).lastInsertRowid);
    db.prepare('INSERT INTO acquisition_target_claims VALUES(?,?,?,1)').run(id,43+i,5000+i);
    db.prepare("INSERT INTO pure_move_intents SELECT ?,torrent_hash,manifest_digest,manifest_json,status,200,200 FROM pure_move_intents WHERE attempt_id=?").run(id,x.attemptId);
    db.prepare("INSERT INTO shoko_rescan_attempts VALUES(?,'review',?,300)").run(id,300+i);
   }
   db.prepare("UPDATE pure_move_intents SET updated_ms=400000000 WHERE attempt_id=?").run(x.attemptId);
   const start=performance.now();
   const first=preferUrgent=>x.rescan.listDue({nowMs,limit:1,preferUrgent})[0].attemptId;
   const urgent=first(true),ordinary=first(false);
   let turns=0;
   db.exec('BEGIN');
   try{while(turns<=n){const id=first(turns%2===0);turns++;if(id===x.attemptId)break;
     db.prepare('UPDATE shoko_rescan_attempts SET next_due_ms=? WHERE attempt_id=?').run(nowMs+1,id);
   }}finally{db.exec('ROLLBACK');}
   sample.push({n,urgent,ordinary,turns,ms:Math.round(performance.now()-start)});
  }
  console.log('recovery service turns',JSON.stringify(sample));
  assert.ok(sample.every(s=>s.urgent===x.attemptId && s.turns===1));
  assert.ok(sample.slice(1).every(s=>s.ordinary!==x.attemptId));
 }finally{db.close();await x.close();}
});

test('covered recognition reviews yield without rewriting history, closing attribution or hiding integrity holds',async()=>{
 const x=await fixture(),d=new DatabaseSync(x.dbPath);
 let missing=0;
 const ledger=openShokoRescanLedger(x.dbPath,{currentProof:({fileId,episodeId})=>fileId===episodeId && fileId!==missing
   ?{state:'available',verifiedAtMs:500000}:{state:'unknown'}});
 try{
  const {attemptId}=x;
  for(const f of x.files)ledger.observeFile({attemptId,fileName:f.name,fileId:f.episodeIds[0],nowMs:300210});
  d.prepare("UPDATE shoko_rescan_files SET status='unresolved'").run();
  ledger.recordObservation({attemptId,state:'review',reason:'shoko_unrecognized_file',nowMs:300211});
  ledger.endAttempt({attemptId,review:true,nowMs:300211});
  const check=()=>{
    ledger.delayAttempt({attemptId,nowMs:700000,nextDueMs:760000});
    return Number(ledger.listDue({nowMs:760001}).length===0);
  };
  missing=1001;assert.equal(check(),0);missing=0;
  const prior=ledger.listEvents({attemptId});
  assert.equal(check(),1);
  assert.deepEqual(ledger.listDue({nowMs:700001}),[]);
  assert.equal(ledger.getAttemptStatus(attemptId),'review');
  assert.deepEqual(ledger.listEvents({attemptId}),prior);
  assert.equal(ledger.listDue({nowMs:90000000}).length,1);
  d.exec("UPDATE shoko_rescan_attempts SET next_due_ms=600000");
  const alter=(sql)=>{d.exec('BEGIN');d.exec(sql);d.exec('COMMIT');assert.equal(check(),0)};
  alter("UPDATE acquisition_target_claims SET active=0 WHERE episode_id=1001");
  alter("UPDATE acquisition_target_claims SET active=1;UPDATE pure_move_intents SET manifest_digest='bad'");
  ledger.recordObservation({attemptId,state:'review',reason:'shoko_identity_conflict',nowMs:700100});
  assert.equal(ledger.listReviewNeeded().length,1);
 }finally{ledger.close();d.close();await x.close();}
});

test('long-running pending imports back off only with complete, newer same-file proof', async () => {
  const x = await fixture(), d = new DatabaseSync(x.dbPath);
  const {attemptId} = x;
  let missing, verifiedAtMs = 500000;
  const ledger = openShokoRescanLedger(x.dbPath, {currentProof:({fileId,episodeId}) =>
    fileId === episodeId && fileId !== missing ? {state:'available',verifiedAtMs} : null});
  try {
    for (const f of x.files) ledger.observeFile({attemptId,fileName:f.name,fileId:f.episodeIds[0],nowMs:300210});
    d.exec("UPDATE shoko_rescan_files SET status=CASE WHEN file_id=1002 THEN 'dispatched' ELSE 'linked' END");
    ledger.recordObservation({attemptId,state:'awaiting_shoko',reason:'shoko_processing',nowMs:600000});
    const wait = (nowMs, pendingProcessing=true) => {
      ledger.delayAttempt({attemptId,nowMs,nextDueMs:nowMs+60000,pendingProcessing});
      return d.prepare('SELECT next_due_ms FROM shoko_rescan_attempts WHERE attempt_id=?').get(attemptId).next_due_ms-nowMs;
    };
    assert.equal(wait(700000),60000);
    const old = 90000000;
    assert.equal(wait(old,false),60000);
    missing=1002;assert.equal(wait(old),60000);
    missing=1003;assert.equal(wait(old),60000);
    missing=null;verifiedAtMs=300210;assert.equal(wait(old),60000);
    verifiedAtMs=500000;
    assert.equal(wait(old),3600000);
    assert.equal(wait(4*86400000),86400000);
    assert.equal(ledger.getAttemptStatus(attemptId),'pending');
    d.exec("UPDATE shoko_rescan_files SET status='observed' WHERE file_id=1002");
    assert.equal(wait(old),60000);
  } finally { ledger.close();d.close();await x.close(); }
});

// Exercise the installed queue, restart and bounded first/second-read path.
for(const mode of ['slow','linked','fail'])test('bounded recognition under sustained contention: '+mode, async()=>{
 const n=300;
 const x=await fixture(),db=new DatabaseSync(x.dbPath);
 let pipeline,ledger=x.rescan,now=400600000,old=0;
 const events=[];
 try{
 const add=db.prepare("INSERT INTO acquisition_attempts(request_id,anidb_id,indexer_id,candidate_digest,status,torrent_hash,created_ms,updated_ms) SELECT request_id,anidb_id+?,indexer_id,?,status,torrent_hash,200,200 FROM acquisition_attempts WHERE id=?");
 for(let i=0;i<n;i++){
 const id=Number(add.run(i+1,(i+1).toString(16).padStart(64,'0'),x.attemptId).lastInsertRowid);
 db.prepare("INSERT INTO acquisition_target_claims VALUES(?,?,?,1)").run(id,43+i,5000+i);
 db.prepare("INSERT INTO pure_move_intents SELECT ?,torrent_hash,manifest_digest,manifest_json,status,200,200 FROM pure_move_intents WHERE attempt_id=?").run(id,x.attemptId);
 db.prepare("INSERT INTO shoko_rescan_attempts VALUES(?,'review',?,300)").run(id,300+i);
 }
 db.prepare("UPDATE pure_move_intents SET updated_ms=400000000 WHERE attempt_id=?").run(x.attemptId);
 const arrivals=new Map([[x.attemptId,now]]);
 for(let i=1;i<34;i++){
 const id=Number(add.run(400+i,(400+i).toString(16).padStart(64,'0'),x.attemptId).lastInsertRowid);
 db.prepare("INSERT INTO acquisition_target_claims VALUES(?,?,?,1)").run(id,442+i,7000+i);
 const due=now+i*80000;
 db.prepare("INSERT INTO pure_move_intents SELECT ?,torrent_hash,manifest_digest,manifest_json,status,200,? FROM pure_move_intents WHERE attempt_id=?").run(id,due-300000,x.attemptId);
 arrivals.set(id,due);
 }
 const open=async()=>{
 pipeline=openAcquisitionPipeline({dbPath:x.dbPath,acquisitions:x.acquisition,pureMode:true,qbBaseUrl:'http://qb:8080/',sessionGate:{get:async()=>({state:'authenticated',sessionId:'fixture'}),invalidate:()=>{}},
 shokoRescans:ledger,now:()=>now,processRequest:async()=>{},processStart:async()=>{},processCompletion:async()=>{},processPublish:async()=>{},processRescan:async({item})=>{
 if(arrivals.has(item.attemptId)){
 events.push((now-arrivals.get(item.attemptId))/1000);
 ledger.delayAttempt({attemptId:item.attemptId,nextDueMs:now+7200000,nowMs:now});
 if(mode==='slow')now+=6000;
 return {state:mode==='fail'?'awaiting_shoko':'linked',requestId:1};
 }
 else old++;
 ledger.delayAttempt({attemptId:item.attemptId,nextDueMs:now+60000,nowMs:now});
 return {state:'awaiting_shoko'};
 }});await pipeline.initialize()};
 await open();

 for(let k=0;k<48;k++){
 if(k===17){await pipeline.close();ledger=openShokoRescanLedger(x.dbPath);await open();}
 const before=now;await pipeline.tickRecovery();now=before+75000;
 }
 assert.equal(events.length,34);
 assert.ok(Math.max(...events)<=(mode==='linked'?75:750));
 assert.ok(old>=12 && old+events.length<= (mode==='linked'?96:48));
 }finally{await pipeline?.close();if(ledger!==x.rescan)ledger.close();db.close();await x.close().catch(e=>{if(e.code!=='ERR_INVALID_STATE')throw e})}
});

import { createFileProofInvalidator } from '../src/availability/file-proof-invalidator.mjs';

for (const review of [false, true]) test('withdrawal wakes only the exact deferred recognition after reopen, review='+review,async()=>{
  const x=await fixture(), d=new DatabaseSync(x.dbPath);
  const {attemptId}=x, now=4*86400000;
  const open=()=>openShokoRescanLedger(x.dbPath,{currentProof:({fileId,episodeId})=>
    d.prepare('SELECT verified_ms verifiedAtMs,\'available\' state FROM file_availability_proofs WHERE file_id=? AND episode_id=?').get(fileId,episodeId)});
  let ledger=open();
  try {
    d.exec('CREATE TABLE file_availability_proofs(anidb_id,episode_id,file_id,library_id,rating_key,verified_ms)');
    for(const f of x.files){
      const id=f.episodeIds[0];
      ledger.observeFile({attemptId,fileName:f.name,fileId:id,nowMs:300210});
      d.prepare('INSERT INTO file_availability_proofs VALUES(42,?,?,1,?,500000)').run(id,id,id);
    }
    d.exec("UPDATE shoko_rescan_files SET status='"+(review?'unresolved':'dispatched')+"'");
    ledger.recordObservation({attemptId,state:review?'review':'awaiting_shoko',
      reason:review?'shoko_unrecognized_file':'shoko_processing',nowMs:300211});
    if(review)ledger.endAttempt({attemptId,review:true,nowMs:300211});
    ledger.delayAttempt({attemptId,nowMs:now,nextDueMs:now+60000,pendingProcessing:!review});
    ledger.close(); ledger=open();
    const invalidator=createFileProofInvalidator(d);
    d.exec('INSERT INTO file_availability_proofs VALUES(42,1002,999,1,999,500000)');
    invalidator.invalidateFile(999);
    assert.equal(ledger.listDue({nowMs:now+61000}).length,0);
    d.exec('BEGIN');
    invalidator.invalidateFile(1002);
    d.exec('ROLLBACK');
    assert.equal(ledger.listDue({nowMs:now+61000}).length,0);
    assert.equal(invalidator.invalidateFile(1002),1);
    assert.deepEqual(ledger.listDue({nowMs:now+61000}).map(x=>x.attemptId),[attemptId]);
    assert.equal(ledger.getAttemptStatus(attemptId),review?'review':'pending');
  } finally {ledger.close();d.close();await x.close();}
});

test('season retrieval evidence reads only current linked files of the exact title',async()=>{
  const x=await fixture();
  try {
    const input={attemptId:x.attemptId,fileName:x.files[0].name,fileId:81};
    x.rescan.observeFile({...input,nowMs:300209});
    assert.deepEqual(x.acquisition.linkedNames(42),[]);
    x.rescan.markLinked({...input,nowMs:300210});
    assert.deepEqual(x.acquisition.linkedNames(42),[input.fileName]);
    assert.deepEqual(x.acquisition.linkedNames(43),[]);
  } finally { await x.close(); }
});
