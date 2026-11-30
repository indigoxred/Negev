import test from 'node:test';import assert from 'node:assert/strict';import {element} from './helpers/controller-dom.mjs';import {createRequestController} from '../src/web/public/request-controller.mjs';import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
const fixture=(storage,id=7)=>{const state={user:{id}},sessionResponses=createResponseEpoch();const controller=createRequestController({element,state,storage,sessionResponses});return{controller,state,sessionResponses};};
const section=(f,group)=>{const list=element();f.controller.requestGroupRows(list,group);return list.children[0];};
for(const group of ['completed','cancelled'])test(group+' starts expanded and remembers a closed choice across reloads',async()=>{
 const values=new Map(),storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};const f=fixture(storage),node=section(f,group);assert.equal(node.open,true);
 node.open=false;await node.emit('toggle');assert.equal(section(fixture(storage),group).open,false);assert.equal(section(fixture(storage,8),group).open,true);
 const next=section(fixture(storage),group);next.open=true;await next.emit('toggle');assert.equal(section(fixture(storage),group).open,true);
});
test('an old session cannot save a new account history preference',async()=>{
 const values=new Map(),storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};const f=fixture(storage),node=section(f,'completed');f.state.user={id:8};f.sessionResponses.invalidate();node.open=false;await node.emit('toggle');assert.equal(values.size,0);
});
test('unavailable or corrupt preference storage keeps the expanded default and local choice',async()=>{
 const f=fixture({getItem(){throw Error('blocked')},setItem(){throw Error('blocked')}}),node=section(f,'completed');assert.equal(node.open,true);node.open=false;await node.emit('toggle');assert.equal(section(f,'completed').open,false);
 const bad=fixture({getItem:()=>'{broken',setItem(){}});assert.equal(section(bad,'cancelled').open,true);
});
test('visible group state wins over stored preference during a refresh',()=>{
 const f=fixture({getItem:()=> 'open',setItem(){}}),list=element();f.controller.requestGroupRows(list,'completed',new Map([['completed',false]]));assert.equal(list.children[0].open,false);
});


for(const action of ['before-toggle','auto-toggle','silent-refresh','user-open'])test('focused expansion does not leak into Show all: '+action,async()=>{
  const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
  const saved=new Map([['negev.history.7.cancelled','closed']]),storage={getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v)};
  const state={user:{id:7,role:'member'},requestScope:'mine',nextBeforeId:{},focusedRequestId:4};
  const item={id:4,status:'cancelled',requesterId:7,anidbId:42,title:'Example',kind:'series',episodeIds:[1001],monitorFuture:false,createdMs:1000,progress:{state:'saved',targetCount:1,publicAvailability:'unverified'}};
  const rendered=(...args)=>{const n=element(...args);Object.defineProperty(n,'childElementCount',{get:()=>n.children.length});return n;};
  const controller=createRequestController({api:async()=>({items:[item],nextBeforeId:null}),byId,element:rendered,state,storage,
    sessionResponses:createResponseEpoch(),requestResponses:Object.fromEntries(['history','watching','preparing'].map(v=>[v,createResponseEpoch()])),
    posterImage:()=>element('img'),titleLabel:x=>element('strong',x.title),restoreRoutePosition(){},message(){}});
  await controller.loadRequestView('history');let group=byId('request-list').children[0];assert.equal(group.open,true);
  if(action!=='before-toggle')await group.emit('toggle');
  if(action==='silent-refresh'){await controller.loadRequestView('history',false,true);group=byId('request-list').children[0];await group.emit('toggle');}
  if(action==='user-open'){group.open=false;await group.emit('toggle');group.open=true;await group.emit('toggle');}
  state.focusedRequestId=null;await controller.loadRequestView('history');group=byId('request-list').children[0];
  assert.equal(group.open,action==='user-open');assert.equal(saved.get('negev.history.7.cancelled'),action==='user-open'?'open':'closed');
});
