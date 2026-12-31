import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,release,NOW} from './helpers/season-workflow.mjs';
import {openAcquisitionRequestQueue,createAcquisitionPageWorker} from '../src/acquisition/acquisition-request-queue.mjs';
import {decodePackComparison} from '../src/acquisition/pack-comparison.mjs';
import {comparisonFields,chooseReleaseProposal} from '../src/acquisition/release-selection.mjs';
import {pageComparator} from '../src/acquisition/release-preference.mjs';

function packs(){
  const episodes=[1,2,3];
  return ['Japanese','Dual'].map((audio,i)=>{
    const group=i?'Blue':'Gold';
    const item=release(group,'['+group+'] Example S01 Complete Batch WEB 1080p '+audio+' Audio Eng Subs',episodes,i?30:12);
    item.names=item.names.map(name=>'['+group+'] '+name);
    return item;
  });
}
for(const prediction of [true,false])for(const reverse of [true,false])
test('equal full packs through inspection and reopened Start '+prediction+' '+reverse,async t=>{
  const items=packs();
  if(reverse)items.reverse();
  const wanted=items.toSorted(pageComparator(true))[0].guid;
  const f=await fixture(t,{native:true,completed:true,episodes:3,requested:[1,2,3],items,prediction});
  f.detail.format='TV Series';
  let at=NOW;
  for(let i=0;i<4&&!f.added.length;i++){
    const queue=openAcquisitionRequestQueue(f.dbPath);
    try{
      const worker=createAcquisitionPageWorker({queue,limit:1,now:()=>at,
        processRequest:input=>{f.setClock(at);return f.run(input)}});
      await worker.runOnce();
      at=Math.max(at+15000,queue.getResult(f.requestId)?.nextDueMs??0);
    }finally{queue.close()}
    f.reopen();
  }
  assert.equal(f.added.length,1);
  assert.equal(f.inspected.length,4);
  assert.equal(new Set(f.inspected).size,2);
  await f.runStart(1);f.reopen();await f.runStart(1);
  assert.deepEqual(f.started,[wanted]);
  assert.equal(f.startPriorities[0].filter(row=>row.priority>0).length,3);
});

function previews(){
  return packs().map((candidate,i)=>({
    candidate,preview:{state:'preflight',requestId:1,anidbId:42,identityTitle:'Example',
      episodeIds:[101,102,103],completeSeason:true,shokoPreview:'uncertain',torrentHash:String(i+1).repeat(40),
      files:candidate.names.map((name,j)=>({name,size:1000,episodeIds:[101+j]}))}
  }));
}
test('same comparison and retained reason use the two inspected descriptors',()=>{
  const options=previews();
  const picked=chooseReleaseProposal(options).selection;
  assert.equal(picked.candidate.guid,'Gold');
  const comparison=comparisonFields(picked,options);
  assert.equal(comparison[4],12);
  assert.equal(comparison[10],30);
  assert.match(decodePackComparison(comparison),/audio hint/);
});

for(const variant of ['partial','remaining','conflict','prediction','missing','unavailable','other title','other coverage','previous miss']){
 test('no neutral audio tie with '+variant,()=>{
  const options=previews();
  const p=options[0].preview;
  if(variant==='conflict')p.shokoPreviewConflict='absolute_number_offset';
  if(variant==='prediction')options[1].preview.shokoPreview='exact';
  if(variant==='missing')delete p.shokoPreview;
  if(variant==='unavailable')p.correspondence={files:p.files.map(f=>({...f,state:'unknown',reason:'provider_unavailable'}))};
  if(variant==='other title')p.identityTitle='Other';
  if(variant==='previous miss')options[0].missed=true;
  if(variant==='other coverage')p.activeEpisodeIds=[104];
  const chosen=chooseReleaseProposal(options,{allowPreference:variant!=='partial',completeInspection:variant!=='remaining'});
  assert.equal(chosen.selection?.candidate.guid,'Blue');
 });
}
