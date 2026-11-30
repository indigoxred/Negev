import assert from 'node:assert/strict';import test from 'node:test';
import {createSearchController} from '../src/web/public/search-controller.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
for(const hasTitle of [false,true])for(const preferEnglish of [false,true])for(const stale of [false,true])test('already-returned English title updates a current search once: '+[hasTitle,preferEnglish,stale],async()=>{
  let replacement=null,reads=0;
  const node={dataset:{adult:'unknown',anidbId:'42'},closest:()=>null,querySelector:()=>null,replaceWith:value=>replacement=value};
  const state={user:{id:7},showAdult:false,showChinese:true,preferEnglish,searchToken:1,searchItems:new Map([[42,{anidbId:42,...(hasTitle?{title:'Original spelling'}:{}),libraryPresence:{state:'unknown'}}]])};
  const sessions=createResponseEpoch();
  const controller=createSearchController({state,document:{querySelectorAll:()=>[node]},location:{hash:'#/discover?q=Example'},sessionResponses:sessions,
    verifier:{verify:async(ids,callback)=>{reads++;if(stale)sessions.invalidate();callback(42,false,{anidbId:42,title:'Provider spelling',englishTitle:'English spelling',restricted:false,libraryPresence:{state:'available'}});}},
    searchResultCard:entry=>({label:preferEnglish?entry.englishTitle??entry.title:entry.title}),applyAdultVisibility(){}});
  await controller.classifySearchCards(1);const result=state.searchItems.get(42);
  assert.equal(reads,1);
  assert.equal(result.englishTitle,stale?undefined:'English spelling');
  if(!stale){assert.equal(result.title,hasTitle?'Original spelling':'Provider spelling');if(hasTitle)assert.equal(result.libraryPresence.state,'unknown');}
  const shouldReplace=!stale&&(!hasTitle||preferEnglish);
  assert.equal(Boolean(replacement),shouldReplace);if(shouldReplace&&preferEnglish)assert.equal(replacement.label,'English spelling');
});
