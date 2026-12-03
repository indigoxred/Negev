import assert from 'node:assert/strict';
import test from 'node:test';
import { isPackBonusVideo, planPackBonuses } from '../src/acquisition/pack-bonus-plan.mjs';

const file = (name) => ({ name, size: 100, index: 7 });
const request = { anidbId: 42, episodeIds: [1001], kind: 'series' };
const episode = (id, type = 'Special') => ({ id, number: 1, type, title: 'Bonus' });
const detailFor = (anidbId, episodes, more = {}) => ({ state: 'details', anidbId,
  complete: true, total: episodes.length, page: 1, nextPage: null,
  title: 'Example', kind: 'series', restricted: false, episodes, ...more });
const detail = detailFor(42, [episode(1001, 'Episode'), episode(1002)]);
const extensions = { state: 'extensions', values: ['.mkv', '.mp4'] };
const related = { state: 'related_titles', anidbId: 42,
  items: [{ anidbId: 43, title: 'Side Story', relation: 'side story' }] };
const preview = (filename, anidbId = 42, episodeId = 1002) => ({ status: 200,
  release: { ProviderName: 'Offline Importer', ID: `offline://${anidbId}-${episodeId}`,
    IsCorrupted: false, OriginalFilename: filename, CrossReferences: [{
      AnidbAnimeID: anidbId, AnidbEpisodeID: episodeId,
      PercentageStart: 0, PercentageEnd: 100 }] } });
const options = (more = {}) => ({ request, detail, related,
  files: [file('Example.S01E01.mkv'), file('Pack/Specials/bonus.mkv')],
  videoExtensions: extensions, offlineLookup: async ({ filename }) => preview(filename),
  loadDetail: async () => detail, readOwnership: async () => ({ state: 'missing' }), ...more });

test('a selected archive-only Side Story film requires its exact role and whole-file identity', async () => {
  const anidbId = 6107, filmId = 8090, episodeId = 3001;
  const parentTitle = 'Fullmetal Alchemist Brotherhood';
  const filmTitle = 'Fullmetal Alchemist The Sacred Star of Milos';
  const detail = detailFor(anidbId, [episode(1001, 'Episode')], { title: parentTitle });
  const main = file(parentTitle+'.S01E01.mkv');
  const film = file(filmTitle+'.mkv');
  const archive = { state: 'related_titles', anidbId,
    items: [{ anidbId: filmId, title: filmTitle, relation: 'Side Story' }] };
  const empty = { state: 'related_titles', anidbId, items: [] };
  const input = options({ request: { ...request, anidbId }, detail, files: [main, film],
    related: empty, packExtras: [{ key: '8090:3001', anidbId: filmId, episodeId, kind: 'movie' }],
    offlineLookup: async ({ filename }) => preview(filename, filmId, episodeId),
    loadDetail: async () => detailFor(filmId, [episode(episodeId, 'Episode')],
      { title: filmTitle, format: 'Movie', kind: 'movie' }) });
  const exact = await planPackBonuses({ ...input, readStoryRelations: async args => {
    assert.deepEqual(args, { anidbId }); return archive;
  } });
  assert.deepEqual(exact.mainFiles, [main]);
  assert.deepEqual(exact.bonusFiles.map(file => [file.name, file.kind, file.anidbId, file.episodeIds]),
    [[film.name, 'movie', filmId, [episodeId]]]);
  assert.equal((await planPackBonuses({ ...input, related: archive })).bonusFiles.length, 1);

  const conflicting = { ...archive, items: [{ ...archive.items[0], relation: 'Alternative Setting' }] };
  for (const variant of [
    { related: conflicting, readStoryRelations: async () => archive },
    { related: archive, readStoryRelations: async () => conflicting },
    { readStoryRelations: async () => ({ ...archive, anidbId: 42 }) },
    { readStoryRelations: async () => archive,
      offlineLookup: async ({ filename }) => preview(filename, filmId, episodeId + 1) },
  ]) {
    const held = await planPackBonuses({ ...input, ...variant });
    assert.deepEqual(held.bonusFiles, []);
    assert.deepEqual(held.mainFiles, [main, film]);
  }
});

test('selected story extras recognize short Specials and independently named ONAs in the same pack', async () => {
  const parent = detailFor(42, [episode(1001, 'Episode'), { ...episode(1021), number: 21 }]);
  const ona = detailFor(43, [episode(3001, 'Episode')], { format: 'Web', title: 'Side Story' });
  const storyRelations = { ...related,
    items: [{ anidbId: 43, title: 'Side Story', relation: 'SideStory' },
      { anidbId: 44, title: 'Other Film', relation: 'SideStory' }] };
  const catalog = async ({ anidbId }) => anidbId === 43 ? ona :
    detailFor(44, [episode(4001, 'Episode')], { kind: 'movie', title: 'Other Film' });
  const packExtras = [
    { key: '42:1021', anidbId: 42, episodeId: 1021, kind: 'special' },
    { key: '43:3001', anidbId: 43, episodeId: 3001, kind: 'ona' },
  ];
  const main = file('Example.S01E01.mkv');
  const short = file('Example - S21 [1080p].mkv');
  const web = file('Side Story - 01 [1080p].mkv');
  const movie = file('Other Film [1080p].mkv');
  const credit = file('Extras/Example NCOP.mkv');
  const lookup = async ({ filename }) => filename === short.name ? preview(filename, 42, 1021)
    : filename === web.name ? preview(filename, 43, 3001)
      : filename === movie.name ? preview(filename, 44, 4001) : preview(filename, 42, 1022);
  const plan = await planPackBonuses(options({ detail: parent, related: storyRelations,
    files: [main, short, web, credit, movie], packExtras, offlineLookup: lookup, loadDetail: catalog }));
  assert.deepEqual(plan.mainFiles, [main]);
  assert.deepEqual(plan.bonusFiles.map(x => [x.name, x.anidbId, x.episodeIds[0]]),
    [[short.name, 42, 1021], [web.name, 43, 3001]]);
  assert.deepEqual(plan.skippedBonuses.map(x => x.name), [credit.name, movie.name]);

  const misleading = await planPackBonuses(options({ detail: parent, related: storyRelations, files: [main, web],
    packExtras, offlineLookup: async ({ filename }) => preview(filename, 42, 1001),
    loadDetail: async () => ona }));
  assert.deepEqual(misleading.mainFiles, [main, web]);
  assert.deepEqual(misleading.bonusFiles, []);

  for (const name of ['Example S01E02 - Side Story.mkv', 'Side Story - 02.mkv',
    'Side Story S01E01 [S02E01].mkv']) {
    const wrong = file(name);
    const rejected = await planPackBonuses(options({ detail: parent, related: storyRelations, files: [main, wrong],
      packExtras, offlineLookup: async ({ filename }) => preview(filename, 43, 3001),
      loadDetail: async () => ona }));
    assert.deepEqual(rejected.mainFiles, [main, wrong]);
    assert.deepEqual(rejected.bonusFiles, []);
  }
});

test('a selected pack can safely omit a known independently identified short Special surplus', async () => {
  const parent = detailFor(42, [episode(1001, 'Episode'),
    { ...episode(1021), number: 21 }, { ...episode(1022), number: 22 }]);
  const packExtras = [{ key: '42:1021', anidbId: 42, episodeId: 1021, kind: 'special' }];
  const main = file('Example.S01E01.mkv'), chosen = file('Example - S21.mkv'),
    surplus = file('Example - S22.mkv');
  const input = options({ detail: parent, files: [main, chosen, surplus], packExtras });
  const exact = await planPackBonuses({ ...input, offlineLookup: async ({ filename }) =>
    preview(filename, 42, filename === chosen.name ? 1021 : 1022) });
  assert.deepEqual(exact.mainFiles, [main]);
  assert.deepEqual(exact.bonusFiles.map(file => file.name), [chosen.name]);
  assert.deepEqual(exact.skippedBonuses.map(file => file.name), [surplus.name]);
  const conflicting = await planPackBonuses({ ...input, offlineLookup: async ({ filename }) =>
    preview(filename, 42, 1021) });
  assert.equal(conflicting.reason, 'shoko_preview_wrong_identity');
});

// Broadening the marker regexp would silently remove normal episodes from the main pack.
test('recognizes explicit bonus directories at any depth and filename markers', () => {
  for (const name of ['OVA/clip.mkv', 'Pack/OAD/clip.mkv', 'Specials/clip.mkv',
    'Pack/disc/Extras/clip.mkv', 'Films/film.mp4', 'Pack/Movies/film.mkv',
    'Example - OVA 01.mkv', 'Example.NCOP01.mkv', 'Example.ED2.mkv',
    'Example.PV01.mkv', 'Example - Trailer.mkv', 'Example.Special01.mkv']) {
    assert.equal(isPackBonusVideo(name), true, name);
  }
  for (const name of ['Special A/Example.S01E01.mkv', 'Films/Example.S01E01.mkv',
    'My Special Show - 01.mkv', '[OVA] Example - 01.mkv',
    'Movie Lovers - 01.mkv', 'OVA/cover.jpg', '../OVA/clip.mkv', '/OVA/clip.mkv',
    'C:/OVA/clip.mkv', 'Pack\\OVA\\clip.mkv', 'OVA/../clip.mkv', 'OVA/clip\u0000.mkv']) {
    assert.equal(isPackBonusVideo(name), false, name);
  }
});

test('adds one exact same-series Special with missing ownership and preserves main objects', async () => {
  const input = options();
  const result = await planPackBonuses(input);
  assert.equal(result.mainFiles[0], input.files[0]);
  assert.deepEqual(result.bonusFiles, [{ name: 'Pack/Specials/bonus.mkv', size: 100,
    anidbId: 42, episodeIds: [1002], kind: 'special', evidence: 'shoko_filename_prediction' }]);
  assert.deepEqual(result.skippedBonuses, []);
});

test('a related OVA in its own folder can use the same numbered Special coordinate as the season', async () => {
  const name = 'OVA/Side Story.S00E01.mkv';
  const result = await planPackBonuses(options({
    files: [file('Example.S01E01.mkv'), file(name)],
    offlineLookup: async ({ filename }) => preview(filename, 43, 3001),
    loadDetail: async () => detailFor(43, [episode(3001)], { title: 'Side Story', format: 'OVA' }),
  }));
  assert.deepEqual(result.bonusFiles?.map(({ name, anidbId, episodeIds }) => [name, anidbId, episodeIds]),
    [[name, 43, [3001]]]);
});

test('episode zero uses normal bonus identity and ownership checks rather than guessing a regular offset',async()=>{
 const files=[file('Example - 01.mkv'),file('Example - 00v3.mkv')];
 const found=await planPackBonuses(options({files}));
 assert.deepEqual(found.mainFiles,[files[0]]);
 assert.equal(found.bonusFiles[0].episodeIds[0],1002);
 assert.equal(found.bonusFiles[0].kind,'special');
 const unknown=await planPackBonuses(options({files,offlineLookup:async()=>({status:204})}));
 assert.deepEqual(unknown.mainFiles,[files[0]]);assert.equal(unknown.bonusFiles.length,0);
 const regular=await planPackBonuses(options({files,offlineLookup:async({filename})=>preview(filename,42,1001)}));
 assert.equal(regular.mainFiles.length,2);assert.equal(regular.bonusFiles.length,0);
 const owned=await planPackBonuses(options({files,readOwnership:async()=>({state:'available'})}));
 assert.equal(owned.bonusFiles.length,0);assert.equal(owned.skippedBonuses.length,1);
});

test('title-leading zero and conflicting regular coordinates stay in the main plan when prediction is unknown',async()=>{
 const files=['0 Saiji Start Dash Monogatari S01E01.mkv','0 Saiji Start Dash Monogatari - 01.mkv','Show S01E00 S01E01.mkv','Show - 00 - 01.mkv'].map(file);
 const found=await planPackBonuses(options({files,offlineLookup:async()=>({status:204})}));
 assert.deepEqual(found.mainFiles,files);assert.equal(found.skippedBonuses.length,0);
});

test('preserves all unclassified files including unsafe and passive entries for parent gates', async () => {
  const files = [file('Example.S01E01.mkv'), file('README.txt'), file('../OVA/clip.mkv')];
  assert.deepEqual((await planPackBonuses(options({ files }))).mainFiles, files);
});

test('unknown previews, joint coverage, wrong filenames and provider failures skip only the bonus', async () => {
  for (const offlineLookup of [async () => ({ status: 204 }), async () => ({ status: 503 }),
    async () => { throw Error('offline'); }, async ({ filename }) => {
      const result = preview(filename); result.release.CrossReferences.push(result.release.CrossReferences[0]); return result;
    }, async ({ filename }) => { const result = preview(filename);
      result.release.CrossReferences[0].PercentageEnd = 99; return result;
    }, async () => preview('wrong.mkv')]) {
    const result = await planPackBonuses(options({ offlineLookup }));
    assert.equal(result.mainFiles.length, 1);
    assert.equal(result.bonusFiles.length, 0);
    assert.equal(result.skippedBonuses.length, 1);
  }
});

test('cross-series bonuses require exact relation and complete own metadata for movie or OVA formats', async () => {
  for (const [format, kind, want] of [['OVA', 'series', 'ova'], ['OAD', 'series', 'ova'],
    ['TV Special', 'series', 'special'], [undefined, 'movie', 'movie']]) {
    const result = await planPackBonuses(options({
      offlineLookup: async ({ filename }) => preview(filename, 43, 2001),
      loadDetail: async ({ anidbId }) => detailFor(anidbId, [episode(2001, 'Episode')], { type: format, kind }),
    }));
    assert.equal(result.bonusFiles[0]?.anidbId, 43, format);
    assert.equal(result.bonusFiles[0]?.kind, want, format);
    assert.deepEqual(result.bonusFiles[0]?.episodeIds, [2001]);
  }
});

test('rejects unrelated identities, sequel TV and unavailable cross-series format or catalogue', async () => {
  for (const change of [
    { related: { ...related, items: [] } },
    { related: { ...related, anidbId: 99 } },
    { loadDetail: async () => detailFor(43, [episode(2001, 'Episode')], { type: 'TV' }) },
    { loadDetail: async () => detailFor(43, [episode(2001, 'Episode')]) },
    { loadDetail: async () => detailFor(99, [episode(2001, 'Episode')], { type: 'OVA' }) },
    { loadDetail: async () => ({ state: 'unavailable' }) },
    { loadDetail: async () => { throw Error('metadata'); } },
    { loadDetail: async () => detailFor(43, [episode(2002, 'Episode')], { type: 'OVA' }) },
    { loadDetail: async () => ({ ...detailFor(43, [episode(2001, 'Episode')], { type: 'OVA' }), complete: false }) },
  ]) {
    const result = await planPackBonuses(options({
      offlineLookup: async ({ filename }) => preview(filename, 43, 2001),
      loadDetail: async () => detailFor(43, [episode(2001, 'Episode')], { type: 'OVA' }), ...change }));
    assert.equal(result.bonusFiles.length, 0);
    assert.equal(result.mainFiles.length, 1);
    assert.equal(result.skippedBonuses.length, 1);
  }
});

test('same-series never imports regular episodes as bonuses and accepts known nonregular types', async () => {
  for (const type of ['Episode', 'Special', 'Credit', 'Trailer', 'Parody', 'Other', 'Unknown']) {
    const result = await planPackBonuses(options({ detail: detailFor(42, [episode(1002, type)]) }));
    assert.equal(result.bonusFiles.length, ['Episode', 'Unknown'].includes(type) ? 0 : 1, type);
  }
});

test('restricted metadata requires explicit authorization and uncertain metadata is neutral', async () => {
  for (const [restricted, allowRestricted, count] of [[true, false, 0], [true, true, 1],
    [null, true, 0], [false, false, 1]]) {
    const result = await planPackBonuses(options({ detail: { ...detail, restricted }, allowRestricted }));
    assert.equal(result.bonusFiles.length, count);
  }
});

test('ownership must be explicitly missing; unavailable callbacks and unsupported videos are optional skips', async () => {
  for (const change of [
    { readOwnership: async () => ({ state: 'owned' }) },
    { readOwnership: async () => ({ state: 'uncertain' }) },
    { readOwnership: async () => null },
    { readOwnership: async () => { throw Error('ownership'); } },
    { readOwnership: undefined }, { offlineLookup: undefined }, { loadDetail: undefined },
    { videoExtensions: { state: 'extensions', values: ['.mp4'] } },
  ]) {
    const result = await planPackBonuses(options(change));
    assert.equal(result.bonusFiles.length, 0);
    assert.equal(result.mainFiles.length, 1);
    assert.deepEqual(result.skippedBonuses.map(({ name, size }) => ({ name, size })),
      [{ name: 'Pack/Specials/bonus.mkv', size: 100 }]);
  }
});

test('bounds optional work to twenty files, coalesces metadata and checks sequentially', async () => {
  let loads = 0, active = 0, peak = 0;
  const result = await planPackBonuses(options({
    files: [file('Example.S01E01.mkv'), ...Array.from({ length: 23 }, (_, n) => file(`OVA/bonus${n}.mkv`))],
    offlineLookup: async ({ filename }) => { active++; peak = Math.max(peak, active);
      await Promise.resolve(); active--; return preview(filename, 43, 2001+Number(/bonus(\d+)/.exec(filename)[1])); },
    loadDetail: async () => { loads++; return detailFor(43, Array.from({length:23},(_,i)=>({...episode(2001+i,'Episode'),number:i+1})), { format: 'OVA' }); },
    readOwnership: async (identity) => { assert.equal(identity.anidbId,43);assert.ok(identity.episodeId>=2001&&identity.episodeId<2021); return { state: 'missing' }; },
  }));
  assert.equal(peak, 1);
  assert.equal(loads, 1);
  assert.equal(result.bonusFiles.length, 20);
  assert.equal(result.skippedBonuses.length, 3);
});

test('aggregate deadline skips hanging evidence and ignores late results', async () => {
  let finish;
  const started = Date.now();
  const result = await planPackBonuses(options({
    offlineLookup: () => new Promise((resolve) => { finish = resolve; }),
  }));
  assert.ok(Date.now() - started < 11_000);
  assert.equal(result.bonusFiles.length, 0);
  assert.equal(result.skippedBonuses.length, 1);
  finish(preview('bonus.mkv'));
  await Promise.resolve();
  assert.equal(result.bonusFiles.length, 0);
});

test('title words, bracket group names and unknown episode types do not authorize optional downloads', async () => {
  for (const name of ['My OP.mkv', 'My ED.mkv', 'My PV.mkv', 'Special Title.mkv',
    '[Trailer] Example - 01.mkv', '[Group OVA] Example - 01.mkv']) {
    assert.equal(isPackBonusVideo(name), false, name);
  }
  const result = await planPackBonuses(options({
    offlineLookup: async ({ filename }) => preview(filename, 43, 2001),
    loadDetail: async () => detailFor(43, [episode(2001, 'Unknown')], { type: 'OVA' }),
  }));
  assert.equal(result.bonusFiles.length, 0);
});

test('regular episode identity survives brackets and revision suffixes in bonus directories', () => {
  assert.equal(isPackBonusVideo('Extras/[Example S01E01].mkv'), false);
  assert.equal(isPackBonusVideo('OVA/Example.S01E01v2.mkv'), false);
});

test('cross-series metadata assembles complete pages and rejects changing format evidence', async () => {
  for (const [secondFormat, count] of [['OVA', 1], ['TV', 0]]) {
    const result = await planPackBonuses(options({
      offlineLookup: async ({ filename }) => preview(filename, 43, 2001),
      loadDetail: async ({ page }) => ({ ...detailFor(43,
        [episode(page === 1 ? 2001 : 2002, 'Episode')]), total: 2,
        page, complete: false, nextPage: page === 1 ? 2 : null,
        format: page === 1 ? 'OVA' : secondFormat }),
    }));
    assert.equal(result.bonusFiles.length, count, secondFormat);
  }
});

test('pure filename helper is independently importable and preserves video and path gates', async () => {
  const { isPackBonusVideo: classify } = await import('../src/acquisition/pack-bonus-name.mjs');
  assert.equal(classify, isPackBonusVideo);
  for (const name of ['OVA/clip.mkv', 'Pack/Disc/OVA/clip.mp4']) assert.equal(classify(name), true);
  for (const name of ['OVA/clip.exe', 'OVA/clip', 'OVA/readme.txt', 'OVA/S01E01.mkv',
    'OVA//clip.mkv', 'OVA/./clip.mkv', 'OVA./clip.mkv', 'OVA /clip.mkv', 'OVA/\u202eclip.mkv']) {
    assert.equal(classify(name), false, name);
  }
});

test('duplicate predictions and extras over the existing pack byte budget are skipped independently',async()=>{
 const duplicate=await planPackBonuses(options({files:[file('Example.S01E01.mkv'),file('Extras/one.mkv'),file('Extras/two.mkv')]}));
 assert.equal(duplicate.bonusFiles.length,1);assert.equal(duplicate.skippedBonuses[0].reason,'bonus_duplicate_target');
 const bounded=await planPackBonuses(options({files:[{name:'Example.S01E01.mkv',size:64*1024**3-50},file('Extras/one.mkv')]}));assert.equal(bounded.bonusFiles.length,0);assert.equal(bounded.skippedBonuses[0].reason,'bonus_byte_budget');
});

test('exact requested regular OVA files remain main episodes despite bonus-looking names',async()=>{const episodes=[episode(1001,'Episode'),{...episode(1002,'Episode'),number:2}],main=detailFor(42,episodes,{format:'OVA'});const files=[file('Example OVA 01.mkv'),file('Example OVA 02.mkv')];const result=await planPackBonuses(options({request:{anidbId:42,episodeIds:[1001,1002]},detail:main,files,offlineLookup:async({filename})=>preview(filename,42,filename.includes('01')?1001:1002)}));assert.deepEqual(result.mainFiles,files);assert.equal(result.bonusFiles.length,0);assert.equal(result.skippedBonuses.length,0);});
test('bonuses cannot exceed the shared five-hundred-file move boundary',async()=>{const videos=Array.from({length:450},(_,i)=>file('Example.S01E'+(i+1)+'.mkv')),subs=Array.from({length:50},(_,i)=>file('Subtitles/'+i+'.ass'));const result=await planPackBonuses(options({files:[...videos,...subs,file('Extras/one.mkv')]}));assert.equal(result.bonusFiles.length,0);assert.equal(result.skippedBonuses[0].reason,'bonus_file_limit');assert.equal(result.mainFiles.length,500);});
