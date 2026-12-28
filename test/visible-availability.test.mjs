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

import {weeklyCoordinates} from '../src/web/weekly-coordinates.mjs';
test('visible weekly refresh asks for its exact coordinate beyond the bounded legacy page',async()=>{
 const label={},copy={querySelector:()=>label};
 const node={dataset:{weeklyNumber:'1500',requested:'true',anidbId:'42'},isConnected:true,
  getBoundingClientRect:()=>({top:1,bottom:50,height:49}),closest:()=>null,querySelector:()=>copy};
 let available=true;
 const live=createVisibleRefresh({state:{routePage:'airing',user:{id:1},searchItems:new Map()},epochs:[],
  document:{hidden:false,querySelectorAll:()=>[node]},window:{innerHeight:500},location:{hash:'#/airing'},
  api:async url=>{
   const requested=new URL(url,'http://example.test').searchParams.get('weekly');
   const roster=Array.from({length:1500},(_,i)=>({number:i+1,id:i+1001}));
   const verified=new Set(roster.map(x=>x.id));
   if(!available)verified.delete(2500);
   const numbers=[...weeklyCoordinates(roster,new Set([Number(requested?.split('.')[1])]))]
     .filter(([,id])=>verified.has(id)).map(([n])=>n);
   return {items:[{anidbId:42,presence:{state:'in_library',playableNumbers:numbers}}]};
  }});
 await live.refresh(true);assert.equal(label.textContent,'✓ Episode playable');
 available=false;await live.refresh(true);assert.equal(label.textContent,'Episode requested');
});

test('weekly coordinates exclude sparse gaps and duplicate numbers regardless of order',()=>{
 for(const n of [1000,1001,1500]){
  const rows=Array.from({length:n},(_,i)=>({number:i+1,id:1001+i}));
  const wanted=new Set([n,n+1]);
  assert.deepEqual([...weeklyCoordinates(rows,wanted)],[[n,1000+n]]);
  rows.unshift({number:n,id:7000});
  assert.equal(weeklyCoordinates(rows,wanted).size,0);
 }
});
