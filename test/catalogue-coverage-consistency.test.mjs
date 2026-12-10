
import test from 'node:test';
import assert from 'node:assert/strict';
import { filmEditionAvailable } from '../src/web/public/film-editions.mjs';
import { cachedRegularCoverage } from '../src/web/card-coverage.mjs';
import { filmEntryRequestState, installmentRequestState, summarizeFilmAvailability, titleAvailabilitySummary } from '../src/web/public/season-availability-presentation.mjs';
import { relatedAvailabilityText, seasonRequestStatus } from '../src/web/public/season-request-selection.mjs';
import { requestReleaseState } from '../src/requests/request-release-state.mjs';
import { catalogueAvailability } from '../src/web/public/card-availability.mjs';
import { madokaFilms } from './fixtures/madoka-film-collection.mjs';

const entries = (names, available = names.map((_, i) => i+1)) => names.map((title,i)=>({
  type:'Episode', id:i+1, number:i+1, title,
  availability:available.includes(i+1) ? 'available' : 'unknown',
}));

function film(episodes) {
  const ids = new Set(episodes.filter(item => item.availability==='available').map(item => item.id));
  return {
    direct:filmEditionAvailable(episodes,ids),
    detail:summarizeFilmAvailability({kind:'movie',episodes,nextPage:null}).available,
    card:cachedRegularCoverage({asOf:'2026-12-05',verifiedIds:ids,index:{kind:'movie',regularEpisodes:episodes,regularIds:episodes.map(e=>e.id)}}).filmAvailable,
  };
}

test('verified part and disc editions stay independent', () => {
  assert.deepEqual(film(entries(['Part 1 of 2','Part 2 of 2','Disc 1 of 2','Disc 2 of 2'],[1,2])),
    {direct:true,detail:true,card:true});
  assert.deepEqual(film(entries(['Part 1 of 2','Disc 2 of 2'])),
    {direct:false,detail:false,card:false});
  assert.deepEqual(film(entries(['Part 1','Part 2'])),
    {direct:false,detail:false,card:false});
  assert.deepEqual(film(entries(['',''],[1])),
    {direct:false,detail:false,card:false});
  assert.deepEqual(film(entries([''])), {direct:true,detail:true,card:true});
});

test('film pickers refuse owned, absent and closed selections', () => {
  const input={kind:'movie',episodes:entries(['Part 1 of 2','Part 2 of 2'],[1]),nextPage:null};
  assert.equal(filmEntryRequestState({...input,selectedId:1}),'already_available');
  assert.equal(filmEntryRequestState({...input,selectedId:2}),'requestable');
  assert.equal(filmEntryRequestState({...input,selectedId:2,requestsOpen:false}),'requests_closed');
});

test('one playable film does not block an unrelated unowned film in the same title', () => {
  const episodes = entries(['To the Sea', 'Hiiragi Mix'], [1]);
  assert.equal(summarizeFilmAvailability({ kind: 'movie', episodes, nextPage: null }).available, true);
  assert.equal(filmEntryRequestState({ episodes, nextPage: null, selectedId: 1 }), 'already_available');
  assert.equal(filmEntryRequestState({ episodes, nextPage: null, selectedId: 2 }), 'requestable');
  assert.equal(filmEntryRequestState({ episodes, nextPage: null, selectedId: 0 }), 'entry_unavailable');
});

test('version names after a part coordinate do not combine two cuts', () => {
  const names = ['Part 1 of 2: Extended Cut', 'Part 2 of 2: Theatrical Cut'];
  assert.deepEqual(film(entries(names)), { direct: false, detail: false, card: false });
  assert.deepEqual(film(entries([...names, 'Part 2 of 2: Extended Cut'])),
    { direct: true, detail: true, card: true });
});

test('historical end determines finished state even before all pages arrive', () => {
  assert.equal(requestReleaseState({kind:'series',airDate:'2023-01-01',endDate:'2024-01-01',
    episodeCount:148,complete:false,total:148,page:1,nextPage:2,
    episodes:entries(['One','Two'])}, '2026-12-05'),'completed');
});

test('named film parts keep the missing disc selectable and do not combine editions', () => {
  for (const names of [
    ['Part 1 of 2: Arrival', 'Part 2 of 2: Departure'],
    ['Extended Edition - Disc 1 of 2', 'Extended Edition - Disc 2 of 2'],
  ]) {
    const episodes=entries(names,[1]);
    assert.deepEqual(film(episodes), {direct:false,detail:false,card:false});
    assert.equal(filmEntryRequestState({ episodes,nextPage:null,selectedId:2 }), 'requestable');
    assert.deepEqual(film(entries(names)), {direct:true,detail:true,card:true});
    assert.equal(summarizeFilmAvailability({ kind:'movie', episodes:entries(names), nextPage:2 }).available, false);
  }
  assert.deepEqual(film(entries(['Extended Edition - Disc 1 of 2', 'Theatrical Edition - Disc 2 of 2'])),
    {direct:false,detail:false,card:false});
  assert.deepEqual(film(entries(['Extended Edition - Disc 1', 'Extended Edition - Disc 2'])),
    {direct:false,detail:false,card:false});
});

test('an incomplete declared series roster cannot close the request controls', () => {
  const episodes=entries(['Only listed episode']);
  const input={kind:'series',episodeCount:2,episodes,nextPage:null};
  assert.equal(seasonRequestStatus(input).selectable,true);
  assert.equal(installmentRequestState(input),'requestable');
  assert.notEqual(titleAvailabilitySummary(input).state,'available');
  const projected=cachedRegularCoverage({asOf:'2026-12-05',verifiedIds:new Set([1]),index:{
    kind:'series',episodeCount:2,regularEpisodes:episodes,regularIds:[1],
  }});
  assert.deepEqual({verified:projected.verified,listed:projected.total,declared:projected.declaredTotal},{verified:1,listed:1,declared:2});
});

test('an exact alternate entry is visible without claiming the canonical film or season',()=>{
  for (const kind of ['movie','series']) {
    const episodes=[{...entries(['Canonical'])[0],availability:'unknown'},
      {id:2,type:'Other',number:1,title:'Alternate entry',availability:'available'}];
    const summary=titleAvailabilitySummary({kind,episodes,nextPage:null,episodeCount:1});
    assert.match(summary.text,/Alternate entry playable in Plex/);
    assert.equal(summary.state,'partial');
    assert.equal(installmentRequestState({kind,episodes,nextPage:null,episodeCount:1}),'requestable');
    const card=cachedRegularCoverage({asOf:'2026-12-05',verifiedIds:new Set([2]),index:{
      kind,episodeCount:1,regularEpisodes:[episodes[0]],regularIds:[1],alternateIds:[2],
    }});
    assert.equal(card.verified,0);
    assert.equal(card.alternateVerified,1);
    assert.equal(card.filmAvailable,kind==='movie'?false:undefined);
    assert.match(catalogueAvailability({state:'in_library',regularCoverage:card}).text,/Alternate entry available/);
  }
});

test('film collection counts match in details, related titles and catalogue cards', () => {
  for (const [names, verifiedIds, expectedCount, expectedState] of [
    [['Hiiragi Mix', 'To the Sea'], [2], '1/2', 'partial'],
    [['The Phantom in the Rain', 'The Ashes of Rage', 'The Curse of the Serpent'],
      [1, 2], '2/3', 'partial'],
    [['Hiiragi Mix', 'To the Sea'], [1, 2], '2/2', 'available'],
  ]) {
    const movies = entries(names, verifiedIds);
    const detail = { kind: 'movie', state: 'details', episodes: movies, nextPage: null };
    const coverage = cachedRegularCoverage({ asOf: '2026-12-10', verifiedIds: new Set(verifiedIds),
      index: { kind: 'movie', regularEpisodes: movies, regularIds: movies.map(movie => movie.id) } });
    const card = catalogueAvailability({ state: 'in_library', regularCoverage: coverage });
    assert.equal(titleAvailabilitySummary(detail).text.split(' · ')[0], expectedCount + ' films available');
    assert.equal(titleAvailabilitySummary(detail).state, expectedState);
    assert.equal(relatedAvailabilityText(detail), expectedCount + ' films available');
    assert.deepEqual(card, { text: expectedCount + ' films available', state: expectedState });
    if (movies.some(movie => movie.availability === 'unknown')) {
      assert.equal(filmEntryRequestState({ ...detail,
        selectedId: movies.find(movie => movie.availability === 'unknown').id }), 'requestable');
    }
  }
});

test('alternate cuts and multipart editions do not become a film collection', () => {
  for (const movies of [
    entries(['Complete Movie', 'Extended Edition'], [1]),
    entries(['Theatrical Cut', 'Director’s Cut'], [1]),
    entries(['Same Film (Theatrical)', 'Same Film (Extended)'], [1]),
    entries(['Part One', 'Part Two'], [1]),
    entries(['Same film', 'Same Film'], [1]),
    entries(['Part 1 of 2: Extended Cut', 'Part 2 of 2: Extended Cut',
      'Part 1 of 2: Theatrical Cut', 'Part 2 of 2: Theatrical Cut'], [1, 2]),
  ]) {
    const detail = { kind: 'movie', state: 'details', episodes: movies, nextPage: null };
    const coverage = cachedRegularCoverage({ asOf: '2026-12-10',
      verifiedIds: new Set(movies.filter(movie => movie.availability === 'available').map(movie => movie.id)),
      index: { kind: 'movie', regularEpisodes: movies, regularIds: movies.map(movie => movie.id) } });
    assert.equal(titleAvailabilitySummary(detail).state, 'available');
    assert.doesNotMatch(titleAvailabilitySummary(detail).text, /\d+\/\d+ films/);
    assert.equal(relatedAvailabilityText(detail), 'Film available');
    assert.deepEqual(catalogueAvailability({ state: 'in_library', regularCoverage: coverage }),
      { text: 'Film available', state: 'available' });
  }
});

test('numbered films released separately retain exact collection coverage when any film is withdrawn', () => {
  for (const withdrawn of [null, ...madokaFilms]) {
    const episodes = madokaFilms.map(film => ({ ...film,
      availability: film === withdrawn ? 'unknown' : 'available' }));
    const verifiedIds = new Set(episodes.filter(film => film.availability === 'available').map(film => film.id));
    const detail = { state: 'details', complete: true, kind: 'movie', anidbId: 8778,
      total: episodes.length, nextPage: null, episodes };
    const coverage = cachedRegularCoverage({ asOf: '2026-12-11', verifiedIds,
      index: { kind: 'movie', regularEpisodes: episodes, regularIds: episodes.map(film => film.id) } });
    const label = withdrawn ? '2/3 films available' : '3/3 films available';
    const state = withdrawn ? 'partial' : 'available';
    assert.equal(titleAvailabilitySummary(detail).text.split(' · ')[0], label);
    assert.equal(relatedAvailabilityText(detail), label);
    assert.deepEqual(catalogueAvailability({ state: 'in_library', regularCoverage: coverage }), { text: label, state });
    if (!withdrawn) continue;
    assert.equal(episodes.find(movie => movie.availability === 'unknown')?.title, withdrawn.title);
    for (const movie of episodes) {
      assert.equal(filmEntryRequestState({ ...detail, selectedId: movie.id }),
        movie.id === withdrawn.id ? 'requestable' : 'already_available');
    }
  }
});

test('numbered labels without separate confirmed release dates or with a physical total stay split', () => {
  for (const episodes of [
    madokaFilms.map(movie => ({ ...movie, airDate: '2012-10-06' })),
    madokaFilms.map(movie => ({ ...movie, airDate: movie.airDate.slice(0, 7) })),
    madokaFilms.map(movie => ({ ...movie, title: movie.title.replace(':', ' of 3:') })),
    madokaFilms.map(movie => movie.number === 3 ? { ...movie, title: 'Part 3: Eternal' } : movie),
    madokaFilms.slice(1),
  ]) {
    const summary = summarizeFilmAvailability({ kind: 'movie', episodes, nextPage: null });
    assert.equal(summary.collection, undefined);
  }
});
