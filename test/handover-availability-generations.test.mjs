import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openShokoInventoryLedger } from '../src/availability/shoko-inventory-worker.mjs';
import { readShokoOneFile } from '../src/availability/shoko-one-file.mjs';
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

for (const { branch, pathname } of [
  { branch: 'episode', pathname: episodePath(1001) },
  { branch: 'file', pathname: '/api/v3/File/51' },
]) test('a stale ' + branch + ' response cannot withdraw evidence after an independent inventory refresh', async () => {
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
      await independentlyRefresh(z, fetchImpl, branch === 'episode' ? 52 : 51,
        branch === 'episode' ? 550 : 700);
      during = snapshot(z);
      return Response.json(stale);
    };
    const result = await api.availability();
    assert.ok(['available', 'unknown'].includes(result.state));
    assert.deepEqual(during.files.map(row => row.observed_ms), branch === 'episode' ? [500, 550] : [700, 500]);
    assert.deepEqual(snapshot(z), during);
    assert.deepEqual(await api.counts(), { detail: 1, library: 1 });
    assert.equal((await api.progress()).recentAvailableCount, 1);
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
