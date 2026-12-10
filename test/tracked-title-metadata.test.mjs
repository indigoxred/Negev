import test from 'node:test';import assert from 'node:assert/strict';
import {element} from './helpers/controller-dom.mjs';import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
import {createTrackingController} from '../src/web/public/tracking-controller.mjs';
import {createViewHelpers} from '../src/web/public/view-helpers.mjs';
for(const cache of ['cold','title_only','missing_chinese','missing_english','unchecked_null','complete'])test('tracked title retains Chinese visibility and preferred English title (cache='+cache+')',async()=>{
 const known={anidbId:42,title:'Original',englishTitle:'English',adult:false,chineseProduction:true};
 const cached=cache==='title_only'?{anidbId:42,title:'Original'}:{...known};
 if(cache==='missing_chinese')delete cached.chineseProduction;
 if(cache==='missing_english')delete cached.englishTitle;
 if(cache==='unchecked_null')cached.englishTitle=null;
 const state={user:{id:7},preferEnglish:true,showChinese:false,searchItems:new Map(cache==='cold'?[]:[[42,cached]]),airingPreferences:{mode:'custom',trackedAnidbIds:[42]}};
 let reads=0;
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};byId('tracked-titles').open=true;
 const document={createElement:element,querySelectorAll:selector=>byId('tracked-titles-list').querySelectorAll(selector)},helpers=createViewHelpers({state,byId,document});
 const markAdult=(row,item)=>{row.dataset.chineseProduction=String(item.chineseProduction===true);row.hidden=item.chineseProduction===true;return row};
 const controller=createTrackingController({state,byId,element,document,sessionResponses:createResponseEpoch(),api:async()=>{reads++;return{state:'display',...known,
   englishTitle:cache==='missing_chinese'?undefined:known.englishTitle,restricted:false}},markAdult,titleLabel:helpers.titleLabel,preferredDisplayTitle:helpers.preferredDisplayTitle,
  applyAdultVisibility:()=>{for(const row of byId('tracked-titles-list').children)markAdult(row,state.searchItems.get(42))}});
 controller.renderTrackedTitles();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(state.searchItems.get(42).chineseProduction,true);assert.equal(state.searchItems.get(42).englishTitle,'English');
 assert.equal(byId('tracked-titles-list').children[0].hidden,true);assert.match(byId('tracked-titles-list').querySelector('a').textContent,/English/);
 controller.renderTrackedTitles();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(reads,cache==='complete'?0:1,'complete facts do not rehydrate on every render');
});

test('confirmed absence of an English title is complete metadata',async()=>{
 const state={user:{id:7},preferEnglish:true,searchItems:new Map([[42,{anidbId:42,title:'Original',englishTitle:null,englishTitleChecked:true,chineseProduction:false,adult:false}]]),airingPreferences:{mode:'custom',trackedAnidbIds:[42]}};
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};byId('tracked-titles').open=true;
 let reads=0;
 const controller=createTrackingController({state,byId,element,document:{querySelectorAll:()=>[]},sessionResponses:createResponseEpoch(),api:async()=>{reads++;return{state:'unavailable'}},markAdult:row=>row});
 controller.renderTrackedTitles();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(reads,0,'must not refetch confirmed absent English title');
 assert.match(byId('tracked-titles-list').querySelector('a').textContent,/Original/);
});

test('an unchecked null hydrates once and caches confirmed English-title absence',async()=>{
 const state={user:{id:7},preferEnglish:true,searchItems:new Map([[42,{anidbId:42,title:'Original',englishTitle:null,englishTitleChecked:false,chineseProduction:false,adult:false}]]),airingPreferences:{mode:'custom',trackedAnidbIds:[42]}};
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};byId('tracked-titles').open=true;
 let reads=0;
 const controller=createTrackingController({state,byId,element,document:{querySelectorAll:()=>[]},sessionResponses:createResponseEpoch(),
  api:async()=>{reads++;return{state:'display',title:'Original',englishTitle:null,chineseProduction:false,restricted:false}},markAdult:row=>row,applyAdultVisibility(){}});
 controller.renderTrackedTitles();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(reads,1);assert.equal(state.searchItems.get(42).englishTitleChecked,true);
 controller.renderTrackedTitles();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(reads,1,'confirmed absence must not restart display reads on every render');
});

test('partial tracked metadata response cannot cross a session change',async()=>{
 const original={anidbId:42,title:'Original'},state={user:{id:7},preferEnglish:true,searchItems:new Map([[42,original]]),airingPreferences:{mode:'custom',trackedAnidbIds:[42]}};
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};byId('tracked-titles').open=true;
 const epoch=createResponseEpoch(),gate=Promise.withResolvers();let visibilityWrites=0;
 const controller=createTrackingController({state,byId,element,document:{querySelectorAll:()=>[]},sessionResponses:epoch,
   api:()=>gate.promise,markAdult:row=>row,applyAdultVisibility:()=>visibilityWrites++});
 controller.renderTrackedTitles();epoch.invalidate();state.user={id:8};
 gate.resolve({state:'display',title:'Private old response',englishTitle:'Old English',chineseProduction:true,restricted:true});
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(state.searchItems.get(42),original);
 assert.equal(visibilityWrites,0);
 assert.doesNotMatch(byId('tracked-titles-list').textContent,/Private old response|Old English/);
});

test('a session reset clears the already-rendered private tracked list immediately', async()=>{
 const state={user:{id:7},searchItems:new Map([[42,{anidbId:42,title:'Private title'}]]),airingPreferences:{mode:'custom',trackedAnidbIds:[42]}};
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};
 const panel=byId('tracked-titles');panel.open=true;
 const epoch=createResponseEpoch(),gate=Promise.withResolvers();
 const controller=createTrackingController({state,byId,element,document:{querySelectorAll:()=>[]},sessionResponses:epoch,api:()=>gate.promise,markAdult:row=>row});
 controller.renderTrackedTitles();
 assert.match(byId('tracked-titles-list').textContent,/Private title/);
 epoch.invalidate();state.airingPreferences=null;state.user={id:8};
 controller.resetTracking();
 assert.equal(panel.open,false);
 assert.equal(byId('tracked-count').textContent,'');
 assert.equal(byId('tracked-titles-list').children.length,0);
 gate.resolve({state:'display',title:'Late private title'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(byId('tracked-titles-list').children.length,0);
});

for (const returnPath of ['browser Back', 'Back to Airing']) {
  test(`${returnPath} keeps 40 tracked rows and originating focus through an unchanged preference response`, async () => {
    const ids = Array.from({ length: 40 }, (_, i) => 100 + i);
    const initial = { mode: 'custom', trackedAnidbIds: ids };
    const state = { user: { id: 7, adultAllowed: true }, routePage: 'airing',
      airingPreferences: initial, searchItems: new Map(ids.map(id => [id, {
        anidbId: id, title: 'Title ' + id, chineseProduction: false,
        englishTitle: null, englishTitleChecked: true,
      }])) };
    const nodes = new Map();
    const byId = id => {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    };
    byId('tracked-titles').open = true;
    const response = Promise.withResolvers();
    const document = { activeElement: null, querySelectorAll: selector =>
      byId('tracked-titles-list').querySelectorAll(selector) };
    const tracking = createTrackingController({ state, byId, element, document,
      sessionResponses: createResponseEpoch(), markAdult: row => row, applyAdultVisibility() {},
      api: url => { assert.equal(url, '/api/airing/preferences'); return response.promise; } });
    tracking.renderTrackedTitles();
    const list = byId('tracked-titles-list');
    await list.children.at(-1).click();
    const originatingRow = list.children.at(-1);
    const link = originatingRow.querySelector('a');
    const returning = tracking.ensureTrackingPreferences({ fresh: true });
    document.activeElement = link;
    response.resolve({ ...initial, trackedAnidbIds: [...ids] });
    await returning;
    tracking.renderTrackedTitles();
    assert.equal(list.children.length, 40);
    assert.equal(list.children.at(-1), originatingRow);
    assert.equal(document.activeElement, link);
    assert.equal(link.isConnected, true);
  });
}

test('tracked metadata shares the minute budget and offers recovery after a provider rate limit', async () => {
  const { createCatalogueReadPacer } = await import('../src/web/public/search-pages.mjs');
  let time = 0;
  const reads = [];
  const pacer = createCatalogueReadPacer({ burst: 4, now: () => time,
    sleep: async ms => { time += ms; } });
  const state = { user: { id: 7 }, searchItems: new Map(),
    airingPreferences: { mode: 'custom', trackedAnidbIds: Array.from({ length: 40 }, (_, i) => 100 + i) } };
  const nodes = new Map(), byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  byId('tracked-titles').open = true;
  const controller = createTrackingController({ state, byId, element,
    document: { querySelectorAll: () => [] }, markAdult: row => row, applyAdultVisibility() {},
    sessionResponses: createResponseEpoch(), displayPacer: pacer,
    api: async url => {
      const id = Number(url.split('/').at(-2));
      reads.push([id, time]);
      if (reads.length === 1) throw Object.assign(new Error('rate limit'), { status: 429, retryAfter: '65' });
      return { state: 'display', anidbId: id, title: 'Title ' + id,
        englishTitle: null, chineseProduction: false, restricted: false };
    },
  });
  controller.renderTrackedTitles();
  const list = byId('tracked-titles-list');
  await list.children.at(-1).click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 40);
  assert.equal(reads[1][1], 65_000);
  for (const [, at] of reads) assert.ok(reads.filter(([, time]) => time >= at && time < at + 60_000).length <= 10);
  const row = list.children[0];
  assert.equal(row.querySelectorAll('button').at(-1).hidden, false);
  await row.querySelectorAll('button').at(-1).click();
  assert.equal(state.searchItems.get(100).title, 'Title 100');
  assert.equal(row.querySelectorAll('button').at(-1).hidden, true);
});
