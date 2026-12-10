import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStoryExtraRelease, createStoryExtrasReader, prepareStoryExtra } from '../src/requests/story-extras.mjs';
import { createMetadataLimiter } from '../src/web/metadata-limiter.mjs';

const episode = (id, type, title, airDate = '2020-01-01', number = 1) =>
  ({ id, type, title, airDate, number });
const detail = (anidbId, format, episodes, extra = {}) => ({
  state: 'details', anidbId, title: `Title ${anidbId}`, kind: format === 'Movie' ? 'movie' : 'series',
  format, complete: true, page: 1, total: episodes.length, nextPage: null,
  airDate: '2020-01-01', endDate: '2020-01-03', restricted: false, episodeCount: 1,
  episodes, ...extra,
});
const today = () => '2026-12-03';
const parent = detail(11, 'TV', [
  episode(1, 'Episode', 'First'),
  episode(21, 'Special', 'Episode S21', null, 21),
  episode(22, 'Special', 'Bonus story', '2026-12-07', 22),
  episode(31, 'Credit', 'Ending 1a'), episode(41, 'Trailer', 'Preview'),
]);
const edge = (anidbId, relation = 'SideStory') => ({ anidbId, relation });

test('all four permitted related works get a turn in the one-lane metadata reader', async () => {
  const metadata = createMetadataLimiter();
  const ids = [12, 13, 14, 15];
  const reader = createStoryExtrasReader({ today,
    loadPage: ({ anidbId }) => metadata.run(async () => {
      await Promise.resolve();
      return anidbId === 11 ? parent : detail(anidbId, 'OVA', [episode(anidbId * 10, 'Episode', 'OAD')]);
    }),
    readRelations: async () => ({ state: 'related_titles', anidbId: 11, items: ids.map(id => edge(id)) }),
    recentlyAvailable: () => false,
  });
  const result = await reader({ anidbId: 11, mayRead: async () => true });
  assert.deepEqual(result.options.filter(row => row.anidbId !== 11).map(row => row.anidbId), ids);
  assert.equal(result.relatedIncomplete, false);
});

for (const count of [249, 499]) test('extras use one availability read per eligible title at ' + count, async () => {
  const episodes = [episode(1, 'Episode', 'First'), ...Array.from({ length: count }, (_, i) =>
    episode(i + 2, 'Special', 'Bonus', '2020-01-01', i + 1))];
  const source = detail(11, 'TV', episodes);
  const sources = { today, loadPage: ({ page }) => ({
    ...source, page, episodes: episodes.slice((page - 1) * 100, page * 100),
    nextPage: page * 100 < episodes.length ? page + 1 : null, complete: episodes.length <= 100,
  }), readRelations: async () => ({ state: 'related_titles', anidbId: 11, items: [] }) };
  const ids = new Set([2, 5, count + 1]);
  const expected = await createStoryExtrasReader({
    ...sources, recentlyAvailable: target => ids.has(target.episodeId),
  })({ anidbId: 11, mayRead: () => true });
  let batchReads = 0;
  let scalarReads = 0;
  const read = createStoryExtrasReader({ ...sources,
    recentlyAvailable: target => { scalarReads++; return ids.has(target.episodeId); },
    recentlyAvailableIds: () => { batchReads++; return ids; },
  });
  for (let i = 0; i < 2; i++) {
    const result = await read({ anidbId: 11, mayRead: () => true });
    assert.deepEqual(result.options, expected.options);
  }
  assert.equal(batchReads, 2);
  assert.equal(scalarReads, 0);
});

test('Frieren groups the verified mini-series IDs and does not infer grouping from a similar name', async () => {
  const source = detail(17617, 'TV', [
    episode(1, 'Episode', 'First'),
    episode(274604, 'Special', 'Magic Episode 5: Magic to Improve Luck', '2023-12-02', 6),
    episode(999, 'Special', 'Magic Episode 5: A distinct special', '2023-12-02', 19),
    episode(291316, 'Special', 'Completed Screening Theater Greeting Event', '2024-12-01', 25),
  ]);
  const read = createStoryExtrasReader({ today, loadPage: () => source,
    readRelations: async () => ({ state: 'related_titles', anidbId: 17617, items: [] }),
    recentlyAvailable: () => false });
  const result = await read({ anidbId: 17617, mayRead: async () => true });
  const mapped = result.options.find(option => option.episodeId === 274604);
  assert.equal(mapped.work?.title, 'Frieren Mini Anime · Magic Episodes');
  assert.equal(mapped.work.format, 'ONA');
  assert.equal(mapped.kind, 'special', 'display grouping leaves the acquisition classification intact');
  assert.equal(mapped.anidbId, 17617);
  assert.equal(result.options.find(option => option.episodeId === 999).work, undefined);
  assert.equal(result.options.find(option => option.episodeId === 291316).presentation, 'catalogue_only');
  const prepared = prepareStoryExtra({ option: mapped, detail: source, today: today(), nowMs: 1, releaseMode: 'auto' });
  assert.deepEqual(prepared.request.intent.episodeIds, [274604]);
});

test('obvious credit labels stay out of the picker even when the source calls them Specials', async () => {
  const source = detail(11, 'TV', [
    episode(1, 'Episode', 'First'),
    episode(22, 'Special', 'Creditless Ending 1a'),
    episode(23, 'Special', 'Opening the Door'),
    episode(24, 'Special', 'Episode 4 Ending'),
    episode(25, 'Special', 'Episode 6: Textless Ending 2a'),
    episode(26, 'Special', 'Episode 8: Opening the Door'),
    episode(27, 'Special', 'Famous Scene Key Animation Collection'),
  ]);
  const read = createStoryExtrasReader({ today, loadPage: () => source,
    readRelations: async () => ({ state: 'related_titles', anidbId: 11, items: [] }),
    recentlyAvailable: () => false });
  const { options } = await read({ anidbId: 11, mayRead: async () => true });
  assert.equal(options.find(option => option.episodeId === 22).presentation, 'catalogue_only');
  assert.equal(options.find(option => option.episodeId === 23).presentation, undefined);
  assert.equal(options.find(option => option.episodeId === 24).presentation, 'catalogue_only');
  assert.equal(options.find(option => option.episodeId === 25).presentation, 'catalogue_only');
  assert.equal(options.find(option => option.episodeId === 26).presentation, undefined);
  assert.equal(options.find(option => option.episodeId === 27).presentation, 'catalogue_only');
});

test('story options keep exact Specials and direct OVA, ONA, TV special and movie targets', async () => {
  const pages = new Map([[11, parent],
    [12, detail(12, 'OVA', [episode(101, 'Episode', 'OVA'), episode(102, 'Credit', 'Opening')])],
    [13, detail(13, 'Web', [episode(103, 'Episode', 'ONA')])],
    [14, detail(14, 'Movie', [episode(104, 'Episode', 'Complete Movie'),
      episode(105, 'Episode', 'Extended edition', null, 2),
      episode(108, 'Episode', 'Part 1 of 2', null, 3), episode(109, 'Episode', 'Part 2 of 2', null, 4)])],
    [15, detail(15, 'TV Special', [episode(106, 'Episode', 'Special')])],
    [16, detail(16, 'TV', [episode(107, 'Episode', 'Unrelated television')])],
    [20, detail(20, 'TV Short', [episode(110, 'Episode', 'Episode 1')])]]);
  const loaded = [];
  const read = createStoryExtrasReader({ today,
    loadPage: async ({ anidbId }) => { loaded.push(anidbId); return pages.get(anidbId); },
    readRelations: async () => ({ state: 'related_titles', anidbId: 11, items: [
      edge(12), edge(13), edge(14, 'Side Story'), edge(15), edge(16), edge(17, 'AlternativeSetting'),
      edge(18, 'Sequel'), edge(19, 'AlternativeVersion'), edge(99), edge(20),
    ] }),
    recentlyAvailable: ({ episodeId }) => episodeId === 104,
  });
  const result = await read({ anidbId: 11, mayRead: async id => id !== 99 });
  assert.equal(result.state, 'extras');
  assert.deepEqual(result.options.map(({ anidbId, episodeId, kind, availability }) =>
    [anidbId, episodeId, kind, availability]), [
    [11, 21, 'special', 'unconfirmed'], [11, 22, 'special', 'upcoming'],
    [12, 101, 'ova', 'unconfirmed'], [13, 103, 'ona', 'unconfirmed'],
    [14, 104, 'movie', 'available'], [14, 105, 'movie', 'unconfirmed'],
    [15, 106, 'special', 'unconfirmed'],
    [20, 110, 'special', 'unconfirmed'],
  ]);
  assert.equal(result.options[0].label, 'Special S21');
  assert.equal(result.options[1].label, 'Bonus story');
  assert.equal(result.options.find(row => row.anidbId === 15).format, 'TV Special');
  assert.equal(result.options.find(row => row.anidbId === 20).format, 'TV Short');
  assert.deepEqual(loaded, [11, 12, 13, 14, 15, 16, 20]);
});

test('a selected extra never uses metadata for a different episode or an uncertain release', () => {
  const input = { option: { anidbId: 11, episodeId: 22 }, detail: parent,
    today: today(), nowMs: 5000, releaseMode: 'manual' };
  const planned = prepareStoryExtra(input);
  assert.equal(planned.eligibleAfterMs, Date.parse('2026-12-07T00:00:00Z'));
  assert.equal(planned.availability, 'upcoming');
  assert.deepEqual(planned.request.intent.episodeIds, [22]);
  assert.equal(planned.request.releaseMode, 'manual');
  assert.equal(prepareStoryExtra({ ...input,
    option: { anidbId: 12, episodeId: 22 } }).request, null);
  assert.equal(prepareStoryExtra({ ...input,
    option: { anidbId: 11, episodeId: 31 } }).request, null);
  assert.equal(prepareStoryExtra({ ...input, detail: { ...parent, restricted: null } }).request, null);
});

test('an uncertain film queues its exact target and waits for trustworthy release evidence', async () => {
  const future = detail(13, 'Movie', [episode(103, 'Episode', 'Film', '2027-02-01')],
    { airDate: '2027-01-17', endDate: '2027-01-17' });
  const input = { detail: future, option: { anidbId: 13, episodeId: 103 },
    today: today(), nowMs: 5000, releaseMode: 'auto' };
  const planned = prepareStoryExtra(input);
  assert.equal(planned.availability, 'upcoming');
  assert.equal(planned.eligibleAfterMs, Date.parse('2027-02-01T00:00:00Z'));
  assert.deepEqual(planned.request.intent.episodeIds, [103]);
  const undated = { ...future, airDate: '2027', endDate: null, episodes: [
    episode(103, 'Episode', 'Film', null),
  ] };
  const uncertain = prepareStoryExtra({ ...input, detail: undated });
  assert.deepEqual(uncertain.request.intent.episodeIds, [103]);
  assert.equal(uncertain.availability, 'pending_verification');
  const gate = { targets: [{ anidbId: 13, episodeId: 103 }], today: today() };
  assert.deepEqual(await checkStoryExtraRelease({ ...gate, loadPage: async () => undated }),
    { state: 'held', reason: 'selected_extra_release_unknown' });
  assert.deepEqual(await checkStoryExtraRelease({ ...gate, today: '2027-02-01',
    loadPage: async () => future }), { state: 'authorized', restricted: false });
});

test('a future movie edition does not block a released full film or authorize a component', async () => {
  const title = detail(14, 'Movie', [
    episode(104, 'Episode', 'Complete Movie', '2020-01-01'),
    episode(105, 'Episode', 'Extended edition', '2027-02-01', 2),
    episode(106, 'Episode', 'Part 1 of 2', '2020-01-01', 3),
    episode(107, 'Episode', 'Restored edition', null, 4),
    episode(108, 'Episode', 'Extended Edition - Disc 1 of 2', '2020-01-01', 5),
    episode(109, 'Episode', 'Part 2 of 2: Departure', '2020-01-01', 6),
  ]);
  const prepare = episodeId => prepareStoryExtra({ option: { anidbId: 14, episodeId },
    detail: title, today: today(), nowMs: Date.parse(today()), releaseMode: 'auto' });
  const send = episodeId => checkStoryExtraRelease({ targets: [{ anidbId: 14, episodeId }],
    loadPage: async () => title, today: today() });
  assert.equal(prepare(104).availability, 'missing');
  assert.deepEqual(prepare(104).request.intent.episodeIds, [104]);
  assert.deepEqual(await send(104), { state: 'authorized', restricted: false });
  assert.equal(prepare(105).eligibleAfterMs, Date.parse('2027-02-01'));
  assert.deepEqual(await send(105), { state: 'held', reason: 'selected_extra_not_released' });
  assert.equal(prepare(106).request, null);
  assert.equal((await send(106)).state, 'held');
  assert.equal(prepare(108).request, null);
  assert.equal(prepare(109).request, null);
  assert.deepEqual(await send(108), { state: 'held', reason: 'target_missing' });
  assert.deepEqual(await send(109), { state: 'held', reason: 'target_missing' });
  assert.equal(prepare(107).availability, 'pending_verification');
  assert.equal((await send(107)).state, 'held');
  assert.deepEqual(await checkStoryExtraRelease({ targets: [{ anidbId: 14, episodeId: 104 }],
    loadPage: async () => ({ ...title, endDate: '2019-01-01' }), today: today() }),
  { state: 'held', reason: 'selected_extra_release_unknown' });
});

test('new sends recheck a selected Special that was moved into the future', async () => {
  const input = { targets: [{ anidbId: 11, episodeId: 22 }],
    loadPage: async () => parent, today: today() };
  assert.deepEqual(await checkStoryExtraRelease(input),
    { state: 'held', reason: 'selected_extra_not_released' });
  assert.deepEqual(await checkStoryExtraRelease({ ...input, today: '2026-12-07' }),
    { state: 'authorized', restricted: false });
  assert.deepEqual(await checkStoryExtraRelease({ ...input,
    targets: [{ anidbId: 11, episodeId: 31 }] }), { state: 'held', reason: 'target_missing' });
});

test('future partial Special dates are held through the latest possible publication day', async () => {
  for (const [airDate, safeDate] of [['2027', '2027-12-31'], ['2027-01', '2027-01-31']]) {
    for (const endDate of ['2020-01-03', null]) {
      const title = { ...parent, endDate, episodes: parent.episodes.map(row =>
        row.id === 21 ? { ...row, airDate } : row) };
      const option = { anidbId: 11, episodeId: 21 };
      const result = prepareStoryExtra({ option, detail: title,
        today: today(), nowMs: Date.parse(today()), releaseMode: 'auto' });
      assert.equal(result.availability, 'upcoming');
      assert.equal(result.eligibleAfterMs, Date.parse(safeDate));
      const input = { targets: [option], loadPage: async () => title, today: today() };
      assert.deepEqual(await checkStoryExtraRelease(input),
        { state: 'held', reason: 'selected_extra_not_released' });
      assert.deepEqual(await checkStoryExtraRelease({ ...input, today: safeDate }),
        { state: 'authorized', restricted: false });
    }
  }
});

for (const titleAirDate of ['2026', '2026-12']) {
  test(`an exact complete film edition resolves its enclosing ${titleAirDate} date`, async () => {
    const title = detail(14, 'Movie', [
      episode(104, 'Episode', 'Complete Movie', '2026-12-07'),
      episode(105, 'Episode', 'Extended edition', '2026-12-25', 2),
      episode(106, 'Episode', 'Part 1 of 2', '2026-12-07', 3),
      episode(107, 'Episode', 'Part 2 of 2', '2026-12-07', 4),
      episode(108, 'Episode', 'Restored edition', '2027-02-01', 5),
    ], { airDate: titleAirDate, endDate: null });
    const option = { anidbId: 14, episodeId: 104 };
    const prepare = (day, entry = option) => prepareStoryExtra({ option: entry, detail: title,
      today: day, nowMs: Date.parse(day), releaseMode: 'auto' });
    assert.equal(prepare('2026-12-03').eligibleAfterMs, Date.parse('2026-12-07'));
    assert.equal(prepare('2026-12-07').availability, 'missing');
    assert.equal(prepare('2026-12-07', { ...option, episodeId: 105 }).eligibleAfterMs, Date.parse('2026-12-25'));
    assert.equal(prepare('2026-12-07', { ...option, episodeId: 106 }).request, null);
    const input = { targets: [option], loadPage: async () => title };
    assert.equal((await checkStoryExtraRelease({ ...input, today: '2026-12-06' })).reason,
      'selected_extra_not_released');
    assert.equal((await checkStoryExtraRelease({ ...input, today: '2026-12-07' })).state, 'authorized');
    assert.equal((await checkStoryExtraRelease({ ...input, today: '2027-02-02',
      targets: [{ ...option, episodeId: 108 }] })).reason, 'selected_extra_release_unknown');
    assert.equal((await checkStoryExtraRelease({ ...input, today: '2026-12-07',
      loadPage: async () => ({ ...title, endDate: '2025-12-31' }) })).reason, 'selected_extra_release_unknown');
  });
}
