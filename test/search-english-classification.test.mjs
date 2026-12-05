import assert from 'node:assert/strict';import test from 'node:test';
import {createSearchController} from '../src/web/public/search-controller.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
for(const hasTitle of [false,true])for(const preferEnglish of [false,true])for(const stale of [false,true])test('already-returned English title updates a current search once: '+[hasTitle,preferEnglish,stale],async()=>{
  let replacement=null,reads=0;
  const node={dataset:{adult:'unknown',anidbId:'42'},closest:()=>null,querySelector:()=>null,replaceWith:value=>replacement=value};
  const state={user:{id:7},showAdult:false,showChinese:true,preferEnglish,searchToken:1,lastSearchQuery:'discover:Example',searchItems:new Map([[42,{anidbId:42,...(hasTitle?{title:'Original spelling'}:{}),libraryPresence:{state:'unknown'}}]])};
  const sessions=createResponseEpoch();
  const controller=createSearchController({state,document:{querySelectorAll:()=>[node]},location:{hash:'#/discover?q=Example'},sessionResponses:sessions,
    verifier:{verify:async(ids,callback)=>{reads++;if(stale)sessions.invalidate();callback(42,false,{anidbId:42,title:'Provider spelling',englishTitle:'English spelling',restricted:false,libraryPresence:{state:'available'}});}},
    searchResultCard:entry=>({label:preferEnglish?entry.englishTitle??entry.title:entry.title}),applyAdultVisibility(){}});
  await controller.classifySearchCards(1);const result=state.searchItems.get(42);
  assert.equal(reads,1);
  assert.equal(result.englishTitle,stale?undefined:'English spelling');
  if(!stale){assert.equal(result.title,hasTitle?'Original spelling':'Provider spelling');if(hasTitle)assert.equal(result.libraryPresence.state,'unknown');}
  const shouldReplace=!stale;
  assert.equal(Boolean(replacement),shouldReplace);if(shouldReplace&&preferEnglish)assert.equal(replacement.label,'English spelling');
});

test('Library classifies its current results without queueing hidden Discover cards', async () => {
  const card = id => ({ dataset: { anidbId: String(id), adult: 'unknown' }, querySelector: () => null });
  const discover = [card(1), card(42)];
  const library = [card(42), card(43)];
  const location = { hash: '#/library?q=Example' };
  const state = { user: { id: 7 }, showAdult: false, showChinese: true, searchToken: 1, lastSearchQuery: 'library:Example',
    searchItems: new Map([[42, { title: 'One' }], [43, { title: 'Two' }]]) };
  const read = [];
  const controller = createSearchController({ state, location, sessionResponses: createResponseEpoch(),
    document: { querySelectorAll: selector => [
      ...(selector.includes('#results') ? discover : []),
      ...(selector.includes('#library-search-results') ? library : []),
    ] },
    verifier: { async verify(ids, classified) {
      read.push(...ids);
      for (const id of ids) classified(id, false);
    } }, applyAdultVisibility() {} });
  await controller.classifySearchCards(1);
  assert.deepEqual(read, [42, 43]);
  assert.deepEqual(library.map(node => node.dataset.adult), ['false', 'false']);
  assert.deepEqual(discover.map(node => node.dataset.adult), ['unknown', 'unknown']);
  library[0].dataset.adult = 'unknown';
  location.hash = '#/library?q=Changed';
  await controller.classifySearchCards(1);
  location.hash = '#/airing';
  await controller.classifySearchCards(1);
  assert.deepEqual(read, [42, 43]);
});
