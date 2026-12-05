import test from 'node:test';import assert from 'node:assert/strict';
import {element} from './helpers/controller-dom.mjs';
import {createViewHelpers} from '../src/web/public/view-helpers.mjs';
import {createSearchController} from '../src/web/public/search-controller.mjs';
import {createRequestController} from '../src/web/public/request-controller.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
for(const initialEnglish of [false,true])test('late English classification then preference toggle; initial='+initialEnglish,async()=>{
 const state={user:{id:7},showAdult:false,showChinese:true,preferEnglish:false,searchToken:1,lastSearchQuery:'discover:Original',searchItems:new Map([[42,{anidbId:42,title:'Original',...(initialEnglish?{englishTitle:'English'}:{})}]])};
 let card;const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
 const document={createElement:tag=>element(tag),querySelectorAll:selector=>selector==='[data-title-alias]'?[]:selector==='[data-english-title]'?(card.label.dataset.englishTitle?[card.label]:[]):[card]};
 const helpers=createViewHelpers({state,byId,document});const makeCard=item=>({dataset:{adult:'unknown',anidbId:'42'},label:helpers.titleLabel(item),closest:()=>null,querySelector:()=>null,replaceWith:node=>{card=node;}});card=makeCard(state.searchItems.get(42));
 const search=createSearchController({state,document,location:{hash:'#/discover?q=Original'},sessionResponses:createResponseEpoch(),verifier:{verify:async(ids,callback)=>callback(42,false,{title:'Original',englishTitle:'English'})},searchResultCard:makeCard,applyAdultVisibility(){}});
 await search.classifySearchCards(1);assert.equal(state.searchItems.get(42).englishTitle,'English');state.preferEnglish=true;helpers.applyTitlePreference();
 const actual=card.label.textContent;console.log(JSON.stringify({scenario:'English toggle',initialEnglish,actual,expected:'English'}));assert.equal(actual,'English');
});
for(const focused of [true,false])for(const silent of [true,false])for(const automaticToggle of [true,false])test('explicit closed request group through refresh; '+[focused,silent,automaticToggle],async()=>{
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};const values=new Map([['negev.history.7.cancelled','closed']]),storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
 const state={user:{id:7,role:'member'},requestScope:'mine',nextBeforeId:{},focusedRequestId:focused?4:null};
 const item={id:4,status:'cancelled',requesterId:7,anidbId:42,title:'Example',kind:'series',episodeIds:[1001],monitorFuture:false,createdMs:1000,progress:{state:'saved',targetCount:1,publicAvailability:'unverified'}};
 const rendered=(...args)=>{const n=element(...args);Object.defineProperty(n,'childElementCount',{get:()=>n.children.length});return n;};
 const controller=createRequestController({api:async()=>({items:[item],nextBeforeId:null}),byId,element:rendered,state,storage,sessionResponses:createResponseEpoch(),requestResponses:Object.fromEntries(['history','watching','preparing'].map(v=>[v,createResponseEpoch()])),posterImage:()=>element('img'),titleLabel:x=>element('strong',x.title),restoreRoutePosition(){},message(){}});
 await controller.loadRequestView('history');let group=byId('request-list').children[0];if(focused&&automaticToggle)await group.emit('toggle');group.open=false;await group.emit('toggle');assert.equal(values.get('negev.history.7.cancelled'),'closed');await controller.loadRequestView('history',false,silent);group=byId('request-list').children[0];
 console.log(JSON.stringify({scenario:'focused refresh',focused,silent,open:group.open,saved:values.get('negev.history.7.cancelled')}));assert.equal(group.open,false);
});
test('legacy disposition renders one Manual action and preserves the request identity',async()=>{
 const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};let opened;
 const state={user:{id:7,role:'member'},requestScope:'mine',releaseSearch:true,nextBeforeId:{},focusedRequestId:null};const item={id:4,status:'held',canCancel:false,requesterId:7,anidbId:42,title:'Example',kind:'series',episodeIds:[1001,1002],monitorFuture:false,createdMs:1000,releaseSelection:{mode:'manual',phase:'chosen',reselectionRequired:true},progress:{state:'saved',targetCount:2,publicAvailability:'unverified',transfer:{transferState:'queued'}}};
 const rendered=(...args)=>{const n=element(...args);Object.defineProperty(n,'childElementCount',{get:()=>n.children.length});return n;};
 const controller=createRequestController({api:async()=>({items:[item],nextBeforeId:null}),byId,element:rendered,state,sessionResponses:createResponseEpoch(),requestResponses:Object.fromEntries(['history','watching','preparing'].map(v=>[v,createResponseEpoch()])),posterImage:()=>element('img'),titleLabel:x=>element('strong',x.title),preferredDisplayTitle:x=>x.title,releaseDialog:{open:input=>opened=input},restoreRoutePosition(){},message(){}});
 await controller.loadRequestView('history');const actions=byId('request-list').querySelector('.release-search-actions');assert.ok(actions);assert.equal(actions.children.length,1);assert.equal(actions.children[0].textContent,'Choose remaining episodes');await actions.children[0].emit('click');assert.deepEqual(opened,{requestId:4,title:'Example',mode:'manual'});
});
