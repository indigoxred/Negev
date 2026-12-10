import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlternateEditionRequests } from '../src/web/public/detail-alternate-editions.mjs';
import { createRequestKeyStore } from '../src/web/public/request-key.mjs';

class Element {
  constructor(tag,textContent) { Object.assign(this,{tag,textContent,children:[],events:{},value:''}); }
  append(...children) { this.children.push(...children); }
  setAttribute() {}
  addEventListener(name,run) { this.events[name]=run; }
}

test('the separately labelled edition controls use one exact group for Auto and Manual',async()=>{
  const submissions=[];
  const state={user:{id:2},releaseSearch:true};
  const data=new Map();
  const section=createAlternateEditionRequests({
    data:{anidbId:42,title:'Special',alternateEditions:[
      {label:'2-part edition',episodeIds:[5,6],verified:1},
      {label:'3-part edition',episodeIds:[7,8,9],verified:1},
      {label:'Single special',episodeIds:[10],verified:1},
    ]},
    state,element:(...args)=>new Element(...args),isCurrentDetail:()=>true,
    requestKeys:createRequestKeyStore({createKey:()=> 'key',
      storage:{getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)}}),
    api:async(_url,{body})=>{submissions.push(JSON.parse(body));return {requestId:1,state:'held'};},
    openPreviewReleaseRequests:async ([job])=>{submissions.push(job.body);job.saved({requestId:2});},
    loadRequests:()=>{},
  });
  const [summary,label,actions]=section.element.children;
  assert.equal(summary.textContent,'Alternate editions');
  const [select]=label.children;
  const [auto,manual]=actions.children;
  assert.equal(auto.disabled,true);
  select.value='2';
  select.events.change();
  assert.equal(auto.disabled,true,'a fully playable edition cannot submit');
  select.value='1';
  select.events.change();
  await auto.events.click();
  select.value='0';
  select.events.change();
  assert.equal(auto.disabled,false);
  await manual.events.click();
  assert.deepEqual(submissions,[
    {anidbId:42,scope:'episodes',episodeIds:[7,8,9],requestKey:'key'},
    {anidbId:42,scope:'episodes',episodeIds:[5,6],requestKey:'key'},
  ]);
  state.releaseSearch=false;
  section.refresh();
  assert.equal(manual.hidden,true);
  assert.equal(auto.disabled,true,'a saved edition does not submit twice');
});
