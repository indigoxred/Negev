import assert from 'node:assert/strict';
import test from 'node:test';
import * as targetPlanning from '../src/acquisition/plan-torrent-targets.mjs';
import { matchesTrustedReleaseTitle, planTorrentTargets } from
  '../src/acquisition/plan-torrent-targets.mjs';
import { madokaFilms } from './fixtures/madoka-film-collection.mjs';

test('a release group alone cannot match the requested anime title', () => {
  assert.equal(matchesTrustedReleaseTitle(
    '[Cerberus] Fate Extra Last Encore [BD 1080p]', 'Cerberus'), false);
  assert.equal(matchesTrustedReleaseTitle(
    '[Cerberus] Seisen Cerberus - 01 [BD 1080p]', 'Cerberus'), true);
  assert.equal(matchesTrustedReleaseTitle(
    '[MTBB] Dead Leaves (WEB 720p)', 'Dead Leaves'), true);
});

const request = { id: 7, status: 'held', anidbId: 42, kind: 'series',
  episodeIds: [1001, 1002, 1003] };
const detail = { state: 'details', complete: true, total: 3, anidbId: 42, kind: 'series',
  restricted: false,
  episodes: [
    { id: 1001, number: 1, type: 'Episode' },
    { id: 1002, number: 2, type: 'Episode' },
    { id: 1003, number: 3, type: 'Episode' },
  ] };
const pack = { state: 'prepared_stopped', files: [
  { name: 'Show/[Group] Show - 01 (1080p).mkv', size: 1200 },
  { name: 'Show/[Group] Show - 02 (1080p).mkv', size: 1300 },
  { name: 'Show/[Group] Show - 02 (1080p).ass', size: 25 },
] };

test('maps a revised episode number without treating its version as an episode', () => {
  for (const name of ['[Group] Show - 03v2 [1080p].mkv',
    '[Group] Show S01E03v2 [1080p].mkv',
    '[Group] Show E03v2 [1080p].mkv']) {
    const plan = planTorrentTargets({ request: { ...request,
      episodeIds: [1003] }, detail,
    prepared: { state: 'prepared_stopped', files: [{ name, size: 1000 }] },
    releaseTitle: '[Group] Show - 03v2 [1080p]', trustedTitle: 'Show' });
    assert.equal(plan.state, 'planned_targets', name);
    assert.deepEqual(plan.episodeIds, [1003]);
  }
});

test('maps a full BD season whose files put episode numbers before source tags', () => {
  const episodeIds = Array.from({ length: 13 }, (_, index) => 2001 + index);
  const fullDetail = { ...detail, total: 13,
    episodes: episodeIds.map((id, index) => ({ id,
      number: index + 1, type: 'Episode' })) };
  const fullRequest = { ...request, episodeIds };
  const files = episodeIds.map((_, index) => ({
    name: `[OxyMux] Seisen Cerberus Ryuukoku no Fatalite ${String(index + 1).padStart(2, '0')} [BD 1080p][Multi Subs].mkv`,
    size: 1000 + index,
  }));
  const plan = planTorrentTargets({ request: fullRequest, detail: fullDetail,
    prepared: { state: 'prepared_stopped', files },
    releaseTitle: '[OxyMux] Cerberus Season 1 (BD 1080p)',
    trustedTitle: 'Cerberus' });
  assert.equal(plan.state, 'planned_targets');
  assert.deepEqual(plan.episodeIds, episodeIds);
});

test('maps a complete season by one file-number sequence across group layouts', () => {
  for (const nameForEpisode of [
    (n) => `[Alpha] Show E${String(n).padStart(2, '0')} (WEB 1080p).mkv`,
    (n) => `${String(n).padStart(2, '0')} - Show [DVD].mkv`,
    (n) => `[86Fans] Show.${String(n).padStart(2, '0')}.720p.mkv`,
    (n) => `Show Episode ${String(n).padStart(2, '0')} (2016) 1080p.mkv`,
    (n) => `Show.${String(n).padStart(2, '0')}.720p.[ABC${n + 6}DEF].mkv`,
  ]) {
    const files = [1, 2, 3].map((number) => ({
      name: nameForEpisode(number), size: 1000 + number,
    }));
    const plan = planTorrentTargets({ request, detail,
      prepared: { state: 'prepared_stopped', files },
      releaseTitle: '[Group] Show Season 1', trustedTitle: 'Show' });
    assert.equal(plan.state, 'planned_targets', files[0].name);
    assert.deepEqual(plan.episodeIds, [1001, 1002, 1003]);
    assert.deepEqual(plan.plannedFiles.map((file) => file.episodeIds),
      [[1001], [1002], [1003]]);
  }
});

test('season sequence rejects duplicate, ranged, extra and conflicting video files', () => {
  for (const names of [
    ['Show E01.mkv', 'Show E01 Alternate.mkv', 'Show E03.mkv'],
    ['Show 01-02.mkv', 'Show 02-03.mkv', 'Show 03-04.mkv'],
    ['Show E01.mkv', 'Show E02.mkv', 'Show E03.mkv', 'Show E04.mkv'],
    ['Show 01 Part 01.mkv', 'Show 02 Part 02.mkv', 'Show 03 Part 03.mkv'],
    ['Show - 01 E02.mkv', 'Show - 02 E03.mkv', 'Show - 03 E01.mkv'],
    ['Show S01E01 S01E02.mkv', 'Show S01E02 S01E03.mkv',
      'Show S01E03 S01E01.mkv'],
    ['Show 01 + 02.mkv', 'Show 02 + 03.mkv', 'Show 03 + 04.mkv'],
    ['Show 01 & 02.mkv', 'Show 02 & 03.mkv', 'Show 03 & 04.mkv'],
    ['Show 01 and 02.mkv', 'Show 02 and 03.mkv', 'Show 03 and 04.mkv'],
  ]) {
    const plan = planTorrentTargets({ request, detail,
      prepared: { state: 'prepared_stopped', files: names.map((name) =>
        ({ name, size: 1000 })) },
      releaseTitle: 'Show Season 1', trustedTitle: 'Show' });
    assert.equal(plan.state, 'held', names.join(', '));
  }
  const twoEpisodeRequest = { ...request, episodeIds: [1001, 1002] };
  const twoFiles = ['Show S01E01 S01E02.mkv',
    'Show S01E02 S01E03.mkv'];
  assert.equal(planTorrentTargets({ request: twoEpisodeRequest, detail,
    prepared: { state: 'prepared_stopped', files: twoFiles.map((name) =>
      ({ name, size: 1000 })) },
    releaseTitle: 'Show Season 1', trustedTitle: 'Show' }).state, 'held');
  for (const name of ['Show 01 + 02.mkv', 'Show 01 & 02.mkv',
    'Show 01 and 02.mkv']) {
    assert.equal(planTorrentTargets({ request: twoEpisodeRequest, detail,
      prepared: { state: 'prepared_stopped', files: [{ name, size: 1000 }] },
      releaseTitle: 'Show Season 1', trustedTitle: 'Show' }).state, 'held');
  }
});

test('a complete installment pack can provisionally normalize one consistent absolute sequence', () => {
  const files = [27, 25, 26].map((n) => ({
    name: `[Group] Show - ${n}.mkv`, size: 1000 + n,
  }));
  const plan = planTorrentTargets({ request, detail,
    prepared: { state: 'prepared_stopped', files },
    releaseTitle: '[Group] Show (2025) (Season 2)', trustedTitle: 'Show (2025)' });
  assert.equal(plan.state, 'planned_targets');
  assert.deepEqual(plan.plannedFiles.map((file) => file.episodeIds),
    [[1003], [1001], [1002]]);
});

test('absolute pack normalization requires a complete single unambiguous regular installment', () => {
  for (const numbers of [[25, 26], [25, 25, 27], [25, 26, 28], [24, 25, 26, 27]]) {
    const plan = planTorrentTargets({ request, detail,
      prepared: { state: 'prepared_stopped', files: numbers.map((n) =>
        ({ name: `Show - ${n}.mkv`, size: 1000 })) },
      releaseTitle: 'Show (2025)', trustedTitle: 'Show (2025)' });
    assert.equal(plan.state, 'held', numbers.join(','));
  }
  for (const names of [
    ['Show - 25 E01.mkv', 'Show - 26 E02.mkv', 'Show - 27 E03.mkv'],
    ['Show - 25 Part 01.mkv', 'Show - 26 Part 02.mkv', 'Show - 27 Part 03.mkv'],
    ['Show - S25.mkv', 'Show - S26.mkv', 'Show - S27.mkv'],
  ]) {
    assert.equal(planTorrentTargets({ request, detail,
      prepared: { state: 'prepared_stopped', files: names.map((name) => ({name,size:1000})) },
      releaseTitle: 'Show (2025)', trustedTitle: 'Show (2025)' }).state, 'held');
  }
  const subset = { ...request, episodeIds: [1002, 1003] };
  assert.equal(planTorrentTargets({ request: subset, detail,
    prepared: { state: 'prepared_stopped', files: [26,27].map(n=>
      ({name:`Show - ${n}.mkv`,size:1000})) },
    releaseTitle: 'Show (2025)', trustedTitle: 'Show (2025)' }).state,'held');
});

test('selects requested regular episodes while excluding a separate Specials folder', () => {
  const files = [
    { name: '[Group]_Show_01_[DVD][4BD6D6B5].mkv', size: 1200 },
    { name: '[Group]_Show_02_[DVD][41541F2A].mkv', size: 1300 },
    { name: 'Specials/[Group]_Show_03_[DVD][C84024AB].mkv', size: 1400 },
  ];
  const subset = { ...request, episodeIds: [1001, 1002] };
  assert.deepEqual(planTorrentTargets({ request: subset, detail,
    prepared: { state: 'prepared_stopped', files } }), {
    state: 'planned_targets', episodeIds: [1001, 1002],
    plannedFiles: [
      { ...files[0], episodeIds: [1001] },
      { ...files[1], episodeIds: [1002] },
    ],
    excludedVideoNames: [files[2].name],
  });
  const unsafe = planTorrentTargets({ request: subset, detail,
    prepared: { state: 'prepared_stopped', files: [
      files[0], { ...files[2], name: 'More/[Group]_Show_03_[DVD][C84024AB].mkv' },
    ] } });
  assert.equal(unsafe.reason, 'ambiguous_or_unrequested_video');
});

test('plans an exact subset from unambiguous AniDB regular episode numbers', () => {
  assert.deepEqual(planTorrentTargets({ request, detail, prepared: pack }), {
    state: 'planned_targets', episodeIds: [1001, 1002], plannedFiles: [
      { name: pack.files[0].name, size: 1200, episodeIds: [1001] },
      { name: pack.files[1].name, size: 1300, episodeIds: [1002] },
    ],
  });
});

test('a complete pack excludes separate known regular files outside the missing subset', () => {
  const files = [1, 2, 3].map(n => ({name:`Show E0${n}.mkv`,size:1000+n}));
  const plan = planTorrentTargets({request:{...request,episodeIds:[1002,1003]},detail,
    prepared:{state:'prepared_stopped',files},releaseTitle:'Show Complete 1080p',trustedTitle:'Show'});
  assert.equal(plan.state,'planned_targets',JSON.stringify(plan));
  assert.deepEqual(plan.episodeIds,[1002,1003]);
  assert.deepEqual(plan.plannedFiles.map(f=>f.name),files.slice(1).map(f=>f.name));
  assert.deepEqual(plan.excludedVideoNames,[files[0].name]);
});

test('subset exclusion never hides ambiguous, duplicate, unknown or partly requested videos', () => {
  for(const names of [
    ['Show E01.mkv','Show E01 Alternate.mkv','Show E02.mkv'],
    ['Show E04.mkv','Show E02.mkv'],
    ['Show Unnumbered.mkv','Show E02.mkv'],
    ['Show - 01-02.mkv','Show E03.mkv'],
  ]) assert.equal(planTorrentTargets({request:{...request,episodeIds:[1002,1003]},detail,
    prepared:{state:'prepared_stopped',files:names.map(name=>({name,size:1000}))},
    releaseTitle:'Show Complete 1080p',trustedTitle:'Show'}).state,'held',names.join(','));
});

test('plans standard season-episode filenames provisionally against exact AniDB numbers', () => {
  for (const [name, id] of [
    ['[Group] Show - 01 [BD 1080p].mkv', 1001],
    ['[Judas] Firefly Wedding - S01E03.mkv', 1003],
    ['Firefly.Wedding.S01E02.Tennyo.Island.1080p.CR.WEB-DL.DUAL.AAC2.0.H.264.MSubs-ToonsHub.mkv', 1002],
    ['Show.S02E01.1080p.mkv', 1001],
  ]) {
    const video = { name, size: 1200 };
    assert.deepEqual(planTorrentTargets({ request, detail,
      prepared: { state: 'prepared_stopped', files: [video] } }), {
      state: 'planned_targets', episodeIds: [id],
      plannedFiles: [{ ...video, episodeIds: [id] }],
    });
  }
  for (const name of [
    'Show.S01E02-E03.mkv', 'Show.S01E02-03.mkv',
    'Show.S01E02E03.mkv', 'Show.S01E02 - 03.mkv',
  ]) assert.equal(planTorrentTargets({ request, detail,
    prepared: { state: 'prepared_stopped', files: [{ name, size: 1200 }] } }).state,
  'held');
});

test('numbered episodes and films still require a trusted release title', () => {
  const wrongSeries = planTorrentTargets({ request, detail, prepared: pack,
    releaseTitle: '[Group] Different Anime - 01-02', trustedTitle: 'Example' });
  assert.deepEqual(wrongSeries,
    { state: 'held', reason: 'release_title_mismatch' });
  const filmRequest = { ...request, kind: 'movie', episodeIds: [5001] };
  const filmDetail = { ...detail, kind: 'movie', total: 1,
    episodes: [{ id: 5001, number: 1, type: 'Episode' }] };
  const wrongFilm = planTorrentTargets({ request: filmRequest,
    detail: filmDetail, prepared: { state: 'prepared_stopped',
      files: [{ name: '01.mkv', size: 1200 }] },
    releaseTitle: 'Different Film', trustedTitle: 'Example' });
  assert.deepEqual(wrongFilm,
    { state: 'held', reason: 'release_title_mismatch' });
  assert.equal(planTorrentTargets({ request, detail, prepared: pack,
    releaseTitle: '[Group] EXAMPLE - 01-02', trustedTitle: 'Example' }).state,
  'planned_targets');
  assert.equal(planTorrentTargets({ request, detail, prepared: pack,
    releaseTitle: '[Group] Re:ZERO - 01-02', trustedTitle: 'Re Zero' }).state,
  'planned_targets');
  assert.equal(planTorrentTargets({ request, detail, prepared: pack,
    releaseTitle: '[Group] ReZero - 01-02', trustedTitle: 'Re Zero' }).state,
  'planned_targets');
  assert.deepEqual(planTorrentTargets({ request, detail, prepared: pack,
    releaseTitle: '[Group] Archive 1986 - 01-02', trustedTitle: '86' }),
  { state: 'held', reason: 'release_title_mismatch' });
});

test('plans a four-digit regular episode without accepting a range as one target', () => {
  const longRequest = { ...request, episodeIds: [9001] };
  const longDetail = { ...detail, total: 1,
    episodes: [{ id: 9001, number: 1000, type: 'Episode' }] };
  const video = { name: '[Group] Long Show - 1000 (1080p).mkv', size: 1200 };
  assert.deepEqual(planTorrentTargets({ request: longRequest, detail: longDetail,
    prepared: { state: 'prepared_stopped', files: [video] } }), {
    state: 'planned_targets', episodeIds: [9001],
    plannedFiles: [{ ...video, episodeIds: [9001] }],
  });
  assert.equal(planTorrentTargets({ request: longRequest, detail: longDetail,
    prepared: { state: 'prepared_stopped', files: [
      { ...video, name: '[Group] Long Show - 1000-1001.mkv' },
    ] } }).state, 'held');
});

test('plans one two-episode file only when both exact regular targets are requested', () => {
  const video = { name: '[Group] Show - 01-02 (1080p).mkv', size: 2400 };
  assert.deepEqual(planTorrentTargets({ request, detail,
    prepared: { state: 'prepared_stopped', files: [video] } }), {
    state: 'planned_targets', episodeIds: [1001, 1002],
    plannedFiles: [{ ...video, episodeIds: [1001, 1002] }],
  });
  for (const changed of [
    { request: { ...request, episodeIds: [1001] }, name: video.name },
    { request, name: '[Group] Show - 01-03 (1080p).mkv' },
    { request, name: '[Group] Show - 01-02-03 (1080p).mkv' },
  ]) {
    assert.equal(planTorrentTargets({ request: changed.request, detail,
      prepared: { state: 'prepared_stopped', files: [
        { ...video, name: changed.name },
      ] } }).state, 'held');
  }
  assert.equal(planTorrentTargets({ request, detail,
    prepared: { state: 'prepared_stopped', files: [video,
      { name: 'Show - 02.mkv', size: 1200 }] } }).state, 'held');
});

test('maps an explicitly requested AniDB Special only from an S-number filename', () => {
  const specialRequest = { ...request, episodeIds: [9002] };
  const specialDetail = { ...detail, total: 2, episodes: [
    { id: 1001, number: 1, type: 'Episode' },
    { id: 9002, number: 1, type: 'Special' },
  ] };
  const special = { name: '[Group] Show - S01 (1080p).mkv', size: 1200 };
  assert.deepEqual(planTorrentTargets({ request: specialRequest, detail: specialDetail,
    prepared: { state: 'prepared_stopped', files: [special] } }), {
    state: 'planned_targets', episodeIds: [9002],
    plannedFiles: [{ ...special, episodeIds: [9002] }],
  });
  const seasonZero = { ...special, name: 'Show.S00E01.mkv' };
  assert.deepEqual(planTorrentTargets({ request: specialRequest,
    detail: specialDetail,
    prepared: { state: 'prepared_stopped', files: [seasonZero] } }), {
    state: 'planned_targets', episodeIds: [9002],
    plannedFiles: [{ ...seasonZero, episodeIds: [9002] }],
  });
  const regular = { name: '[Group] Show - 01 (1080p).mkv', size: 1300 };
  assert.deepEqual(planTorrentTargets({
    request: { ...request, episodeIds: [1001, 9002] }, detail: specialDetail,
    prepared: { state: 'prepared_stopped', files: [regular, special] },
  }).plannedFiles, [
    { ...regular, episodeIds: [1001] }, { ...special, episodeIds: [9002] },
  ]);
  for (const name of ['[Group] Show - 01 (1080p).mkv',
    '[Group] Show - S01E01.mkv', '[Group] Show - S01-S02.mkv',
    'Show - S01 [S00E02].mkv', 'Show - S01 [E02].mkv',
    '[S02E01] Show - S01.mkv', 'E02: Show - S01.mkv']) {
    assert.equal(planTorrentTargets({ request: specialRequest, detail: specialDetail,
      prepared: { state: 'prepared_stopped', files: [{ ...special, name }] } }).state,
    'held');
  }
  const withNormalTags = { ...special, name: '[Group] Show - S01 [1080p] [ABCD1234].mkv' };
  assert.equal(planTorrentTargets({ request: specialRequest, detail: specialDetail,
    prepared: { state: 'prepared_stopped', files: [withNormalTags] } }).state, 'planned_targets');
  const underSeasonFolder = { ...special, name: 'Show S02/Show S00E01.mkv' };
  assert.deepEqual(planTorrentTargets({ request: specialRequest, detail: specialDetail,
    prepared: { state: 'prepared_stopped', files: [underSeasonFolder] } }).plannedFiles,
  [{ ...underSeasonFolder, episodeIds: [9002] }]);
  const conflictingFolder = { ...special, name: 'Show S02E02/Show S00E01.mkv' };
  assert.equal(planTorrentTargets({ request: specialRequest, detail: specialDetail,
    prepared: { state: 'prepared_stopped', files: [conflictingFolder] } }).state, 'held');
});

test('only selects the requested Special from a pack with separable episodes, Specials and credits', () => {
  const specialDetail = { ...detail, title: 'Show', total: 5, episodes: [
    ...detail.episodes,
    { id: 9021, number: 21, type: 'Special', title: 'Special 21' },
    { id: 9022, number: 22, type: 'Special', title: 'Special 22' },
  ] };
  const names = ['Show.S01E01.mkv', 'Specials/Show.S00E21.mkv', 'Show.S00E22.mkv',
    'Show - NCOP1.mkv', 'Show.S00E22.en.ass', 'Specials/Show.S00E21.en.ass'];
  const makePlan = (namesToPlan) => planTorrentTargets({
    request: { ...request, episodeIds: [9021] }, detail: specialDetail,
    releaseTitle: '[Group] Show Complete 1080p',
    prepared: { state: 'prepared_stopped', files: namesToPlan.map(name => ({ name, size: 500 })) },
  });
  assert.deepEqual(makePlan(names), {
    state: 'planned_targets', episodeIds: [9021],
    plannedFiles: [{ name: names[1], size: 500, episodeIds: [9021] }],
    excludedVideoNames: [names[0], names[2], names[3]],
    excludedSubtitleNames: [names[4]],
  });
  for (const extra of ['Show.S00E21-22.mkv', 'Show.S00E99.mkv',
    'Show.S00E21.S00E22.mkv', 'Show.S00E22 [S00E21].mkv',
    'Show.S00E22 [S21E01].mkv', 'Show - S21-S22 - NCOP1.mkv',
    'Show - Review.mkv', '../Show - NCOP1.mkv', 'setup.exe',
    'Show.S00E21 - NCOP1.mkv']) {
    assert.equal(makePlan([...names, extra]).state, 'held', extra);
  }
});

test('separately released numbered films accept only the named and numbered selected film', () => {
  const film = { ...detail, anidbId:8778, kind:'movie', title:'Puella Magi Madoka Magica the Movie', episodes:madokaFilms };
  for (const selected of madokaFilms) {
    const [other] = madokaFilms.filter(entry => entry.id !== selected.id);
    const nameOf = title => `${film.title} - ${title.replace(':',' -')} [1080p]`;
    const expected = nameOf(selected.title);
    const plan = (releaseTitle, ...files) => planTorrentTargets({
      detail:film, request:{...request,anidbId:8778,kind:'movie',episodeIds:[selected.id]},
      releaseTitle, prepared:{state:'prepared_stopped',files:files.map(name=>({name:`${name}.mkv`,size:2000}))},
    });
    const good = plan(expected, expected);
    assert.equal(good.state, 'planned_targets');
    assert.deepEqual(good.episodeIds, [selected.id]);
    assert.deepEqual(good.plannedFiles.map(file=>file.episodeIds), [[selected.id]]);
    assert.equal(plan(expected, nameOf(other.title)).state, 'held');
    assert.equal(plan(nameOf(other.title), expected).state, 'held');
    assert.equal(plan(expected, expected, nameOf(other.title)).state, 'held');
    assert.equal(plan(expected, expected.replace(/Part (\d) -/, 'Part $1 of 3 -')).state, 'held');
  }
});

test('a one-video movie uses its one requested AniDB episode identity', () => {
  const filmRequest = { ...request, kind: 'movie', episodeIds: [5001] };
  const filmDetail = { ...detail, kind: 'movie', total: 1,
    episodes: [{ id: 5001, number: 1, type: 'Episode' }] };
  assert.deepEqual(planTorrentTargets({ request: filmRequest, detail: filmDetail,
    prepared: { ...pack, files: [{ name: 'Feature Film.mkv', size: 2400 }] } }), {
    state: 'planned_targets', episodeIds: [5001],
    plannedFiles: [{ name: 'Feature Film.mkv', size: 2400, episodeIds: [5001] }],
  });
});

test('split films select one exact edition and can later acquire the remaining part', () => {
  const filmRequest = { ...request, kind: 'movie', episodeIds: [5001, 5002] };
  const filmDetail = { ...detail, kind: 'movie', title: 'Feature Film', total: 4, episodes: [
    { id: 5001, number: 1, type: 'Episode', title: 'Extended Cut - Part 1 of 2' },
    { id: 5002, number: 2, type: 'Episode', title: 'Extended Cut - Part 2 of 2' },
    { id: 5003, number: 3, type: 'Episode', title: 'Theatrical Cut - Part 1 of 2' },
    { id: 5004, number: 4, type: 'Episode', title: 'Theatrical Cut - Part 2 of 2' },
  ] };
  const part = number => ({ name: `[Group] Feature Film - Extended Cut - Part ${number} of 2.mkv`, size: 2000 });
  const plan = (files, episodeIds = filmRequest.episodeIds) => planTorrentTargets({
    request: { ...filmRequest, episodeIds }, detail: filmDetail,
    releaseTitle: '[Group] Feature Film', prepared: { ...pack, files },
  });
  assert.deepEqual(plan([part(1), part(2)]).plannedFiles, [
    { ...part(1), episodeIds: [5001] }, { ...part(2), episodeIds: [5002] },
  ]);
  assert.deepEqual(plan([part(2)]).episodeIds, [5002]);
  assert.deepEqual(plan([part(1), part(2)], [5002]).excludedVideoNames, [part(1).name]);
  assert.equal(plan([part(1), { ...part(2), name: part(2).name.replace('Extended Cut', 'Theatrical Cut') }]).state,
    'held');
  assert.equal(plan([part(1), part(2)], [5001, 5004]).state, 'held');
  assert.equal(plan([{ name: 'Feature Film.mkv', size: 2000 }], [5002]).state, 'held');
});

test('a one-episode series can provisionally plan an unnumbered single video', () => {
  const oneRequest = { ...request, episodeIds: [1001] };
  const oneDetail = { ...detail, total: 1,
    episodes: [{ id: 1001, number: 1, type: 'Episode' }] };
  const video = { name: '[Group] Pale Cocoon (2005) [1080p].mkv', size: 1200 };
  assert.deepEqual(planTorrentTargets({ request: oneRequest, detail: oneDetail,
    releaseTitle: '[Group] Pale Cocoon (2005)', trustedTitle: 'Pale Cocoon',
    prepared: { state: 'prepared_stopped', files: [video] } }), {
    state: 'planned_targets', episodeIds: [1001],
    plannedFiles: [{ ...video, episodeIds: [1001] }],
  });
  for (const changed of [
    { detail, files: [video] },
    { detail: oneDetail, files: [video], releaseTitle: 'Unrelated release' },
    { detail: oneDetail, files: [video, { ...video, name: 'extra.mkv' }] },
    { detail: oneDetail, files: [{ ...video, name: 'Show S01E02.mkv' }] },
    { detail: oneDetail, files: [{ ...video, name: 'Show - 02.mkv' }] },
    { detail: oneDetail, files: [{ ...video, name: 'Show - 01-03.mkv' }] },
  ]) {
    assert.equal(planTorrentTargets({ request: oneRequest,
      releaseTitle: changed.releaseTitle ?? '[Group] Pale Cocoon (2005)',
      trustedTitle: 'Pale Cocoon',
      detail: changed.detail, prepared: { state: 'prepared_stopped',
        files: changed.files } }).state, 'held');
  }
  assert.equal(planTorrentTargets({ request: oneRequest, detail: oneDetail,
    prepared: { state: 'prepared_stopped', files: [video] } }).state, 'held');
});

test('an OVA coordinate in a regular OVA title preserves its explicit Episode 01', () => {
  const oneRequest = { ...request, episodeIds: [1001] };
  const oneDetail = { ...detail, title: 'Show OVA 21', total: 1,
    episodes: [{ id: 1001, number: 1, type: 'Episode' }] };
  const video = { name: '[Group] Show OVA 21 - 01.mkv', size: 1200 };
  assert.deepEqual(planTorrentTargets({ request: oneRequest, detail: oneDetail,
    releaseTitle: '[Group] Show OVA 21', trustedTitle: oneDetail.title,
    prepared: { state: 'prepared_stopped', files: [video] } }).plannedFiles,
  [{ ...video, episodeIds: [1001] }]);
});

test('passive artwork and notes cannot claim an AniDB episode', () => {
  const prepared = { ...pack, files: [...pack.files,
    { name: 'Show/readme.nfo', size: 200 },
    { name: 'Show/cover.jpg', size: 300 }] };
  const plan = planTorrentTargets({ request, detail, prepared });
  assert.equal(plan.state, 'planned_targets');
  assert.deepEqual(plan.episodeIds, [1001, 1002]);
  assert.equal(plan.plannedFiles.length, 2);
});

test('separately named NCOP and NCED clips are excluded from a regular episode request', () => {
  const prepared = { ...pack, files: [...pack.files,
    { name: 'Show/NCOP.mkv', size: 100 },
    { name: 'Show/NCED.mkv', size: 120 },
    { name: 'Show/checksums.md5', size: 90 }] };
  const plan = planTorrentTargets({ request, detail, prepared });
  assert.equal(plan.state, 'planned_targets');
  assert.deepEqual(plan.episodeIds, [1001, 1002]);
  assert.deepEqual(plan.excludedVideoNames, ['Show/NCOP.mkv', 'Show/NCED.mkv']);
  assert.equal(plan.plannedFiles.length, 2);
  assert.equal(planTorrentTargets({ request, detail,
    prepared: { ...pack, files: [...pack.files,
      { name: 'Show/Show - 04.mkv', size: 100 }] } }).state, 'held');
});

test('ambiguous pack, duplicate number, foreign target, and special hold without a claim', () => {
  const variants = [
    { ...pack, files: [{ name: 'Show - 01.mkv', size: 1200 },
      { name: 'Show - 01 alt.mkv', size: 1300 }] },
    { ...pack, files: [{ name: 'Show - 04.mkv', size: 1200 }] },
    { ...pack, files: [{ name: 'Show - 01.mkv', size: 1200 },
      { name: 'run.sh', size: 100 }] },
  ];
  for (const prepared of variants) {
    assert.equal(planTorrentTargets({ request, detail, prepared }).state, 'held');
  }
  assert.equal(planTorrentTargets({ request: { ...request, episodeIds: [1001] },
    detail, prepared: pack }).state, 'held');
  assert.equal(planTorrentTargets({ request, detail: { ...detail,
    total: 1, episodes: [{ id: 1001, number: 1, type: 'Special' }] },
    prepared: { ...pack, files: [pack.files[0]] } }).state, 'held');
});

test('incomplete or contradictory AniDB detail cannot make a plan', () => {
  for (const changed of [
    { ...detail, complete: false },
    { ...detail, restricted: null },
    { ...detail, anidbId: 43 },
    { ...detail, episodes: [...detail.episodes, { id: 9000, number: 1, type: 'Episode' }] },
  ]) assert.equal(planTorrentTargets({ request, detail: changed, prepared: pack }).state, 'held');
  assert.equal(planTorrentTargets({ request, detail: { ...detail, restricted: true },
    prepared: pack }).state, 'planned_targets');
});


test('standalone labelled opening and ending extras do not reject an otherwise complete season',()=>{
 const files=[1,2,3].map(n=>({name:'Show - 0'+n+'v2 [BD 1080p].mkv',size:1000}));
 const extras=['Show - OP [BD 1080p].mkv','Show - ED [BD 1080p].mkv','Clean Opening.mkv','Clean Ending.mkv'].map(name=>({name,size:100}));
 const result=planTorrentTargets({request,detail,prepared:{state:'prepared_stopped',files:[...files,...extras]},releaseTitle:'Show BD 1080p',trustedTitle:'Show'});
 assert.equal(result.state,'planned_targets');assert.equal(result.plannedFiles.length,3);assert.equal(result.excludedVideoNames.length,4);
});


test('season-labelled year aliases are retrieval hints without changing strict matching', () => {
  const matches = targetPlanning.matchesSeasonLabelledTitle;
  assert.equal(typeof matches, 'function');
  for (const [release, title] of [
    ['[JP-EN] Silver Orchard : Season 02 S02 [2025] COMPLETE 1080p', 'Silver Orchard (2025)'],
    ['[Group] Violet Harbour S03 (2024) BD', 'Violet Harbour (2024)'],
    ['[Team] Moon & Lantern Season 01 [2023]', 'Moon and Lantern (2023)'],
  ]) {
    assert.equal(matchesTrustedReleaseTitle(release, title), false, release);
    assert.equal(matches(release, title), true, release);
  }
});

test('season-labelled retrieval preserves title, catalogue year, and consistent season tags', () => {
  const matches = targetPlanning.matchesSeasonLabelledTitle;
  assert.equal(typeof matches, 'function');
  for (const release of [
    '[Group] Silver Orchard Season 02 S03 [2025]',
    '[Group] Silver Orchard S02 Season 03 [2025]',
    '[Group] Silver Orchard Season 02 [2024]',
    '[Group] Silver Orchard Side Story Season 02 [2025]',
    '[Silver Orchard] Different Title Season 02 [2025]',
    '[Group] Silver Orchard 02 [2025]',
    '[Group] Silver Orchard Part 02 [2025]',
    '[Group] Silver Orchard Season 00 [2025]',
  ]) assert.equal(matches(release, 'Silver Orchard (2025)'), false, release);
  assert.equal(matches('[Group] Silver Orchard Season 02 [2025]', 'Silver Orchard'), false);
});

test('metadata variation allows only an opted-in provisional target plan', () => {
  const input = { request, detail: { ...detail, title: 'Silver Orchard (2025)' },
    prepared: pack, releaseTitle: '[Group] Silver Orchard Season 02 S02 [2025]',
    trustedTitle: 'Silver Orchard (2025)' };
  assert.deepEqual(planTorrentTargets(input), { state: 'held', reason: 'release_title_mismatch' });
  const plan = planTorrentTargets({ ...input, allowTitleMetadataVariation: true });
  assert.equal(plan.state, 'planned_targets');
  assert.deepEqual(plan.plannedFiles.map((file) => file.episodeIds), [[1001], [1002]]);
});

test('reads explicit episode coordinates delimited by underscores before media tags', () => {
  const names = [1, 2, 3].map(n => `[Group]Show_-_0${n}_(10bit_BD1080p_x265).mkv`);
  assert.deepEqual(targetPlanning.episodeNumbers(names[0]), { type: 'Episode', numbers: [1] });
  const plan = files => planTorrentTargets({ request, detail,
    prepared: { state: 'prepared_stopped', files: files.map(name => ({ name, size: 1000 })) },
    releaseTitle: '[Group] Show (BD1080p)', trustedTitle: 'Show' });
  assert.deepEqual(plan(names).episodeIds, [1001, 1002, 1003]);
  assert.equal(plan([...names, '[Group]Show_-_04_(10bit_BD1080p_x265).mkv']).state, 'held');
  assert.equal(plan([names[0], names[1], '[Group]Show_-_03_E02_(BD1080p).mkv']).state, 'held');
  assert.equal(targetPlanning.episodeNumbers('Show_E02_-_03_(BD1080p).mkv'), null);
  for (const unrelated of ['BDifferent installment', 'WEBster', '1080personal']) {
    assert.deepEqual(targetPlanning.episodeNumbers(`[Group]Show_-_03_(${unrelated}).mkv`),
      { type: 'Unnumbered', numbers: [] });
  }
  assert.deepEqual(targetPlanning.episodeNumbers('[Group]Show_01_(2020).mkv'),
    { type: 'Unnumbered', numbers: [] });
});

test('complete Chapter labels can exclude explicit Extras, never infer missing or conflicting files',()=>{
 const files=['Chapter 03 - Finale','Chapter 01 - Start','Extra 1 - Origin','Chapter 02 - Day 12'].map(text=>({name:'Example - '+text+'.mkv',size:1000}));
 const run=(list,ids=request.episodeIds)=>planTorrentTargets({request:{...request,episodeIds:ids},
  detail:{...detail,title:'Example',format:'TV Series',episodeCount:3,airDate:'2001-04-01',endDate:'2001-05-01'},
  trustedTitle:'Example',releaseTitle:'Example 01 ~ 03 + Extra [1080p]',prepared:{...pack,files:list}});
 const result=run(files);
 assert.deepEqual(result.episodeIds,request.episodeIds);
 assert.deepEqual(result.excludedVideoNames,[files[2].name]);
 assert.deepEqual(run(files,[1002]).plannedFiles,[{...files[3],episodeIds:[1002]}]);
 for(const other of ['Example - Chapter 03 - Duplicate','Other - Chapter 02 - End','Example - Chapter 02 - S02E03','Example - Chapter 02-03','Example - Chapter 02 - Chapter 03',
  ...['02x10','Plot 2x04','OVA 02','S2 Ep 04','NCOP 01','Special 1','S01.E03','Episode 04','02'].map(label=>'Example - Chapter 02 - '+label)]){
  assert.equal(run([...files.slice(0,3),{name:other+'.mkv',size:1500}]).state,'held',other);
 }
 assert.equal(run(files.slice(0,3)).state,'held');
});
