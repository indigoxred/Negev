import {test} from 'node:test';
import assert from 'node:assert/strict';
import {seriesFixture,details,settle} from './helpers/series-controller-fixture.mjs';
import {visibleTurns,createVisibleRefresh} from '../src/web/public/visible-availability.mjs';
import {refreshedSearchWindow} from '../src/web/public/search-controller.mjs';
import {parseAniDbTitleDump,searchAniDbTitleIndex} from '../src/catalogue/anidb-title-index.mjs';

const ids=n=>Array.from({length:n},(_,i)=>i+1);
test('stationary search reads the visible tail and rotates through zoomed pages',async()=>{
  const index=parseAniDbTitleDump(ids(102).map(n=>n+'|1|x-jat|Fixture '+String(n).padStart(3,'0')).join('\n'));
  for(const total of [21,41,101]){
    const pages=ids(Math.ceil(total/20));
    const read=(page,count,allowed=ids(total))=>{
      const result=searchAniDbTitleIndex(index,{query:'Fixture',page,allowedIds:new Set(allowed)});
      return {...result,items:result.items.map(x=>({...x,verifiedLibraryPresence:{verifiedEpisodeCount:x.anidbId>20?count:10}}))};
    };
    let saved={total,pages:pages.length,snapshots:new Map(pages.map(n=>[n,read(n,10)]))};
    const rotate=visibleTurns();
    for(let i=0;i<4;i++){
      let calls=0;
      const turn=rotate(pages,3);
      saved=await refreshedSearchWindow(saved,turn[0],n=>{calls++;return read(n,12)},turn);
      assert.ok(calls<=3);
      if(total===21)assert.equal(saved.pager.items.at(-1).verifiedLibraryPresence.verifiedEpisodeCount,12);
    }
    assert.equal(saved.pager.items.at(-1).verifiedLibraryPresence.verifiedEpisodeCount,12);
    const changed=ids(total+1).filter(n=>n!==total);
    const next=await refreshedSearchWindow(saved,pages.at(-1),n=>read(n,12,changed),pages.slice(-3));
    assert.equal(next.pager.items.at(-1).anidbId,total+1);
  }
});
test('Discover and Airing rotate wide grids with one bounded read',async()=>{
  for(const routePage of ['discover','airing']){
    const nodes=ids(53).map(id=>({dataset:{anidbId:id},getBoundingClientRect:()=>({height:60,top:1,bottom:61})}));
    const calls=[];
    const live=createVisibleRefresh({state:{user:{id:4},routePage},location:{hash:routePage},
      document:{getElementById:()=>({hidden:false}),querySelectorAll:()=>nodes},window:{innerHeight:400},epochs:[],
      api:async url=>{calls.push(url.split('ids=')[1].split(',').map(Number));return {items:[]}}});
    for(let i=0;i<3;i++)await live.refresh(true);
    assert.deepEqual(calls.map(a=>a.length),[24,24,5]);
    assert.deepEqual(calls.flat(),ids(53));
  }
});
const special={kind:'special',anidbId:42,episodeId:123,title:'Special',availability:'unconfirmed',restricted:false};
const option=(kind,id)=>({...special,kind,anidbId:88,episodeId:id,relation:'side_story',work:{id:1,title:'Side story',format:kind.toUpperCase()}});
async function draft(options,releaseSearch=false){
  const posts=[];
  const x=seriesFixture({releaseSearch,api:async(url,args)=>{
    if(args?.method==='POST')posts.push(url);
    return {state:'extras',options};
  }});
  await x.find('.season-extras-trigger').click();
  await settle();
  const choices=()=>x.all().filter(n=>n.parentNode?.classList.contains('season-extra-option')&&n.tag==='input');
  const first=choices()[0];
  first.checked=true;await first.emit('change');
  return {...x,posts,choices,update:(opts,live=()=>true)=>x.controller.reconcileOpen(
    details(42,{regularSeason:{total:2,verified:0}}),async()=>({state:'extras',options:opts}),live)};
}
for(const kind of ['special','ova','ona'])test('mounted '+kind+' draft keeps exact choices, rejects changed or playable entries',async()=>{
  const options=kind==='special'?[special]:[option(kind,123),option(kind,124)];
  const x=await draft(options,true);
  const first=x.choices()[0];
  const disclosure=x.find('.season-extra-work')?.querySelector('details');
  if(disclosure)disclosure.open=true;
  await x.update(options);
  assert.ok(x.controller.open()&&x.choices()[0]===first&&first.checked);
  if(disclosure)assert.ok(disclosure.open&&!x.choices()[1].checked);
  await x.update([...options,{...special,episodeId:500}]);
  assert.ok(x.choices()[0].checked);
  if(disclosure)assert.ok(x.find('.season-extra-work').querySelector('details').open);
  await x.update([{...options[0],availability:'available'}]);
  assert.ok(!x.choices()[0].checked&&x.choices()[0].disabled);
  assert.match(x.find('.roster-change').textContent,/changed/);
  assert.deepEqual(x.posts,[]);
});
test('withdrawal, stale navigation and verification failure cannot approve an extras request',async()=>{
  const x=await draft([special]);
  await x.update([],()=>false);
  assert.ok(x.choices()[0].checked);
  assert.ok(!x.controller.verified());
  await x.update([{...special,episodeId:777}]);
  assert.ok(!x.choices()[0].checked);
  await x.controller.reconcileOpen(details(42),async()=>{throw Error('offline')},()=>true);
  assert.ok(!x.controller.verified());
  assert.deepEqual(x.posts,[]);
});
test('season growth keeps the selected seasons but requires review again',async()=>{
  const x=seriesFixture({entries:[42,43]});
  await x.selectAll();
  const chosen=()=>x.all().filter(n=>n.tag==='input'&&n.checked);
  const old=chosen();
  assert.equal(old.length,2);
  await x.controller.reconcileOpen(details(42,{regularSeason:{total:2,verified:0}}),async()=>{},()=>true);
  assert.deepEqual(chosen(),old);
  assert.match(x.find('.roster-change').textContent,/changed/);
  assert.deepEqual(x.opened,[]);
});

test('Manual review stays open on an unrelated edit and an in-flight save is never replayed',async()=>{
  let release;
  const calls=[];
  const x=seriesFixture({releaseSearch:true,api:async(url,args)=>{
    if(args?.method!=='POST')return {state:'extras',options:[special]};
    calls.push(JSON.parse(args.body));
    await new Promise(r=>{release=r});
    throw Error('fixture stop');
  }});
  await x.find('.season-extras-trigger').click();
  await settle();
  const input=x.find('.season-extra-option').children[0];
  input.checked=true;await input.emit('change');
  await x.button('Manual Pick').click();
  const review=x.find('.season-extra-manual-review');
  assert.equal(review.hidden,false);
  await x.controller.reconcileOpen(details(42),async()=>({state:'extras',options:[special]}),()=>true);
  assert.equal(review.hidden,false);
  await x.button('Save and choose release').click();
  assert.equal(await x.controller.reconcileOpen(details(42),async()=>{},()=>true),false);
  await x.button('Save and choose release').click();
  assert.equal(calls.length,1);
  assert.equal(calls[0].releaseMode,'manual');
  assert.deepEqual(calls[0].extras,[{anidbId:42,episodeId:123}]);
  release();await settle();
  assert.equal(calls.length,1);
});

test('unrelated season changes check two related selections per turn and hold until complete',async()=>{
  const entries=[42,43,44,45];
  const x=seriesFixture({entries});
  await x.selectAll();
  const revisions=new Map(entries.map(id=>[id,'v1']));
  const reads=[];
  const read=path=>{
    const id=Number(path.split('/').at(-1));reads.push(id);
    return details(id);
  };
  const check=()=>x.controller.reconcileOpen(details(42),read,()=>true,revisions);
  await check();
  assert.deepEqual(reads,[43,44]);
  assert.equal(x.controller.verified(),false);
  await check();
  assert.deepEqual(reads,[43,44,45]);
  assert.equal(x.controller.verified(),true);
  assert.deepEqual(x.controller.selectedTitles(),entries);
  revisions.set(44,'v2');
  await x.controller.reconcileOpen(details(42),()=>details(44,{regularSeason:{verified:1,total:1}}),()=>true,revisions);
  assert.deepEqual(x.controller.selectedTitles(),[42,43,45]);
  assert.match(x.find('.roster-change').textContent,/changed/);
});

for(const target of [42,43]) for(const change of ['order','count','gap','identity']){
  test('Auto reconciles season '+target+' with '+change+' refresh',async()=>{
    const posts=[];
    const season=id=>details(id,{regularSeason:{verified:1,total:3},regularEpisodeGaps:{all:[2,3],aired:[2,3]},
      episodes:[1,2,3].map(number=>({id:id*10+number,type:'Episode',number,availability:number===1?'verified_recently':'unconfirmed'}))});
    const latest=id=>{
      const data=season(id);
      if(id===target){
        data.regularSeason={total:3,verified:change==='count'?0:1};
        data.regularEpisodeGaps={aired:[2,3],all:change==='gap'?[3]:[2,3]};
        if(change==='identity')data.episodes[2].id+=50;
        data.episodes.reverse();
      }
      return data;
    };
    const x=seriesFixture({entries:[42,43],releaseSearch:true,data:season(42),get:season,
      api:async(url,args)=>{if(args?.method==='POST')posts.push(JSON.parse(args.body));return {items:[]}}});
    await x.selectAll();
    await x.controller.reconcileOpen(latest(42),()=>latest(43),()=>true,new Map([[43,'v2']]));
    if(change!=='order'){
      assert.match(x.find('.roster-change').textContent,/changed/);
      assert.equal(posts.length,0);
      return;
    }
    assert.ok(x.find('.roster-change').hidden);
    await x.button('Auto-Pick').click();
    await settle();
    assert.deepEqual(posts.filter(p=>!p.confirmOnly).map(p=>p.seasons.map(i=>i.anidbId)),[[42,43]]);
  });
}
