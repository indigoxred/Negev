import test from 'node:test';
import assert from 'node:assert/strict';
import {element} from './helpers/controller-dom.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
import {createRequestController} from '../src/web/public/request-controller.mjs';
import {createAdminController} from '../src/web/public/admin-controller.mjs';

const hidden={id:12,requestId:12,attemptId:9,requesterId:7,metadataHidden:true,title:'Title hidden by account permissions',kind:'series',targetCount:2,status:'held',state:'pending',canCancel:true,createdMs:1000,stage:'start_hold',reason:'pending',progress:{state:'saved',targetCount:2,publicAvailability:'unverified'}};
function fixture(){const nodes=new Map(),calls=[];const byId=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};const state={user:{id:7,role:'admin'},requestScope:'mine',nextBeforeId:{}};
 const deps={state,byId,element,sessionResponses:createResponseEpoch(),reviewResponses:createResponseEpoch(),requestResponses:Object.fromEntries(['history','watching','preparing'].map(key=>[key,createResponseEpoch()])),
  api:async(url,options)=>{calls.push({url,options});return {items:[hidden],nextBeforeId:null,nextAfterAttemptId:null}},posterImage:()=>element('img'),titleLabel:item=>element('strong',item.title),restoreRoutePosition(){},applyAdultVisibility(){},message(){},window:{confirm:()=>true},document:{querySelectorAll:()=>[]}};
 return {deps,byId,calls};}

test('hidden history renders safe counts and cancellation without title links artwork or technical IDs',async()=>{
 const f=fixture(),controller=createRequestController(f.deps);await controller.loadRequestView('history');
 const list=f.byId('request-list');assert.match(list.textContent,/2 episodes requested/);assert.match(list.textContent,/Title hidden by account permissions/);
 assert.equal(list.querySelectorAll('a').some(node=>node.href?.startsWith('#/title/')),false);assert.equal(list.querySelectorAll('img').length,0);assert.doesNotMatch(list.textContent,/AniDB|undefined/);
 const cancel=list.querySelectorAll('button').find(node=>node.textContent==='Cancel request');assert.ok(cancel);await cancel.click();assert.ok(f.calls.some(call=>call.url==='/api/requests/12/cancel'&&call.options?.method==='POST'));
});

test('hidden preparations retain cancellation without title links or artwork',async()=>{
 const f=fixture(),controller=createRequestController(f.deps);await controller.loadPreparations();const list=f.byId('preparing-list');
 assert.match(list.textContent,/Title hidden by account permissions/);assert.equal(list.querySelectorAll('a').some(node=>node.href?.startsWith('#/title/')),false);assert.equal(list.querySelectorAll('img').length,0);
 const cancel=list.querySelectorAll('button').find(node=>node.textContent==='Cancel request');assert.ok(cancel);await cancel.click();assert.ok(f.calls.some(call=>call.url==='/api/request-preparations/12/cancel'&&call.options?.method==='POST'));
});

test('hidden admin review preserves opaque review actions without title links or technical IDs',async()=>{
 const f=fixture(),controller=createAdminController(f.deps);await controller.loadOperationalReview();const list=f.byId('review-list');
 assert.match(list.textContent,/Title hidden by account permissions/);assert.doesNotMatch(list.textContent,/AniDB|undefined/);assert.equal(list.querySelectorAll('a').some(node=>node.href?.startsWith('#/title/')),false);
 const retry=list.querySelectorAll('button').find(node=>node.textContent==='Retry now');assert.ok(retry);await retry.click();assert.ok(f.calls.some(call=>call.url==='/api/admin/review/9'&&call.options?.method==='POST'));
});
