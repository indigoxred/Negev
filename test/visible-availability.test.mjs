import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createVisibleRefresh, visibleCards} from '../src/web/public/visible-availability.mjs';

test('hidden and unrelated pages do no work, single flight cannot apply across a session or route',async()=>{
  const state={routePage:'library',user:{id:1}}, location={hash:'#/library'};
  const document={hidden:true,getElementById:()=>({hidden:true})};
  let release,reads=0,commits=0,epoch=0;
  const api=()=>new Promise(resolve=>{reads++;release=resolve;});
  const browse={async refreshVisibleLibrary(read,current){
    await read('/api/library');
    if(current())commits++;
  }};
  const live=createVisibleRefresh({state,location,document,api,browse,epochs:[{current:()=>epoch}]});
  await live.refresh(true);
  assert.equal(reads,0);
  document.hidden=false;
  for(const change of [()=>epoch++,()=>state.user.id++,()=>location.hash+='/other',()=>live.cancel()]){
    const prior=live.refresh(true);
    await live.refresh(true);
    change();release();await prior;
  }
  assert.equal(reads,4);
  assert.equal(commits,0);
  state.routePage='requests';
  await live.refresh(true);
  assert.equal(reads,4);
  state.routePage='library';
  const pending=live.refresh(true);
  release();await pending;
  assert.equal(commits,1);
});

test('visible card work is capped and hidden cards do not consume the limit',()=>{
  const cards=Array.from({length:500},(_,i)=>({getBoundingClientRect:()=>({
    height:i===11?0:20,top:i-10,bottom:i-9})}));
  const found=visibleCards(cards,100);
  assert.equal(found.length,24);
  assert.equal(found[0],cards[10]);
  assert.equal(found[1],cards[12]);
});
