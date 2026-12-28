import { createApiClient } from '../src/web/public/api-client.mjs';
import { createReleaseController } from '../src/web/public/release-controller.mjs';
import { createSeriesRequestController } from '../src/web/public/series-request-controller.mjs';

import assert from 'node:assert/strict';
import test from 'node:test';
import * as selection from '../src/web/public/season-request-selection.mjs';
import * as feedback from '../src/web/public/request-feedback.mjs';
class El {constructor(tag,text='',cls=''){this.tag=tag;this.textContent=text;this.cls=cls;this.children=[];this.listeners={};this.dataset={};this.hidden=false;this.disabled=false;this.open=false;this.classList={add(){},toggle(){}};}append(...items){this.children.push(...items);}setAttribute(){}addEventListener(name,fn){this.listeners[name]=fn;}close(){this.open=false;this.listeners.close?.();}showModal(){if(!this.disabled)this.open=true;}click(){if(!this.disabled)return this.listeners.click?.();}replaceWith(){}remove(){} }
const tick=()=>new Promise(r=>setImmediate(r));
async function fixture({closed=false,related=false,checking=false,pageSuccess=false,batch,keys}={}){const els=[];const data={state:'details',kind:'series',anidbId:1,title:'First',requestsOpen:!closed,episodes:[{id:11,type:'Episode',number:1,availability:'missing'}],nextPage:checking?2:null};const pager={episodes:data.episodes,nextPage:data.nextPage};const posts=[];const panel=new El('section');const relatedHeading=new El('h2','Related titles');panel.append(relatedHeading);const context={...selection,...feedback,element:(...args)=>{const e=new El(...args);els.push(e);return e;},document:{createElement:tag=>new El(tag)},data,pager,item:{anidbId:1,title:'First'},notReleased:false,panel,detailActionRow:()=>new El('div'),relatedHeading,openSeasonDialog:null,syncSeasonLookup:null,syncSeasonRows:null,refreshRequestAction:null,relatedLoading:false,lastRelatedFailure:null,loadRelated(){},family:{next:()=>null,items:()=>[{anidbId:1,title:'First'},...(related?[{anidbId:2,title:'Second'}]:[])]},state:{releaseSearch:true,user:{id:7}},makeReleaseActions:(element,o)=>{const auto=new El('button'),manual=new El('button');auto.addEventListener('click',o.onAuto);manual.addEventListener('click',o.onManual);return context.modeActions={element:new El('div'),auto,manual};},requestRoute:id=>'#/requests?requestId='+id,relatedDetails:{peek:()=>({state:'details',kind:'series',title:'Second',episodes:data.episodes,nextPage:null}),get:async()=>({})},isCurrentDetail:()=>true,checkingCompleteSeries:checking,loadNextEpisodePage:checking?async()=>{if(pageSuccess)pager.nextPage=null;return pageSuccess;}:null,titleLabel:x=>new El('span',x.title),preferredDisplayTitle:x=>x.title,requestKeys:keys??{pending:()=> 'key',saved(){},rejected(){}},sessionResponses:{current:()=>1,isCurrent:()=>true},api:async(u,o)=>{posts.push(JSON.parse(o.body));return typeof batch==='function'?batch():batch;},refreshTrackingAfterRequest(){},loadRequests(){},openPreviewReleaseRequests(){},openSavedReleaseRequests:jobs=>{context.foregroundJobs=jobs;}};panel.insertBefore=(child,before)=>{const index=panel.children.indexOf(before);assert.notEqual(index,-1);panel.children.splice(index,0,child);};createSeriesRequestController(context);await tick();const rows=new Map(els.filter(e=>e.cls==='season-request-row').map(e=>[Number(e.dataset.anidbId),{input:e.children[0],get requested(){return e.children[3].textContent==='Requested';}}]));return {rows,refresh:()=>{for(const row of rows.values())row.input.listeners.change();},trigger:els.find(e=>e.cls==='primary season-request-trigger'),action:els.find(e=>e.tag==='dialog'),feedback:els.find(e=>e.cls==='muted request-feedback'),modeActions:context.modeActions,els,context,posts,panel};}
async function previewFixture(error){const calls=[],opens=[],saved=[];const ctx={state:{releaseSearch:true,user:{id:7}},sessionResponses:{current:()=>1,isCurrent:()=>true},location:{hash:'#/title/1'},api:async(u,o)=>{const id=JSON.parse(o.body).anidbId;calls.push(id);if(id===1)throw error;return {state:'preview',previewId:'p'+id};},releasePreviewSaved:new Map(),releaseDialog:{open:args=>opens.push(args)},preferredDisplayTitle:x=>x.title,message(){},requestFailureMessage:feedback.requestFailureMessage,refreshTrackingAfterRequest(){},loadRequests(){},savedRequestMessage:feedback.savedRequestMessage};Object.assign(ctx,createReleaseController({...ctx,dialog:ctx.releaseDialog}));await ctx.openPreviewReleaseRequests([1,2].map(id=>({title:String(id),body:{anidbId:id},saved:()=>saved.push(id)})));await tick();return {calls,opens,saved};}
test('Manual browsing skips an unavailable first installment without saving any request',async()=>{const x=await previewFixture({reason:'already_available',status:409});assert.deepEqual(x.calls,[1,2]);assert.equal(x.opens[0].previewId,'p2');assert.deepEqual(x.saved,[]);});
test('opening the series chooser during related loading requests continuation of that read', async () => {
 const x = await fixture(); x.context.relatedLoading = true; x.context.family.next = () => 2;
 x.trigger.click(); assert.equal(x.context.expandForOpenPopup, true);
});
test('Manual browsing stops after an authentication or authorization failure',async()=>{for(const status of [401,403])assert.deepEqual((await previewFixture({status})).calls,[1]);});
test('partial Auto keeps failed rows and successful receipts in the foreground; retry sends only failed rows',async()=>{const x=await fixture({related:true,batch:{items:[{anidbId:1,status:201,result:{state:'saved',created:true,requestId:91,targetIds:[11]}},{anidbId:2,status:503,result:{reason:'provider_unavailable'}}]}});x.trigger.click();for(const row of x.rows.values())row.input.checked=true;x.refresh();x.modeActions.auto.click();await tick();assert.equal(x.action.open,true);assert.match(x.feedback.textContent,/#91.*could not be saved/);assert.equal(x.context.foregroundJobs,undefined);x.modeActions.auto.click();await tick();assert.deepEqual(Array.from(x.posts[1].seasons,r=>r.anidbId),[2]);});
test('ineligible root does not disable the eligible child chooser or enable the root row',async()=>{const x=await fixture({closed:true,related:true});assert.equal(x.trigger.disabled,false);assert.equal(x.rows.get(1).input.disabled,true);assert.equal(x.rows.get(2).input.disabled,false);});
test('failed complete-series page has an accessible retry outside the closed chooser',async()=>{const x=await fixture({checking:true});const retry=x.els.find(e=>e.textContent==='Continue availability check');assert.equal(retry.hidden,false);assert.ok(x.panel.children.includes(retry));assert.ok(x.panel.children.indexOf(retry)<x.panel.children.indexOf(x.context.relatedHeading));assert.equal(x.rows.get(1).input.disabled,true);});
test('successful advanced paging clears the complete-series gate without reopening the chooser',async()=>{const x=await fixture({checking:true});x.context.pager.nextPage=null;x.context.refreshRequestAction();assert.equal(x.context.checkingCompleteSeries,false);assert.equal(x.trigger.disabled,false);const retry=x.els.find(e=>e.textContent==='Continue availability check');assert.equal(retry.hidden,true);});

test('the HTTP error path rotates a definitively cancelled key, retaining ambiguous and stale response keys',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');const values=new Map();let n=0;
 const keys=createRequestKeyStore({storage:{getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)},createKey:()=>`key-${++n}`});
 const scope={userId:7,anidbId:123};const original=keys.pending(scope);
 let reason='provider_unavailable';const ctx={state:{user:{id:7},csrf:'csrf'},requestKeys:keys,sessionResponses:{current:()=>1,isCurrent:()=>true},cataloguePacers:{},fetch:async()=>({ok:false,status:409,json:async()=>({reason}),headers:{get:()=>null}})};
 Object.assign(ctx,createApiClient(ctx));
 const send=()=>ctx.api('/api/requests',{method:'POST',body:JSON.stringify({anidbId:123,scope:'installment',requestKey:original})});
 await assert.rejects(send);assert.equal(keys.pending(scope),original);
 reason='request_cancelled';await assert.rejects(send);assert.notEqual(keys.pending(scope),original);
 const fresh=keys.pending(scope);await assert.rejects(send);assert.equal(keys.pending(scope),fresh);
});

test('the visible availability retry finishes the exact bounded page check',async()=>{
 const x=await fixture({checking:true});const retry=x.els.find(e=>e.textContent==='Continue availability check');
 x.context.loadNextEpisodePage=async()=>{x.context.pager.nextPage=null;return true;};retry.click();await tick();
 assert.equal(x.context.checkingCompleteSeries,false);assert.equal(x.trigger.disabled,false);assert.equal(retry.hidden,true);
});
test('complete-series background checking remains bounded and cannot enable unknown targets',async()=>{
 const x=await fixture({checking:true});let reads=0;const retry=x.els.find(e=>e.textContent==='Continue availability check');
 x.context.loadNextEpisodePage=async()=>{reads++;x.context.pager.nextPage++;return true;};retry.click();await tick();
 assert.equal(reads,20);assert.equal(retry.hidden,false);assert.equal(x.context.checkingCompleteSeries,true);assert.equal(x.rows.get(1).input.disabled,true);
});

test('settled watch ownership preparation explains completion without exposing another owner', async()=>{
 const {createRequestController}=await import('../src/web/public/request-controller.mjs');
 const {createResponseEpoch}=await import('../src/web/public/response-epoch.mjs');
 const nodes=[];const make=(...args)=>{const el=new El(...args);el.querySelector=()=>null;el.replaceChildren=(...children)=>{el.children=children;};Object.defineProperty(el,'lastElementChild',{get:()=>el.children.at(-1)});nodes.push(el);return el;};
 const list=make('div'),more=make('button');
 const controller=createRequestController({
   state:{user:{id:1},nextBeforeId:{}},
   sessionResponses:createResponseEpoch(),
   requestResponses:{preparing:createResponseEpoch()},
   byId:id=>id==='preparing-list'?list:more,
   element:make,
   posterImage:()=>make('img'),
   titleLabel:()=>make('span'),
   api:async()=>({items:[{state:'complete',reason:'already_monitored_elsewhere',title:'Example',anidbId:1}],nextBeforeId:null})
 });
 await controller.loadPreparations();
 const heading=nodes.find(el=>el.children[1]?.textContent==='Already monitored');
 assert.ok(heading);assert.equal(heading.children.some(x=>x.textContent?.includes('Preparing episode details')),false);
 assert.ok(nodes.some(el=>el.textContent==='Future episodes are already monitored. No second request is needed.'));
});

test('cancelled episode and film-entry submissions rotate only the matching command key',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');
 for(const selected of ['episode-1001','film-entry-1001']){
  const values=new Map();let n=0;const keys=createRequestKeyStore({storage:{getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)},createKey:()=>`key-${++n}`});
  const scopes=['episode-1001','film-entry-1001'].map(selection=>({userId:7,anidbId:123,selection}));const before=scopes.map(scope=>keys.pending(scope));const index=scopes.findIndex(s=>s.selection===selected);
  const ctx={state:{user:{id:7}},requestKeys:keys,sessionResponses:{current:()=>1,isCurrent:()=>true},cataloguePacers:{},fetch:async()=>({ok:false,status:409,json:async()=>({reason:'request_cancelled'}),headers:{get:()=>null}})};
  Object.assign(ctx,createApiClient(ctx));
  await assert.rejects(()=>ctx.api('/api/requests',{method:'POST',body:JSON.stringify({anidbId:123,scope:'episodes',episodeIds:[1001],requestKey:before[index]})}));
  assert.notEqual(keys.pending(scopes[index]),before[index]);assert.equal(keys.pending(scopes[1-index]),before[1-index]);
 }
});

test('Manual browsing stops when server preparation confirms changed account access',async()=>{
 assert.deepEqual((await previewFixture({reason:'account_access_changed',status:409})).calls,[1]);
});

function realRequestKeys(createRequestKeyStore){
 const values=new Map();let sequence=0;
 return createRequestKeyStore({storage:{getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)},createKey:()=>`batch-key-${++sequence}`});
}
async function deferredBatch(keys){
 let finish;const pending=new Promise(resolve=>{finish=resolve;});
 const x=await fixture({keys,batch:()=>pending});x.trigger.click();x.rows.get(1).input.checked=true;x.refresh();x.modeActions.auto.click();await tick();
 return {...x,finish};
}
test('a delayed cancelled seasonal batch cannot clear a newer key for the same account',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');const keys=realRequestKeys(createRequestKeyStore),scope={userId:7,anidbId:1};
 const x=await deferredBatch(keys),submitted=x.posts[0].seasons[0].requestKey;
 keys.saved(scope,submitted);const newer=keys.pending(scope);assert.notEqual(newer,submitted);
 x.finish({items:[{anidbId:1,status:409,result:{reason:'request_cancelled'}}]});await tick();
 assert.equal(keys.pending(scope),newer);
});
test('a delayed seasonal batch cannot clear another account key or mark its old dialog requested',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');
 for(const status of [201,409]){
  const keys=realRequestKeys(createRequestKeyStore),x=await deferredBatch(keys),nextScope={userId:8,anidbId:1};
  const newer=keys.pending(nextScope);x.context.state.user={id:8};
  x.finish({items:[{anidbId:1,status,result:status===201?{requestId:91,state:'saved'}:{reason:'request_cancelled'}}]});await tick();
  assert.equal(keys.pending(nextScope),newer);assert.equal(x.rows.get(1).requested,false);
 }
});
test('a replaced same-account session ignores the old seasonal batch response',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');const keys=realRequestKeys(createRequestKeyStore),scope={userId:7,anidbId:1};
 const x=await deferredBatch(keys),submitted=keys.pending(scope);x.context.sessionResponses.isCurrent=()=>false;
 x.finish({items:[{anidbId:1,status:201,result:{requestId:91,state:'saved'}}]});await tick();
 assert.equal(keys.pending(scope),submitted);assert.equal(x.rows.get(1).requested,false);
});

test('a current seasonal batch rotates only definitively cancelled submitted keys',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');
 for(const reason of ['request_cancelled','provider_unavailable']){
  const keys=realRequestKeys(createRequestKeyStore),scope={userId:7,anidbId:1},x=await deferredBatch(keys);
  const submitted=x.posts[0].seasons[0].requestKey;
  x.finish({items:[{anidbId:1,status:409,result:{reason}}]});await tick();
  assert.equal(keys.pending(scope)===submitted,reason!=='request_cancelled');
 }
});

test('a delayed successful seasonal batch cannot clear a newer uncertain request key',async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');
 const keys=realRequestKeys(createRequestKeyStore),scope={userId:7,anidbId:1},x=await deferredBatch(keys);
 const submitted=x.posts[0].seasons[0].requestKey;
 keys.rejected(scope,{reason:'request_cancelled'},submitted);const newer=keys.pending(scope);assert.notEqual(newer,submitted);
 x.finish({items:[{anidbId:1,status:201,result:{state:'saved',requestId:91,targetIds:[]}}]});await tick();
 assert.equal(keys.pending(scope),newer);
});

test('a malformed direct save keeps the original command key for retry', async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');
 const keys=realRequestKeys(createRequestKeyStore),scope={userId:7,anidbId:1,selection:'film-entry-11'};
 const key=keys.pending(scope);
 const replies=[new Response('{',{status:200}),Response.json({state:'held'}),Response.json({state:'pending',intentId:28})];
 const {api}=createApiClient({state:{user:{id:7}},requestKeys:keys,sessionResponses:{current:()=>1,isCurrent:()=>true},fetch:async()=>replies.shift()});
 const submit=()=>api('/api/requests',{method:'POST',body:JSON.stringify({anidbId:1,scope:'episodes',episodeIds:[11],requestKey:keys.pending(scope)})});
 await assert.rejects(submit,{reason:'request_receipt_unconfirmed'});
 assert.equal(keys.pending(scope),key);
 await assert.rejects(submit,{reason:'request_receipt_unconfirmed'});
 assert.equal(keys.pending(scope),key);
 assert.deepEqual(await submit(),{state:'pending',intentId:28});
});

for(const mode of ['lost','partial','unknown','denied','changed'])test('season Auto confirms only uncertain receipts after '+mode,async()=>{
 const {createRequestKeyStore}=await import('../src/web/public/request-key.mjs');
 const keys=realRequestKeys(createRequestKeyStore);
 const receipt=(anidbId)=>({anidbId,status:202,result:{state:'held',requestId:90+anidbId,created:false,targetIds:[10+anidbId]}});
 let calls=0;
 const x=await fixture({related:true,keys,batch:()=>{
   if(++calls===1){
     if(mode==='partial')return {items:[receipt(1)]};
     if(mode==='denied')throw Object.assign(new Error(),{status:403});
     if(mode==='changed')x.context.sessionResponses.isCurrent=()=>false;
     throw new TypeError('reply lost');
   }
   return {items:mode==='unknown'?[]:mode==='partial'?[receipt(2)]:[receipt(1),receipt(2)]};
 }});
 x.trigger.click();for(const row of x.rows.values())row.input.checked=true;x.refresh();x.modeActions.auto.click();
 await tick();await tick();
 assert.equal(calls,['denied','changed'].includes(mode)?1:2);
 if(calls===1)return;
 assert.equal(x.posts[1].confirmOnly,true);
 assert.deepEqual(x.posts[1].seasons,x.posts[0].seasons.slice(mode==='partial'?1:0));
 if(mode==='unknown'){
   assert.match(x.feedback.textContent,/could not confirm/i);
   assert.equal(keys.pending({userId:7,anidbId:1}),x.posts[0].seasons[0].requestKey);
 }else assert.ok([...x.rows.values()].every(r=>r.requested));
});
