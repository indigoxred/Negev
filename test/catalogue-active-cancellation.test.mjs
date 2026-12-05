import test from 'node:test';
import assert from 'node:assert/strict';
import {createApiClient} from '../src/web/public/api-client.mjs';
import {createResponseEpoch} from '../src/web/public/response-epoch.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('a new catalogue read aborts stale response-body work while preserving the caller signal',async()=>{
 const state={user:{id:1},csrfToken:'x'},sessionResponses=createResponseEpoch(),caller=new AbortController();let current=true,oldSignal,finish;
 const seen=[];const client=createApiClient({state,sessionResponses,fetch:async(url,{signal})=>{
  seen.push(url);if(seen.length>1)return Response.json({items:['fresh']});oldSignal=signal;
  return {ok:true,status:200,headers:new Headers(),json:()=>new Promise((resolve,reject)=>{finish=resolve;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});})};}});
 const old=client.api('/api/seasons?year=2025',{catalogueCurrent:()=>current,signal:caller.signal}).catch(error=>error);await tick();current=false;
 const fresh=client.api('/api/seasons?year=2026',{catalogueCurrent:()=>true});
 try{await tick();assert.equal(oldSignal.aborted,true);assert.equal(caller.signal.aborted,false);assert.equal(seen.length,2);assert.deepEqual(await fresh,{items:['fresh']});assert.match((await old).message,/superseded/);}
 finally{finish({});await Promise.allSettled([old,fresh]);}
});
test('route cancellation never cancels or retries an acquisition mutation',async()=>{
 let current=true,signal,finish;const seen=[];
 const client=createApiClient({state:{user:{id:1}},sessionResponses:createResponseEpoch(),fetch:async(url,options)=>{
  seen.push(url);signal=options.signal;await new Promise(resolve=>finish=resolve);return Response.json({state:'saved',requestId:7});}});
 const saving=client.api('/api/requests',{method:'POST',body:'{}',catalogueCurrent:()=>current});await tick();current=false;
 try{client.api.cancelSupersededCatalogueReads();assert.equal(signal,undefined);assert.deepEqual(seen,['/api/requests']);}
 finally{finish();assert.deepEqual(await saving,{state:'saved',requestId:7});}
});
