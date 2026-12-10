import assert from 'node:assert/strict';
import test from 'node:test';
import { readPlexReplacementRoster } from '../src/availability/plex-replacement-roster.mjs';
import { collectReplacementAbsence } from '../src/acquisition/collect-replacement-absence.mjs';

const prefix = 'tv.plex.agents.custom.shoko://';
const identity = { shokoEpisodeId: 81, shokoSeriesId: 21, tmdbEpisodeIds: [91], tvdbEpisodeIds: [101] };
const card = (ratingKey, episode = 'e82', show = 21, Guid = []) => ({
  ratingKey: String(ratingKey), type: 'episode', guid: prefix + 'episode/' + episode,
  grandparentGuid: prefix + 'show/' + show, Guid,
});
const read = (items, override = {}, options = {}) => readPlexReplacementRoster({ ...options,
  baseUrl: 'http://plex.invalid/', token: 'fixture', libraryId: 102, identity,
  fetchImpl: async () => Response.json({ MediaContainer: {
    librarySectionID: 102, librarySectionUUID: 'fixture', offset: 0,
    size: items.length, totalSize: items.length, Metadata: items, ...override,
  } }),
});

test('complete roster distinguishes other episodes and matching split, alternate and relocated cards', async () => {
  const verified = await read([card(1), card(2, 'e81p2'), card(3, 'e100', 99, [{id:'tvdb://101'}]),
    card(4, 'e81', 55), { ...card(5, 'e90', 99), guid:'local://5' }]);
  assert.equal(verified.state, 'complete');
  assert.deepEqual(verified.keys, [2,3,4]);
  assert.deepEqual(verified.unattributed, [1,5]);
});

test('ambiguous target identity, incomplete coverage and duplicate cards fail closed', async () => {
  assert.deepEqual((await read([{ ...card(1), guid:'local://1' }])).unattributed, [1]);
  assert.equal((await read([{ ...card(1), grandparentGuid:null }])).state, 'unavailable');
  assert.equal((await read([card(1)], { totalSize:2 })).state, 'unavailable');
  assert.equal((await read([card(1),card(1)])).state, 'unavailable');
  assert.equal((await read([card(1)], { librarySectionID:103 })).state, 'unavailable');
});

test('replacement requires matching current reads and a stable import fence', async () => {
  const scope = { anidbId: 4, episodeIds: [9], kind: 'series', publicLibraryIds: [102] };
  const quiet = { state: 'quiet_observed', fingerprint: 'stable' };
  const absent = { state: 'absent', fingerprint: 'same roster' };
  const run = (overrides = {}) => collectReplacementAbsence({ ...scope, now: () => 100,
    readEpisode: async target => ({ ...target, ...identity, state: 'replacement_identity' }),
    readPlex: async () => absent,
    readImportActivity: async () => quiet, ...overrides });
  assert.equal((await run()).importFence.state, 'settled');
  assert.equal((await run({ readPlex: async () => ({ state: 'available' }) })).reason, 'target_already_available');
  assert.equal((await run({ readPlex: async () => ({ state: 'unavailable' }) })).reason, 'replacement_scope_unverified');
  let reads = 0;
  assert.equal((await run({ readPlex: async () => ({ ...absent, fingerprint: String(++reads) }) })).reason,
    'replacement_scope_unverified');
  assert.equal((await run({ readImportActivity: async () => ({ state: 'busy' }) })).reason,
    'import_activity_unverified');
  assert.equal((await run({ readEpisode: async () => ({ state: 'linked_or_pending' }) })).reason,
    'target_not_proven_missing');
  reads = 0;
  assert.equal((await run({ readImportActivity: async () => ({ ...quiet, fingerprint: String(++reads) }) })).reason,
    'import_activity_unverified');
});

test('roster nominates every same-show card around the former 60-card cutoff', async () => {
  for (const count of [60, 61, 146, 166]) {
    const cards = Array.from({ length: count }, (_, index) => card(index + 1));
    const verified = await read(cards);
    assert.equal(verified.state, 'complete', `same-show cards: ${count}`);
    assert.deepEqual(verified.unattributed, cards.map(row => Number(row.ratingKey)));
  }
});

test('the progressive roster fingerprints relevant media changes and ignores unrelated churn for progress', async () => {
  const row = { ...card(1), Media: [{ id: 7, Part: [{ id: 21, size: 400, file: '/anime/card.mkv' }] }] };
  const options = { includeParts: true };
  const first = await read([row], {}, options);
  const unrelated = await read([card(2, 'e102', 22), row], {}, options);
  assert.notEqual(unrelated.fingerprint, first.fingerprint);
  assert.equal(unrelated.cohort, first.cohort);
  const moved = await read([{ ...row, Media: [{ id: 7,
    Part: [{ id: 21, size: 400, file: '/anime/relocated.mkv' }] }] }], {}, options);
  assert.notEqual(moved.cohort, first.cohort);
});
