import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { materializeHistoricalCode } from '../tools/historical-code.mjs';
import { stoppedPack } from './helpers/stopped-pack.mjs';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { processRecordedStart } from '../src/acquisition/process-recorded-start.mjs';
import { openPureMoveLedger } from '../src/acquisition/pure-move-ledger.mjs';
import { processPureCompletedAttempt } from '../src/acquisition/process-pure-completed-attempt.mjs';
import { publishPureMove } from '../src/acquisition/publish-pure-move.mjs';
import { evaluateCompletion } from '../src/acquisition/evaluate-completion.mjs';

for (const [version,failure] of [['336','files'],['338','files'],['current','files'],['336','export']]) {
  test(`durably skipped bonus sidecar is not published after ${version} upgrade (${failure} failure)`, async t => {
    const codeRoot = await mkdtemp(path.join(tmpdir(), 'negev-sidecar-history-'));
    t.after(() => rm(codeRoot, { recursive: true, force: true }));
    let pack = stoppedPack;
    if (version !== 'current') {
      await materializeHistoricalCode({ repo: process.cwd(), output: path.join(codeRoot, 'old'),
        tag: `v0.0.${version}`, roots: ['src/requests/request-ledger.mjs',
          'src/acquisition/acquisition-ledger.mjs', 'src/acquisition/qbittorrent-add-form.mjs',
          'src/acquisition/submit-stopped-candidate.mjs', 'src/acquisition/process-recorded-start.mjs'] });
      const helper = (await readFile('test/helpers/stopped-pack.mjs', 'utf8')).replaceAll('../../src/', './old/src/');
      const helperPath = path.join(codeRoot, 'stopped-old.mjs');
      await writeFile(helperPath, helper);
      pack = (await import(pathToFileURL(helperPath))).stoppedPack;
    }
    const bonus = { name: 'Extras/Example OVA 1.mkv', size: 50, anidbId: 43,
      episodeIds: [2001], kind: 'ova', evidence: 'shoko_filename_prediction' };
    const exclusive = { name: 'Extras/Example OVA 1.en.ass', size: 10 };
    const retained = { name: 'Example - 01.en.ass', size: 10 };
    let cleanup;
    const x = await pack({ after: fn => { cleanup = fn; } }, { count: 1, selected: [1],
      priorityFailure: 'none', bonusFiles: [bonus], additionalFiles: [exclusive, retained] });
    let requests, acquisitions, moves;
    try {
      assert.equal((await x.submit()).state, 'stopped_observed');
      let failures=0;
      const interrupted = await x.start({ readBonusOwnership: async () => ({ state: 'owned' }),
        fetchImpl: (url, options) => new URL(url).pathname.endsWith('/files')&&++failures===1
          ? new Response(null, { status: 503 }) : x.fetchImpl(url, options) });
      assert.equal(failures,1,'the historical worker reached and failed the intended provider operation');
      assert.equal(interrupted.state, 'held');
      assert.equal(x.ledger.getBonusPlan(x.attemptId).length, 0, 'skip persisted before provider outage');
      x.ledger.close(); x.requests.close();
      requests = openRequestLedger(x.dbPath); acquisitions = openAcquisitionLedger(x.dbPath);
      x.state.clock += 1000;
      const startInput = { attemptId: x.attemptId, requests, acquisitions,
        stagingHostPath: '/staging', qbitStagingRoot: x.saveRoot,
        qbittorrent: { baseUrl: 'http://fixture/', sessionId: 'synthetic' },
        verifyStagingRoot: x.verifyStagingRoot, fetchImpl: x.fetchImpl, authorizeRequest: x.authorizeRequest,
        readEvidence: async ({ episodeIds }) => ({ anidbId: 42, episodeIds, observedAtMs: x.state.clock,
          shoko: { state: 'ok', complete: true, files: [] },
          plex: { state: 'ok', complete: true, sourceVerified: true, libraryIds: [102], parts: [] },
          importFence: { state: 'settled', anidbId: 42, episodeIds,
            beforeObservedAtMs: x.state.clock, afterObservedAtMs: x.state.clock } }),
        publicLibraryIds: [102], now: () => x.state.clock };
      if(failure==='export'){
        assert.ok(!acquisitions.getTorrentSelection(x.attemptId),'real v336 attempt lacks the later descriptor journal');
        let exportFailures=0;
        const interruptedRecovery=await processRecordedStart({...startInput,fetchImpl:(url,options)=>new URL(url).pathname.endsWith('/export')&&++exportFailures===1?new Response(null,{status:503}):x.fetchImpl(url,options)});
        assert.equal(exportFailures,1,'upgrade recovery actually reaches the first export');
        assert.equal(interruptedRecovery.state,'held');assert.equal(interruptedRecovery.reason,'provider_unavailable');
        assert.equal(x.state.starts,0,'a failed descriptor export cannot start the torrent');
        assert.equal(acquisitions.getBonusPlan(x.attemptId).length,0,'durable exclusion survives failed recovery');
        requests.close();acquisitions.close();requests=openRequestLedger(x.dbPath);acquisitions=openAcquisitionLedger(x.dbPath);startInput.requests=requests;startInput.acquisitions=acquisitions;x.state.clock+=1000;
      }
      const start=await processRecordedStart(startInput);
      assert.equal(start.state, 'start_unknown', JSON.stringify(start));
      assert.equal(x.state.adds,1);assert.equal(x.state.starts,1,'recovery starts exactly once');
      assert.equal(x.files.find(file => file.name === exclusive.name).priority, 0);
      assert.equal(x.files.find(file => file.name === retained.name).priority, 1);
      const stagingHostPath = path.join(x.root, 'staging');
      const stagingRoot = path.join(stagingHostPath, x.hash);
      const holdingRoot = path.join(x.root, 'holding'), importRoot = path.join(x.root, 'import');
      for (const dir of [stagingRoot, holdingRoot, importRoot]) await mkdir(dir, { recursive: true });
      for (const file of x.files.filter(file => file.priority > 0)) {
        const dest = path.join(stagingRoot, file.name);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, Buffer.alloc(file.size, 42));
      }
      const complete = evaluateCompletion({ torrent: { ...x.torrent, state: 'stoppedUP', progress: 1, amount_left: 0 },
        files: x.files.map(file => ({ ...file, progress: file.priority > 0 ? 1 : 0,
          ...(file.index === 0 ? { is_seed: true } : {}) })), expected: x.prepared.expected });
      assert.equal(complete.state, 'complete', JSON.stringify(complete));
      moves = openPureMoveLedger(x.dbPath);
      const prepared = await processPureCompletedAttempt({ requests, acquisitions, pureMoves: moves,
        attemptId: x.attemptId, nowMs: x.state.clock+1000, stagingHostPath, qbitStagingRoot: x.saveRoot, holdingRoot, importRoot,
        qbittorrent: { baseUrl: 'http://fixture/', sessionId: 'synthetic' },
        verifyStagingRoot: x.verifyStagingRoot, verifyHandoffMounts: async () => ({ state: 'mounted_handoff_roots' }),
        stop: async () => complete });
      assert.equal(prepared.state, 'handoff_prepared', JSON.stringify(prepared));
      assert.equal((await publishPureMove({ attemptId: x.attemptId, ledger: moves,
        holdingRoot, importRoot, nowMs: x.state.clock+1001 })).state, 'published_observed');
      const destination = path.join(importRoot, path.basename(moves.getIntent(x.attemptId).manifest.holdingPath));
      const published = (await readdir(destination, { recursive: true })).map(name => name.replaceAll(path.sep, '/'));
      assert.equal(published.includes(exclusive.name), false);
      assert.equal(published.includes(bonus.name), false);
      assert.equal(published.includes(retained.name), true);
    } finally {
      moves?.close(); acquisitions?.close(); requests?.close();
      // The fixture's old handles have already been closed for the upgrade.
      try { await cleanup(); } catch (error) { if (!/not open/i.test(error.message)) throw error; }
    }
  });
}
