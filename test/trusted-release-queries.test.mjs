import assert from 'node:assert/strict';
import test from 'node:test';
import {contradictsCatalogueSeason} from '../src/acquisition/selected-file-evidence.mjs';
import { packTitleConflict, trustedReleaseQueries, trustedIdentityTitles, trustedTargetedQueries, trustedPackQueries,
  trustedExtraRetrievalQueries } from
  '../src/acquisition/trusted-release-queries.mjs';

test('a numbered pack query is retrieval-only and preserves existing pack queries', () => {
  const title = 'Bungo Stray Dogs 5';
  const aliases = ['Bungou Stray Dogs (2023) TV'];
  assert.deepEqual(trustedPackQueries(title, aliases),
    ['Bungo Stray Dogs Season 5', 'Bungo Stray Dogs 5 batch', 'Bungou Stray Dogs (2023) TV batch']);
  assert.deepEqual(trustedIdentityTitles(title, aliases), [title, ...aliases]);
  assert.deepEqual(trustedPackQueries('Anime Part 2'), ['Anime Part 2 batch']);
  assert.deepEqual(trustedPackQueries('Anime 2023'), ['Anime 2023 batch']);
});

test('a catalogue OVA work adds bounded retrieval queries without establishing a release alias', () => {
  const detail = { title: 'Night City: Later Season', kind: 'series', format: 'TV', complete: true,
    episodes: [1, 2, 3].map(number => ({ id: number, type: 'Special', title: `Side Tales OVA ${number}` })) };
  detail.episodes.push({ id: 4, type: 'Special', title: 'Other Special' });
  const request = { linkedExtraWork: true, episodeIds: [2, 3] };
  assert.deepEqual(trustedExtraRetrievalQueries(detail, request, []), ['Night City Side Tales', 'Side Tales OVA']);
  assert.deepEqual(trustedIdentityTitles(detail.title), [detail.title]);
  assert.deepEqual(trustedExtraRetrievalQueries(detail, { ...request, episodeIds: [3, 4] }, []), []);
  assert.deepEqual(trustedExtraRetrievalQueries({ ...detail, complete: false }, request, []), []);
});

test('a long same-ID title keeps its distinctive main title for release search', () => {
  const longTitle = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu: ' +
    'Youzumi to Party Tsuihou Sareta Ore wa, Kawaii Support Yousei to ' +
    'Issho ni Toritateta Maryoku o Unyou Shite Saikyou o Mezasu';
  const english = 'Magic Repo Man: Dumped by My Party, ' +
    "I'll Cash In with a Cute Support Fairy to Become the Strongest!";
  const shortTitle = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu';
  assert.deepEqual(trustedReleaseQueries(longTitle, [english]),
    [shortTitle, 'Kashita Maryoku wa', english, english.replace(':','')]);
  assert.deepEqual(trustedTargetedQueries(longTitle, [english], 1),
    [`${shortTitle} 01`, 'Kashita Maryoku wa 01', `${english} 01`, `${english.replace(':','')} 01`]);
  assert.deepEqual(trustedIdentityTitles(longTitle, [english]),
    [shortTitle, english]);
});

test('an arbitrary repeated long title without a distinctive prefix stays unusable', () => {
  assert.deepEqual(trustedReleaseQueries('L'.repeat(121)), []);
  assert.deepEqual(trustedReleaseQueries(`X: ${'L'.repeat(121)}`), []);
});

test('a long title without a colon gets one bounded retrieval prefix', () => {
  const title = 'The Unusually Long Name of a Faraway Anime ' +
    'and Its Continuing Adventures '.repeat(5);
  assert.deepEqual(trustedReleaseQueries(title, ['Official English Name']),
    ['The Unusually Long', 'Official English Name']);
  assert.deepEqual(trustedIdentityTitles(title, ['Official English Name']),
    ['Official English Name']);
});

test('the extra long-title query does not displace existing same-ID aliases', () => {
  const longTitle = 'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu: ' +
    'Long subtitle '.repeat(12);
  assert.deepEqual(trustedReleaseQueries(longTitle,
    ['Alternative Japanese', 'Magic Repo Man']), [
    'Kashita Maryoku wa "Revo-barai" de Kyousei Choushuu',
    'Kashita Maryoku wa', 'Alternative Japanese', 'Magic Repo Man',
  ]);
});

test('keeps a same-ID romanized synonym and English official title in bounded queries', () => {
  const title = 'The Strongest Dull Prince`s Secret Battle for the Throne';
  const main = 'Saikyou Degarashi Ouji no An`yaku Teii Arasoi: Munou o Enjiru SS Rank Ouji wa Koui Keishou-sen o Kage kara Shihai Suru';
  const synonym = 'Saikyou Degarashi Ouji no Anyaku Teii Arasoi';
  const english = 'The Insipid Prince`s Furtive Grab for the Throne';
  assert.deepEqual(trustedReleaseQueries(title, [main, synonym, english]),
    [title, main, synonym, english]);
  assert.deepEqual(trustedIdentityTitles(title, [main, synonym, english]),
    [title, main, synonym, english]);
  assert.deepEqual(trustedTargetedQueries(title, [main, synonym, english], 1),
    [`${title} 01`, `${synonym} 01`, `${english} 01`]);
});

test('a long title below the provider limit gets a spare bounded retrieval prefix, not identity evidence', () => {
  const title = 'Mezametara Saikyou Soubi to Uchuusen Mochi Datta no de, Ikkodate Mezashite Youhei to Shite Jiyuu ni Ikitai';
  const alias = 'Reborn as a Space Mercenary: I Woke Up Piloting the Strongest Starship!';
  const queries = trustedReleaseQueries(title, [alias]);
  assert.ok(title.length < 120);
  assert.ok(queries.includes('Mezametara Saikyou Soubi'));
  assert.ok(queries.includes(alias));
  assert.ok(queries.length <= 4);
  assert.ok(trustedTargetedQueries(title, [alias], 8).includes('Mezametara Saikyou Soubi 08'));
  assert.ok(!trustedIdentityTitles(title, [alias]).includes('Mezametara Saikyou Soubi'));
});

test('a completed unnumbered title preserves batch discovery without inventing a season', () => {
  const title = 'Example Book of Friends';
  const aliases = ['Official Alternate Title'];
  assert.deepEqual(trustedPackQueries(title, aliases), [
    'Example Book of Friends batch', 'Official Alternate Title batch',
  ]);
  assert.deepEqual(trustedIdentityTitles(title, aliases), [title, ...aliases]);
  assert.deepEqual(trustedPackQueries('Example Season 2'), ['Example Season 2 batch']);
  assert.deepEqual(trustedPackQueries('Example First Season'), ['Example First Season batch']);
});

test('a residual TV member keeps its plain pack range during title validation',()=>{
  const episodes=Array.from({length:12},(_,i)=>({id:101+i,number:i+1,type:'Episode'}));
  const detail={format:'TV',title:'Example',kind:'series',episodes};
  const video=n=>({name:'Example - '+String(n).padStart(2,'0')+'.mkv',episodeIds:[100+n]});
  const source=[video(8),video(9),video(10),{name:'Example - 10.en.ass'}];
  const conflict=(title,n=10,contents=source)=>packTitleConflict(detail,[],()=>[],
    '[Group] '+title+' [1080p WEB]',[video(n)],contents);
  for(const title of ['Example 08-10','Example 08 - 10','Example [08-10]','Example 08-10 [10bit]']){
    for(const n of [8,9,10])assert.equal(conflict(title,n),false);
    assert.equal(conflict(title,10,[video(10)]),true);
    assert.equal(conflict(title,10,[video(7),video(9),video(10)]),true);
    assert.equal(conflict(title,10,[video(9),video(9),video(10)]),true);
  }
  for(const title of ['Example 2 - 10','Example 08-10 S02','Example Season 08 - 10',
    'Example 09-10','Example 11-10','Example Sequel 08-10','Example 08 - 10 Season 2']){
    assert.equal(conflict(title),true,title);
  }
});

test('an explicit season after a Web pack range can contradict a trusted season',()=>{
  const detail={format:'Web',title:'Example',episodes:[{id:110,number:10,type:'Episode'}]};
  const files=[{name:'Example - 10.mkv',episodeIds:[110]}];
  const conflict=(suffix,aliases=['Example Season 1'])=>contradictsCatalogueSeason(detail,aliases,()=>[],
    '[Group] Example 08-10 '+suffix+' [1080p WEB]',files);
  for(const opposite of ['Second Season','Season Two','[Season Two]','Season 2','2nd Season']){
    assert.equal(conflict(opposite),true,opposite);
  }
  assert.equal(conflict('First Season',['Example Season 2']),true);
  assert.equal(conflict('First Season'),false);
  assert.equal(conflict('Second Season',[]),false);
  assert.equal(conflict('Second Season',['Example 08-10 Second Season','Example Season 1']),false);
  assert.equal(conflict('The Second Season'),false);
});
