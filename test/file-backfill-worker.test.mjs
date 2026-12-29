import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openFileBackfillCursor } from
  '../src/availability/file-backfill-cursor.mjs';
import { createFileBackfillWorker } from
  '../src/availability/file-backfill-worker.mjs';
import { openFileProofLedger } from
  '../src/availability/file-proof-ledger.mjs';
import { openShokoInventoryLedger } from
  '../src/availability/shoko-inventory-worker.mjs';
import { openPlexCardIndex } from
  '../src/availability/plex-card-index.mjs';
import { readShokoFileCandidate } from
  '../src/availability/shoko-file-candidate.mjs';

const candidate = (count = 12, updated = '2026-11-02T00:00:00Z') => ({
  state: 'candidate', fileId: 7, updated, size: 5,
  releaseEvidence: 'registered', anidbFileId: 900,
  pairs: Array.from({ length: count }, (_, index) => ({
    anidbId: 42, episodeId: 1001 + index })),
  identities: Array.from({ length: count }, (_, index) => ({
    anidbId: 42, episodeId: 1001 + index, shokoSeriesId: 99,
    shokoEpisodeId: 2001 + index, tmdbMovieIds: [] })),
  sourcePaths: ['/pure/Anime/pack.mkv'] });

test('a flagged existing release can earn a proof while later files advance', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-flagged-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const checked = [];
  let proofWrites = 0;
  const worker = createFileBackfillWorker({ cursor, maxFilesPerTick: 2,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId,
      releaseEvidence: fileId === 7 ? 'anidb_flagged' : 'registered' }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file }) => {
      checked.push(file.fileId);
      return file.fileId === 7 ? { state: 'available', fileId: 7,
        proof: { fileId: 7 }, cardRevision: { observedMs: 200 } }
        : { state: 'unknown' };
    },
    proofs: { observeGuarded: () => { proofWrites++; return { state: 'recorded' }; } },
    now: () => 300 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedFiles: 2, checkedPairs: 2, available: 1,
      load: { cardReads: 0, physicalProbes: 0 } });
    assert.deepEqual(checked, [7, 8]);
    assert.equal(proofWrites, 1);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a rejected source-generation proof keeps its file due for a fresh check', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-proof-race-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  let proofWrites = 0;
  let cardReads = 0;
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file }) => {
      cardReads++;
      return { state: 'available', fileId: file.fileId,
        proof: { fileId: file.fileId }, cardRevision: { observedMs: 200 } };
    },
    proofs: { observeGuarded: () => ++proofWrites === 1
      ? { state: 'held', reason: 'source_generation_changed' }
      : { state: 'recorded' } },
    now: () => 300 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'held',
      reason: 'source_read_unavailable' });
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedPairs: 1, available: 1,
      load: { cardReads: 0, physicalProbes: 0 } });
    assert.equal(cardReads, 2);
    assert.equal((await worker.runOnce()).state, 'checked');
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a stale guarded proof is not counted as available', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-stale-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7].filter((id) => id > afterFileId),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async () => candidate(1),
    resolveKind: async () => 'series',
    observeCandidate: async () => ({ state: 'available', fileId: 7,
      proof: { fileId: 7, libraryId: 102, ratingKey: 500,
        partId: 600, storageKey: '1:2:5' },
      cardRevision: { observedMs: 200, identitySignature: 'stale-card' } }),
    proofs: { observeGuarded: () => ({ state: 'stale' }) },
    now: () => 300 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedPairs: 1, available: 0,
      load: { cardReads: 0, physicalProbes: 0 } });
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

for (const busyAt of ['first_file', 'kind', 'card', 'final_file']) {
  test(`metadata contention at ${busyAt} retries the same file`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-busy-'));
    const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
    let fileReads = 0;
    let kinds = 0;
    let cards = 0;
    const worker = createFileBackfillWorker({ cursor,
      inventory: { listFileHintIds: ({ afterFileId }) =>
        [7, 8].filter((id) => id > afterFileId).slice(0, 1),
      getFile: () => ({ state: 'linked', updated: candidate(1).updated,
        observedMs: 100 }) },
      readCandidate: async () => {
        fileReads++;
        return busyAt === 'first_file' && fileReads === 1 ||
          busyAt === 'final_file' && fileReads === 2
          ? { state: 'busy' } : candidate(1);
      },
      resolveKind: async () => {
        kinds++;
        return busyAt === 'kind' && kinds === 1 ? { state: 'busy' } : 'series';
      },
      observeCandidate: async () => {
        cards++;
        return busyAt === 'card' && cards === 1
          ? { state: 'busy' } : { state: 'unknown' };
      },
      proofs: { observeGuarded: () => { throw Error('No positive'); } },
      now: () => 300 });
    try {
      assert.deepEqual(await worker.runOnce(), {
        state: 'held', reason: 'metadata_busy' });
      assert.equal((await worker.runOnce()).state, 'checked');
      assert.equal((await worker.runOnce()).state, 'checked');
    } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
  });
}

for (const busyAt of ['first_file', 'kind', 'card', 'final_file']) {
  test(`persistent ${busyAt} contention defers one file and reaches the next`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-busy-age-'));
    const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
    let clock = 300;
    let activeFile = 0;
    let fileReads = 0;
    let proofWrites = 0;
    const worker = createFileBackfillWorker({ cursor,
      inventory: { listFileHintIds: ({ afterFileId }) =>
        [7, 8].filter((id) => id > afterFileId).slice(0, 1),
      getFile: () => ({ state: 'linked', updated: candidate(1).updated,
        observedMs: 100 }) },
      readCandidate: async ({ fileId }) => {
        activeFile = fileId;
        fileReads++;
        return fileId === 7 && (busyAt === 'first_file' ||
          busyAt === 'final_file' && fileReads % 2 === 0)
          ? { state: 'busy' } : { ...candidate(1), fileId };
      },
      resolveKind: async () => activeFile === 7 && busyAt === 'kind'
        ? { state: 'busy' } : 'series',
      observeCandidate: async () => activeFile === 7 && busyAt === 'card'
        ? { state: 'busy' } : { state: 'unknown' },
      proofs: { observeGuarded: () => { proofWrites++; return { state: 'recorded' }; } },
      now: () => clock });
    try {
      assert.deepEqual(await worker.runOnce(), {
        state: 'held', reason: 'metadata_busy' });
      clock += 15 * 60_000 - 1;
      assert.deepEqual(await worker.runOnce(), {
        state: 'held', reason: 'metadata_busy' });
      clock++;
      assert.deepEqual(await worker.runOnce(), {
        state: 'checked', reason: 'metadata_busy_deferred',
        checkedPairs: 0, available: 0,
        load: { cardReads: 0, physicalProbes: 0 } });
      assert.equal((await worker.runOnce()).state, 'checked');
      assert.equal(activeFile, 8);
      assert.equal(proofWrites, 0);
    } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
  });
}

test('a multi-file tick reports expired contention as deferred work', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-busy-batch-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  let clock = 300;
  const worker = createFileBackfillWorker({ cursor, maxFilesPerTick: 2,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => fileId === 7
      ? { state: 'busy' } : { ...candidate(1), fileId },
    resolveKind: async () => 'series',
    observeCandidate: async () => ({ state: 'unknown' }),
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => clock });
  try {
    assert.deepEqual(await worker.runOnce(), {
      state: 'held', reason: 'metadata_busy' });
    clock += 15 * 60_000;
    assert.deepEqual(await worker.runOnce(), {
      state: 'checked', checkedFiles: 1, deferredFiles: 1,
      checkedPairs: 1, available: 0,
      load: { cardReads: 0, physicalProbes: 0 } });
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a busy partial file survives restart and is revisited on the next pass', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-busy-partial-'));
  const dbPath = path.join(dir, 'state.sqlite');
  let cursor = openFileBackfillCursor(dbPath);
  let clock = 300;
  let ledger = openFileProofLedger(dbPath, {
    positiveLifetimeMs: 7 * 24 * 60 * 60_000, now: () => clock });
  let holdRemainingPair = true;
  const checked = [];
  const savedProofs = [];
  const makeWorker = () => createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(12).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({
      ...candidate(fileId === 7 ? 12 : 1), fileId }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file, target }) => {
      checked.push([file.fileId, target.episodeId]);
      if (file.fileId === 7 && target.episodeId === 1011 &&
          holdRemainingPair) return { state: 'busy' };
      return file.fileId === 7 && target.episodeId === 1001
        ? { state: 'available', fileId: 7,
          proof: { fileId: 7, libraryId: 102, ratingKey: 500,
            partId: 600 },
          cardRevision: { observedMs: 100 } }
        : { state: 'unknown' };
    },
    proofs: { observeGuarded: ({ anidbId, episodeId, proof,
      checkedMs }) => {
      savedProofs.push(episodeId);
      return ledger.observe({ anidbId, episodeId, proof, checkedMs });
    } },
    now: () => clock });
  try {
    assert.equal((await makeWorker().runOnce()).state, 'partial');
    assert.deepEqual(savedProofs, [1001]);
    assert.equal(ledger.getCurrent({ anidbId: 42, episodeId: 1001 }).state,
      'available');
    cursor.close();
    ledger.close();
    cursor = openFileBackfillCursor(dbPath);
    ledger = openFileProofLedger(dbPath, {
      positiveLifetimeMs: 7 * 24 * 60 * 60_000, now: () => clock });
    const restarted = makeWorker();
    assert.deepEqual(await restarted.runOnce(), {
      state: 'held', reason: 'metadata_busy' });
    clock += 15 * 60_000;
    assert.equal((await restarted.runOnce()).reason, 'metadata_busy_deferred');
    assert.deepEqual(savedProofs, [1001]);
    assert.equal(ledger.getCurrent({ anidbId: 42, episodeId: 1001 }).state,
      'available');
    assert.equal((await restarted.runOnce()).state, 'checked');
    assert.deepEqual(checked.at(-1), [8, 1001]);
    holdRemainingPair = false;
    assert.equal((await restarted.runOnce()).state, 'partial');
    assert.deepEqual(savedProofs, [1001, 1001]);
    assert.equal((await restarted.runOnce()).state, 'checked');
    assert.deepEqual(checked.slice(-2), [[7, 1011], [7, 1012]]);
  } finally {
    ledger.close(); cursor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const failAt of ['first_file', 'kind', 'card', 'final_file']) {
  test(`a thrown ${failAt} read retries once, then advances past the failed file`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-error-'));
    const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
    let reads = 0;
    let activeFile = 0;
    const worker = createFileBackfillWorker({ cursor,
      inventory: { listFileHintIds: ({ afterFileId }) =>
        [7, 8].filter((id) => id > afterFileId).slice(0, 1),
      getFile: () => ({ state: 'linked', updated: candidate(1).updated,
        observedMs: 100 }) },
      readCandidate: async ({ fileId }) => {
        activeFile = fileId;
        reads++;
        if (fileId === 7 && (failAt === 'first_file' ||
            (failAt === 'final_file' && reads % 2 === 0))) {
          throw Error('Synthetic source failure');
        }
        return { ...candidate(1), fileId };
      },
      resolveKind: async () => {
        if (activeFile === 7 && failAt === 'kind') {
          throw Error('Synthetic source failure');
        }
        return 'series';
      },
      observeCandidate: async () => {
        if (activeFile === 7 && failAt === 'card') {
          throw Error('Synthetic source failure');
        }
        return { state: 'unknown' };
      },
      proofs: { observeGuarded: () => { throw Error('No positive'); } },
      now: () => 300 });
    try {
      assert.deepEqual(await worker.runOnce(), {
        state: 'held', reason: 'source_read_unavailable' });
      assert.equal((await worker.runOnce()).state, 'checked');
      assert.equal((await worker.runOnce()).state, 'checked');
    } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
  });
}

for (const unavailableAt of ['first_file', 'kind', 'card', 'final_file']) {
  test(`a returned ${unavailableAt} outage retries once without blocking later files`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-outage-'));
    const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
    let reads = 0;
    let activeFile = 0;
    const worker = createFileBackfillWorker({ cursor,
      inventory: { listFileHintIds: ({ afterFileId }) =>
        [7, 8].filter((id) => id > afterFileId).slice(0, 1),
      getFile: () => ({ state: 'linked', updated: candidate(1).updated,
        observedMs: 100 }) },
      readCandidate: async ({ fileId }) => {
        activeFile = fileId;
        reads++;
        if (fileId === 7 && (unavailableAt === 'first_file' ||
            (unavailableAt === 'final_file' && reads % 2 === 0))) {
          return { state: 'unavailable' };
        }
        return { ...candidate(1), fileId };
      },
      resolveKind: async () => activeFile === 7 && unavailableAt === 'kind'
        ? { state: 'unavailable' } : 'series',
      observeCandidate: async () => activeFile === 7 && unavailableAt === 'card'
        ? { state: 'unknown', reason: 'observer_incomplete' }
        : { state: 'unknown' },
      proofs: { observeGuarded: () => { throw Error('No positive'); } },
      now: () => 300 });
    try {
      assert.deepEqual(await worker.runOnce(), {
        state: 'held', reason: 'source_read_unavailable' });
      assert.equal((await worker.runOnce()).state, 'checked');
      assert.equal((await worker.runOnce()).state, 'checked');
    } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
  });
}

test('a failed saved claim eventually advances after a worker restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-restart-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  let clock = 300;
  const inventory = { listFileHintIds: ({ afterFileId }) =>
    [7, 8].filter((id) => id > afterFileId).slice(0, 1),
  getFile: () => ({ state: 'linked', updated: candidate(1).updated,
    observedMs: 100 }) };
  const makeWorker = () => createFileBackfillWorker({ cursor, inventory,
    readCandidate: async ({ fileId }) => fileId === 7
      ? { state: 'unavailable' } : { ...candidate(1), fileId },
    resolveKind: async () => 'series',
    observeCandidate: async () => ({ state: 'unknown' }),
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => clock });
  try {
    assert.deepEqual(await makeWorker().runOnce(), {
      state: 'held', reason: 'source_read_unavailable' });
    clock += 15 * 60_000;
    const restarted = makeWorker();
    assert.equal((await restarted.runOnce()).state, 'checked');
    assert.equal((await restarted.runOnce()).state, 'checked');
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a 12-episode file advances in two bounded ticks and saves guarded positives', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-worker-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const seen = [];
  const saved = [];
  const inventory = {
    listFileHintIds: ({ afterFileId }) => [7, 8].filter(
      (id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate().updated,
      observedMs: 100 }),
  };
  const worker = createFileBackfillWorker({ cursor, inventory,
    readCandidate: async ({ fileId }) => fileId === 7
      ? candidate() : { state: 'unavailable' },
    resolveKind: async () => 'series',
    observeCandidate: async ({ target, budget }) => {
      seen.push(target.episodeId);
      budget.cardReads++;
      return { state: 'available', fileId: 7,
        proof: { fileId: 7, libraryId: 102, ratingKey: 500,
          partId: 600, storageKey: '1:2:5' },
        cardRevision: { observedMs: 100,
          identitySignature: 'synthetic-card' } };
    },
    proofs: { observeGuarded: (entry) => {
      saved.push(entry);
      return { state: 'recorded' };
    } }, now: () => 300, maxPairChecks: 10 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'partial',
      checkedPairs: 10, available: 10, load: {
        cardReads: 10, physicalProbes: 0 } });
    assert.deepEqual(seen, Array.from({ length: 10 },
      (_, index) => 1001 + index));
    assert.equal(saved.length, 10);
    assert.deepEqual(saved[0].revision.source, { updated: candidate().updated,
      observedMs: 100 });
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedPairs: 2, available: 2, load: {
        cardReads: 2, physicalProbes: 0 } });
    assert.deepEqual(seen.slice(10), [1011, 1012]);
    assert.equal(saved.length, 12);
    assert.deepEqual(await worker.runOnce(), {
      state: 'held', reason: 'source_read_unavailable' });
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedPairs: 0, available: 0, load: {
        cardReads: 0, physicalProbes: 0 } });
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('Shoko link ordering changes do not skip a resumed episode', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-order-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const seen = [];
  const saved = [];
  let reads = 0;
  const worker = createFileBackfillWorker({ cursor,
    inventory: {
      listFileHintIds: ({ afterFileId }) =>
        [7].filter((id) => id > afterFileId),
      getFile: () => ({ state: 'linked', updated: candidate().updated,
        observedMs: 100 }),
    },
    readCandidate: async () => {
      const item = { ...candidate(),
        sourcePaths: ['/pure/Anime/pack.mkv', '/pure/Import/pack.mkv'] };
      return ++reads % 2 === 0 ? { ...item,
        pairs: [...item.pairs].reverse(),
        identities: [...item.identities].reverse(),
        sourcePaths: [...item.sourcePaths].reverse() } : item;
    },
    resolveKind: async () => 'series',
    observeCandidate: async ({ target, budget }) => {
      seen.push(target.episodeId);
      budget.cardReads++;
      return { state: 'available', fileId: 7,
        proof: { fileId: 7, libraryId: 102, ratingKey: 500,
          partId: 600, storageKey: '1:2:5' },
        cardRevision: { observedMs: 100, identitySignature: 'synthetic' } };
    },
    proofs: { observeGuarded: ({ episodeId }) => {
      saved.push(episodeId);
      return { state: 'recorded' };
    } }, now: () => 300, maxPairChecks: 10 });
  try {
    assert.equal((await worker.runOnce()).state, 'partial');
    assert.equal((await worker.runOnce()).state, 'checked');
    assert.deepEqual(seen, Array.from({ length: 12 },
      (_, index) => 1001 + index));
    assert.deepEqual(saved, seen);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a changed Shoko candidate cannot save the already observed positive', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-worker-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  let reads = 0;
  let writes = 0;
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate().updated,
      observedMs: 100 }) },
    readCandidate: async () => (++reads === 1 ? candidate(1) :
      candidate(1, '2026-11-02T01:00:00Z')),
    resolveKind: async () => 'series',
    observeCandidate: async () => ({ state: 'available', fileId: 7,
      proof: { fileId: 7, libraryId: 102, ratingKey: 500,
        partId: 600, storageKey: '1:2:5' },
      cardRevision: { observedMs: 100, identitySignature: 'synthetic' } }),
    proofs: { observeGuarded: () => { writes++; return { state: 'recorded' }; } },
    now: () => 300, maxPairChecks: 10 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedPairs: 1, available: 0, load: {
        cardReads: 0, physicalProbes: 0 } });
    assert.equal(writes, 0);
    assert.deepEqual(cursor.claim({ inventory: { listFileHintIds: () => [8] },
      nowMs: 301, limit: 1 }).fileIds, [8]);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a changed episode identity remains different after ordering normalization', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-identity-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  let reads = 0;
  let writes = 0;
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7].filter((id) => id > afterFileId),
    getFile: () => ({ state: 'linked', updated: candidate(2).updated,
      observedMs: 100 }) },
    readCandidate: async () => {
      const item = candidate(2);
      return ++reads === 1 ? item : { ...item,
        pairs: [item.pairs[1], { anidbId: 42, episodeId: 1003 }] };
    },
    resolveKind: async () => 'series',
    observeCandidate: async () => ({ state: 'available', fileId: 7,
      proof: { fileId: 7, libraryId: 102, ratingKey: 500,
        partId: 600, storageKey: '1:2:5' },
      cardRevision: { observedMs: 100, identitySignature: 'synthetic' } }),
    proofs: { observeGuarded: () => { writes++; return { state: 'recorded' }; } },
    now: () => 300 });
  try {
    assert.equal((await worker.runOnce()).state, 'checked');
    assert.equal(writes, 0);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a shared card-read limit resumes the next episode instead of skipping it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-worker-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const seen = [];
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7].filter((id) => id > afterFileId),
    getFile: () => ({ state: 'linked', updated: candidate().updated,
      observedMs: 100 }) },
    readCandidate: async () => candidate(2),
    resolveKind: async () => 'series',
    observeCandidate: async ({ target, budget }) => {
      seen.push(target.episodeId);
      budget.cardReads += target.episodeId === 1001 ? 10 : 1;
      return { state: 'available', fileId: 7,
        proof: { fileId: 7, libraryId: 102, ratingKey: 500,
          partId: 600, storageKey: '1:2:5' },
        cardRevision: { observedMs: 100,
          identitySignature: 'synthetic' } };
    },
    proofs: { observeGuarded: () => ({ state: 'recorded' }) },
    now: () => 300 });
  try {
    assert.equal((await worker.runOnce()).state, 'partial');
    assert.deepEqual(seen, [1001]);
    assert.equal((await worker.runOnce()).state, 'checked');
    assert.deepEqual(seen, [1001, 1002]);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a read budget exhausted on the first pair is reported while later files continue', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-budget-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const observed = [];
  const inventory = { listFileHintIds: ({ afterFileId }) =>
    [7, 8].filter((id) => id > afterFileId).slice(0, 1),
  getFile: () => ({ state: 'linked', updated: candidate(1).updated,
    observedMs: 100 }) };
  const worker = createFileBackfillWorker({ cursor, inventory,
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file }) => {
      observed.push(file.fileId);
      return observed.length === 1
        ? { state: 'unknown', reason: 'read_budget_exhausted' }
        : { state: 'unknown' };
    },
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => 300 });
  try {
    assert.deepEqual(await worker.runOnce(),
      { state: 'checked', reason: 'read_budget_exhausted',
        checkedPairs: 0, available: 0,
        load: { cardReads: 0, physicalProbes: 0 } });
    assert.equal((await worker.runOnce()).state, 'checked');
    assert.deepEqual(observed, [7, 8]);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an opt-in tick checks two distinct files under one shared read budget', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-batch-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const seen = [];
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId,
      pairs: [{ anidbId: 42, episodeId: 1000 + fileId }] }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file, budget }) => {
      seen.push(file.fileId);
      budget.cardReads++;
      return { state: 'unknown' };
    },
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => 300, maxFilesPerTick: 2 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedFiles: 2, checkedPairs: 2, available: 0,
      load: { cardReads: 2, physicalProbes: 0 } });
    assert.deepEqual(seen, [7, 8]);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a busy second file retains the first file progress and shared load', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-batch-busy-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  let secondReads = 0;
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => {
      if (fileId === 8 && ++secondReads === 1) return { state: 'busy' };
      return { ...candidate(1), fileId };
    },
    resolveKind: async () => 'series',
    observeCandidate: async ({ budget }) => {
      budget.cardReads++;
      return { state: 'unknown' };
    },
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => 300, maxFilesPerTick: 2 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'held',
      reason: 'metadata_busy', checkedFiles: 1, checkedPairs: 1,
      available: 0, load: { cardReads: 1, physicalProbes: 0 } });
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedFiles: 2, checkedPairs: 2, available: 0,
      load: { cardReads: 2, physicalProbes: 0 } });
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a multi-file tick stops at its shared card budget and resumes next file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-batch-limit-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const seen = [];
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8, 9].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file, budget }) => {
      seen.push(file.fileId);
      budget.cardReads += file.fileId === 7 ? 10 : 1;
      return { state: 'unknown' };
    },
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => 300, maxFilesPerTick: 2 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedFiles: 1, checkedPairs: 1, available: 0,
      load: { cardReads: 10, physicalProbes: 0 } });
    assert.deepEqual(seen, [7]);
    assert.equal((await worker.runOnce()).checkedFiles, 2);
    assert.deepEqual(seen, [7, 8, 9]);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a multi-file tick does not revisit a file when its cursor wraps', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-batch-wrap-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const seen = [];
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file }) => {
      seen.push(file.fileId);
      return { state: 'unknown' };
    },
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => 300, maxFilesPerTick: 3 });
  try {
    assert.equal((await worker.runOnce()).checkedFiles, 2);
    assert.deepEqual(seen, [7, 8]);
    assert.equal((await worker.runOnce()).checkedFiles, 2);
    assert.deepEqual(seen, [7, 8, 7, 8]);
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a multi-file tick still reports a deferred over-budget file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-batch-defer-'));
  const cursor = openFileBackfillCursor(path.join(dir, 'state.sqlite'));
  const worker = createFileBackfillWorker({ cursor,
    inventory: { listFileHintIds: ({ afterFileId }) =>
      [7, 8].filter((id) => id > afterFileId).slice(0, 1),
    getFile: () => ({ state: 'linked', updated: candidate(1).updated,
      observedMs: 100 }) },
    readCandidate: async ({ fileId }) => ({ ...candidate(1), fileId }),
    resolveKind: async () => 'series',
    observeCandidate: async ({ candidate: file }) => file.fileId === 7
      ? { state: 'unknown', reason: 'read_budget_exhausted' }
      : { state: 'unknown' },
    proofs: { observeGuarded: () => { throw Error('No positive'); } },
    now: () => 300, maxFilesPerTick: 2 });
  try {
    assert.deepEqual(await worker.runOnce(), { state: 'checked',
      checkedFiles: 1, deferredFiles: 1, checkedPairs: 1, available: 0,
      load: { cardReads: 0, physicalProbes: 0 } });
  } finally { cursor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('the worker saves one real SQLite proof only while both source generations stay current', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-file-worker-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const cursor = openFileBackfillCursor(dbPath);
  const inventory = openShokoInventoryLedger(dbPath);
  const plex = openPlexCardIndex(dbPath);
  const proofs = openFileProofLedger(dbPath, { positiveLifetimeMs: 1_000,
    now: () => 500 });
  const {openDirectAvailabilityQueue}=await import('../src/availability/direct-availability-queue.mjs');
  const directQueue=openDirectAvailabilityQueue(dbPath);
  try {
    inventory.recordFileObservation({ item: { fileId: 7,
      updated: candidate().updated, state: 'linked',
      pairs: [{ anidbId: 42, episodeId: 1001 }],
      hint: { size: 5, sourcePaths: ['/pure/Anime/pack.mkv'] } },
    observedMs: 100 });
    plex.recordCard({ libraryId: 102, ratingKey: 500,
      kind: 'episode', observedMs: 100, parts: [{ libraryId: 102,
        partId: 600, size: 5, plexPath: '/source-pure/pack.mkv',
        candidateKey: '1:2:5' }] });
    const target={anidbId:42,episodeId:1001};
    directQueue.enqueue({...target,priority:'event',observedMs:200});
    const worker = createFileBackfillWorker({ cursor, inventory, directQueue,
      readCandidate: async () => candidate(1),
      resolveKind: async () => 'series',
      observeCandidate: async () => ({ state: 'available', fileId: 7,
        proof: { fileId: 7, libraryId: 102, ratingKey: 500,
          partId: 600, storageKey: '1:2:5' },
        cardRevision: plex.getCardRevision({ libraryId: 102,
          ratingKey: 500 }) }),
      proofs, now: () => 300 });
    assert.equal((await worker.runOnce()).available, 1);
    assert.deepEqual(proofs.getCurrent({ anidbId: 42, episodeId: 1001 }),
      { state: 'available', verifiedAtMs: 300 });
    assert.equal(directQueue.getStatus({...target,nowMs:301}).state,'available');
    assert.equal(directQueue.claimNext({nowMs:301}).state,'idle');
  } finally {
    directQueue.close();proofs.close(); plex.close(); inventory.close(); cursor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const oldProof of ['none', 'other_file', 'old_generation']) test(`arrival retry needs its own file proof across restart (${oldProof})`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-arrival-exact-file-')), dbPath = path.join(dir, 'state.sqlite');
  let cursor = openFileBackfillCursor(dbPath), clock = 300, ready = false, updated = candidate().updated;
  const inventory = openShokoInventoryLedger(dbPath), plex = openPlexCardIndex(dbPath);
  const proofs = openFileProofLedger(dbPath, { positiveLifetimeMs: 100_000, now: () => clock });
  const sql = new DatabaseSync(dbPath), pair = { anidbId: 42, episodeId: 1001 };
  t.after(async () => { sql.close(); proofs.close(); plex.close(); inventory.close(); cursor.close(); await rm(dir, { recursive: true, force: true }); });
  for (const fileId of [6, 7]) inventory.recordFileObservation({ item: { fileId, updated: candidate().updated,
    state: 'linked', pairs: [pair], hint: { size: 5, sourcePaths: ['/pure/pack.mkv'] } }, observedMs: 100 });
  const card = { libraryId: 102, ratingKey: 500 };
  plex.recordCard({ ...card, kind: 'episode', observedMs: 200,
    parts: [{ libraryId: 102, partId: 600, size: 5, plexPath: '/source-pure/pack.mkv', candidateKey: '1:2:5' }] });
  const proofFor = fileId => ({ ...card, fileId, partId: 600, storageKey: '1:2:5' });
  if (oldProof !== 'none') assert.equal(proofs.observeGuarded({ ...pair, proof: proofFor(oldProof === 'other_file' ? 6 : 7),
    revision: { source: { updated: candidate().updated, observedMs: 100 }, card: plex.getCardRevision(card) }, checkedMs: 250 }).state, 'recorded');
  if (oldProof === 'old_generation') {
    updated = '2026-11-23T00:00:00Z';
    inventory.recordFileObservation({ item: { fileId: 7, updated, state: 'linked', pairs: [pair],
      hint: { size: 5, sourcePaths: ['/pure/pack.mkv'] } }, observedMs: 260 });
    assert.equal(proofs.getCurrent({ ...pair, fileId: 7 }).state, 'unknown');
  }
  cursor.prioritizeFile({ fileId: 7, observedMs: 200 });
  const make = () => createFileBackfillWorker({ cursor, inventory, proofs, readCandidate: async () => candidate(1, updated),
    resolveKind: async () => 'series', now: () => clock,
    observeCandidate: async () => ready ? { state: 'available', fileId: 7, proof: proofFor(7), cardRevision: plex.getCardRevision(card) }
      : { state: 'unknown', reason: 'file_identity_unverified' } });
  assert.equal((await make().runOnce()).available, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals WHERE file_id=7').get().n, 1,
    'an unrelated episode proof cannot settle this arrival');
  cursor.close(); cursor = openFileBackfillCursor(dbPath); clock = 60_300; ready = true;
  assert.equal((await make().runOnce()).available, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals WHERE file_id=7').get().n, 0);
});

test('a partly proved multi-target arrival retains scheduled work across partial receipts and restart',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'negev-partial-arrival-')),dbPath=path.join(dir,'db.sqlite');let cursor=openFileBackfillCursor(dbPath),clock=1000,ready=false;const current=new Set();
 const make=()=>createFileBackfillWorker({cursor,inventory:{listFileHintIds:()=>[],getFile:()=>({state:'linked',updated:candidate(12).updated,observedMs:100})},readCandidate:async()=>candidate(12),resolveKind:async()=> 'series',observeCandidate:async({target})=>target.episodeId===1012&&!ready?{state:'unknown',reason:'card_discovery_incomplete'}:{state:'available',fileId:7,proof:{fileId:7,episodeId:target.episodeId},cardRevision:{observedMs:200}},proofs:{observeGuarded:({episodeId})=>{current.add(episodeId);return{state:'recorded'}},getCurrent:({episodeId})=>({state:current.has(episodeId)?'available':'unknown'})},now:()=>clock});
 try{cursor.prioritizeFile({fileId:7,observedMs:100});let worker=make();assert.equal((await worker.runOnce()).state,'partial');const miss=await worker.runOnce();assert.equal(miss.available,1);const db=new DatabaseSync(dbPath);const pending=db.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals').get().n;db.close();assert.equal(pending,1);cursor.close();cursor=openFileBackfillCursor(dbPath);clock=61000;ready=true;worker=make();assert.equal((await worker.runOnce()).state,'partial');assert.equal((await worker.runOnce()).state,'checked');const checked=new DatabaseSync(dbPath);const remaining=checked.prepare('SELECT COUNT(*) n FROM file_backfill_arrivals').get().n;checked.close();assert.equal(remaining,0);assert.equal(current.size,12);
 }finally{cursor.close();await rm(dir,{recursive:true,force:true});}
});

for (const scenario of ['stale duplicate', 'recent arrival', 'own proof only',
  'another linked episode', 'alternate card proof', 'second read accessible',
  'HTTP outage', 'newer arrival event', 'newer source revision']) {
  test(`an inaccessible copy retires only a superseded arrival retry (${scenario})`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'negev-inaccessible-arrival-'));
    const dbPath = path.join(dir, 'state.sqlite');
    let cursor = openFileBackfillCursor(dbPath);
    const inventory = openShokoInventoryLedger(dbPath);
    const plex = openPlexCardIndex(dbPath);
    const sql = new DatabaseSync(dbPath);
    let clock = 300;
    const proofs = openFileProofLedger(dbPath, {
      positiveLifetimeMs: 24 * 60 * 60_000, now: () => clock });
    t.after(async () => {
      sql.close(); proofs.close(); plex.close(); inventory.close(); cursor.close();
      await rm(dir, { recursive: true, force: true });
    });
    const fileId = 20476, replacementId = 30001;
    const target = { anidbId: 19142, episodeId: 317715 };
    const targets = scenario === 'another linked episode'
      ? [target, { ...target, episodeId: 317716 }] : [target];
    const updated = '2026-11-01T00:00:00Z';
    const incomingPath = '/pure/retired-copy.mkv';
    const recordFile = (id, pairs, revision = updated, observedMs = 100) =>
      inventory.recordFileObservation({ item: {
        fileId: id, state: 'linked', updated: revision, pairs,
      }, observedMs });
    recordFile(fileId, targets);
    recordFile(replacementId, [target]);
    const provenFileId = scenario === 'own proof only' ? fileId : replacementId;
    const card = { libraryId: 102, ratingKey: 563098 };
    const recoveredCard = { libraryId: 102, ratingKey: 500 };
    plex.recordCard({ ...card, kind: 'episode', observedMs: 200,
      parts: [{ libraryId: 102, partId: 600, size: 5,
        plexPath: '/media/current-copy.mkv', candidateKey: '1:2:5' }] });
    assert.equal(proofs.observeGuarded({ ...target, checkedMs: 250,
      proof: { ...card, fileId: provenFileId, partId: 600, storageKey: '1:2:5',
        ...(scenario === 'alternate card proof' ? { presentation: 'alternate_card' } : {}) },
      revision: { source: { updated, observedMs: 100 }, card: plex.getCardRevision(card) },
    }).state, 'recorded');
    cursor.prioritizeFile({ fileId, observedMs: 100 });
    const initial = cursor.claim({ inventory, nowMs: 200, limit: 1 });
    assert.deepEqual(initial.fileIds, [fileId]);
    cursor.record({ claim: initial, outcomes: [{ fileId, state: 'unknown' }], nowMs: 300 });
    cursor.close();
    cursor = openFileBackfillCursor(dbPath);
    clock = scenario === 'recent arrival' ? 70_000 : 7_200_000;
    const raw = { ID: fileId, Updated: updated, Size: 5, IsIgnored: false,
      Locations: [{ FileID: fileId, ManagedFolderID: 1,
        RelativePath: 'retired-copy.mkv', AbsolutePath: incomingPath,
        IsAccessible: false }],
      SeriesIDs: [{ SeriesID: { ID: 99, AniDB: target.anidbId },
        EpisodeIDs: targets.map(({ episodeId }, index) => ({ ID: 2500 + index,
          AniDB: episodeId })) }],
      Release: { ID: null, ProviderName: 'AniDB+User', IsCorrupted: false,
        CrossReferences: targets.map(({ anidbId, episodeId }) => ({
          AnidbAnimeID: anidbId, AnidbEpisodeID: episodeId,
          PercentageStart: 0, PercentageEnd: 100 })) },
    };
    let exactReads = 0, positiveChecks = 0;
    let restored = false;
    const readable = { ...raw, Locations: [{ ...raw.Locations[0], IsAccessible: true }],
      Release: { ...raw.Release, ProviderName: 'User' } };
    const worker = createFileBackfillWorker({ cursor, inventory, proofs,
      now: () => clock, resolveKind: async () => 'series',
      observeCandidate: async ({ candidate }) => {
        positiveChecks++;
        return { state: 'available', fileId: candidate.fileId,
          proof: { ...recoveredCard, fileId: candidate.fileId,
            partId: 700, storageKey: '1:3:5' },
          cardRevision: plex.getCardRevision(recoveredCard) };
      },
      readCandidate: ({ fileId }) => readShokoFileCandidate({ fileId,
        baseUrl: 'http://shoko.internal:8111', apiKey: 'synthetic-key',
        includeInaccessible: true,
        fetchImpl: async () => {
          if (scenario === 'HTTP outage') return new Response(null, { status: 503 });
          if (restored) return Response.json(readable);
          if (++exactReads === 2) {
            if (scenario === 'newer arrival event') {
              cursor.prioritizeFile({ fileId, observedMs: clock });
            } else if (scenario === 'newer source revision') {
              recordFile(fileId, targets, '2026-11-02T00:00:00Z', clock);
            } else if (scenario === 'second read accessible') {
              return Response.json(readable);
            }
          }
          return Response.json(raw);
        },
      }),
    });
    await worker.runOnce();
    const retryRow = () => sql.prepare(`SELECT observed_ms, attempts FROM
      file_backfill_arrivals WHERE file_id=?`).get(fileId);
    if (scenario === 'stale duplicate') {
      assert.equal(retryRow(), undefined);
      assert.equal(exactReads, 2, 'one inaccessible read is insufficient');
    } else {
      assert.ok(retryRow(), 'keep the unconfirmed or newer retry scheduled');
      if (scenario === 'newer arrival event') {
        assert.equal(retryRow().observed_ms, clock);
        assert.equal(retryRow().attempts, 0);
      } else if (scenario === 'newer source revision') {
        assert.equal(inventory.getFile(fileId).updated, '2026-11-02T00:00:00Z');
      }
    }
    assert.equal(positiveChecks, 0);
    assert.equal(proofs.getCurrent({ ...target, fileId: provenFileId }).state, 'available');
    assert.equal(inventory.getFile(fileId).state, 'linked');
    if (scenario === 'stale duplicate' || scenario === 'second read accessible') {
      restored = true;
      clock += 300_001;
      if (scenario === 'stale duplicate') {
        assert.equal(cursor.prioritizeFile({ fileId, observedMs: clock }).state, 'queued');
      }
      plex.recordCard({ ...recoveredCard, kind: 'episode', observedMs: clock,
        parts: [{ libraryId: 102, partId: 700, size: 5,
          plexPath: '/media/restored-copy.mkv', candidateKey: '1:3:5' }] });
      assert.equal((await worker.runOnce()).available, 1);
      assert.equal(positiveChecks, 1);
      assert.equal(proofs.getCurrent({ ...target, fileId }).state, 'available');
      assert.equal(retryRow(), undefined);
    }
  });
}

test('supplemental-only arrivals retire with a matching roster while mixed registrations continue',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'negev-credits-'));
  const cursor=openFileBackfillCursor(path.join(dir,'state.sqlite'));
  t.after(async()=>{cursor.close();await rm(dir,{recursive:true,force:true});});
  const seen=[];
  const worker=createFileBackfillWorker({cursor,maxFilesPerTick:2,
    inventory:{listFileHintIds:({afterFileId})=>[1,2].filter(id=>id>afterFileId).slice(0,1),
      getFile:fileId=>({state:'linked',updated:candidate(1).updated,observedMs:100,pairs:candidate(fileId).pairs})},
    readCandidate:async({fileId})=>({...candidate(fileId),fileId}),
    isSupplemental:p=>p.episodeId===1001,resolveKind:async()=>'series',
    observeCandidate:async({candidate:file})=>{seen.push(file.fileId);return {state:'unknown'};},
    proofs:{observeGuarded:()=>assert.fail()},now:()=>300});
  const result=await worker.runOnce();
  assert.equal(result.checkedFiles,2);assert.deepEqual(seen,[2,2]);
});

import {openDirectAvailabilityQueue} from '../src/availability/direct-availability-queue.mjs';
for(const late of [0,5,15])test('overlapping arrival and inventory lanes finish a pack across restart, late='+late,async()=>{
const dir=await mkdtemp(path.join(os.tmpdir(),'negev-replay-')), db=path.join(dir,'test.sqlite');
let ms=300,cursor,inventory,plex,proofs,directQueue,worker,reads=0,cards=0;
const target=i=>({anidbId:42,episodeId:1000+i});
const file=i=>({...candidate(1),fileId:i,anidbFileId:i+5000,pairs:[target(i)],identities:[{...candidate(1).identities[0],episodeId:1000+i,shokoEpisodeId:2000+i}],sourcePaths:['/pure/Anime/'+i+'.mkv']});
const link=i=>plex.recordCard({libraryId:102,ratingKey:500+i,kind:'episode',observedMs:ms-10,parts:[{libraryId:102,partId:600+i,size:5,plexPath:'/source-pure/'+i+'.mkv',candidateKey:'1:'+i+':5'}]});
const close=()=>{for(const item of [cursor,inventory,plex,proofs,directQueue])item.close()};
const open=()=>{
 cursor=openFileBackfillCursor(db); inventory=openShokoInventoryLedger(db);plex=openPlexCardIndex(db);
 proofs=openFileProofLedger(db,{positiveLifetimeMs:604800000,now:()=>ms});
 directQueue=openDirectAvailabilityQueue(db);
 worker=createFileBackfillWorker({cursor,inventory,proofs,directQueue,maxFilesPerTick:10,now:()=>ms,resolveKind:async()=>'series',readCandidate:async({fileId})=>{reads++;return file(fileId)},observeCandidate:async({candidate:{fileId:i},budget})=>{
 cards++;budget.cardReads++;
 if(late&&i===26&&ms<late*60000)return {state:'unknown'};
 return {state:'available',fileId:i,proof:{fileId:i,libraryId:102,ratingKey:500+i,partId:600+i,storageKey:'1:'+i+':5'},cardRevision:plex.getCardRevision({libraryId:102,ratingKey:500+i})}
 }});
};
try{
 open();
 const ids=Array.from({length:26},(_,i)=>i+1);
 for(const i of ids){
  inventory.recordFileObservation({item:{fileId:i,updated:file(i).updated,state:'linked',pairs:[target(i)],hint:{size:5,sourcePaths:file(i).sourcePaths}},observedMs:100});
  if(!late||i!==26)link(i);
  directQueue.enqueue({...target(i),priority:'event',observedMs:200});
  cursor.prioritizeFile({fileId:i,observedMs:200});
 }
 const series=[];
 for(let tick=0;tick<late+12;tick++){
   if(tick===1){close();open()}
   if(late&&tick===late){link(26);close();open()}
   const before=cards;
   await worker.runOnce();
   assert.ok(cards-before<=10);
   const n=ids.filter(i=>proofs.getCurrent(target(i)).state==='available').length;
   const d=ids.filter(i=>directQueue.getStatus({...target(i),nowMs:ms}).state==='available').length;
   series.push(n+'/'+d);
   if(n===26)break;
   ms+=60000;
 }
 assert.equal(series[0],'10/10');
 assert.equal(series.at(-1),'26/26');
 assert.ok(series.length<=Math.max(6,late+2),series.join(','));
 if(late)assert.equal(series[late-1],'25/25');
 assert.equal(reads,cards*2);
}finally{close();await rm(dir,{recursive:true,force:true})}
});

for (const mode of ['return','part','source','absent','busy','leased','retained','arrival'])
test('exact scalar withdrawal and an ordinary file backlog: '+mode,async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'negev-withdraw-')), db=path.join(dir,'test.sqlite');
  let ms=1000,cursor,inventory,plex,proofs,direct;
  const open=()=>{
    cursor=openFileBackfillCursor(db);
    inventory=openShokoInventoryLedger(db);
    plex=openPlexCardIndex(db);
    proofs=openFileProofLedger(db,{positiveLifetimeMs:604800000,now:()=>ms});
    direct=openDirectAvailabilityQueue(db);
  };
  const close=()=>{for(const item of [cursor,inventory,plex,proofs,direct])item.close()};
  const target=i=>({anidbId:42,episodeId:1000+i});
  const file=i=>({...candidate(1),fileId:i,pairs:[target(i)],anidbFileId:i+5000,
    identities:[{...candidate(1).identities[0],episodeId:1000+i,shokoEpisodeId:i+2000}],
    sourcePaths:['/pure/Anime/'+i+'.mkv']});
  const item=i=>({fileId:i,updated:file(i).updated,state:'linked',pairs:[target(i)],
    hint:{size:5,sourcePaths:file(i).sourcePaths}});
  const proof={fileId:41,libraryId:102,ratingKey:501,partId:601,storageKey:'1:1:5'};
  const link=(candidateKey,options={})=>plex.recordCard({libraryId:102,ratingKey:501,kind:'episode',
    observedMs:ms,parts:[{libraryId:102,partId:mode==='part'&&ms>1000?602:601,
      size:5,plexPath:'/source-pure/41.mkv',candidateKey}],...options});
  open();
  try{
    for(let i=1;i<=41;i++)inventory.recordFileObservation({item:item(i),observedMs:100});
    link(proof.storageKey);
    proofs.observe({...target(41),proof,checkedMs:ms});
    direct.enqueue({...target(41),observedMs:ms});
    const claim=direct.claimNext({nowMs:ms});
    if(mode!=='leased')direct.recordResult({claim,state:'unknown',checkedMs:ms});
    for(let i=1;i<=40;i++)direct.enqueue({...target(i),observedMs:ms});
    ms+=310000;
    if(mode==='arrival')cursor.prioritizeFile({fileId:40,observedMs:ms});
    const storageKey='1:2:5';
    const result=link(storageKey,{exactVersion:plex.getWitnessVersion(),expectedRevision:plex.getCardRevision(proof),
      ...(mode==='retained'?{revalidated:{...target(41),...proof,storageKey}}:{})});
    assert.equal(result.state,'recorded_card');
    close();open();
    const visited=[];
    const worker=createFileBackfillWorker({cursor,inventory,proofs,directQueue:direct,maxFilesPerTick:10,now:()=>ms,
      resolveKind:async()=>'movie',readCandidate:async({fileId})=>file(fileId),
      observeCandidate:async({candidate:{fileId},budget})=>{
        visited.push(fileId);budget.cardReads++;
        if(fileId!==41||mode==='absent')return {state:'unknown'};
        if(mode==='busy'&&visited.filter(i=>i===41).length===1)return {state:'busy'};
        if(mode==='source')inventory.recordFileObservation({item:{...item(41),updated:'2026-11-03T00:00:00Z'},observedMs:ms});
        return {state:'available',fileId,proof:{...proof,storageKey},cardRevision:plex.getCardRevision(proof)};
      }});
    for(let i=0;i<3;i++){
      const before=visited.length;
      ms+=20000;
      await worker.runOnce();
      assert.ok(visited.length-before<=10);
    }
    if(mode==='arrival')assert.equal(visited[0],40);
    assert.ok(visited.includes(1));
    // Busy admission and stale Part proposals use the worker's existing
    // one retry on the same receipt. Neither creates another nomination.
    assert.equal(visited.filter(id=>id===41).length,mode==='retained'?0:['busy','part'].includes(mode)?2:1);
    assert.equal(proofs.getCurrent(target(41)).state,['absent','source','part'].includes(mode)?'unknown':'available');
    assert.equal(direct.getStatus({...target(41),nowMs:ms}).state,'unknown');
  }finally{close();await rm(dir,{recursive:true,force:true})}
});
