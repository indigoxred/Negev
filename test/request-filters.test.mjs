import test from 'node:test';
import assert from 'node:assert/strict';
import {matchesRequest} from '../src/web/public/request-controller.mjs';
test('history filters combine and retain distinct waiting and ready states',()=>{
 const item={title:'Original',englishTitle:'Search Me',status:'held',releaseSelection:{mode:'manual'},monitoring:{paused:true},
 progress:{state:'import_identity_waiting',targetCount:1,publicAvailability:'unverified'}};
 for(const stage of ['paused','pending','registration','processing'])assert.ok(matchesRequest(item,{query:'search',mode:'manual',stage}));
 assert.equal(matchesRequest(item,{mode:'auto'}),false);
 assert.equal(matchesRequest(item,{stage:'ready'}),false);
 assert.ok(matchesRequest({...item,status:'cancelled'},{stage:'cancelled'}));
 assert.ok(matchesRequest({...item,progress:{targetCount:1,publicVerifiedTargets:1,publicAvailability:'verified_recently'}},{stage:'ready'}));
});

test('archived and future-only items stay out of outstanding work',()=>{
 const archived={archived:true,status:'held',progress:{targetCount:1}};
 assert.equal(matchesRequest(archived,{stage:'pending'}),false);
 assert.equal(matchesRequest({...archived,progress:{targetCount:1,publicAvailability:'verified_recently',publicVerifiedTargets:1}},{stage:'ready'}),false);
 assert.equal(matchesRequest({monitorFuture:true,episodeIds:[]},{stage:'pending'}),false);
});

test('Outstanding follows actual acquisition intent even after public evidence expires',()=>{
 for(const [name,patch,expected] of [
   ['expired',{oneTimeAcquisitionComplete:true},false],
   ['partial',{oneTimeAcquisitionComplete:true,publicVerifiedTargets:1},false],
   ['ready',{publicAvailability:'verified_recently',publicVerifiedTargets:2},false],
   ['pending',{},true],
 ]){
   const item={status:'held',progress:{targetCount:2,...patch}};
   assert.equal(matchesRequest(item,{stage:'pending'}),expected,name);
   assert.equal(matchesRequest({...item,status:'cancelled'},{stage:'pending'}),false);
 }
});

test('paused monitoring does not conceal selected work or reopen a completed request',()=>{
 const item={status:'held',monitorFuture:true,monitoring:{paused:true},progress:{targetCount:1}};
 assert.equal(matchesRequest(item,{stage:'pending'}),true);
 assert.equal(matchesRequest({...item,progress:{targetCount:1,oneTimeAcquisitionComplete:true}},{stage:'pending'}),false);
});

test('paused empty watch is paused in either list and never outstanding or awaiting a choice',async()=>{
 const {createRequestController}=await import('../src/web/public/request-controller.mjs');
 const {requestItemPresentation:present}=createRequestController({});
 const item={status:'held',kind:'series',monitorFuture:true,watchClosed:false,monitoring:{paused:true},
  episodeIds:[],progress:{state:'saved',targetCount:0,publicAvailability:'unverified'}};
 for(const row of [item,{...item,releaseSelection:{mode:'manual',phase:'selecting'}}]){
   assert.equal(present(row).stage,'Future episodes paused');
   assert.equal(present(row).group,'watching');
   assert.equal(matchesRequest(row,{stage:'paused'}),true);
   assert.equal(matchesRequest(row,{stage:'pending'}),false);
   assert.equal(matchesRequest(row,{stage:'selection'}),false);
 }
 assert.equal(present({...item,monitoring:{paused:false}}).stage,'Watching for the first episode');
 assert.equal(present({...item,status:'cancelled'}).group,'cancelled');
 const busy={...item,episodeIds:[42],progress:{...item.progress,targetCount:1,state:'download_unverified',
   transfer:{transferState:'active',observedMs:Date.now(),progressBasisPoints:2000}}};
 assert.equal(present(busy).stage,'Downloading');
 assert.equal(matchesRequest(busy,{stage:'pending'}),true);
});

test('identification is outstanding until verified and is not a replacement opportunity',()=>{
  for (const state of ['identifying','identification_review','import_unverified']) {
    const item={status:'held',monitorFuture:true,progress:{state,reviewRequired:state==='identification_review',
      targetCount:11,publicAvailability:'verified_recently',publicVerifiedTargets:1}};
    for(const stage of ['processing','pending'])assert.ok(matchesRequest(item,{stage}));
    assert.equal(matchesRequest(item,{stage:'registration'}),state!=='import_unverified');
    for(const stage of ['selection','ready'])assert.equal(matchesRequest(item,{stage}),false);
    assert.equal(matchesRequest(item,{stage:'attention'}),state==='identification_review');
  }
});

test('active interruptions stay visible under Needs attention',()=>{
 const row={status:'held',kind:'series',progress:{state:'transfer_interrupted',reviewRequired:false,targetCount:2,publicAvailability:'unverified'}};
 const match=item=>matchesRequest(item,{stage:'attention'});
 assert.equal(match(row),true);
 for(const other of [{archived:true},{status:'cancelled'},{progress:{...row.progress,publicAvailability:'verified_recently',publicVerifiedTargets:2}}])
  assert.equal(match({...row,...other}),false);
});
