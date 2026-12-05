import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibraryEpisodeIndex, createLibraryEpisodeIndexRefresh } from '../src/catalogue/library-episode-index.mjs';
import { cachedRegularCoverage } from '../src/web/card-coverage.mjs';
import { catalogueAvailability } from '../src/web/public/card-availability.mjs';

const regular = (id, number, title = '') => ({ id, number, title, type: 'Episode', airDate: '2025-01-01' });
const record = { kind: 'series', episodes: [regular(101, 1), regular(103, 2),
  { id: 102, number: 1, type: 'Special', airDate: '2025-06-07' }] };

test('a legacy roster keeps positive proof without implying the declared count was satisfied', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-index-legacy-'));
  const dbPath = join(root, 'library.sqlite');
  const index = openLibraryEpisodeIndex(dbPath, { now: () => 1000 });
  t.after(async () => { index.close(); await rm(root, { force: true, recursive: true }); });
  const old = new DatabaseSync(dbPath);
  try {
    old.prepare('INSERT INTO library_episode_indexes VALUES (?,?,?)').run(21, 1000, JSON.stringify({
      kind: 'series', totalEntries: 1, regularEpisodes: [regular(101, 1)], regularIds: [101], specialEpisodes: [],
    }));
  } finally { old.close(); }
  const card = () => catalogueAvailability({ state: 'in_library', regularCoverage:
    cachedRegularCoverage({ index: index.get(21), verifiedIds: new Set([101]), asOf: '2026-12-05' }) });
  assert.equal(card().text, '1 episode verified in Plex');
  assert.equal(index.put(21, { kind: 'series', episodeCount: 2, episodes: [regular(101, 1)] }), true);
  assert.match(card().text, /Episode list incomplete/);
});

test('background catalogue indexing persists coverage for untouched library titles across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = join(root, 'library.sqlite');
  let today = 1_000_000, reads = [];
  let index = openLibraryEpisodeIndex(db, { now: () => today });
  const refresh = createLibraryEpisodeIndexRefresh({ index,
    list: ({ afterAnidbId }) => afterAnidbId === 0
      ? { items: [{ anidbId: 21 }, { anidbId: 22 }], nextAfterAnidbId: null }
      : { items: [], nextAfterAnidbId: null },
    read: async anidbId => {
      reads.push(anidbId);
      if (anidbId === 21 && reads.length === 1) return null;
      return record;
    } });
  try {
    assert.equal(await refresh(), 2);
    assert.equal(index.get(21), null);
    assert.equal(index.get(22).regularEpisodes.length, 2);
    assert.equal(await refresh(), 1);
    assert.deepEqual(reads, [21, 22, 21]);
    index.close();
    index = openLibraryEpisodeIndex(db, { now: () => today });
    const proof = new Set([101, 103]);
    const saved = cachedRegularCoverage({ index: index.get(21), verifiedIds: proof, asOf: '2026-12-05' });
    assert.equal(saved.verified, 2);
    assert.equal(saved.specialTotal, 1);
    assert.equal(saved.specialVerified, 0);
    today += 8 * 24 * 60 * 60_000;
    assert.equal(index.get(21), null);
  } finally { index.close(); }
});

test('movie card coverage treats split editions as alternatives to a complete movie', () => {
  const film = [regular(1, 1, 'Complete Movie'), regular(2, 2, 'Part 1 of 2'),
    regular(3, 3, 'Part 2 of 2')];
  const asCard = (ids, episodes = film) => catalogueAvailability({ state: 'in_library', verifiedEpisodeCount: ids.length,
    regularCoverage: cachedRegularCoverage({ index: { kind: 'movie',
      regularIds: episodes.map(ep => ep.id), regularEpisodes: episodes }, verifiedIds: new Set(ids), asOf: '2026-12-05' }) });
  assert.equal(asCard([1]).text, 'Film available');
  assert.equal(asCard([2, 3]).text, 'Film available');
  assert.equal(asCard([2]).text, '1 film entry available');
  assert.equal(asCard([2], [film[1]]).text, '1 film entry available');
});

test('a rejected Library roster is retried on the paced deadline across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'negev-library-index-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'library.sqlite');
  let now = 500_000;
  let index = openLibraryEpisodeIndex(dbPath, { now: () => now });
  const makeRefresh = () => createLibraryEpisodeIndexRefresh({ index,
    list: () => ({ items: [{ anidbId: 42 }], nextAfterAnidbId: null }),
    read: async () => ({ kind: 'series', episodes: [regular(101, 1), regular(101, 2)] }),
  });
  try {
    assert.equal(await makeRefresh()(), 1);
    assert.equal(index.get(42), null);
    index.close();
    index = openLibraryEpisodeIndex(dbPath, { now: () => now });
    assert.equal(await makeRefresh()(), 0);
    now += 300_000;
    assert.equal(await makeRefresh()(), 1);
  } finally { index.close(); }
});
