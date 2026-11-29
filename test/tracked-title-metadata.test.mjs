import test from 'node:test';import assert from 'node:assert/strict';
import {element} from './helpers/controller-dom.mjs';import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
import {createTrackingController} from '../src/web/public/tracking-controller.mjs';
import {createViewHelpers} from '../src/web/public/view-helpers.mjs';
for(const cache of ['cold','title_only','missing_chinese','missing_english','complete'])test('tracked title retains Chinese visibility and preferred English title (cache='+cache+')',async()=>{
 const known={anidbId:42,title:'Original',englishTitle:'English',adult:false,chineseProduction:true};
 const cached=cache==='title_only'?{anidbId:42,title:'Original'}:{...known};
 if(cache==='missing_chinese')delete cached.chineseProduction;
 if(cache==='missing_english')delete cached.englishTitle;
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

test('known absence of an English title is complete metadata',async()=>{
 const state={user:{id:7},preferEnglish:true,searchItems:new Map([[42,{anidbId:42,title:'Original',englishTitle:null,chineseProduction:false,adult:false}]]),airingPreferences:{mode:'custom',trackedAnidbIds:[42]}};
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};byId('tracked-titles').open=true;
 const controller=createTrackingController({state,byId,element,document:{querySelectorAll:()=>[]},sessionResponses:createResponseEpoch(),api:async()=>{assert.fail('must not refetch known absent English title')},markAdult:row=>row});
 controller.renderTrackedTitles();await new Promise(resolve=>setImmediate(resolve));
 assert.match(byId('tracked-titles-list').querySelector('a').textContent,/Original/);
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
