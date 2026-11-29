import assert from 'node:assert/strict';
import test from 'node:test';
import { element } from './helpers/controller-dom.mjs';
import { createRequestController } from '../src/web/public/request-controller.mjs';
import { createResponseEpoch } from '../src/web/public/response-epoch.mjs';

const item=(id,status)=>({id,status,requesterId:7,anidbId:42,title:'An unusually long title that wraps naturally',kind:'series',
  episodeIds:[1001],monitorFuture:false,createdMs:1000,
  progress:{state:'saved',targetCount:1,publicVerifiedTargets:1,publicAvailability:'verified_recently'}});
function fixture(){
  const nodes=new Map(),messages=[],byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};
  let page=0;
  const controller=createRequestController({byId,element,state:{user:{id:7,role:'member'},requestScope:'mine',nextBeforeId:{}},
    sessionResponses:createResponseEpoch(),requestResponses:Object.fromEntries(['history','watching','preparing'].map(v=>[v,createResponseEpoch()])),
    posterImage:()=>element('img'),titleLabel:item=>element('strong',item.title),restoreRoutePosition(){},message:text=>messages.push(text),
    api:async()=>({items:++page===1?[item(4,'cancelled'),item(3,'held')]:[item(2,'cancelled'),item(1,'held')],nextBeforeId:page===1?3:null})});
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
