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
