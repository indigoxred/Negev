import assert from 'node:assert/strict';
import test from 'node:test';
import { countVerifiedRegularEpisodes, summarizeRegularEpisodeGaps } from
  '../src/availability/regular-season-proof.mjs';

test('season count intersects current proof IDs with regular episode IDs', () => {
  assert.deepEqual(countVerifiedRegularEpisodes({
    regularIds: [11, 12, 13], verifiedIds: new Set([11, 99]),
  }), { verified: 1, total: 3 });
  assert.deepEqual(countVerifiedRegularEpisodes({
    regularIds: [11, 12], verifiedIds: new Set([99]),
  }), { verified: 0, total: 2 });
  assert.equal(countVerifiedRegularEpisodes({
    regularIds: null, verifiedIds: new Set([11]),
  }), null);
});

test('identifies an exact gap for the whole roster and its aired subset', () => {
  const episodes = [
    { id: 14, number: 27, airDate: '2026-12-09' },
    { id: 15, number: 28, airDate: '2026-12-16' },
    { id: 16, number: 29, airDate: null },
    { id: 13, number: 26, airDate: '2026-12-02' },
  ];
  assert.deepEqual(summarizeRegularEpisodeGaps(episodes, new Set([13]), '2026-12-11'),
    { all: [27, 28, 29], aired: [27] });
  assert.equal(summarizeRegularEpisodeGaps(episodes, new Set(), '2026-12-11'), null);
  assert.equal(summarizeRegularEpisodeGaps(episodes, new Set([13, 14, 15, 16]), '2026-12-11'), null);
  assert.equal(summarizeRegularEpisodeGaps(null, new Set([13]), '2026-12-11'), null);
  assert.equal(summarizeRegularEpisodeGaps([episodes[0], { ...episodes[0], id: 99 }],
    new Set([99]), '2026-12-11'), null);
});

test('long rosters keep exact numbers across page boundaries', () => {
  const episodes = Array.from({length:1180}, (_,i)=>({id:i+1,number:i+1,airDate:'2020-01-01'}));
  const missing = episodes.slice(837).map(ep=>ep.number);
  assert.deepEqual(summarizeRegularEpisodeGaps(episodes,new Set(episodes.slice(0,837).map(ep=>ep.id)),
    '2026-12-14'), {all:missing,aired:missing});
});
