import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDirectAvailabilityQueue } from '../src/availability/direct-availability-queue.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';
import { openPlexCardIndex } from '../src/availability/plex-card-index.mjs';
import { createPlexAvailabilityService } from '../src/availability/plex-availability-service.mjs';
import { readShokoFileCandidate } from '../src/availability/shoko-file-candidate.mjs';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { readShokoOneFile } from '../src/availability/shoko-one-file.mjs';
import { openTitleCheckLedger } from '../src/availability/title-check-ledger.mjs';
import { setup } from './helpers/handover-multipart-harness.mjs';

const titlePath = '/api/catalogue/42/title-check';
const episodePath = id => '/api/v3/Episode/AniDB/' + id + '/Episode';
const isShokoRead = (url, pathname) => url.hostname === 'shoko' && url.pathname === pathname;

async function client(z) {
  const request = async (url, status = 200, options = {}) => {
    const response = await z.s.app.inject({ url, ...options, headers: { ...z.headers, ...options.headers } });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const session = await request('/api/session');
  return {
    availability: (id = 1001) => request('/api/catalogue/42/episodes/' + id + '/availability?kind=series'),
    progress: () => request(titlePath),
    start: () => request(titlePath, 202, {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', 'x-negev-csrf': session.csrfToken,
        'content-type': 'application/json' },
      payload: '{"force":true}',
    }),
    async counts() {
      const detail = await request('/api/catalogue/42');
      const library = await request('/api/library');
      return { detail: detail.regularSeason?.verified,
        library: library.items.find(item => item.anidbId === 42)?.verifiedEpisodeCount ?? 0 };
    },
  };
}

function snapshot(z) {
  const db = new DatabaseSync(z.x.config.dbPath);
  try {
    return {
      files: db.prepare('SELECT file_id,state,observed_ms FROM shoko_inventory_files ORDER BY file_id').all(),
      fileProofs: db.prepare('SELECT DISTINCT episode_id FROM file_availability_proofs ORDER BY episode_id').all()
        .map(row => row.episode_id),
      directProofs: db.prepare("SELECT episode_id FROM direct_availability_targets WHERE state='available' ORDER BY episode_id").all()
        .map(row => row.episode_id),
      titleProofs: db.prepare('SELECT episode_id,checked_ms FROM title_check_positive_proofs ORDER BY episode_id').all(),
    };
  } finally { db.close(); }
}

function latestLibraryProofMs(z) {
  const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT MAX(verified_ms) AS checkedMs FROM file_availability_proofs').get().checkedMs;
  } finally { db.close(); }
}

async function seedFiles(z) {
  for (const fileId of [51, 52]) assert.equal((await z.s.refreshShokoFile(fileId)).state, 'recorded_file');
  z.clock(600);
}

async function seedBackfill(z) {
  await seedFiles(z);
  await z.s.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
  for (let i = 0; i < 6; i++) await z.s.tickFileBackfill();
}

for (const pathKind of ['exact file', 'episode', 'inventory']) {
  test('older Shoko revision cannot replace saved evidence via ' + pathKind, async () => {
    const z = await setup();
    try {
      const api = await client(z);
      await seedBackfill(z);
      await api.start();
      for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
      const before = snapshot(z);
      assert.deepEqual(before.fileProofs, [1001]);
      assert.equal(before.titleProofs.length, 1);
      z.clock(700);
      if (pathKind === 'inventory') {
        z.x.files[0].Updated = '2026-11-22T00:00:00Z';
        z.x.files[0].SeriesIDs = [];
        await z.s.refreshShokoFile(51);
      } else {
        const fetchImpl = z.x.config.fetchImpl;
        const pathname = pathKind === 'episode' ? episodePath(1001) : '/api/v3/File/52';
        z.x.config.fetchImpl = async (url, init) => {
          const response = await fetchImpl(url, init);
          if (!isShokoRead(url, pathname)) return response;
          const data = await response.json();
          const file = pathKind === 'episode' ? data.Files[1] : data;
          file.Updated = '2026-11-22T00:00:00Z';
          file.Release.CrossReferences[0].PercentageStart = 60;
          return Response.json(data);
        };
        await api.availability();
      }
      assert.deepEqual(snapshot(z), before);
    } finally { await z.finish(); }
  });
}

test('a gap with no provider revision needs matching exact-file evidence', async () => {
  const z = await setup({ guidProbe: false });
  try {
    const api = await client(z);
    await seedBackfill(z);
    const before = snapshot(z);
    assert.deepEqual(before.fileProofs, [1001]);
    const fetchImpl = z.x.config.fetchImpl;
    z.x.config.fetchImpl = async (url, init) => {
      const response = await fetchImpl(url, init);
      if (!isShokoRead(url, episodePath(1001))) return response;
      const data = await response.json();
      for (const file of data.Files) delete file.Updated;
      data.Files[1].Release.CrossReferences[0].PercentageStart = 60;
      return Response.json(data);
    };
    await api.availability();
    assert.deepEqual(snapshot(z), before);
  } finally { await z.finish(); }
});

test('an accepted newer gap stays withdrawn across restart and replay of older metadata', async () => {
  const z = await setup();
  try {
    await seedBackfill(z);
    assert.equal((await z.api()).state, 'available');
    const old = structuredClone(z.x.files[1]);
    z.x.files[1].Updated = '2026-11-24T00:00:00Z';
    z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
    z.clock(700);
    assert.equal((await z.api()).state, 'unknown');
    assert.deepEqual(snapshot(z).fileProofs, []);
    z.x.files[1] = old;
    await z.reopen();
    assert.equal((await z.api()).state, 'unknown');
    const result = await z.s.refreshShokoFile(52);
    assert.equal(result.reason, 'stale_provider_revision');
    assert.deepEqual(snapshot(z).fileProofs, []);
    old.Updated = '2026-11-25T00:00:00Z';
    await z.s.refreshShokoFile(52);
    assert.equal((await z.api()).state, 'available');
  } finally { await z.finish(); }
});

for (const catchUp of ['exact refresh', 'inventory page']) test(
  'a timestamp-only provider advance keeps the previous result through ' + catchUp, async () => {
  const z = await setup();
  try {
    const api = await client(z);
    await seedBackfill(z);
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    const before = snapshot(z);
    const oldLibraryProof = latestLibraryProofMs(z);
    assert.equal(before.titleProofs.length, 1);
    assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
    z.clock(700);
    await api.start();
    assert.equal((await z.s.tickTitleCheck()).state, 'page_loaded');
    for (const file of z.x.files) file.Updated = '2026-11-24T00:00:00Z';
    await z.s.tickTitleCheck();
    const waiting = await api.progress();
    assert.equal(waiting.state, 'checking');
    assert.equal(waiting.checkedCount, 0);
    assert.deepEqual(snapshot(z).titleProofs, before.titleProofs);
    if (catchUp === 'inventory page') {
      const fetchImpl = z.x.config.fetchImpl;
      z.x.config.fetchImpl = (url, init) => isShokoRead(url, '/api/v3/File')
        ? Response.json({ Total: z.x.files.length, List: z.x.files })
        : fetchImpl(url, init);
      assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
    } else {
      for (const id of [51, 52]) await z.s.refreshShokoFile(id);
    }
    assert.deepEqual(snapshot(z).titleProofs, before.titleProofs);
    assert.equal(latestLibraryProofMs(z), oldLibraryProof, 'Shoko corroboration alone cannot renew Plex evidence');
    assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
    await z.reopen();
    assert.deepEqual(await (await client(z)).counts(), { detail: 1, library: 1 });
    z.clock(310_000);
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    const completed = await api.progress();
    assert.equal(completed.generation, waiting.generation);
    assert.equal(completed.state, 'done');
    assert.equal(completed.recentAvailableCount, 1);
    assert.equal(latestLibraryProofMs(z), 310_000, 'a successful exact Plex check renews playback evidence');
    z.clock(1_800_601);
    assert.equal((await api.counts()).library, 1, 'expiry of the previous proof does not erase the renewed proof');
    z.clock(2_110_001);
    assert.equal((await api.counts()).library, 0, 'the renewed proof still expires at the configured limit');
  } finally { await z.finish(); }
});

function shareFilesWithSecondEpisode(z) {
  for (const file of z.x.files) {
    file.Release.CrossReferences.push({ ...file.Release.CrossReferences[0], AnidbEpisodeID: 1002 });
    file.SeriesIDs[0].EpisodeIDs.push({ ID: 556, AniDB: 1002 });
  }
  const fetchImpl = z.x.config.fetchImpl;
  z.x.config.fetchImpl = async (url, init) => {
    if (isShokoRead(url, episodePath(1002))) {
      return Response.json({ IDs: { ID: 556, ParentSeries: 99, AniDB: 1002 }, Files: z.x.files });
    }
    const response = await fetchImpl(url, init);
    if (isShokoRead(url, '/api/v3/Series/AniDB/42')) {
      return Response.json({ ...await response.json(), EpisodeCount: 2 });
    }
    if (isShokoRead(url, '/api/v3/Series/AniDB/42/Episode')) {
      const { List: [first] } = await response.json();
      return Response.json({ Total: 2, List: [first, { ...first, ID: 1002, EpisodeNumber: 2, Title: 'Two' }] });
    }
    return response;
  };
}

for (const branch of ['episode', 'file', 'file-identity']) test('shared episode proof handling after a live ' + branch + ' contradiction', async () => {
  const z = await setup({ guidProbe: false });
  try {
    shareFilesWithSecondEpisode(z);
    const api = await client(z);
    await seedBackfill(z);
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
    assert.equal((await api.availability()).state, 'available');
    assert.equal((await api.availability(1002)).state, 'available');
    assert.deepEqual(await api.counts(), { detail: 2, library: 2 });
    assert.equal((await api.progress()).recentAvailableCount, 2);
    const before = snapshot(z);
    assert.deepEqual(before.fileProofs, [1001, 1002]);
    assert.deepEqual(before.directProofs, [1001, 1002]);

    const identityChanged = branch === 'file-identity';
    const old = structuredClone(z.x.files);
    const fetchImpl = z.x.config.fetchImpl;
    let eventFired = false;
    z.x.config.fetchImpl = (url, init) => {
      if (!isShokoRead(url, episodePath(1001))) return fetchImpl(url, init);
      if (!eventFired) {
        eventFired = true;
        z.s.acceptShokoEvent('file:deleted', [{ FileID: 99 }]);
      }
      return branch === 'episode' ? fetchImpl(url, init) :
        Response.json({ IDs: { ID: 555, ParentSeries: 99, AniDB: 1001 }, Files: old });
    };
    if (identityChanged) {
      await writeFile(path.join(z.x.root, 'Anime', 'replacement.mkv'), 'newvid');
      z.x.files[1].Locations[0].AbsolutePath = '/pure/Anime/replacement.mkv';
    } else {
      z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
    }
    z.clock(700);
    assert.equal((await api.availability()).state, 'unknown');
    assert.equal(eventFired, true);
    const count = identityChanged ? 0 : 1;
    assert.deepEqual(await api.counts(), { detail: count, library: count });
    assert.equal((await api.progress()).recentAvailableCount, count);
    const after = snapshot(z);
    const retained = identityChanged ? [] : [1002];
    assert.deepEqual(after.fileProofs, retained);
    assert.deepEqual(after.directProofs, retained);
    assert.deepEqual(after.titleProofs.map(row => row.episode_id), retained);
    if (identityChanged) assert.deepEqual(after.files.map(row => row.state), ['linked', 'unverified']);
    else assert.deepEqual(after.files, before.files);

    await z.reopen();
    const reopened = await client(z);
    assert.deepEqual(await reopened.counts(), { detail: count, library: count });
    assert.equal((await reopened.progress()).recentAvailableCount, count);
    assert.equal((await reopened.availability(1002)).state, identityChanged ? 'unknown' : 'available');
  } finally { await z.finish(); }
});

async function independentlyRefresh(z, fetchImpl, fileId, observedMs) {
  const fresh = await readShokoOneFile({ baseUrl: z.x.config.shokoBaseUrl,
    apiKey: 'synthetic', fileId, fetchImpl });
  assert.equal(fresh.state, 'file');
  const writer = openShokoInventoryLedger(z.x.config.dbPath);
  try {
    assert.equal(writer.recordFileObservation({ item: fresh.item, observedMs }).state, 'recorded_file');
  } finally { writer.close(); }
}

for (const { branch, pathname, observedMs, accepted } of [
  { branch: 'episode', pathname: episodePath(1001), observedMs: 550, accepted: true },
  { branch: 'episode', pathname: episodePath(1001), observedMs: 500, accepted: true },
  { branch: 'episode', pathname: episodePath(1001), observedMs: 499, accepted: false },
  { branch: 'file', pathname: '/api/v3/File/51', observedMs: 700, accepted: true },
]) test(branch + ' contradiction after an independent inventory refresh at ' + observedMs, async () => {
  const z = await setup({ guidProbe: false });
  try {
    const api = await client(z);
    await seedBackfill(z);
    assert.equal((await api.availability()).state, 'available');
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    const before = snapshot(z);
    assert.deepEqual(before.fileProofs, [1001]);
    assert.equal(before.titleProofs.length, 1);

    const fetchImpl = z.x.config.fetchImpl;
    let during;
    z.x.config.fetchImpl = async (url, init) => {
      if (!isShokoRead(url, pathname)) return fetchImpl(url, init);
      z.x.config.fetchImpl = fetchImpl;
      const response = await fetchImpl(url, init);
      const stale = await response.json();
      if (branch === 'episode') stale.Files[1].Release.CrossReferences[0].PercentageStart = 60;
      else stale.Release.CrossReferences[0].PercentageEnd = 40;
      // The service refresh uses the same limiter as the live observation.
      assert.deepEqual(await z.s.refreshShokoFile(51), { state: 'held', reason: 'file_unavailable' });
      z.clock(700);
      // The delayed writer can have started before the reader. Its commit,
      // not the timestamp attached to the provider read, supplies the fence.
      await independentlyRefresh(z, fetchImpl, branch === 'episode' ? 52 : 51, observedMs);
      during = snapshot(z);
      if (branch === 'episode' && !accepted) {
        // The stale local write was discarded. The exact provider read still
        // confirms the episode's gap for this observation.
        z.x.config.fetchImpl = async (nextUrl, nextInit) => {
          if (!isShokoRead(nextUrl, '/api/v3/File/52')) return fetchImpl(nextUrl, nextInit);
          z.x.config.fetchImpl = fetchImpl;
          return Response.json(stale.Files[1]);
        };
      }
      return Response.json(stale);
    };
    const result = await api.availability();
    assert.ok(['available', 'unknown'].includes(result.state));
    assert.deepEqual(during.files.map(row => row.observed_ms), branch === 'episode'
      ? [500, Math.max(500, observedMs)] : [700, 500]);
    if (accepted) assert.deepEqual(snapshot(z), during);
    else assert.equal(result.state, 'unknown');
    const count = accepted ? 1 : 0;
    assert.deepEqual(await api.counts(), { detail: count, library: count });
    assert.equal((await api.progress()).recentAvailableCount, count);
    assert.equal((await api.availability()).state, 'available');
  } finally { await z.finish(); }
});

for (const change of ['identical-refresh', 'selected-event', 'unrelated-event']) {
  test('title progress handles ' + change + ' during multipart observation', async () => {
    const z = await setup();
    try {
      const api = await client(z);
      await seedFiles(z);
      await api.start();
      for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
      const before = await api.progress();
      assert.equal(before.state, 'done');
      assert.equal(before.recentAvailableCount, 1);
      assert.equal(before.lastVerifiedAvailableCount, 1);
      const beforeRows = snapshot(z);

      z.clock(700);
      await api.start();
      assert.equal((await z.s.tickTitleCheck()).state, 'page_loaded');
      const fetchImpl = z.x.config.fetchImpl;
      let fired = false;
      z.x.config.fetchImpl = async (url, init) => {
        if (!isShokoRead(url, '/api/v3/File/52')) return fetchImpl(url, init);
        const response = await fetchImpl(url, init);
        z.x.config.fetchImpl = fetchImpl;
        fired = true;
        z.clock(800);
        if (change === 'identical-refresh') await independentlyRefresh(z, fetchImpl, 51, 800);
        else z.s.acceptShokoEvent('file:deleted', [{ FileID: change === 'selected-event' ? 51 : 99 }]);
        return response;
      };
      const tick = await z.s.tickTitleCheck();
      assert.equal(fired, true);
      const progress = await api.progress();
      const rows = snapshot(z);
      if (change === 'selected-event') {
        assert.notEqual(tick.result, 'available');
        assert.equal(progress.state, 'checking');
        assert.equal(progress.recentAvailableCount, 0);
        assert.equal(progress.lastVerifiedAvailableCount, 0);
        assert.deepEqual(rows.titleProofs, []);
        assert.equal(rows.files[0].state, 'unverified');
      } else {
        assert.equal(progress.recentAvailableCount, 1);
        assert.equal(progress.lastVerifiedAvailableCount, 1);
        if (change === 'identical-refresh') {
          assert.equal(rows.files[0].observed_ms, 800);
          if (progress.state === 'checking') {
            assert.equal(progress.checkedCount, 0);
            assert.deepEqual(rows.titleProofs, beforeRows.titleProofs);
          }
          z.clock(300801);
          for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
          const recovered = await api.progress();
          assert.equal(recovered.state, 'done');
          assert.equal(recovered.checkedCount, 1);
          assert.equal(recovered.recentAvailableCount, 1);
        } else {
          assert.equal(tick.result, 'available');
          assert.equal(progress.state, 'done');
        }
      }
    } finally { await z.finish(); }
  });
}

test('a selected gapped Media does not withdraw a physically verified alternate', async () => {
  const z = await setup({ guidProbe: false });
  try {
    const [native] = z.x.card.Media;
    const alternateFiles = [{ fileId: 53, name: 'three.mkv', start: 0, end: 50 },
      { fileId: 54, name: 'four.mkv', start: 60, end: 100 }];
    for (const { name } of alternateFiles) {
      await writeFile(path.join(z.x.root, 'Anime', name), 'other');
    }
    z.x.card.Media.push({ id: 701, Part: alternateFiles.map(({ name }, i) => ({
      id: 902 + i, size: 5, file: '/source-pure/Anime/' + name,
    })) });
    await seedBackfill(z);
    assert.deepEqual(snapshot(z).fileProofs, [1001]);
    const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
    const file = (fileId, size, name, start, end) => ({
      fileId, anidbId: 42, anidbFileId: 800 + fileId, episodeIds: [1001],
      size, sourcePaths: ['/pure/Anime/' + name], coverage: [{ episodeId: 1001, start, end }],
    });
    const shoko = { state: 'ok', complete: true, shokoEpisodeId: 555, shokoSeriesId: 99,
      files: [file(51, 5, 'one.mkv', 0, 50), file(52, 6, 'two.mkv', 50, 100),
        ...alternateFiles.map(({ fileId, name, start, end }) => file(fileId, 5, name, start, end))],
    };
    const plex = { state: 'ok', complete: true, parts: [native, z.x.card.Media[1]].flatMap(media =>
      media.Part.map((part, partIndex) => ({
        libraryId: 102, ratingKey: 500, mediaId: media.id, partId: part.id,
        partIndex, partCount: media.Part.length, size: part.size, plexPath: part.file,
        cardType: 'episode', itemGuid: z.x.card.guid, showGuid: z.x.card.grandparentGuid,
      }))) };
    const inventory = openShokoInventoryLedger(z.x.config.dbPath);
    try {
      const expectedVersion = inventory.getWitnessVersion();
      const options = { shoko, plex, publicLibraryIds: [102], shokoMount: z.x.config.shokoMount,
        plexMount: z.x.config.plexMount,
        onMetadataContradiction: contradiction => inventory.withdrawContradictedProofs({
          ...contradiction, target, expectedVersion, observedMs: 700,
        }),
      };
      assert.equal((await observeKnownCardAvailability({ ...options,
        target: { ...target, fileId: 51 } })).state, 'available');
      assert.deepEqual(await observeKnownCardAvailability({ ...options,
        target: { ...target, fileId: 53 } }), { state: 'held', reason: 'partial_episode' });
    } finally { inventory.close(); }
    assert.deepEqual(snapshot(z).fileProofs, [1001]);
    assert.deepEqual(await (await client(z)).counts(), { detail: 1, library: 1 });
  } finally { await z.finish(); }
});

function pauseProviderResponse(z, fetchImpl, pathname, transform) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  z.x.config.fetchImpl = async (url, init) => {
    if (!isShokoRead(url, pathname)) return fetchImpl(url, init);
    z.x.config.fetchImpl = fetchImpl;
    const response = await transform(await fetchImpl(url, init));
    entered.resolve();
    await release.promise;
    return response;
  };
  return {
    release: release.resolve,
    untilEntered: pending => Promise.race([entered.promise,
      pending.then(() => assert.fail('observation finished before entering the provider gate'))]),
  };
}

for (const older of ['gap', 'positive']) {
  test('the newer matching ' + (older === 'gap' ? 'positive survives an older gap' : 'gap prevents an older positive'), async () => {
    const z = await setup({ guidProbe: false });
    let peer, gate, pending;
    try {
      await seedBackfill(z);
      const api = await client(z);
      const fetchImpl = z.x.config.fetchImpl;
      peer = await z.openPeer(fetchImpl);
      const search = await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
      assert.equal(search.statusCode, 200, search.body);
      const peerApi = await client({ s: peer, headers: z.headers });
      assert.deepEqual(snapshot(z).fileProofs, [1001]);
      assert.deepEqual(snapshot(z).titleProofs, []);
      const titleService = older === 'gap' ? peer : z.s;
      const titleApi = older === 'gap' ? peerApi : api;
      z.clock(700);
      await titleApi.start();
      assert.equal((await titleService.tickTitleCheck()).state, 'page_loaded');

      if (older === 'gap') {
        gate = pauseProviderResponse(z, fetchImpl, episodePath(1001), async response => {
          const old = await response.json();
          old.Files[1].Release.CrossReferences[0].PercentageStart = 60;
          return Response.json(old);
        });
        pending = api.availability();
        await gate.untilEntered(pending);
        z.clock(800);
        assert.equal((await titleService.tickTitleCheck()).result, 'available');
        assert.deepEqual(snapshot(z).titleProofs.map(row => row.checked_ms), [800]);
        gate.release();
        await pending;
        assert.deepEqual(snapshot(z).titleProofs.map(row => row.checked_ms), [800]);
        assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
      } else {
        gate = pauseProviderResponse(z, fetchImpl, '/api/v3/File/52', response => response);
        pending = titleService.tickTitleCheck();
        await gate.untilEntered(pending);
        z.clock(800);
        z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
        assert.equal((await peerApi.availability()).state, 'unknown');
        assert.deepEqual(snapshot(z).fileProofs, []);
        gate.release();
        assert.notEqual((await pending).result, 'available');
        assert.deepEqual(snapshot(z).titleProofs, []);
        assert.equal((await api.progress()).checkedCount, 0);
        assert.deepEqual(await api.counts(), { detail: 0, library: 0 });
      }
    } finally {
      gate?.release();
      if (pending) await pending.catch(() => {});
      try { await peer?.close(); } finally { await z.finish(); }
    }
  });
}

test('all three durable ledgers reject a previously verified multipart witness after a matching gap', async () => {
  const z = await setup({ guidProbe: false });
  let queue, titles, proofs;
  try {
    shareFilesWithSecondEpisode(z);
    await seedBackfill(z);
    const api = await client(z);
    const dbPath = z.x.config.dbPath;
    queue = openDirectAvailabilityQueue(dbPath);
    titles = openTitleCheckLedger(dbPath, { requireProof: true });
    proofs = openFileProofLedger(dbPath, { positiveLifetimeMs: 1_800_000, now: () => 800 });

    const target = { anidbId: 42, episodeId: 1001 };
    const db = new DatabaseSync(dbPath);
    let parts;
    try {
      parts = JSON.parse(db.prepare('SELECT components_json FROM file_availability_proofs WHERE episode_id=1001')
        .get().components_json);
    } finally { db.close(); }
    const proof = { ...parts[0], parts, observationVersion: queue.getWitnessVersion() };
    const sources = parts.map(part => ({ fileId: part.fileId, updated: part.sourceUpdated,
      observedMs: part.sourceObservedMs, metadataVersion: part.metadataVersion }));
    const revision = { source: sources[0], sources,
      card: { observedMs: parts[0].cardObservedMs, identitySignature: parts[0].cardSignature } };
    await api.start();
    assert.equal((await z.s.tickTitleCheck()).state, 'page_loaded');
    const titleClaim = titles.claimNext({ nowMs: 600 });
    const directClaim = queue.claimNext({ nowMs: 600 });
    assert.equal(titleClaim.episodeId, 1001);
    assert.deepEqual(directClaim.target, target);
    assert.deepEqual(snapshot(z).titleProofs, []);

    z.clock(800);
    z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
    assert.equal((await api.availability()).state, 'unknown');
    const conflict = { state: 'held', reason: 'source_generation_changed' };
    assert.deepEqual(proofs.observeGuarded({ ...target, proof, checkedMs: 800, revision }), conflict);
    assert.deepEqual(titles.recordTarget({ claim: titleClaim, status: 'available', proof, checkedMs: 800 }), conflict);
    assert.deepEqual(queue.recordResult({ claim: directClaim, state: 'available', proof, checkedMs: 800 }), conflict);
    assert.deepEqual(snapshot(z).fileProofs, [1002]);
    assert.deepEqual(snapshot(z).titleProofs, []);
    assert.deepEqual(snapshot(z).directProofs, []);
    assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
  } finally {
    proofs?.close();
    titles?.close();
    queue?.close();
    await z.finish();
  }
});

test('a scoped gap does not revoke an in-flight title claim for a different episode', async () => {
  const z = await setup({ guidProbe: false });
  let peer, gate, pending;
  try {
    shareFilesWithSecondEpisode(z);
    await seedBackfill(z);
    const api = await client(z);
    const fetchImpl = z.x.config.fetchImpl;
    peer = await z.openPeer(fetchImpl);
    const search = await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
    assert.equal(search.statusCode, 200, search.body);
    const peerApi = await client({ s: peer, headers: z.headers });
    await api.start();
    for (let i = 0; i < 3; i++) await z.s.tickTitleCheck();
    assert.deepEqual(snapshot(z).titleProofs.map(row => row.episode_id), [1001, 1002]);

    z.clock(700);
    await api.start();
    assert.equal((await z.s.tickTitleCheck()).state, 'page_loaded');
    assert.equal((await z.s.tickTitleCheck()).episodeId, 1001);
    gate = pauseProviderResponse(z, fetchImpl, '/api/v3/File/52', response => response);
    pending = z.s.tickTitleCheck();
    await gate.untilEntered(pending);
    z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
    assert.equal((await peerApi.availability()).state, 'unknown');
    gate.release();
    assert.deepEqual(await pending, { state: 'target_checked', anidbId: 42, episodeId: 1002, result: 'available' });
    assert.deepEqual(snapshot(z).titleProofs.map(row => row.episode_id), [1002]);
    assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
  } finally {
    gate?.release();
    if (pending) await pending.catch(() => {});
    try { await peer?.close(); } finally { await z.finish(); }
  }
});

function fileCoversSecondEpisode(z, fileId) {
  // Episode 1002 has an independently complete Plex version using a file
  // which is also one member of episode 1001's sequential Media.
  const part=z.x.card.Media[0].Part[z.x.files.findIndex(file=>file.ID===fileId)];
  z.x.card.Media.push({id:760,Part:[{...part,id:960}]});
  for (const file of z.x.files) {
    const refs = file.Release.CrossReferences;
    const links = file.SeriesIDs[0].EpisodeIDs;
    if (file.ID === fileId) {
      const second = refs.find(ref => ref.AnidbEpisodeID === 1002);
      Object.assign(second, { PercentageStart: 0, PercentageEnd: 100 });
    } else {
      file.Release.CrossReferences = refs.filter(ref => ref.AnidbEpisodeID !== 1002);
      file.SeriesIDs[0].EpisodeIDs = links.filter(link => link.AniDB !== 1002);
    }
  }
}

async function replacementPathResponse(response) {
  const file = await response.json();
  file.Locations[0].AbsolutePath = '/pure/Anime/replacement.mkv';
  return Response.json(file);
}

for (const newerProof of ['multipart', 'scalar']) {
  test('a newer cross-episode ' + newerProof + ' title proof protects the shared file from a stale retirement', async () => {
    const z = await setup({ guidProbe: false });
    let peer, gate, pending;
    try {
      shareFilesWithSecondEpisode(z);
      if (newerProof === 'scalar') fileCoversSecondEpisode(z, 52);
      await seedBackfill(z);
      const api = await client(z);
      const fetchImpl = z.x.config.fetchImpl;
      peer = await z.openPeer(fetchImpl);
      const search = await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
      assert.equal(search.statusCode, 200, search.body);
      await api.start();
      assert.equal((await z.s.tickTitleCheck()).state, 'page_loaded');
      z.clock(700);
      assert.equal((await z.s.tickTitleCheck()).episodeId, 1001);
      assert.deepEqual(snapshot(z).fileProofs, [1001, 1002]);
      assert.deepEqual(snapshot(z).titleProofs.map(row => row.episode_id), [1001]);

      gate = pauseProviderResponse(z, fetchImpl, '/api/v3/File/52', replacementPathResponse);
      pending = api.availability();
      await gate.untilEntered(pending);
      z.clock(800);
      assert.deepEqual(await peer.tickTitleCheck(),
        { state: 'target_checked', anidbId: 42, episodeId: 1002, result: 'available' });
      const before = snapshot(z);
      assert.deepEqual(before.titleProofs.map(row => row.checked_ms), [700, 800]);
      gate.release();
      await pending;
      assert.deepEqual(snapshot(z), before);
      assert.deepEqual(await api.counts(), { detail: 2, library: 2 });

      z.s.acceptShokoEvent('file:deleted', [{ FileID: 52 }]);
      assert.deepEqual(snapshot(z).fileProofs, []);
      assert.deepEqual(snapshot(z).titleProofs, []);
      assert.equal(snapshot(z).files.find(row => row.file_id === 52).state, 'unverified');
    } finally {
      gate?.release();
      if (pending) await pending.catch(() => {});
      try { await peer?.close(); } finally { await z.finish(); }
    }
  });
}

function readScalarProof(dbPath, episodeId) {
  const db = new DatabaseSync(dbPath);
  try {
    const current = db.prepare(`SELECT p.file_id AS fileId, p.library_id AS libraryId, p.rating_key AS ratingKey,
        p.part_id AS partId, pc.candidate_key AS storageKey, f.updated, f.observed_ms AS sourceObservedMs,
        c.identity_signature AS identitySignature, c.observed_ms AS cardObservedMs
      FROM file_availability_proofs p JOIN shoko_inventory_files f ON f.file_id=p.file_id
      JOIN plex_card_observations c ON c.library_id=p.library_id AND c.rating_key=p.rating_key
      JOIN plex_part_candidates pc ON pc.library_id=p.library_id AND pc.rating_key=p.rating_key AND pc.part_id=p.part_id
      WHERE p.episode_id=? AND p.components_json IS NULL`).get(episodeId);
    assert.ok(current, 'the prior backfill should have persisted a scalar witness');
    const { fileId, libraryId, ratingKey, partId, storageKey, updated, sourceObservedMs,
      identitySignature, cardObservedMs } = current;
    return { proof: { fileId, libraryId, ratingKey, partId, storageKey },
      revision: { source: { updated, observedMs: sourceObservedMs },
        card: { identitySignature, observedMs: cardObservedMs } } };
  } finally { db.close(); }
}

for (const publisher of ['guarded file', 'unguarded file', 'direct', 'unrelated guarded file']) {
  test('file-wide provider retirement respects a newer ' + publisher + ' scalar publication', async () => {
    const z = await setup({ guidProbe: false });
    let gate, pending, ledger;
    try {
      const unrelated = publisher.startsWith('unrelated');
      shareFilesWithSecondEpisode(z);
      fileCoversSecondEpisode(z, unrelated ? 51 : 52);
      await seedBackfill(z);
      const api = await client(z);
      assert.deepEqual(snapshot(z).fileProofs, [1001, 1002]);
      const dbPath = z.x.config.dbPath;
      const { proof, revision } = readScalarProof(dbPath, 1002);
      assert.equal(proof.fileId, unrelated ? 51 : 52);
      const target = { anidbId: 42, episodeId: 1002 };
      const fetchImpl = z.x.config.fetchImpl;
      if (unrelated) {
        await writeFile(path.join(z.x.root, 'Anime', 'replacement.mkv'), 'newvid');
        z.x.files[1].Locations[0].AbsolutePath = '/pure/Anime/replacement.mkv';
      }
      z.clock(700);
      gate = pauseProviderResponse(z, fetchImpl, '/api/v3/File/52', replacementPathResponse);
      // For a genuine replacement the episode response is an older snapshot
      // of otherwise valid evidence, as it can be before the file read.
      if (unrelated) {
        const readPaused = z.x.config.fetchImpl;
        const old = structuredClone(z.x.files);
        old[1].Locations[0].AbsolutePath = '/pure/Anime/two.mkv';
        z.x.config.fetchImpl = (url, init) => isShokoRead(url, episodePath(1001))
          ? Response.json({ IDs: { ID: 555, ParentSeries: 99, AniDB: 1001 }, Files: old })
          : readPaused(url, init);
      }
      pending = api.availability();
      await gate.untilEntered(pending);
      z.clock(800);
      if (publisher === 'direct') {
        ledger = openDirectAvailabilityQueue(dbPath);
        const [claim] = ledger.claimAssociated({ targets: [target], nowMs: 800 });
        assert.deepEqual(ledger.recordResult({ claim, state: 'available', proof, checkedMs: 800 }), { state: 'recorded' });
      } else {
        ledger = openFileProofLedger(dbPath, { positiveLifetimeMs: 1_800_000, now: () => 800 });
        const saved = publisher === 'unguarded file'
          ? ledger.observe({ ...target, proof, checkedMs: 800 })
          : ledger.observeGuarded({ ...target, proof, revision, checkedMs: 800 });
        assert.deepEqual(saved, { state: 'recorded' });
      }
      const before = snapshot(z);
      gate.release();
      await pending;
      const after = snapshot(z);
      if (unrelated) {
        assert.deepEqual(after.fileProofs, [1002]);
        assert.equal(after.files.find(row => row.file_id === 52).state, 'unverified');
        assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
      } else {
        assert.deepEqual(after, before);
        assert.deepEqual(await api.counts(), { detail: 2, library: 2 });
      }
    } finally {
      gate?.release();
      if (pending) await pending.catch(() => {});
      ledger?.close();
      await z.finish();
    }
  });
}

test('a newer scoped withdrawal prevents an older file-wide retirement of the same witness', async () => {
  const z = await setup({ guidProbe: false });
  let peer, gate, pending, inventory;
  try {
    shareFilesWithSecondEpisode(z);
    await seedBackfill(z);
    inventory = openShokoInventoryLedger(z.x.config.dbPath);
    const expectedVersion = inventory.getWitnessVersion();
    const db = new DatabaseSync(z.x.config.dbPath);
    let parts;
    try {
      parts = JSON.parse(db.prepare('SELECT components_json FROM file_availability_proofs WHERE episode_id=1001')
        .get().components_json);
    } finally { db.close(); }
    const api = await client(z);
    const fetchImpl = z.x.config.fetchImpl;
    peer = await z.openPeer(fetchImpl);
    const search = await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
    assert.equal(search.statusCode, 200, search.body);
    const peerApi = await client({ s: peer, headers: z.headers });
    z.clock(700);
    gate = pauseProviderResponse(z, fetchImpl, '/api/v3/File/52', replacementPathResponse);
    pending = api.availability();
    await gate.untilEntered(pending);
    z.clock(800);
    z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
    assert.equal((await peerApi.availability()).state, 'unknown');
    const before = snapshot(z);
    assert.deepEqual(before.fileProofs, [1002]);
    gate.release();
    assert.equal((await pending).state, 'unknown');
    assert.deepEqual(snapshot(z), before);
    assert.deepEqual(inventory.withdrawContradictedProofs({
      target: { anidbId: 42, episodeId: 1001 }, parts, changedFileId: 52, expectedVersion, observedMs: 800,
    }), { state: 'held', reason: 'source_generation_changed' });
    assert.deepEqual(snapshot(z), before);
    assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
  } finally {
    gate?.release();
    if (pending) await pending.catch(() => {});
    inventory?.close();
    try { await peer?.close(); } finally { await z.finish(); }
  }
});
function assertPositiveEpisodes(z, ids) {
  const { fileProofs, directProofs, titleProofs } = snapshot(z);
  assert.deepEqual(fileProofs, ids, 'file proofs');
  assert.deepEqual(directProofs, ids, 'direct proofs');
  assert.deepEqual(titleProofs.map(row => row.episode_id), ids, 'title proofs');
}

test('a changed checksum on a user-linked file prevents range-only change delivery', async () => {
  const z = await setup();
  const inventory = openShokoInventoryLedger(z.x.config.dbPath);
  try {
    shareFilesWithSecondEpisode(z);
    const file = z.x.files[1];
    Object.assign(file.Release, { ProviderName: 'User', ID: null, ReleaseURI: null });
    const save = async observedMs => {
      const { item } = await readShokoOneFile({ baseUrl: z.x.config.shokoBaseUrl, apiKey: 'synthetic',
        fileId: 52, includePaths: true, fetchImpl: z.x.config.fetchImpl });
      assert.equal(inventory.recordFileObservation({ item, observedMs }).state, 'recorded_file');
      const events = [];
      inventory.deliverPendingChanges({ handle: event => { events.push(event); } });
      assert.equal(events.length, 1);
      return events[0];
    };
    await save(700);
    file.Hashes[0].Value = 'F'.repeat(32);
    file.Release.CrossReferences[0].PercentageStart = 60;
    const change = await save(800);
    assert.equal(change.affectedPairs, undefined, 'replacement must invalidate every linked target');
  } finally {
    inventory.close();
    await z.finish();
  }
});

async function loopbackAvailability(z, episodeId = 1001) {
  const app = z.s.app;
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
  const url = new URL('/api/catalogue/42/episodes/' + episodeId + '/availability?kind=series',
    'http://127.0.0.1:' + app.server.address().port);
  const response = await fetch(url, { headers: z.headers });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body);
}

for (const change of ['range', 'range without live read', 'path', 'incomplete ranges', 'legacy signature', 'legacy missing release']) {
  test('ordinary targeted refresh scopes ' + change + ' through delivery and reopen', async () => {
    const z = await setup({ guidProbe: false });
    try {
      shareFilesWithSecondEpisode(z);
      fileCoversSecondEpisode(z, 52);
      const api = await client(z);
      await seedBackfill(z);
      await api.start();
      for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
      for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
      assertPositiveEpisodes(z, [1001, 1002]);
      const file = z.x.files[1];
      if (change.startsWith('legacy')) {
        const db = new DatabaseSync(z.x.config.dbPath);
        // Recreate the deployed signature-only table with its actual stored digest.
        db.exec('CREATE TEMP TABLE old_signatures AS SELECT file_id,signature FROM shoko_file_metadata_signatures');
        db.exec('DROP TABLE shoko_file_metadata_signatures');
        db.exec('CREATE TABLE shoko_file_metadata_signatures(file_id INTEGER PRIMARY KEY,signature TEXT NOT NULL) STRICT');
        db.exec('INSERT INTO shoko_file_metadata_signatures SELECT * FROM old_signatures');
        db.close();
      }
      await z.reopen();
      z.clock(700);
      const scoped = change.startsWith('range');
      if (change === 'legacy missing release') delete file.Release.CrossReferences;
      else if (change === 'path') file.Locations[0].AbsolutePath = '/pure/Anime/replacement.mkv';
      else file.Release.CrossReferences[0].PercentageStart = change === 'incomplete ranges' ? -1 : 60;
      if (change === 'range') {
        assert.equal((await loopbackAvailability(z, 1001)).state, 'unknown');
        assertPositiveEpisodes(z, [1002]);
      }
      assert.equal((await z.s.refreshShokoFile(52)).state, 'recorded_file');
      const retained = scoped ? [1002] : [];
      assertPositiveEpisodes(z, retained);
      await z.reopen();
      assertPositiveEpisodes(z, retained);
      const reopened = await client(z);
      assert.deepEqual(await reopened.counts(), { detail: retained.length, library: retained.length });
      if (scoped) assert.equal((await loopbackAvailability(z, 1002)).state, 'available');
    } finally { await z.finish(); }
  });
}

for (const guidProbe of [false, true]) {
  for (const event of ['selected file', 'unrelated file', 'selected card', 'unrelated card']) {
    test('scalar HTTP read fences ' + event + ' deletion with GUID lookup=' + guidProbe, async () => {
      const z = await setup({ guidProbe });
      try {
        shareFilesWithSecondEpisode(z);
        fileCoversSecondEpisode(z, 52);
        await seedBackfill(z);
        assert.equal((await loopbackAvailability(z, 1002)).state, 'available');
        z.clock(700);
        const fetchImpl = z.x.config.fetchImpl;
        let cardReads = 0;
        z.x.config.fetchImpl = async (url, init) => {
          const response = await fetchImpl(url, init);
          if (url.pathname === '/library/metadata/500' && ++cardReads === (guidProbe ? 2 : 1)) {
            if (event.endsWith('file')) {
              z.s.acceptShokoEvent('file:deleted', [{ FileID: event === 'selected file' ? 52 : 99 }]);
            } else {
              const index = openPlexCardIndex(z.x.config.dbPath);
              try {
                const result = index.forgetCard({ libraryId: 102,
                  ratingKey: event === 'selected card' ? 500 : 999, observedMs: 700 });
                assert.equal(result.state, event === 'selected card' ? 'card_forgotten' : 'card_absent');
              } finally { index.close(); }
            }
          }
          return response;
        };
        const result = await loopbackAvailability(z, 1002);
        assert.equal(cardReads, guidProbe ? 2 : 1);
        assert.equal(result.state, event.startsWith('selected') ? 'unknown' : 'available');
        if (event.endsWith('file')) assert.equal((await loopbackAvailability(z, 1002)).state, result.state);
      } finally { await z.finish(); }
    });
  }
}

test('a GUID scalar recheck rejects an older provider revision after a concurrent gap', async () => {
  const z = await setup();
  let peer;
  try {
    shareFilesWithSecondEpisode(z);
    fileCoversSecondEpisode(z, 52);
    await seedFiles(z);
    await z.s.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
    const api = await client(z);
    assert.equal((await api.availability(1002)).state, 'available');

    const fetchImpl = z.x.config.fetchImpl;
    peer = await z.openPeer(fetchImpl);
    const search = await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
    assert.equal(search.statusCode, 200, search.body);
    const peerApi = await client({ s: peer, headers: z.headers });
    const original = z.x.files[1];
    const newer = structuredClone(original);
    newer.Updated = '2026-11-24T00:00:00Z';
    newer.Release.CrossReferences[0].PercentageStart = 60;
    let cardReads = 0;
    let gap;
    z.clock(700);
    z.x.config.fetchImpl = async (url, init) => {
      const response = await fetchImpl(url, init);
      if (url.hostname === 'plex' && url.pathname === '/library/metadata/500' && ++cardReads === 2) {
        // The scalar request has already captured its episode snapshot.
        z.x.files[1] = newer;
        try { gap = await peerApi.availability(); }
        finally { z.x.files[1] = original; }
      }
      return response;
    };

    const delayed = await api.availability(1002);
    assert.equal(cardReads, 2);
    assert.equal(gap?.state, 'unknown');
    const inventory = openShokoInventoryLedger(z.x.config.dbPath);
    try { assert.equal(inventory.getProviderRevision(52), newer.Updated); }
    finally { inventory.close(); }
    assert.equal(delayed.state, 'unknown');
  } finally {
    await peer?.close();
    await z.finish();
  }
});

async function addAlternateMedia(z) {
  const secondary = structuredClone(z.x.files);
  const secondaryMedia = structuredClone(z.x.card.Media[0]);
  secondaryMedia.id = 701;
  for (const [i, file] of secondary.entries()) {
    const name = ['three.mkv', 'four.mkv'][i];
    await writeFile(path.join(z.x.root, 'Anime', name), ['other', 'others'][i]);
    const hash = ['C', 'D'][i].repeat(32);
    file.ID += 2;
    file.Hashes[0].Value = hash;
    file.Release.Hashes[0].Value = hash;
    file.Release.ID = 'anidb://' + hash + '+' + file.Size;
    file.Release.ReleaseURI = 'https://anidb.net/file/' + (802 + i);
    Object.assign(file.Locations[0], { FileID: file.ID, AbsolutePath: '/pure/Anime/' + name });
    Object.assign(secondaryMedia.Part[i], { id: 902 + i, file: '/source-pure/Anime/' + name });
  }
  z.x.card.Media.push(secondaryMedia);
  const fetchImpl = z.x.config.fetchImpl;
  z.x.config.fetchImpl = (url, init) => {
    const file = secondary.find(file => isShokoRead(url, '/api/v3/File/' + file.ID));
    return file ? Response.json(file) : fetchImpl(url, init);
  };
  for (const file of secondary) assert.equal((await z.s.refreshShokoFile(file.ID)).state, 'recorded_file');
  return secondary;
}

function omitMultipartComponent(z, evidence = 'confirmed') {
  const fetchImpl = z.x.config.fetchImpl;
  const omitted = structuredClone(z.x.files[1]);
  omitted.Updated = evidence === 'older' ? '2026-11-22T00:00:00Z' : '2026-11-24T00:00:00Z';
  omitted.SeriesIDs = [];
  if (evidence !== 'discordant release references') omitted.Release.CrossReferences = [];
  if (evidence === 'missing release references') delete omitted.Release;
  if (evidence === 'malformed release references') omitted.Release.CrossReferences = [{}];
  if (['discordant User reference', 'consistent User reference'].includes(evidence)) {
    const survivingEpisode = evidence === 'consistent User reference';
    if (survivingEpisode) omitted.SeriesIDs = [{
      ...z.x.files[1].SeriesIDs[0], EpisodeIDs: [{ ID: 556, AniDB: 1002 }],
    }];
    omitted.Release = {
      ...omitted.Release, ProviderName: 'User', ID: null,
      CrossReferences: [{ ...z.x.files[1].Release.CrossReferences[0],
        AnidbAnimeID: null, AnidbEpisodeID: survivingEpisode ? 1002 : 1001 }],
    };
  }
  z.x.config.fetchImpl = async (url, init) => {
    if (isShokoRead(url, episodePath(1001))) {
      const response = await fetchImpl(url, init);
      const body = await response.json();
      body.Files = body.Files.filter(file => file.ID !== omitted.ID);
      if (evidence === 'partial episode') body.Files.push({ ID: omitted.ID, IsIgnored: false });
      return Response.json(body);
    }
    if (isShokoRead(url, '/api/v3/File/' + omitted.ID)) {
      if (evidence === 'file unavailable') return new Response(null, { status: 503 });
      if (evidence === 'file still linked') return fetchImpl(url, init);
      if (evidence === 'partial file') delete omitted.SeriesIDs;
      if (evidence === 'partial file summary') return Response.json({
        ID: omitted.ID, Updated: omitted.Updated, SeriesIDs: [],
      });
      return Response.json(omitted);
    }
    return fetchImpl(url, init);
  };
}

for (const guidProbe of [true, false]) {
  test('a confirmed omitted component withdraws saved proofs through lookup ' + (guidProbe ? 'GUID' : 'index'), async () => {
    const z = await setup({ guidProbe });
    try {
      await seedBackfill(z);
      const api = await client(z);
      await api.start();
      for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
      for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
      const before = snapshot(z);
      assert.deepEqual(before.fileProofs, [1001]);
      assert.deepEqual(before.directProofs, [1001]);
      assert.equal(before.titleProofs.length, 1);
      omitMultipartComponent(z);
      z.clock(700);
      assert.equal((await api.availability()).state, 'unknown');
      assert.deepEqual(await api.counts(), { detail: 0, library: 0 });
      const after = snapshot(z);
      assert.deepEqual(after.fileProofs, []);
      assert.deepEqual(after.directProofs, []);
      assert.deepEqual(after.titleProofs, []);
      await z.reopen();
      assert.equal((await z.api()).state, 'unknown');
    } finally { await z.finish(); }
  });
}

for (const [guidProbe, evidence, identity, contradicted] of [
  [true, 'confirmed', 42, true], [false, 'confirmed', 42, true],
  [true, 'older', 42, false], [true, 'file unavailable', 42, false],
  [true, 'confirmed', 43, false],
]) {
  test(`Shoko no-local-episode corroborates exact multipart evidence ${guidProbe}/${evidence}/${identity}`, async () => {
    const z = await setup({ guidProbe });
    try {
      await seedBackfill(z);
      const api = await client(z);
      await api.start();
      for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
      for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
      const before = snapshot(z);
      assert.deepEqual(before.fileProofs, [1001]);
      assert.deepEqual(before.directProofs, [1001]);
      assert.equal(before.titleProofs.length, 1);
      omitMultipartComponent(z, evidence);
      const wrapped = z.x.config.fetchImpl;
      const fileReads = [];
      z.x.config.fetchImpl = (url, init) => {
        if (isShokoRead(url, episodePath(1001))) return new Response(null, { status: 404 });
        if (isShokoRead(url, '/api/v3/Episode/AniDB/1001')) return Response.json({ ID: 1001, AnimeID: identity });
        for (const { ID } of z.x.files) if (isShokoRead(url, `/api/v3/File/${ID}`)) fileReads.push(ID);
        return wrapped(url, init);
      };
      z.clock(700);
      assert.equal((await api.availability()).state, contradicted ? 'unknown' : 'available');
      assert.deepEqual(fileReads.sort(), identity === 42 ? [51, 52] : []);
      await z.reopen();
      assert.deepEqual(await z.counts(), contradicted ? { detail: 0, library: 0 } : { detail: 1, library: 1 });
      const after = snapshot(z);
      for (const field of ['fileProofs', 'directProofs', 'titleProofs']) {
        assert.deepEqual(after[field], contradicted ? [] : before[field]);
      }
    } finally { await z.finish(); }
  });
}

for (const evidence of ['partial episode', 'partial file', 'partial file summary',
  'file unavailable', 'file still linked', 'older', 'discordant release references',
  'missing release references', 'malformed release references', 'discordant User reference']) {
  test('an omitted component preserves saved proof with ' + evidence, async () => {
    const z = await setup();
    try {
      await seedBackfill(z);
      assert.deepEqual(await z.counts(), { detail: 1, library: 1 });
      omitMultipartComponent(z, evidence);
      z.clock(700);
      assert.equal((await z.api()).state, 'available');
      assert.deepEqual(await z.counts(), { detail: 1, library: 1 });
    } finally { await z.finish(); }
  });
}

test('an omitted component may retain a different episode with a uniquely matched User reference', async () => {
  const z = await setup();
  try {
    await seedBackfill(z);
    assert.deepEqual(await z.counts(), { detail: 1, library: 1 });
    omitMultipartComponent(z, 'consistent User reference');
    z.clock(700);
    assert.equal((await z.api()).state, 'unknown');
    assert.deepEqual(await z.counts(), { detail: 0, library: 0 });
  } finally { await z.finish(); }
});

test('omission can withdraw direct and title evidence when the file backfill is disabled', async () => {
  const z = await setup({ inventory: false });
  try {
    await seedFiles(z);
    const api = await client(z);
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
    const before = snapshot(z);
    assert.deepEqual(before.fileProofs, []);
    assert.deepEqual(before.directProofs, [1001]);
    assert.equal(before.titleProofs.length, 1);
    omitMultipartComponent(z);
    z.clock(700);
    assert.equal((await api.availability()).state, 'unknown');
    const after = snapshot(z);
    assert.deepEqual(after.directProofs, []);
    assert.deepEqual(after.titleProofs, []);
  } finally { await z.finish(); }
});

function readTitleWitness(z, historical = false) {
  const db = new DatabaseSync(z.x.config.dbPath);
  try {
    const receipt = db.prepare('SELECT checked_ms AS checkedMs, proof_json AS proofJson FROM title_check_positive_proofs').get();
    const parts = JSON.parse(receipt.proofJson);
    if (!historical) return { ...receipt, parts };
    // The v0.0.350 title writer retained only these witness fields.
    const legacy = parts.map(({ fileId, libraryId, ratingKey, partId, metadataVersion }) =>
      ({ fileId, libraryId, ratingKey, partId, metadataVersion }));
    const proofJson = JSON.stringify(legacy);
    db.prepare('UPDATE title_check_positive_proofs SET proof_json=?').run(proofJson);
    return { ...receipt, proofJson, parts: legacy };
  } finally { db.close(); }
}

for (const historical of [false, true]) {
  test('omission withdraws a ' + (historical ? 'historical' : 'current') + ' title-only proof', async () => {
    const z = await setup({ inventory: false });
    try {
      const api = await client(z);
      await api.start();
      for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
      const before = snapshot(z);
      assert.deepEqual(before.fileProofs, []);
      assert.deepEqual(before.directProofs, []);
      assert.equal(before.titleProofs.length, 1);
      assert.deepEqual(await api.counts(), { detail: 1, library: 0 });
      const { parts } = readTitleWitness(z, historical);
      omitMultipartComponent(z);
      z.clock(700);
      assert.equal((await api.availability()).state, 'unknown');
      assert.deepEqual(snapshot(z).titleProofs, []);
      assert.deepEqual(await api.counts(), { detail: 0, library: 0 });
      if (!historical) {
        assert.deepEqual(parts.map(({ mediaId, partIndex, partCount }) => [mediaId, partIndex, partCount]),
          [[700, 0, 2], [700, 1, 2]]);
        assert.ok(parts.every(part => typeof part.storageKey === 'string'));
      }
    } finally { await z.finish(); }
  });
}

test('a same-millisecond historical title publication supersedes an older omission read', async () => {
  const z = await setup({ inventory: false });
  let peer;
  try {
    const api = await client(z);
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    const first = readTitleWitness(z, true);
    peer = await z.openPeer(z.x.config.fetchImpl);
    await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
    await (await client({ s: peer, headers: z.headers })).start();
    assert.equal((await peer.tickTitleCheck()).state, 'page_loaded');
    omitMultipartComponent(z);
    const fetchImpl = z.x.config.fetchImpl;
    let published;
    z.x.config.fetchImpl = async (url, init) => {
      const response = await fetchImpl(url, init);
      if (!published && isShokoRead(url, '/api/v3/File/52')) {
        const result = await peer.tickTitleCheck();
        assert.equal(result.result, 'available');
        published = readTitleWitness(z, true);
      }
      return response;
    };
    assert.equal((await api.availability()).state, 'unknown');
    assert.deepEqual(published, first, 'the newer write has identical historical fields and time');
    assert.deepEqual(readTitleWitness(z), first);
    assert.deepEqual(await api.counts(), { detail: 1, library: 0 });
  } finally {
    try { await peer?.close(); } finally { await z.finish(); }
  }
});

test('a title-only proof with no inventory rejects an older exact-file omission after reopen', async () => {
  const z = await setup({ inventory: false });
  try {
    const api = await client(z);
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    const before = snapshot(z);
    assert.deepEqual(before.files, []);
    assert.deepEqual(before.fileProofs, []);
    assert.deepEqual(before.directProofs, []);
    assert.equal(before.titleProofs.length, 1);
    omitMultipartComponent(z, 'older');
    z.clock(700);
    await z.reopen();
    assert.equal((await z.api()).state, 'unknown');
    assert.deepEqual(snapshot(z).titleProofs, before.titleProofs);
    assert.deepEqual(await z.counts(), { detail: 1, library: 0 });
    assert.deepEqual(readTitleWitness(z).parts.map(part => part.sourceUpdated),
      ['2026-11-23T00:00:00Z', '2026-11-23T00:00:00Z']);
  } finally { await z.finish(); }
});

test('a current direct component revision protects a historical title proof from an older omission', async () => {
  const z = await setup({ inventory: false });
  try {
    assert.equal((await z.s.refreshShokoFile(51)).state, 'recorded_file');
    z.clock(600);
    const api = await client(z);
    await api.start();
    for (let i = 0; i < 4; i++) await z.s.tickTitleCheck();
    for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
    const title = readTitleWitness(z, true);
    const before = snapshot(z);
    assert.deepEqual(before.files.map(row => row.file_id), [51]);
    assert.deepEqual(before.fileProofs, []);
    assert.deepEqual(before.directProofs, [1001]);
    assert.equal(before.titleProofs.length, 1);
    const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
    try {
      const direct = db.prepare('SELECT proof_components_json FROM direct_availability_targets WHERE state=?').get('available');
      assert.equal(JSON.parse(direct.proof_components_json).find(part => part.fileId === 52).sourceUpdated,
        '2026-11-23T00:00:00Z');
    } finally { db.close(); }
    const fetchImpl = z.x.config.fetchImpl;
    omitMultipartComponent(z, 'older');
    z.clock(700);
    await z.reopen();
    assert.equal((await z.api()).state, 'unknown');
    assert.deepEqual(snapshot(z), before);
    assert.deepEqual(readTitleWitness(z), title);
    z.x.config.fetchImpl = fetchImpl;
    omitMultipartComponent(z);
    z.clock(800);
    assert.equal((await z.api()).state, 'unknown');
    assert.deepEqual(snapshot(z).titleProofs, []);
    assert.deepEqual(snapshot(z).directProofs, []);
  } finally { await z.finish(); }
});

test('an exact file observation during omission verification protects the saved witness', async () => {
  const z = await setup();
  let peer;
  try {
    await seedBackfill(z);
    peer = await z.openPeer(z.x.config.fetchImpl);
    omitMultipartComponent(z);
    const fetchImpl = z.x.config.fetchImpl;
    let refreshed = false;
    z.x.config.fetchImpl = async (url, init) => {
      const response = await fetchImpl(url, init);
      if (!refreshed && isShokoRead(url, '/api/v3/File/52')) {
        refreshed = true;
        assert.equal((await peer.refreshShokoFile(52)).state, 'recorded_file');
      }
      return response;
    };
    z.clock(700);
    assert.equal((await z.api()).state, 'available');
    assert.equal(refreshed, true);
    assert.deepEqual(await z.counts(), { detail: 1, library: 1 });
  } finally {
    try { await peer?.close(); } finally { await z.finish(); }
  }
});

test('a confirmed omitted component withdraws only its Media when another copy plays', async () => {
  const z = await setup({ guidProbe: false });
  try {
    const secondary = await addAlternateMedia(z);
    await seedBackfill(z);
    const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
    try {
      const saved = () => db.prepare('SELECT DISTINCT file_id FROM file_availability_proofs ORDER BY file_id')
        .all().map(row => row.file_id);
      assert.deepEqual(saved(), [51]);
      z.x.files.push(...secondary);
      omitMultipartComponent(z);
      z.clock(700);
      assert.equal((await z.api()).state, 'available');
      assert.deepEqual(saved(), []);
      z.clock(800);
      for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
      assert.deepEqual(saved(), [53]);
      assert.deepEqual(await z.counts(), { detail: 1, library: 1 });
    } finally { db.close(); }
  } finally { await z.finish(); }
});

test('a single omitted component withdraws every saved Media that depends on it', async () => {
  const z = await setup({ guidProbe: false });
  try {
    const [alternateFirst] = await addAlternateMedia(z);
    Object.assign(z.x.card.Media[1].Part[1], {
      file: z.x.card.Media[0].Part[1].file, size: z.x.card.Media[0].Part[1].size,
    });
    z.x.files.push(alternateFirst);
    await seedBackfill(z);
    for (let i = 0; i < 6; i++) await z.s.tickFileBackfill();
    const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
    try {
      const saved = () => db.prepare('SELECT DISTINCT file_id FROM file_availability_proofs ORDER BY file_id')
        .all().map(row => row.file_id);
      assert.deepEqual(saved(), [51, 53]);
      omitMultipartComponent(z);
      z.clock(700);
      assert.equal((await z.api()).state, 'unknown');
      assert.deepEqual(saved(), []);
    } finally { db.close(); }
  } finally { await z.finish(); }
});

test('a competing gap preserves the exact read budget for a complete file-centric Media', async () => {
  const z = await setup({ guidProbe: false });
  let observer, inventory;
  try {
    const [, alternate] = await addAlternateMedia(z);
    alternate.Release.CrossReferences[0].PercentageStart = 60;
    Object.assign(z.x.card.Media[1].Part[0], { file: z.x.card.Media[0].Part[0].file });
    z.x.files.push(alternate);
    await seedBackfill(z);
    inventory = openShokoInventoryLedger(z.x.config.dbPath);
    observer = createPlexAvailabilityService({ ...z.x.config,
      readSourceRevision: id => inventory.getFile(id),
      readProviderRevision: id => inventory.getProviderRevision(id),
      readWitnessVersion: () => inventory.getWitnessVersion(),
      onMetadataContradiction: input => inventory.withdrawContradictedProofs({ ...input, observedMs: 700 }),
    });
    const candidate = await readShokoFileCandidate({ baseUrl: z.x.config.shokoBaseUrl,
      apiKey: 'synthetic', fileId: 51, fetchImpl: z.x.config.fetchImpl });
    const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
    assert.deepEqual(await observer.observeFileCandidate({
      candidate: { ...candidate, updated: '2026-11-22T00:00:00Z' }, target,
    }), { state: 'unknown', reason: 'source_generation_changed' });
    const budget = { cardReads: 0, physicalProbes: 0, sourceReads: 6 };
    const result = await observer.observeFileCandidate({ candidate, target, budget });
    assert.equal(result.state, 'available');
    assert.equal(result.proof.mediaId, 700);
    assert.equal(budget.sourceReads, 8);
    assert.equal(budget.gapSourceReads, 2);
  } finally {
    observer?.close();
    inventory?.close();
    await z.finish();
  }
});

test('unscoped HTTP read retires a fully observed gapped Media while returning the healthy Media', async () => {
  const z = await setup({ guidProbe: false });
  try {
    const secondary = await addAlternateMedia(z);
    await seedBackfill(z);
    const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
    try {
      const saved = () => db.prepare('SELECT DISTINCT file_id FROM file_availability_proofs ORDER BY file_id')
        .all().map(row => row.file_id);
      const api = await client(z);
      assert.deepEqual(saved(), [51]);
      z.x.files.push(...secondary);
      z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
      z.clock(700);
      assert.equal((await loopbackAvailability(z)).state, 'available');
      assert.deepEqual(saved(), [], 'the cached Media 700 lost its full coverage');
      z.clock(800);
      for (let i = 0; i < 4; i++) await z.s.tickDirectAvailability();
      assert.deepEqual(saved(), [53], 'the healthy Media 701 has its own verified witness');
      assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
      z.s.acceptShokoEvent('file:deleted', [{ FileID: 54 }]);
      z.x.files.splice(2);
      assert.deepEqual(saved(), []);
      assert.deepEqual(await api.counts(), { detail: 0, library: 0 });
      assert.equal((await loopbackAvailability(z)).state, 'unknown');
    } finally { db.close(); }
  } finally { await z.finish(); }
});

for (const boundary of ['newer proof', 'logout']) {
  test('unscoped mixed Media read preserves the gapped witness after ' + boundary, async () => {
    const z = await setup({ guidProbe: false });
    let peer;
    try {
      const secondary = await addAlternateMedia(z);
      await seedBackfill(z);
      const original = z.x.config.fetchImpl;
      if (boundary === 'newer proof') {
        peer = await z.openPeer(original);
        await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
        await (await client({ s: peer, headers: z.headers })).start();
        assert.equal((await peer.tickTitleCheck()).state, 'page_loaded');
      }
      const stale = structuredClone([...z.x.files, ...secondary]);
      stale[1].Release.CrossReferences[0].PercentageStart = 60;
      let cardRead = false;
      z.x.config.fetchImpl = async (url, init) => {
        if (isShokoRead(url, episodePath(1001))) {
          return Response.json({ IDs: { ID: 555, ParentSeries: 99, AniDB: 1001 }, Files: stale });
        }
        const response = await original(url, init);
        if (url.pathname === '/library/metadata/500' && !cardRead) {
          cardRead = true;
          z.clock(800);
          if (peer) assert.equal((await peer.tickTitleCheck()).result, 'available');
          else {
            const session = await z.s.app.inject({ url: '/api/session', headers: z.headers });
            const logout = await z.s.app.inject({ method: 'POST', url: '/api/logout',
              headers: { ...z.headers, origin: 'http://localhost:3000', 'x-negev-csrf': session.json().csrfToken },
              payload: { everywhere: false } });
            assert.equal(logout.statusCode, 204);
          }
        }
        return response;
      };
      z.clock(700);
      if (peer) {
        // The service result names B even when A's intervening publication
        // supersedes its observed gap. The HTTP display omits this file ID.
        const result = await z.s.observePublicTarget({ anidbId: 42, episodeId: 1001, kind: 'series' });
        assert.deepEqual(result, { state: 'available', fileId: 53, multipart: true });
        assert.deepEqual(snapshot(z).titleProofs.map(row => row.checked_ms), [800]);
      } else {
        const response = await z.s.app.inject({ url: '/api/catalogue/42/episodes/1001/availability?kind=series',
          headers: z.headers });
        assert.equal(response.statusCode, 401);
      }
      assert.equal(cardRead, true);
      assert.deepEqual(snapshot(z).fileProofs, [1001]);
    } finally {
      try { await peer?.close(); } finally { await z.finish(); }
    }
  });
}
