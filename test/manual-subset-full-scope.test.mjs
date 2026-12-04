import test from 'node:test';import assert from 'node:assert/strict';import{mkdtemp,rm}from'node:fs/promises';import{tmpdir}from'node:os';import path from'node:path';import{openRequestLedger}from'../src/requests/request-ledger.mjs';import{openAcquisitionRequestQueue,createAcquisitionPageWorker}from'../src/acquisition/acquisition-request-queue.mjs';import{createAcquisitionRequestProcessor}from'../src/acquisition/acquisition-request-processor.mjs';
import { DatabaseSync } from 'node:sqlite';
const detail={state:'details',complete:true,total:2,page:1,anidbId:42,title:'Example',kind:'series',restricted:false,episodes:[{id:1001,number:1,type:'Episode'},{id:1002,number:2,type:'Episode'}]};
const candidate=n=>({indexerId:7,guid:'release-'+n,title:'Example - 0'+n,size:1000,seeders:10,evidence:'unverified'});
const preview=n=>({state:'preflight',anidbId:42,torrentHash:String(n).repeat(40),episodeIds:[1000+n],files:[{name:'Example - 0'+n+'.mkv',size:1000,episodeIds:[1000+n]}]});
async function fixture(t){const root=await mkdtemp(path.join(tmpdir(),'negev-full-request-'));const dbPath=path.join(root,'db.sqlite');let requests=openRequestLedger(dbPath),queue=openAcquisitionRequestQueue(dbPath),clock=1000,available=[1001],uncertain=[],onCoverage;const scopes=[],searches=[],submits=[];const result=requests.submit({requesterId:1,requestKey:'desired',intent:{state:'ready',anidbId:42,kind:'series',title:'Example',episodeIds:[1001,1002],monitorFuture:false},nowMs:clock,initialReleaseControl:{mode:'manual',phase:'chosen',selection:{candidate:candidate(1),preview:preview(1)}}});assert.ok(result.requestId);const id=result.requestId;
const process=createAcquisitionRequestProcessor({readRequest:id=>requests.getRequest(id),readReleaseControl:(id,now)=>requests.getReleaseControl(id,now),consumeReleaseChoice:(id,revision)=>requests.consumeReleaseChoice(id,revision),readPublicCoverage:async request=>{scopes.push([...request.episodeIds]);onCoverage?.();return{verifiedTargets:available.length,targetCount:request.episodeIds.length,availableEpisodeIds:available,uncertainEpisodeIds:uncertain}},discoverCandidates:async input=>{searches.push(input);return{state:'candidates',requestId:id,anidbId:42,items:[candidate(input.searchTargetEpisodeId-1000)]}},previewCandidate:async({candidate:c})=>({...preview(Number(c.guid.at(-1))),requestId:id}),loadDetail:async()=>detail,submitCandidate:async input=>{submits.push(input);return{state:'stopped_observed',attemptId:91}},now:()=>clock});
t.after(async()=>{queue.close();requests.close();await rm(root,{recursive:true,force:true})});return{id,dbPath,scopes,searches,submits,process,get queue(){return queue},get requests(){return requests},onCoverage:fn=>onCoverage=fn,setCoverage:(a,u=[])=>{available=a;uncertain=u},time:n=>clock=n,reopen:()=>{queue.close();requests.close();requests=openRequestLedger(dbPath);queue=openAcquisitionRequestQueue(dbPath)},run:()=>createAcquisitionPageWorker({queue,processRequest:process,now:()=>clock,limit:1}).runOnce({priorityRequestId:id})};}
test('a satisfied Manual subset holds the remaining scope through restart and settles when it is all available', async t => {
  const x = await fixture(t);
  const turn = await x.run();
  assert.equal(turn.results[0].reason, 'release_selection_pending', JSON.stringify(turn));
  assert.deepEqual(x.scopes, [[1001, 1002]]);
  assert.deepEqual(x.requests.getRequest(x.id).episodeIds, [1001, 1002]);
  const control = x.requests.getReleaseControl(x.id, 1000);
  assert.equal(control.mode, 'manual');
  assert.equal(control.phase, 'consumed');
  assert.deepEqual(x.searches, []);
  assert.deepEqual(x.submits, []);
  x.reopen();
  x.time(361000);
  assert.equal((await x.run()).results[0].reason, 'release_selection_pending');
  x.reopen();
  x.time(721000);
  x.setCoverage([1001, 1002]);
  assert.equal((await x.run()).results[0].reason, 'request_fully_available');
  x.reopen();
  assert.notEqual(x.queue.claimNext({ nowMs: 9999999, priorityRequestId: x.id }).state, 'claimed');
  assert.deepEqual(x.submits, []);
});
test('unfulfilled chosen subset stays exact while full-scope coverage protects uncertain unrelated targets',async t=>{const x=await fixture(t);x.setCoverage([],[1002]);const result=await x.process({requestId:x.id});assert.equal(result.state,'stopped_observed',JSON.stringify(result));assert.deepEqual(x.scopes,[[1001,1002]]);assert.deepEqual(x.submits[0].episodeIds,[1001]);assert.deepEqual(x.submits[0].request.episodeIds,[1001]);assert.equal(x.searches.length,0);});
test('uncertain remainder stays manual when it becomes independently missing, until the user opts into Auto', async t => {
  const x = await fixture(t);
  x.setCoverage([1001], [1002]);
  assert.equal((await x.process({ requestId: x.id })).reason, 'release_selection_pending');
  x.reopen();
  x.setCoverage([1001]);
  assert.equal((await x.process({ requestId: x.id })).reason, 'release_selection_pending');
  assert.deepEqual(x.searches, []);
  const saved = x.requests.getReleaseControl(x.id, 1000);
  assert.equal(x.requests.updateReleaseControl(x.id, saved.revision, { mode: 'auto', phase: 'consumed' }, 1000).state, 'updated');
  assert.equal((await x.process({ requestId: x.id })).state, 'stopped_observed');
  assert.deepEqual(x.submits[0].episodeIds, [1002]);
});

test('a stopped Manual choice does not launch a follow-on while the exact torrent is importing', async t => {
  const x = await fixture(t);
  x.setCoverage([]);
  assert.equal((await x.process({ requestId: x.id })).state, 'stopped_observed');
  assert.deepEqual(x.submits.map(entry => entry.episodeIds), [[1001]]);
  x.reopen();
  assert.equal((await x.process({ requestId: x.id })).reason, 'release_selection_pending');
  assert.deepEqual(x.searches, []);
  assert.deepEqual(x.submits.map(entry => entry.episodeIds), [[1001]]);
});

for (const explicitlyAuto of [false, true]) {
  test(`upgrade ${explicitlyAuto ? 'keeps explicit Auto enabled' : 'restores Manual from the old implicit Auto conversion'}`, async t => {
    const x = await fixture(t);
    const prior = x.requests.getReleaseControl(x.id, 1000);
    const oldControl = { ...prior, mode: 'auto', phase: 'consumed', revision: prior.revision + 1 };
    if (explicitlyAuto) delete oldControl.choiceRevision;
    const db = new DatabaseSync(x.dbPath);
    try { db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(JSON.stringify(oldControl), x.id); }
    finally { db.close(); }
    x.reopen();
    const repaired = x.requests.getReleaseControl(x.id, 1000);
    assert.equal(repaired.mode, explicitlyAuto ? 'auto' : 'manual');
    assert.deepEqual(repaired.selection, prior.selection);
    x.reopen();
    assert.deepEqual(x.requests.getReleaseControl(x.id, 1000), repaired, 'repeated startup does not change the revision');
    const next = await x.process({ requestId: x.id });
    if (explicitlyAuto) {
      assert.equal(next.state, 'stopped_observed');
      assert.deepEqual(x.submits[0].episodeIds, [1002]);
    } else {
      assert.equal(next.reason, 'release_selection_pending');
      assert.deepEqual(x.submits, []);
    }
  });
}

test('an explicit choice wakes the request during the Manual continuation retry delay', async t => {
  const x = await fixture(t);
  assert.equal((await x.run()).results[0].reason, 'release_selection_pending');
  const prior = x.requests.getReleaseControl(x.id, 1000);
  assert.equal(x.requests.updateReleaseControl(x.id, prior.revision, {
    mode: 'manual', phase: 'chosen', selection: { candidate: candidate(2), preview: preview(2) },
  }, 1001).state, 'updated');
  x.time(1001);
  assert.equal((await x.run()).results[0].state, 'stopped_observed');
  assert.deepEqual(x.submits[0].episodeIds, [1002]);
  assert.deepEqual(x.searches, []);
});
test('uncertain chosen subset never silently substitutes the independently missing remainder',async t=>{const x=await fixture(t);x.setCoverage([],[1001]);const result=await x.process({requestId:x.id});assert.equal(result.reason,'availability_unverified');assert.equal(x.requests.getReleaseControl(x.id,1000).phase,'chosen');assert.equal(x.searches.length,0);assert.equal(x.submits.length,0);});

test('a newer manual choice during full-scope coverage cannot be consumed or silently bypassed',async t=>{const x=await fixture(t);x.onCoverage(()=>{const c=x.requests.getReleaseControl(x.id,1000);assert.equal(x.requests.updateReleaseControl(x.id,c.revision,{mode:'manual',phase:'selecting'},1000).state,'updated')});const result=await x.process({requestId:x.id});assert.equal(result.reason,'release_choice_changed');assert.equal(x.requests.getReleaseControl(x.id,1000).phase,'selecting');assert.equal(x.searches.length,0);assert.equal(x.submits.length,0);});
