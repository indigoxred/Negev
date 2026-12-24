import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';

for (const order of [
  ['network','plex','shoko','prowlarr','downloader'],
  ['network','downloader','prowlarr','shoko','plex'],
  ['network','plex','prowlarr','downloader','shoko'],
  ['network','shoko','plex','downloader','prowlarr'],
  ['plex','shoko','downloader','prowlarr','network'],
]) test('ordinary acquisition across restart with providers returning '+order.join(', '), async t=>{
  const ready=new Set();
  const online=service=>ready.has('network') && ready.has(service);
  const worker=await fixture(t,{
    items:[release('eligible','[G] Example - 01 1080p')],
    coverageReader:async request=>{
      if(!online('plex'))throw Error('offline');
      return {verifiedTargets:0,targetCount:request.episodeIds.length,availableEpisodeIds:[],uncertainEpisodeIds:[]};
    },
    visibleCandidate:()=>{if(!online('prowlarr'))throw Error('offline');return true;},
    shokoOnline:()=>online('shoko'),
    prediction:()=>online('shoko')?true:{status:503},
    onQbitFetch:()=>{if(!online('downloader'))throw Error('offline');},
  });
  let clock=NOW;
  for(const service of order){
    await worker.run();
    assert.deepEqual(worker.added,[],service);
    assert.deepEqual(worker.started,[]);
    ready.add(service);
    worker.setClock(clock+=600000);
    worker.reopen();
  }
  const result=await worker.run();
  assert.equal(result.state,'stopped_observed',JSON.stringify(result));
  worker.reopen();
  assert.equal((await worker.runStart(result.attemptId)).state,'start_unknown');
  worker.reopen();
  await worker.run();
  assert.equal(worker.added.length,1);
  assert.equal(worker.started.length,1);
});
