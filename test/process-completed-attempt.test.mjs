import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionPipeline } from '../src/acquisition/acquisition-pipeline.mjs';
import { openAcquisitionLedger } from '../src/acquisition/acquisition-ledger.mjs';
import { openHandoffLedger } from '../src/acquisition/handoff-ledger.mjs';
import { ED2K_CHUNK_SIZE, ed2kFile } from '../src/identity/ed2k.mjs';
import { processCompletedAttempt } from '../src/acquisition/process-completed-attempt.mjs';
import { processRecordedHandoff } from '../src/acquisition/process-recorded-handoff.mjs';
import { observeHandoffPlacement } from '../src/acquisition/observe-handoff-import.mjs';
import { previewAniDbRelease } from '../src/identity/shoko-preview.mjs';
import { openHandoffPublishQueue, createHandoffPublishWorker } from
  '../src/acquisition/handoff-publish-queue.mjs';
import { createCompletionWorker, openCompletionQueue } from '../src/acquisition/completion-queue.mjs';

const torrentHash = 'a'.repeat(40);
const providerId = '11111111-2222-4333-8444-555555555555';

async function fixture(run, { videoBytes = Buffer.from('registered exact file'),
  ed2kMode } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-completed-'));
  const dbPath = path.join(root, 'state.sqlite');
  const stagingHostPath = path.join(root, 'staging');
  const holdingRoot = path.join(root, 'holding');
  const importRoot = path.join(root, 'import');
  await Promise.all([path.join(stagingHostPath, torrentHash), holdingRoot, importRoot]
    .map((dir) => mkdir(dir, { recursive: true })));
  const filePath = path.join(stagingHostPath, torrentHash, '01.mkv');
  await writeFile(filePath, videoBytes);
  const identity = await ed2kFile(filePath, { mode: ed2kMode ?? 'edonkey' });
  const requests = openRequestLedger(dbPath);
  const saved = requests.submit({ requesterId: 1, requestKey: 'completed', nowMs: 100,
    intent: { state: 'ready', anidbId: 42, kind: 'series', monitorFuture: false,
      episodeIds: [1001] } });
  const acquisitions = openAcquisitionLedger(dbPath);
  const candidate = { indexerId: 7, guid: 'exact-candidate' };
  const claimed = acquisitions.reserve({ requestId: saved.requestId, candidate,
    episodeIds: [1001], nowMs: 200 });
  acquisitions.bindPreparedTorrent({ attemptId: claimed.attemptId, candidate,
    hash: torrentHash, nowMs: 201 });
  acquisitions.recordFilePlan({ attemptId: claimed.attemptId, hash: torrentHash,
    plannedFiles: [{ name: '01.mkv', size: identity.size, episodeIds: [1001] }], nowMs: 202 });
  acquisitions.beginDispatch({ attemptId: claimed.attemptId, nowMs: 203 });
  acquisitions.recordTorrent({ attemptId: claimed.attemptId, hash: torrentHash, nowMs: 204 });
  acquisitions.beginStart({ attemptId: claimed.attemptId, hash: torrentHash,
    manifestDigest: 'b'.repeat(64), nowMs: 205 });
  const handoffs = openHandoffLedger(dbPath);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: init.method });
    if (u.pathname.startsWith('/api/v2/torrents/')) {
      const body = u.pathname.endsWith('/info') ? [{ hash: torrentHash,
        category: 'negev', save_path: `/Downloads/negev/${torrentHash}`,
        auto_tmm: false, force_start: false, state: 'uploading', progress: 1,
        amount_left: 0 }] : u.pathname.endsWith('/properties')
        ? { save_path: `/Downloads/negev/${torrentHash}`, download_path: '' }
        : [{ index: 0, name: '01.mkv', size: identity.size,
          priority: 1, progress: 1, is_seed: true }];
      return { status: 200, text: async () => JSON.stringify(body) };
    }
    if (u.pathname.endsWith('/Preview/By-Release')) {
      const body = { ProviderName: 'AniDB', ID: `anidb://${identity.ed2k}+${identity.size}`,
        ReleaseURI: 'https://anidb.net/file/51', FileSize: identity.size,
        IsCorrupted: false, Hashes: [{ Type: 'ED2K', Value: identity.ed2k }],
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 1001,
          PercentageStart: 0, PercentageEnd: 100 }] };
      return { status: 200, text: async () => JSON.stringify(body) };
    }
    throw Error('unexpected request');
  };
  try {
    await run({ dbPath, requests, acquisitions, handoffs, attemptId: claimed.attemptId,
      stagingHostPath, holdingRoot, importRoot, identity, calls,
      config: { qbittorrent: { baseUrl: 'http://qbit.internal:8080/', sessionId: 'session' },
        shoko: { baseUrl: 'http://shoko.internal:8111/', providerId, apiKey: 'test-key' },
        fetchImpl, nowMs: 206, readPacer: { afterBytes: async () => {} } } });
  } finally {
    handoffs.close(); acquisitions.close(); requests.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('one explicit completed-attempt tick verifies AniDB bytes and journals private holding', async () => {
  await fixture(async (context) => {
    const { calls, handoffs, importRoot, attemptId, config, ...stores } = context;
    const first = await processCompletedAttempt({ ...stores, handoffs, attemptId, importRoot, ...config });
    assert.equal(first.state, 'handoff_prepared', JSON.stringify(first));
    assert.equal(handoffs.getHandoff(attemptId).status, 'prepared');
    assert.deepEqual(await readdir(importRoot), []);
    assert.equal(calls.filter((call) => call.path.endsWith('/Preview/By-Release')).length, 1);
    const again = await processCompletedAttempt({ ...stores, handoffs, attemptId, importRoot, ...config });
    assert.deepEqual(again, { state: 'held', reason: 'handoff_already_recorded' });
    assert.equal(calls.filter((call) => call.path.endsWith('/Preview/By-Release')).length, 1);
  });
});

test('completion consults exact Shoko import before allocating holding space', async () => {
  await fixture(async (context) => {
    const { handoffs, holdingRoot, attemptId, config, ...stores } = context;
    let checked = false;
    const result = await processCompletedAttempt({ ...stores, handoffs,
      holdingRoot, attemptId, ...config,
      checkExisting: async (verified) => {
        checked = true;
        assert.equal(verified.anidbId, 42);
        assert.deepEqual(verified.files[0].episodeIds, [1001]);
        return { state: 'held', reason: 'already_imported' };
      } });
    assert.equal(checked, true);
    assert.deepEqual(result, { state: 'held', reason: 'already_imported' });
    assert.deepEqual(await readdir(holdingRoot), []);
    assert.equal(handoffs.getHandoff(attemptId), null);
  });
});

test('AniDB 204 with exact installed Offline Importer preview journals only private holding', async () => {
  await fixture(async (context) => {
    const { handoffs, importRoot, attemptId, config, identity, ...stores } = context;
    const result = await processCompletedAttempt({ ...stores, handoffs,
      attemptId, importRoot, ...config,
      shokoFetchImpl: async (url, init) => {
        const endpoint = new URL(url);
        assert.equal(init.headers.Authorization, 'Bearer test-key');
        if (endpoint.pathname === '/api/v3/ReleaseInfo/Provider') {
          return Response.json([{ Name: 'Offline Importer', IsEnabled: true,
            ID: 'cd1a838e-1b48-5b7d-beb4-c52187fe4acf' }]);
        }
        const id = endpoint.searchParams.get('id');
        if (id === `anidb://${identity.ed2k}+${identity.size}`) {
          return new Response(null, { status: 204 });
        }
        if (id === 'search://01.mkv') {
          return Response.json({ ProviderName: 'Offline Importer',
            ID: 'offline://42-1001', OriginalFilename: '01.mkv',
            IsCorrupted: false, CrossReferences: [{ AnidbAnimeID: 42,
              AnidbEpisodeID: 1001, PercentageStart: 0,
              PercentageEnd: 100 }] });
        }
        throw Error('unexpected Shoko lookup');
      },
    });
    assert.equal(result.state, 'handoff_prepared', JSON.stringify(result));
    const saved = handoffs.getHandoff(attemptId);
    assert.equal(saved.manifest.version, 2);
    assert.equal(saved.manifest.videos[0].releaseId, 'offline://42-1001');
    assert.equal(saved.manifest.videos[0].anidbFileId, undefined);
    assert.deepEqual(await readFile(path.join(saved.holdingPath, '01.mkv')),
      await readFile(path.join(context.stagingHostPath, torrentHash, '01.mkv')));
    assert.deepEqual(await readdir(importRoot), []);
  });
});

test('one offline attempt survives private preparation, publish and Shoko placement proof', async () => {
  await fixture(async (context) => {
    const { handoffs, importRoot, holdingRoot, attemptId,
      config, identity, ...stores } = context;
    const offlineRelease = { ProviderName: 'Offline Importer',
      ID: 'offline://42-1001', OriginalFilename: '01.mkv',
      IsCorrupted: false, CrossReferences: [{ AnidbAnimeID: 42,
        AnidbEpisodeID: 1001, PercentageStart: 0,
        PercentageEnd: 100 }] };
    const shokoFetchImpl = async (url) => {
      const endpoint = new URL(url);
      if (endpoint.pathname === '/api/v3/ReleaseInfo/Provider') {
        return Response.json([{ Name: 'Offline Importer', IsEnabled: true,
          ID: 'cd1a838e-1b48-5b7d-beb4-c52187fe4acf' }]);
      }
      if (endpoint.searchParams.get('id') ===
          `anidb://${identity.ed2k}+${identity.size}`) {
        return new Response(null, { status: 204 });
      }
      if (endpoint.searchParams.get('id') === 'search://01.mkv') {
        return Response.json(offlineRelease);
      }
      throw Error('unexpected Shoko lookup');
    };
    const prepared = await processCompletedAttempt({ ...stores, handoffs,
      attemptId, holdingRoot, importRoot, ...config, shokoFetchImpl });
    assert.equal(prepared.state, 'handoff_prepared', JSON.stringify(prepared));
    const published = await processRecordedHandoff({ attemptId,
      ledger: handoffs, holdingRoot, importRoot, nowMs: 207,
      lookup: async () => ({ status: 204 }),
      offlineLookup: async ({ filename }) => ({ status: 200,
        release: { ...offlineRelease, OriginalFilename: filename } }),
      readPacer: { afterBytes: async () => {} },
      renamePrepared: async (source, destination) => {
        await cp(source, destination, { recursive: true });
        await rm(source, { recursive: true });
      } });
    assert.equal(published.state, 'published_observed', JSON.stringify(published));
    const row = handoffs.getHandoff(attemptId);
    const placed = await observeHandoffPlacement({ handoff: row,
      libraryRoot: '/pure/Anime', readEpisode: async () => ({
        state: 'ok', complete: true, files: [{ fileId: 1800,
          anidbFileId: null, releaseEvidence: 'shoko_offline_link',
          releaseId: 'offline://42-1001', ed2k: identity.ed2k,
          size: identity.size, anidbId: 42, episodeIds: [1001],
          coverage: [{ episodeId: 1001, start: 0, end: 100 }],
          sourcePaths: ['/pure/Anime/Example/01.mkv'] }] }) });
    assert.deepEqual(placed, { state: 'shoko_library_location_reported',
      fileIds: [1800] });
    assert.deepEqual(await readdir(holdingRoot), []);
  });
});

test('native boundary mode survives completion through verified private copy', async () => {
  await fixture(async (context) => {
    const { handoffs, importRoot, attemptId, config, ...stores } = context;
    const result = await processCompletedAttempt({ ...stores, handoffs, attemptId,
      importRoot, ...config, ed2kMode: 'emule' });
    assert.equal(result.state, 'handoff_prepared', JSON.stringify(result));
    assert.equal(result.files[0].ed2k,
      'FC21D9AF828F92A8DF64BEAC3357425D');
    assert.deepEqual(await readdir(importRoot), []);
  }, { videoBytes: Buffer.alloc(ED2K_CHUNK_SIZE), ed2kMode: 'emule' });
});

test('completion keeps qBittorrent and Shoko reads on their supplied transports', async () => {
  await fixture(async (context) => {
    const { handoffs, attemptId, config, ...stores } = context;
    let qbitReads = 0;
    let shokoReads = 0;
    const result = await processCompletedAttempt({ ...stores, handoffs,
      attemptId, ...config,
      fetchImpl: (url, init) => {
        assert.equal(new URL(url).origin, 'http://qbit.internal:8080');
        qbitReads++;
        return config.fetchImpl(url, init);
      },
      shokoFetchImpl: (url, init) => {
        assert.equal(new URL(url).origin, 'http://shoko.internal:8111');
        shokoReads++;
        return config.fetchImpl(url, init);
      },
    });
    assert.equal(result.state, 'handoff_prepared', JSON.stringify(result));
    assert.ok(qbitReads > 0);
    assert.equal(shokoReads, 1);
  });
});

test('completion renews qBittorrent only after exact file hashing', async () => {
  await fixture(async (context) => {
    const { handoffs, attemptId, config, ...stores } = context;
    let previewed = false;
    let renewals = 0;
    const result = await processCompletedAttempt({ ...stores, handoffs,
      attemptId, ...config,
      shokoFetchImpl: async (url, init) => {
        previewed = true;
        return config.fetchImpl(url, init);
      },
      renewQbittorrent: async (oldSessionId) => {
        assert.equal(previewed, true);
        assert.equal(oldSessionId, 'session');
        renewals++;
        return { state: 'authenticated', sessionId: 'session_fresh',
          fetchImpl: async (url, init) => {
            assert.equal(init.headers.Cookie, 'SID=session_fresh');
            return config.fetchImpl(url, init);
          } };
      },
    });
    assert.equal(result.state, 'handoff_prepared', JSON.stringify(result));
    assert.equal(renewals, 1);
  });
});

test('incomplete torrent holds before reading staged bytes or Shoko', async () => {
  await fixture(async (context) => {
    const { calls, handoffs, attemptId, config, ...stores } = context;
    const result = await processCompletedAttempt({ ...stores, handoffs, attemptId,
      ...config, fetchImpl: async (url, init) => {
        const response = await config.fetchImpl(url, init);
        if (new URL(url).pathname.endsWith('/info')) {
          const body = JSON.parse(await response.text());
          body[0].progress = 0.5;
          body[0].state = 'downloading';
          body[0].amount_left = 5;
          body[0].eta = 120;
          body[0].dlspeed = 512;
          return { status: 200, text: async () => JSON.stringify(body) };
        }
        return response;
      } });
    assert.deepEqual(result, { state: 'held', reason: 'incomplete',
      transfer: { progressBasisPoints: 5000, etaSeconds: 120,
        speedBytesPerSecond: 512, transferState: 'active' } });
    assert.equal(calls.some((call) => call.path.endsWith('/Preview/By-Release')), false);
    assert.equal(handoffs.getHandoff(attemptId), null);
  });
});

test('AniDB 204 with unavailable offline provider stays retryable and a wrong-show match is terminally held', async () => {
  for (const outcome of ['unavailable', 'wrong_show']) {
    await fixture(async (context) => {
      const { handoffs, acquisitions, attemptId, config, ...stores } = context;
      const result = await processCompletedAttempt({ ...stores, handoffs, acquisitions,
        attemptId, ...config, fetchImpl: async (url, init) => {
          const response = await config.fetchImpl(url, init);
          if (!new URL(url).pathname.endsWith('/Preview/By-Release')) return response;
          if (outcome === 'unavailable') return { status: 204 };
          const body = JSON.parse(await response.text());
          body.CrossReferences[0].AnidbAnimeID = 99;
          return { status: 200, text: async () => JSON.stringify(body) };
        } });
      assert.deepEqual(result, outcome === 'unavailable'
        ? { state: 'held', reason: 'file_provider_unavailable' }
        : { state: 'rejected_held', reason: 'file_wrong_identity' });
      assert.equal(acquisitions.getAttempt(attemptId).status,
        outcome === 'unavailable' ? 'torrent_observed' : 'rejected_held');
      assert.equal(handoffs.getHandoff(attemptId), null);
    });
  }
});

test('a registered but corrupt AniDB release never consumes private holding space', async () => {
  await fixture(async (context) => {
    const { handoffs, attemptId, config, holdingRoot, ...stores } = context;
    const result = await processCompletedAttempt({ ...stores, handoffs, attemptId,
      holdingRoot, ...config, fetchImpl: async (url, init) => {
        const response = await config.fetchImpl(url, init);
        if (!new URL(url).pathname.endsWith('/Preview/By-Release')) return response;
        const body = JSON.parse(await response.text());
        body.IsCorrupted = true;
        return { status: 200, text: async () => JSON.stringify(body) };
      } });
    assert.deepEqual(result, { state: 'held', reason: 'file_corrupt_release' });
    assert.deepEqual(await readdir(holdingRoot), []);
    assert.equal(handoffs.getHandoff(attemptId), null);
  });
});

test('one durable completion tick reaches a verified private handoff', async () => {
  await fixture(async (context) => {
    const { dbPath, handoffs, attemptId, config, ...stores } = context;
    const queue = openCompletionQueue(dbPath);
    try {
      const worker = createCompletionWorker({ queue, now: () => 206,
        processAttempt: ({ attemptId: claimedId }) => processCompletedAttempt({
          ...stores, handoffs, attemptId: claimedId, ...config,
        }) });
      assert.deepEqual(await worker.runOnce(), { state: 'processed',
        attemptId, result: { state: 'handoff_prepared' } });
      assert.equal(queue.getResult(attemptId).state, 'handoff_prepared');
      assert.equal(handoffs.getHandoff(attemptId).status, 'prepared');
      assert.deepEqual(await readdir(stores.importRoot), []);
      assert.deepEqual(await worker.runOnce(), { state: 'pass_complete', pass: 1 });
    } finally { queue.close(); }
  });
});

test('a reopened handoff journal can publish once and observe the exact destination',
  { skip: process.platform === 'win32' ? 'Windows sandbox denies directory rename' : false },
  async () => fixture(async (context) => {
    const { dbPath, attemptId, config, holdingRoot, importRoot } = context;
    const prepared = await processCompletedAttempt({ ...context, ...config });
    assert.equal(prepared.state, 'handoff_prepared');
    const reopened = openHandoffLedger(dbPath);
    const queue = openHandoffPublishQueue(dbPath);
    const lookup = ({ ed2k, size }) => previewAniDbRelease({
      baseUrl: config.shoko.baseUrl, providerId: config.shoko.providerId,
      apiKey: config.shoko.apiKey, ed2k, size, fetchImpl: config.fetchImpl });
    try {
      let nowMs = 207;
      const worker = createHandoffPublishWorker({ queue, now: () => nowMs,
        processAttempt: ({ attemptId: selected }) => processRecordedHandoff({
          attemptId: selected, ledger: reopened, holdingRoot, importRoot,
          lookup, nowMs, readPacer: config.readPacer }) });
      assert.deepEqual(await worker.runOnce(), { state: 'processed', attemptId,
        result: { state: 'published_observed' } });
      nowMs = 60_208;
      assert.deepEqual(await worker.runOnce(), { state: 'idle' });
      assert.deepEqual(await readdir(importRoot),
        [reopened.getHandoff(attemptId).publishName]);
    } finally { queue.close(); reopened.close(); }
  }));

for (const [phase, blockAfter] of [['hash', 1], ['private copy', 2]]) {
  test(`shutdown safely interrupts a real legacy ${phase}, and a fresh run verifies and publishes`, { timeout: 10_000 }, async () => {
    await fixture(async context => {
      const { dbPath, requests, acquisitions, handoffs, config, attemptId, holdingRoot, importRoot } = context;
      const replacement = requests.submit({ requesterId: 2, requestKey: 'unrelated', nowMs: 206,
        intent: { state: 'ready', anidbId: 42, kind: 'series', episodeIds: [1002], monitorFuture: false } });
      const descriptor = { indexerId: 7, guid: 'unrelated-candidate' };
      const other = acquisitions.reserve({ requestId: replacement.requestId, candidate: descriptor,
        episodeIds: [1002], nowMs: 207 });
      const otherHash = 'e'.repeat(40);
      acquisitions.bindPreparedTorrent({ attemptId: other.attemptId, candidate: descriptor, hash: otherHash, nowMs: 208 });
      acquisitions.recordFilePlan({ attemptId: other.attemptId, hash: otherHash,
        plannedFiles: [{ name: '02.mkv', size: 1000, episodeIds: [1002] }], nowMs: 209 });
      acquisitions.beginDispatch({ attemptId: other.attemptId, nowMs: 210 });
      acquisitions.recordTorrent({ attemptId: other.attemptId, hash: otherHash, nowMs: 211 });
      let reads = 0, clock = 212, block;
      const blocked = new Promise(resolve => { block = resolve; });
      const started = [];
      const startPipeline = readPacer => openAcquisitionPipeline({
        dbPath, acquisitions, qbBaseUrl: config.qbittorrent.baseUrl, now: () => clock,
        sessionGate: { get: async () => ({ state: 'authenticated', sessionId: 'session' }), invalidate() {} },
        fetchImpl: config.fetchImpl,
        processRequest: async () => ({ state: 'held', reason: 'awaiting_transfer' }),
        processStart: async ({ attemptId }) => {
          started.push(attemptId);
          return { state: 'held', reason: 'availability_unverified' };
        },
        processCompletion: async input => processCompletedAttempt({
          ...context, ...config, ...input, nowMs: clock, readPacer }),
        processPublish: async input => processRecordedHandoff({
          ...input, ledger: handoffs, holdingRoot, importRoot, nowMs: clock, readPacer,
          lookup: ({ ed2k, size }) => previewAniDbRelease({ ...config.shoko,
            ed2k, size, fetchImpl: config.fetchImpl }),
        }),
      });
      const pipeline = startPipeline({ afterBytes: async bytes => {
        if (++reads !== blockAfter) return;
        block(bytes);
        await new Promise(() => {});
      } });
      try {
        await pipeline.initialize();
        const pending = pipeline.tickCompletions();
        const first = await Promise.race([blocked, pending]);
        assert.ok(Number.isSafeInteger(first) && first > 0, JSON.stringify(first));
        assert.equal((await pipeline.tickStarts()).state, 'processed');
        assert.deepEqual(started, [other.attemptId]);
        assert.deepEqual(await pipeline.tickCompletions(), { state: 'held', reason: 'pipeline_busy' });
        await pipeline.close();
        assert.deepEqual((await pending).result, { state: 'held', reason: 'service_stopping' });
      } finally { await pipeline.close(); }
      assert.equal(handoffs.getHandoff(attemptId), null);
      assert.deepEqual(await readdir(holdingRoot), []);
      assert.deepEqual(await readdir(importRoot), []);

      const retryQueue = openCompletionQueue(dbPath);
      try {
        const saved = retryQueue.getResult(attemptId);
        assert.equal(saved.reason, 'service_stopping');
        clock = saved.nextDueMs;
      } finally { retryQueue.close(); }
      const restarted = startPipeline(config.readPacer);
      try {
        await restarted.initialize();
        assert.equal((await restarted.tickCompletions()).state, 'pass_complete');
        assert.equal((await restarted.tickCompletions()).result.state, 'handoff_prepared');
        assert.equal((await restarted.tickPublish()).result.state, 'published_observed');
        assert.equal(handoffs.getHandoff(attemptId).status, 'published_observed');
        assert.equal((await readdir(importRoot)).length, 1);
      } finally { await restarted.close(); }
    }, { videoBytes: Buffer.alloc(2 * 1024 ** 2, 2) });
  });
}


test('shutdown during legacy publication verification preserves the private journal and allows a safe retry', { timeout: 10_000 }, async () => {
  await fixture(async context => {
    const { attemptId, handoffs, holdingRoot, importRoot, config } = context;
    assert.equal((await processCompletedAttempt({ ...context, ...config })).state, 'handoff_prepared');
    const prepared = handoffs.getHandoff(attemptId);
    const publish = options => processRecordedHandoff({
      attemptId, ledger: handoffs, holdingRoot, importRoot, nowMs: 207,
      lookup: ({ ed2k, size }) => previewAniDbRelease({ ...config.shoko,
        ed2k, size, fetchImpl: config.fetchImpl }),
      ...options,
    });
    const shutdown = new AbortController();
    let waitForRead;
    const readStarted = new Promise(resolve => { waitForRead = resolve; });
    const running = publish({ signal: shutdown.signal, readPacer: { afterBytes: async () => {
      waitForRead();
      await new Promise(() => {});
    } } });
    assert.equal(await Promise.race([readStarted, running]), undefined);
    shutdown.abort();
    assert.deepEqual(await running, { state: 'held', reason: 'service_stopping' });
    assert.deepEqual(handoffs.getHandoff(attemptId), prepared);
    assert.deepEqual(await readdir(importRoot), []);
    assert.equal((await publish({ readPacer: config.readPacer })).state, 'published_observed');
    assert.equal((await readdir(importRoot)).length, 1);
  }, { videoBytes: Buffer.alloc(2 * 1024 ** 2, 2) });
});
