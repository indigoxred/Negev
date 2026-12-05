import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openPlexCardIndex } from '../src/availability/plex-card-index.mjs';
import { parsePlexCardParts } from '../src/availability/plex-item-parts.mjs';
import { setup } from './helpers/handover-multipart-harness.mjs';

const previous = '2026-11-23T00:00:00Z';
const advanced = '2026-11-24T00:00:00Z';
const target = { anidbId: 42, episodeId: 1001, kind: 'series' };
const playable = { detail: 1, library: 1 };
const unverified = { detail: 0, library: 0 };

async function seedProof(z, ids = [51, 52]) {
  for (const id of ids) {
    assert.equal((await z.s.refreshShokoFile(id)).state, 'recorded_file');
  }
  z.clock(600);
  await z.s.tickPublicPlexPage({ libraryId: 102, kind: 'episode' });
  for (let i = 0; i < 6; i++) await z.s.tickFileBackfill();
  assert.deepEqual(await z.counts(), playable);
}

function savedFileRevision(z, id) {
  const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
  try { return db.prepare('SELECT updated FROM shoko_inventory_files WHERE file_id=?').get(id).updated; }
  finally { db.close(); }
}

function savedPlayback(z) {
  const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT file_id AS fileId, verified_ms AS verifiedMs FROM file_availability_proofs ORDER BY file_id').all()
      .map(row => ({ ...row }));
  } finally { db.close(); }
}

for (const deferredBy of ['exact outage', 'read budget']) {
  test('inventory preserves original proof while waiting for exact metadata after ' + deferredBy, async () => {
    const z = await setup();
    try {
      const extras = deferredBy === 'read budget' ? Array.from({ length: 3 }, (_, i) => {
        const file = structuredClone(z.x.files[0]);
        file.ID = file.Locations[0].FileID = i + 1;
        return file;
      }) : [];
      const files = [...extras, ...z.x.files];
      const fetchImpl = z.x.config.fetchImpl;
      const exact = [];
      let unavailable = false;
      let observeReads = false;
      z.x.config.fetchImpl = (url, init) => {
        if (url.hostname === 'shoko' && url.pathname === '/api/v3/File') {
          return Response.json({ Total: files.length, List: files });
        }
        if (url.hostname === 'shoko' && url.pathname.startsWith('/api/v3/File/')) {
          const fileId = Number(url.pathname.split('/').at(-1));
          if (observeReads) exact.push(fileId);
          if (unavailable && fileId === 52) return new Response(null, { status: 503 });
          const extra = extras.find(file => file.ID === fileId);
          if (extra) return Response.json(extra);
        }
        return fetchImpl(url, init);
      };
      await seedProof(z, files.map(file => file.ID));
      z.clock(700);
      for (const file of files) file.Updated = advanced;
      observeReads = true;
      unavailable = deferredBy === 'exact outage';
      assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
      assert.deepEqual(exact.splice(0), unavailable ? [51, 52] : [1, 2, 3, 51]);
      assert.deepEqual(await z.counts(), playable);
      assert.equal(savedFileRevision(z, 52), previous);

      unavailable = false;
      await z.reopen();
      assert.deepEqual(await z.counts(), playable);
      z.clock(800);
      assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
      if (deferredBy === 'exact outage') {
        assert.deepEqual(exact, [], 'the inventory must wait for the recorded retry deadline');
        assert.equal(savedFileRevision(z, 52), previous);
        z.clock(300_700);
        assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
      }
      assert.deepEqual(exact, [52]);
      assert.equal(savedFileRevision(z, 52), advanced);
      assert.deepEqual(await z.counts(), playable);
      z.clock(1_800_601);
      assert.deepEqual(await z.counts(), unverified, 'exact metadata did not renew playback proof');
    } finally { await z.finish(); }
  });
}

for (const guidProbe of [false, true]) {
  test('confirmed Plex Part remap withdraws cached counts before HTTP fallback with GUID lookup=' + guidProbe, async () => {
    const z = await setup({ guidProbe });
    try {
      await seedProof(z);
      assert.equal((await z.api()).state, 'available');
      z.clock(700);
      await writeFile(path.join(z.x.root, 'Anime', 'remapped.mkv'), 'WRONG!');
      z.x.card.Media[0].Part[1].file = '/source-pure/Anime/remapped.mkv';
      assert.notEqual((await z.s.observePublicTarget(target)).state, 'available');
      assert.equal((await z.api()).state, 'unknown');
      assert.deepEqual(await z.counts(), unverified);

      await z.reopen();
      assert.equal((await z.api()).state, 'unknown');
      assert.deepEqual(await z.counts(), unverified);
    } finally { await z.finish(); }
  });
}

test('confirmed physical size mismatch withdraws cached proof while Plex reports the old size', async () => {
  const z = await setup({ guidProbe: false });
  try {
    await seedProof(z);
    z.clock(700);
    await writeFile(path.join(z.x.root, 'Anime', 'two.mkv'), 'this is a different length');
    assert.equal((await z.api()).state, 'unknown');
    assert.deepEqual(await z.counts(), unverified);
  } finally { await z.finish(); }
});

test('a temporarily unreadable Plex Part leaves the last verified playback result intact', async () => {
  const z = await setup({ guidProbe: false });
  try {
    await seedProof(z);
    z.clock(700);
    z.x.card.Media[0].Part[1].file = '/source-pure/Anime/temporarily-unavailable.mkv';
    assert.equal((await z.api()).state, 'available');
    assert.deepEqual(await z.counts(), playable);
    await z.reopen();
    assert.equal((await z.api()).state, 'available');
  } finally { await z.finish(); }
});

test('a deferred exact Shoko reply cannot overwrite a newer accepted change', async () => {
  const z = await setup();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let sweep;
  let peer;
  try {
    await seedProof(z);
    const fetchImpl = z.x.config.fetchImpl;
    peer = await z.openPeer(fetchImpl);
    let mode = 'unavailable';
    z.x.config.fetchImpl = async (url, init) => {
      if (url.hostname === 'shoko' && url.pathname === '/api/v3/File') {
        return Response.json({ Total: 2, List: z.x.files });
      }
      if (url.hostname === 'shoko' && url.pathname === '/api/v3/File/52') {
        if (mode === 'unavailable') return new Response(null, { status: 503 });
        if (mode === 'wait') {
          const reply = Response.json(z.x.files[1]);
          started.resolve();
          await resume.promise;
          return reply;
        }
      }
      return fetchImpl(url, init);
    };
    z.x.files[1].Updated = advanced;
    z.clock(700);
    assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
    assert.deepEqual(await z.counts(), playable);

    mode = 'wait';
    z.clock(300_700);
    sweep = z.s.tickShokoInventory();
    await Promise.race([started.promise, sweep.then(() =>
      assert.fail('the deferred exact read must start at its retry deadline'))]);
    mode = 'ready';
    const latest = '2026-11-25T00:00:00Z';
    z.x.files[1].Updated = latest;
    z.x.files[1].Release.CrossReferences[0].PercentageStart = 60;
    const refreshed = await peer.refreshShokoFile(52);
    assert.equal(refreshed.state, 'recorded_file', JSON.stringify(refreshed));
    resume.resolve();
    assert.equal((await sweep).state, 'recorded');
    assert.equal(savedFileRevision(z, 52), latest);
    assert.deepEqual(await z.counts(), unverified);
    await z.reopen();
    assert.deepEqual(await z.counts(), unverified);
  } finally {
    resume.resolve();
    await sweep?.catch(() => {});
    await peer?.close();
    await z.finish();
  }
});

test('deferred Shoko metadata rejects an exact reply older than the newest page hint', async () => {
  const z = await setup();
  try {
    await seedProof(z);
    const fetchImpl = z.x.config.fetchImpl;
    let page = structuredClone(z.x.files);
    let exact;
    z.x.config.fetchImpl = (url, init) => {
      if (url.hostname === 'shoko' && url.pathname === '/api/v3/File') {
        return Response.json({ Total: 2, List: page });
      }
      if (url.hostname === 'shoko' && url.pathname === '/api/v3/File/52') {
        return exact ? Response.json(exact) : new Response(null, { status: 503 });
      }
      return fetchImpl(url, init);
    };
    page[1].Updated = advanced;
    z.clock(700);
    assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
    const latest = '2026-11-25T00:00:00Z';
    exact = structuredClone(page[1]);
    page[1].Updated = latest;
    delete page[1].SeriesIDs;
    z.clock(300_700);
    assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
    assert.equal(savedFileRevision(z, 52), previous);
    assert.deepEqual(await z.counts(), playable);

    exact = { ...page[1], SeriesIDs: [], Release: { ...page[1].Release, CrossReferences: [] } };
    z.clock(600_700);
    assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
    assert.equal(savedFileRevision(z, 52), latest);
    assert.deepEqual(await z.counts(), unverified);
  } finally { await z.finish(); }
});

for (const change of ['explicit unlink', 'changed linked episode']) {
  test('a complete Shoko page supersedes the deferred recheck after ' + change, async () => {
    const z = await setup();
    try {
      await seedProof(z);
      const fetchImpl = z.x.config.fetchImpl;
      const page = structuredClone(z.x.files);
      z.x.config.fetchImpl = (url, init) => {
        if (url.hostname === 'shoko' && url.pathname === '/api/v3/File') {
          return Response.json({ Total: 2, List: page });
        }
        if (url.hostname === 'shoko' && url.pathname === '/api/v3/File/52') {
          return new Response(null, { status: 503 });
        }
        return fetchImpl(url, init);
      };
      page[1].Updated = advanced;
      z.clock(700);
      assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
      assert.deepEqual(await z.counts(), playable);

      const latest = '2026-11-25T00:00:00Z';
      page[1].Updated = latest;
      if (change === 'explicit unlink') page[1].SeriesIDs = [];
      else page[1].SeriesIDs[0].EpisodeIDs[0].AniDB = 1002;
      z.clock(800);
      assert.equal((await z.s.tickShokoInventory()).state, 'recorded');
      assert.equal(savedFileRevision(z, 52), latest);
      assert.deepEqual(await z.counts(), unverified);
      await z.reopen();
      assert.deepEqual(await z.counts(), unverified);
    } finally { await z.finish(); }
  });
}

test('withdrawing a changed Plex Part retains the original proof for a healthy Media on that card', async () => {
  const z = await setup();
  try {
    const alternateMedia = structuredClone(z.x.card.Media[0]);
    alternateMedia.id = 701;
    const alternateFiles = structuredClone(z.x.files);
    for (const [i, file] of alternateFiles.entries()) {
      const name = ['three.mkv', 'four.mkv'][i];
      const hash = ['C', 'D'][i].repeat(32);
      await writeFile(path.join(z.x.root, 'Anime', name), ['other', 'others'][i]);
      file.ID = file.Locations[0].FileID = 53 + i;
      file.Hashes[0].Value = file.Release.Hashes[0].Value = hash;
      file.Release.ID = 'anidb://' + hash + '+' + file.Size;
      file.Release.ReleaseURI = 'https://anidb.net/file/' + (802 + i);
      file.Locations[0].AbsolutePath = '/pure/Anime/' + name;
      Object.assign(alternateMedia.Part[i], { id: 902 + i, file: '/source-pure/Anime/' + name });
    }
    z.x.card.Media.push(alternateMedia);
    z.x.files.push(...alternateFiles);
    const fetchImpl = z.x.config.fetchImpl;
    let plexUnavailable = false;
    z.x.config.fetchImpl = (url, init) => {
      if (plexUnavailable && url.hostname === 'plex' && url.pathname === '/library/metadata/500') {
        return new Response(null, { status: 503 });
      }
      const file = alternateFiles.find(file => url.hostname === 'shoko' && url.pathname === '/api/v3/File/' + file.ID);
      return file ? Response.json(file) : fetchImpl(url, init);
    };
    await seedProof(z, [51, 52, 53, 54]);
    assert.deepEqual(savedPlayback(z), [
      { fileId: 51, verifiedMs: 600 }, { fileId: 53, verifiedMs: 600 },
    ]);
    z.clock(700);
    await writeFile(path.join(z.x.root, 'Anime', 'remapped.mkv'), 'WRONG!');
    z.x.card.Media[0].Part[1].file = '/source-pure/Anime/remapped.mkv';
    assert.equal((await z.api()).state, 'available');
    assert.deepEqual(savedPlayback(z), [{ fileId: 53, verifiedMs: 600 }]);

    plexUnavailable = true;
    await z.reopen();
    assert.equal((await z.api()).state, 'available');
    assert.deepEqual(await z.counts(), playable);
    z.clock(1_800_601);
    assert.deepEqual(await z.counts(), unverified);
  } finally { await z.finish(); }
});

for (const fence of ['same-tick newer proof', 'logout']) {
  test('a delayed exact Plex Part contradiction preserves the proof after ' + fence, async () => {
    const z = await setup({ guidProbe: false });
    let peer;
    try {
      await seedProof(z);
      const fetchImpl = z.x.config.fetchImpl;
      const bad = structuredClone(z.x.card);
      await writeFile(path.join(z.x.root, 'Anime', 'remapped.mkv'), 'WRONG!');
      bad.Media[0].Part[1].file = '/source-pure/Anime/remapped.mkv';
      const getSession = s => s.app.inject({ url: '/api/session', headers: z.headers });
      if (fence === 'same-tick newer proof') {
        peer = await z.openPeer(fetchImpl);
        await peer.app.inject({ url: '/api/catalogue/search?q=Example', headers: z.headers });
        const session = (await getSession(peer)).json();
        const start = await peer.app.inject({ method: 'POST', url: '/api/catalogue/42/title-check',
          headers: { ...z.headers, origin: 'http://localhost:3000', 'x-negev-csrf': session.csrfToken }, payload: {force:true} });
        assert.equal(start.statusCode, 202);
        assert.equal((await peer.tickTitleCheck()).state, 'page_loaded');
      }
      let paused = false;
      z.x.config.fetchImpl = async (url, init) => {
        if (url.hostname === 'plex' && url.pathname === '/library/metadata/500' && !paused) {
          paused = true;
          if (peer) {
            assert.equal((await peer.tickTitleCheck()).result, 'available');
          } else {
            const session = (await getSession(z.s)).json();
            const logout = await z.s.app.inject({ method: 'POST', url: '/api/logout',
              headers: { ...z.headers, origin: 'http://localhost:3000', 'x-negev-csrf': session.csrfToken },
              payload: { everywhere: false } });
            assert.equal(logout.statusCode, 204);
          }
          return Response.json({ MediaContainer: { size: 1, Metadata: [bad] } });
        }
        return fetchImpl(url, init);
      };
      const response = await z.s.app.inject({
        url: '/api/catalogue/42/episodes/1001/availability?kind=series', headers: z.headers,
      });
      assert.equal(paused, true);
      assert.equal(response.statusCode, peer ? 200 : 401);
      if (peer) assert.equal(response.json().state, 'available');
      assert.deepEqual(savedPlayback(z), [{ fileId: 51, verifiedMs: 600 }]);
    } finally {
      await peer?.close();
      await z.finish();
    }
  });
}

test('an older multipart request cannot undo a newer confirmed Plex Part remap on its final card read', async () => {
  const z = await setup({ guidProbe: false });
  let peer;
  try {
    await seedProof(z);
    const old = structuredClone(z.x.card);
    const fetchImpl = z.x.config.fetchImpl;
    peer = await z.openPeer(fetchImpl);
    const remap = '/source-pure/Anime/remapped.mkv';
    await writeFile(path.join(z.x.root, 'Anime', 'remapped.mkv'), 'WRONG!');
    let exactReads = 0;
    z.x.config.fetchImpl = async (url, init) => {
      if (url.hostname === 'plex' && url.pathname === '/library/metadata/500') {
        if (++exactReads === 1) {
          z.x.card.Media[0].Part[1].file = remap;
          await peer.observePublicTarget(target);
          assert.deepEqual(savedPlayback(z), []);
        }
        return Response.json({ MediaContainer: { size: 1, Metadata: [old] } });
      }
      return fetchImpl(url, init);
    };
    z.clock(700);
    assert.equal((await z.api()).state, 'unknown');
    assert.equal(exactReads, 2);
    const db = new DatabaseSync(z.x.config.dbPath, { readOnly: true });
    try { assert.equal(db.prepare('SELECT plex_path FROM plex_part_candidates WHERE part_id=901').get().plex_path, remap); }
    finally { db.close(); }
  } finally {
    await peer?.close();
    await z.finish();
  }
});

for (const legacySignature of [false, true]) {
  test('a scalar proof from the size-only Plex index notices a later same-size replacement, legacy signature=' + legacySignature, async () => {
    const z = await setup({ guidProbe: false });
    try {
      z.x.files.splice(1);
      z.x.files[0].Release.CrossReferences[0].PercentageEnd = 100;
      z.x.card.Media[0].Part.splice(1);
      z.x.card.Media.push({ id: 701, Part: [{ id: 901, size: 5, file: '/source-pure/Anime/unavailable.mkv' }] });
      assert.equal((await z.s.refreshShokoFile(51)).state, 'recorded_file');
      const { parts } = parsePlexCardParts({ item: z.x.card, ratingKey: 500,
        expectedType: 'episode', libraryId: 102 });
      const index = openPlexCardIndex(z.x.config.dbPath);
      try {
        assert.equal(index.recordCard({ libraryId: 102, ratingKey: 500,
          kind: 'episode', parts, observedMs: 600 }).state, 'recorded_card');
      } finally { index.close(); }
      const db = new DatabaseSync(z.x.config.dbPath);
      try {
        if (legacySignature) db.exec('UPDATE plex_card_observations SET identity_signature=NULL');
        z.clock(650);
        assert.equal((await z.api()).state, 'available');
        const checked = await z.s.tickDirectAvailability();
        assert.equal(checked.result, 'available', JSON.stringify(checked));
        assert.equal(z.s.getDirectAvailabilityStatus(target).state, 'available');
        assert.deepEqual(await z.counts(), playable);
        const candidates = db.prepare('SELECT candidate_key FROM plex_part_candidates ORDER BY part_id').all();
        assert.ok(candidates[0].candidate_key);
        assert.equal(candidates[1].candidate_key, null);
      } finally { db.close(); }

      z.clock(700);
      await writeFile(path.join(z.x.root, 'Anime', 'remapped.mkv'), 'WRONG');
      z.x.card.Media[0].Part[0].file = '/source-pure/Anime/remapped.mkv';
      assert.equal((await z.api()).state, 'unknown');
      assert.equal(z.s.getDirectAvailabilityStatus(target).state, 'unknown');
      assert.deepEqual(await z.counts(), unverified);
      await z.reopen();
      assert.equal(z.s.getDirectAvailabilityStatus(target).state, 'unknown');
    } finally { await z.finish(); }
  });
}
