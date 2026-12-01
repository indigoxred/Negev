import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDirectAvailabilityQueue } from '../src/availability/direct-availability-queue.mjs';
import { openFileProofLedger } from '../src/availability/file-proof-ledger.mjs';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';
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
      payload: '{}',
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

async function seedFiles(z) {
  for (const fileId of [51, 52]) assert.equal((await z.s.refreshShokoFile(fileId)).state, 'recorded_file');
  z.clock(600);
}

async function seedBackfill(z) {
  await seedFiles(z);
  await z.s.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
  for (let i = 0; i < 6; i++) await z.s.tickFileBackfill();
}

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
