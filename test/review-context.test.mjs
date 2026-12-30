import assert from 'node:assert/strict';
import test from 'node:test';
import { offerDeliveryContext } from '../src/acquisition/native-search-history.mjs';

function setup(send) {
  let at=1788000000000,allowed=true;
  const contextSent=new Map(), notes=[],calls=[];
  const body={version:1,attemptId:67,requestId:88,animeId:51,torrentHash:'a'.repeat(40),
    files:[{fileName:'Example S01E01.mkv',fileSize:18000000,fileIndex:0,episodeId:101}]};
  const input={observed:{state:'file',item:{state:'provisional',fileId:6,pairs:[]},
    unlinkedSource:{locationId:2,size:body.files[0].fileSize},
    observedPaths:[{ManagedFolderID:1,RelativePath:body.files[0].fileName}]},
    ledger:{deliveryContext:()=>({body,title:'Example',label:'Example S01E01'})},folderId:1,
    now:()=>at,current:()=>true,authorize:()=>allowed,contextSent,
    titleSource:{getTitle:()=> 'Example',releaseQueries:()=>['Example'],aliases:()=>['Example Season 1']},
    baseUrl:'http://local.invalid',apiKey:'test-key',admit:fn=>fn(),
    fetchImpl:(url,init)=>{calls.push(init.body);return send()},
    reportContext:row=>notes.push(row)};
  return {contextSent,notes,calls,request:(delta=0,other={})=>{at+=delta;return offerDeliveryContext({...input,observedMs:at,...other})},
    revoke:()=>{allowed=false}};
}
const ok=()=>Response.json({status:'accepted'},{status:202});
for(const [status,code] of [[202,'accepted'],[401,'unauthorized'],[403,'unauthorized'],[409,'conflict'],
  [404,'unsupported'],[405,'unsupported'],[503,'unavailable'],[400,'rejected'],[429,'rate_limited'],
  [500,'unavailable'],[301,'indeterminate'],[200,'malformed_ack'],['loss','indeterminate'],['throws','indeterminate'],
  ['invalid','malformed_ack'],['truncated','malformed_ack'],['huge','malformed_ack']]){
  test('context receipt '+status,async()=>{
    const f=setup(()=>{
      if(status==='loss')return Promise.reject(new Error('private'));
      if(status==='throws')throw new TypeError('private');
      if(status==='invalid')return Response.json({status:'linked'},{status:202});
      if(status==='truncated')return new Response('{',{status:202});
      if(status==='huge')return new Response(' '.repeat(1025),{status:202});
      return status===202?ok():new Response('private',{status});
    });
    assert.equal(await f.request(),status===202?'accepted':undefined);
    await f.request(300000);await f.request(1499999);
    assert.equal(f.calls.length,1);
    assert.equal(f.notes.length,1);
    assert.equal(f.notes[0].outcome,'context_'+code);
    assert.equal(f.notes[0].requestId,88);
    assert.equal(f.notes[0].stage,'identity');
    assert.ok(!/test-key|Example|private|mkv|http|aaaaaa/.test(JSON.stringify(f.notes)));
    await f.request(1);assert.equal(f.calls.length,2);
    assert.equal(f.calls[0],f.calls[1]);
    f.revoke();await f.request(1800000);assert.equal(f.calls.length,2);
  });
}
test('context pending and late lost response cannot race a second observation',async()=>{
 let finish;
 const f=setup(()=>new Promise((_,fail)=>{finish=fail}));
 const first=f.request();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.contextSent.get(67)?.state,'pending');
 await f.request(1800100);assert.equal(f.calls.length,1);finish(new Error('uncertain'));await first;
 await f.request(300000);assert.equal(f.calls.length,1);assert.equal(f.notes.length,1);
});
test('context retention does not evict a still-protected intent',async()=>{
 const f=setup(ok);
 for(let i=100;i<356;i++)f.contextSent.set(i,{until:Number.MAX_SAFE_INTEGER});
 await f.request();assert.equal(f.calls.length,0);assert.equal(f.contextSent.size,256);
 f.contextSent.set(201,{until:1});assert.equal(await f.request(),'accepted');assert.equal(f.contextSent.size,256);
});
for(const status of [429,503])for(const header of ['7200',new Date(1788007200000).toUTCString()])test('context Retry-After '+status+' '+header,async()=>{
 const f=setup(()=>new Response('',{status,headers:{'retry-after':header}}));
 await f.request();await f.request(7199999);assert.equal(f.calls.length,1);
 await f.request(1);assert.equal(f.calls.length,2);
});
test('diagnostic failure does not change positive acknowledgement',async()=>{
 const f=setup(ok);
 assert.equal(await f.request(0,{reportContext(){throw new Error('closed')}}),'accepted');
 await f.request(120000);assert.equal(f.calls.length,1);
});

for(const change of ['revoked','superseded','ownership','busy'])test('elapsed context cooldown still requires fresh '+change+' checks',async()=>{
 const f=setup(ok);
 assert.equal(await f.request(),'accepted');
 const overrides={revoked:{},superseded:{current:()=>false},ownership:{ledger:{deliveryContext:()=>null}},busy:{admit:()=>null}};
 if(change==='revoked')f.revoke();
 assert.equal(await f.request(1800000,overrides[change]),undefined);
 assert.equal(f.calls.length,1);
 assert.equal(f.notes.length,1);
});
test('a pending marker survives capacity cleanup even beyond its normal deadline',async()=>{
 const f=setup(ok);
 f.contextSent.set(11,{state:'pending',until:1});
 for(let i=100;i<355;i++)f.contextSent.set(i,{until:Number.MAX_SAFE_INTEGER});
 await f.request();
 assert.equal(f.calls.length,0);
 assert.equal(f.contextSent.get(11).state,'pending');
});
