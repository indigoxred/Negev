import assert from 'node:assert/strict';
import test from 'node:test';
import { planRequest } from '../src/requests/plan-request.mjs';

const detail = { state: 'details', anidbId: 1234, kind: 'series', complete: true,
  total: 3, episodes: [
    { id: 1001, number: 1, type: 'Episode', airDate: '2026-10-01' },
    { id: 1002, number: 2, type: 'Episode', airDate: '2026-11-01' },
    { id: 1099, number: 1, type: 'Special' },
  ] };

test('airing whole installment stores current regular IDs and future monitoring', () => {
  assert.deepEqual(planRequest({ detail, releaseState: 'airing', scope: 'installment',
    today: '2026-10-31' }), {
    state: 'ready', anidbId: 1234, kind: 'series',
    episodeIds: [1001], monitorFuture: true,
  });
  assert.deepEqual(planRequest({ detail, releaseState: 'airing', scope: 'installment',
    today: '2026-09-30' }), {
    state: 'ready', anidbId: 1234, kind: 'series',
    episodeIds: [], monitorFuture: true,
  });
  assert.deepEqual(planRequest({ detail, releaseState: 'airing', scope: 'installment' }),
    { state: 'held', reason: 'invalid_current_date' });
});

test('a complete empty airing series can watch for its first listed episode', () => {
  const empty = { ...detail, total: 0, episodes: [],
    airDate: '2026-10-01', episodeCount: 12 };
  assert.deepEqual(planRequest({ detail: empty, releaseState: 'airing',
    scope: 'installment', today: '2026-10-31' }), {
    state: 'ready', anidbId: 1234, kind: 'series',
    episodeIds: [], monitorFuture: true,
  });
  assert.deepEqual(planRequest({ detail: { ...empty, kind: 'movie' },
    releaseState: 'completed', scope: 'installment' }),
  { state: 'held', reason: 'detail_incomplete' });
});

test('a dated upcoming installment can be requested before AniDB lists episodes', () => {
  const upcoming = { ...detail, total: 0, episodes: [],
    airDate: '2027-01-01', episodeCount: 12 };
  assert.deepEqual(planRequest({ detail: upcoming, releaseState: 'upcoming',
    scope: 'installment', today: '2026-11-09' }), {
    state: 'ready', anidbId: 1234, kind: 'series',
    episodeIds: [], monitorFuture: true,
  });
});

test('completed installment and movie are one-time exact acquisitions', () => {
  assert.equal(planRequest({ detail, releaseState: 'completed', scope: 'installment' }).monitorFuture, false);
  const movie = { ...detail, kind: 'movie', total: 1, episodes: [detail.episodes[0]] };
  assert.deepEqual(planRequest({ detail: movie, releaseState: 'completed', scope: 'installment' }), {
    state: 'ready', anidbId: 1234, kind: 'movie', episodeIds: [1001], monitorFuture: false,
  });
});

test('a film with alternative full and multipart entries needs one explicit target', () => {
  const movie = { ...detail, kind: 'movie', total: 3, episodes: [
    { id: 2001, number: 1, type: 'Episode', title: 'Complete Movie' },
    { id: 2002, number: 2, type: 'Episode', title: 'Part 1' },
    { id: 2003, number: 3, type: 'Episode', title: 'Part 2' },
  ] };
  assert.deepEqual(planRequest({ detail: movie, releaseState: 'completed',
    scope: 'installment' }), { state: 'held', reason: 'ambiguous_movie_scope' });
  assert.deepEqual(planRequest({ detail: movie, releaseState: 'completed',
    scope: 'episodes', episodeIds: [2001] }), {
    state: 'ready', anidbId: 1234, kind: 'movie',
    episodeIds: [2001], monitorFuture: false,
  });
  assert.deepEqual(planRequest({ detail: movie, releaseState: 'completed',
    scope: 'episodes', episodeIds: [2002, 2003] }),
  { state: 'held', reason: 'ambiguous_movie_scope' });
});

test('a whole split film waits for every catalogue part and pins one edition', () => {
  const parts = [
    { id: 2002, number: 1, type: 'Episode', title: 'Extended Cut - Part 1 of 2' },
    { id: 2003, number: 2, type: 'Episode', title: 'Extended Cut - Part 2 of 2' },
  ];
  const plan = (episodes, scope = 'installment', episodeIds) => planRequest({
    detail: { ...detail, kind: 'movie', total: episodes.length, episodes },
    releaseState: 'completed', scope, ...(episodeIds ? { episodeIds } : {}),
  });
  assert.deepEqual(plan(parts.slice(0, 1)), { state: 'held', reason: 'detail_pending' });
  assert.deepEqual(plan(parts), { state: 'ready', anidbId: 1234, kind: 'movie',
    episodeIds: [2002, 2003], monitorFuture: false });
  assert.deepEqual(plan(parts, 'episodes', [2002]), { state: 'ready', anidbId: 1234,
    kind: 'movie', episodeIds: [2002], monitorFuture: false });
  assert.deepEqual(plan(parts, 'episodes', [2003, 2002]).episodeIds, [2002, 2003]);
  assert.equal(plan([parts[0], { ...parts[1], title: 'Theatrical Cut - Part 2 of 2' }]).reason,
    'ambiguous_movie_scope');
});

test('explicit special selection never adds regular episodes or another installment', () => {
  assert.deepEqual(planRequest({ detail, releaseState: 'completed', scope: 'episodes', episodeIds: [1099] }), {
    state: 'ready', anidbId: 1234, kind: 'series', episodeIds: [1099], monitorFuture: false,
  });
});

test('an Airing request cannot select a future or undated regular episode', () => {
  assert.deepEqual(planRequest({ detail, releaseState: 'airing', scope: 'episodes',
    episodeIds: [1002], today: '2026-10-31' }),
  { state: 'held', reason: 'episode_not_aired' });
  assert.deepEqual(planRequest({ detail, releaseState: 'airing', scope: 'episodes',
    episodeIds: [1001], today: '2026-10-31' }).episodeIds, [1001]);
  const undated = { ...detail, episodes: detail.episodes.map((episode) =>
    episode.id === 1002 ? { ...episode, airDate: null } : episode) };
  assert.deepEqual(planRequest({ detail: undated, releaseState: 'airing',
    scope: 'episodes', episodeIds: [1002], today: '2026-10-31' }),
  { state: 'held', reason: 'episode_not_aired' });
});

test('unknown status, incomplete detail, duplicate and foreign IDs hold', () => {
  assert.deepEqual(planRequest({ detail, releaseState: 'unknown', scope: 'installment' }),
    { state: 'held', reason: 'release_state_unknown' });
  assert.deepEqual(planRequest({ detail: { ...detail, complete: false }, releaseState: 'airing', scope: 'installment' }),
    { state: 'held', reason: 'detail_incomplete' });
  assert.deepEqual(planRequest({ detail: { ...detail, anidbId: undefined }, releaseState: 'completed', scope: 'installment' }),
    { state: 'held', reason: 'detail_incomplete' });
  for (const ids of [[1001, 1001], [9999], [1001, 9999]]) {
    assert.deepEqual(planRequest({ detail, releaseState: 'completed', scope: 'episodes', episodeIds: ids }),
      { state: 'held', reason: 'invalid_episode_selection' });
  }
});

test('trailer-only targets and movie future monitoring hold', () => {
  const trailer = { ...detail, total: 1,
    episodes: [{ id: 1098, number: 1, type: 'Trailer' }] };
  assert.deepEqual(planRequest({ detail: trailer, releaseState: 'completed', scope: 'installment' }),
    { state: 'held', reason: 'detail_incomplete' });
  const movie = { ...detail, kind: 'movie', total: 1, episodes: [detail.episodes[0]] };
  assert.deepEqual(planRequest({ detail: movie, releaseState: 'airing', scope: 'installment' }),
    { state: 'held', reason: 'release_state_unknown' });
});

test('completed mixed-date series does not silently include unresolved episodes', () => {
  const series = {...detail, episodeCount: 2, episodes: detail.episodes.map(ep =>
    ep.id === 1002 ? {...ep, airDate: null} : ep)};
  const options = {detail: series, today: '2026-12-14', releaseState: 'completed'};
  assert.deepEqual(planRequest({...options, scope:'installment'}).episodeIds, [1001]);
  assert.deepEqual(planRequest({...options, scope:'episodes',episodeIds:[1002]}).episodeIds,[1002]);
  const legacy = {...series, episodes:series.episodes.map(ep=>({...ep,airDate:null}))};
  assert.deepEqual(planRequest({...options,detail:legacy,scope:'installment'}).episodeIds,[1001,1002]);
});
