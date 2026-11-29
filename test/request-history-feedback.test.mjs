import assert from 'node:assert/strict';
import test from 'node:test';
import { element } from './helpers/controller-dom.mjs';
import { createRequestController } from '../src/web/public/request-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';

const item=(id,status)=>({id,status,requesterId:7,anidbId:42,title:'An unusually long title that wraps naturally',kind:'series',
  episodeIds:[1001],monitorFuture:false,createdMs:1000,
  progress:{state:'saved',targetCount:1,publicVerifiedTargets:1,publicAvailability:'verified_recently'}});
function fixture({role='member',complete=true,storage,focusedRequestId}={}){
  const nodes=new Map(),messages=[],byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};
  let page=0;
  const renderedElement=(...args)=>{const node=element(...args);Object.defineProperty(node,'childElementCount',{get:()=>node.children.length});return node;};
  const controller=createRequestController({byId,element:renderedElement,state:{user:{id:7,role},requestScope:'mine',nextBeforeId:{},focusedRequestId},storage,
    sessionResponses:createResponseEpoch(),requestResponses:Object.fromEntries(['history','watching','preparing'].map(v=>[v,createResponseEpoch()])),
    posterImage:()=>element('img'),titleLabel:item=>element('strong',item.title),restoreRoutePosition(){},message:text=>messages.push(text),
    api:async()=>({items:(++page===1?[item(4,'cancelled'),item(3,'held')]:[item(2,'cancelled'),item(1,'held')])
      .map(row=>complete?row:{...row,progress:{...row.progress,publicAvailability:'unverified',publicVerifiedTargets:0}}),nextBeforeId:page===1?3:null})});
  return {controller,byId,messages};
}
for(const open of [false,true])test(`older request feedback preserves history expansion (open=${open})`,async()=>{
  const f=fixture();await f.controller.loadRequestView('history');
  for(const group of f.byId('request-list').children)group.open=open;
  await f.controller.loadRequestView('history',true);
  for(const group of f.byId('request-list').children){
    assert.equal(group.open,open,'do not override collapsed/open choice');
    assert.match(group.querySelector('summary').textContent,/2 loaded/);
    assert.equal(group.querySelectorAll('.request-row').length,2);
  }
  assert.match(f.messages.at(-1),/Loaded 2 older requests/);
  assert.equal(f.byId('more-requests').hidden,true);
});
test('request reference is a separate wrapping link without a leading separator',async()=>{
  const f=fixture();await f.controller.loadRequestView('history');
  const heading=f.byId('request-list').querySelector('.request-row[data-request-id="4"]').querySelector('.request-heading');
  const reference=heading.querySelector('.request-number');
  assert.equal(reference.href,'#/requests?requestId=4');
  assert.equal(heading.querySelector('.request-owner').textContent,'Requested by User #7');
  assert.ok(heading.children.includes(reference),'reference has its own heading child');
  assert.equal(reference.textContent,'Request #4');
});

test('history counts update the group heading without renaming nested row controls',async()=>{
  const f=fixture({role:'admin',complete:false});await f.controller.loadRequestView('history');
  const active=f.byId('request-list').children.find(section=>section.dataset.requestGroup==='active');
  assert.equal(active.children[0].textContent,'Active (1 loaded)');
  assert.equal(active.querySelector('.request-more').querySelector('summary').textContent,'Details & options');
  assert.equal(active.querySelector('.request-technical').querySelector('summary').textContent,'Technical details');
});

test('focused request opens history temporarily without replacing the saved closed choice',async()=>{
 const saved=new Map([['negev.history.7.completed','closed'],['negev.history.7.cancelled','closed']]);const storage={getItem:key=>saved.get(key),setItem:(key,value)=>saved.set(key,value)};
 const f=fixture({storage,focusedRequestId:4});await f.controller.loadRequestView('history');
 for(const group of f.byId('request-list').children){assert.equal(group.open,true);await group.emit('toggle');}
 assert.deepEqual([...saved.values()],['closed','closed']);
 await f.controller.loadRequestView('history',false,true);
 for(const group of f.byId('request-list').children)await group.emit('toggle');assert.deepEqual([...saved.values()],['closed','closed']);
 const group=f.byId('request-list').children[0];group.open=false;await group.emit('toggle');group.open=true;await group.emit('toggle');assert.equal(saved.get('negev.history.7.completed'),'open');
});
