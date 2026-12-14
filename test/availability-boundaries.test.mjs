import test from 'node:test';
import assert from 'node:assert/strict';
import { librarySpan, reconcileSlice } from '../src/web/public/visible-availability.mjs';
import { refreshedSearchWindow } from '../src/web/public/search-controller.mjs';
import { parseAniDbTitleDump, searchAniDbTitleIndex } from '../src/catalogue/anidb-title-index.mjs';
import { changedRoster, sameEntry, replacementPager } from '../src/web/public/detail-roster.mjs';
import { createEpisodePager } from '../src/web/public/episode-pages.mjs';

const ids = n => Array.from({length:n},(_,i)=>i+1);
const item = anidbId=>({anidbId});
test('ordered cursor slices remove withdrawn boundaries and preserve retained nodes',t=>{
  const globals={window:globalThis.window,document:globalThis.document};
  Object.assign(globalThis,{window:{innerHeight:10},document:{activeElement:null}});
  t.after(()=>Object.assign(globalThis,globals));
  for (const sort of ['id','title','recent']) for (const remove of [[1],[8],[20],[17,19,20],ids(20)]) {
    const list={children:[],insertBefore(n,ref){
      n.remove();
      this.children.splice(ref?this.children.indexOf(ref):this.children.length,0,n);
    }};
    const make=({anidbId})=>({dataset:{anidbId},parentNode:list,
      get nextElementSibling(){return list.children[list.children.indexOf(this)+1]??null;},
      getBoundingClientRect:()=>({height:0}),contains:()=>false,
      remove(){const pos=list.children.indexOf(this);if(pos>=0)list.children.splice(pos,1);}});
    const initial=ids(20).map(item).map(make);
    list.children=[...initial];
    const fresh=ids(60).filter(n=>!remove.includes(n)).slice(0,20);
    if(sort!=='id')fresh.reverse();
    const items=fresh.map(item);
    for(let i=0;i<2;i++){
      const all=[...list.children];
      const span=librarySpan(all.map(n=>n.dataset.anidbId),items,fresh.at(-1),sort);
      reconcileSlice({list,all,old:all.slice(0,span),before:all[span],make,patch(){},items});
      assert.deepEqual(list.children.map(n=>n.dataset.anidbId),fresh);
      for(const n of initial)if(fresh.includes(n.dataset.anidbId))assert.ok(list.children.includes(n));
    }
  }
  assert.equal(librarySpan(ids(40),[0,...ids(19)].map(item),19,'id'),19);
  assert.equal(librarySpan(ids(40),ids(20).map(item),20,'recent'),20);
  assert.equal(librarySpan(ids(40),ids(21).slice(1).map(item),21,'id'),21);
});

const index=parseAniDbTitleDump(ids(65).map(n=>n+'|1|x-jat|Example '+String(n).padStart(2,'0')).join('\n'));
const read=(allowed,page)=>searchAniDbTitleIndex(index,{query:'Example',page,allowedIds:new Set(allowed)});
for(const [start,small] of [[21,20],[41,40],[40,19],[21,0],[40,0]]) {
  test('AniDB Library search recovers '+start+' to '+small+' to '+start,async()=>{
    const pages=Math.ceil(start/20);
    let saved={pages,total:start,snapshots:new Map(ids(pages).map(n=>[n,read(ids(start),n)]))};
    for(const total of [small,small,start,start]){
      let reads=0;
      saved=await refreshedSearchWindow(saved,saved.pages,n=>{reads++;return read(ids(total),n)});
      assert.ok(reads<=3);
      assert.equal(saved.total,total);
      assert.equal(saved.snapshots.size,saved.pages);
      assert.equal(saved.pager.nextPage, saved.pages*20<total?saved.pages+1:null);
      if(saved.pager.nextPage){
        const next=saved.pager.nextPage;
        assert.equal(saved.pager.append(read(ids(total),next)).state,'appended');
      }
      assert.equal(saved.pager.items.length,total);
    }
  });
}
test('boundary shift with unchanged count and visibility filtering',async()=>{
  const old=ids(40), changed=ids(41).slice(1);
  const saved={total:40,pages:2,snapshots:new Map([1,2].map(n=>[n,read(old,n)]))};
  const updated=await refreshedSearchWindow(saved,2,n=>{
    const page=read(changed,n);
    return {...page,hidden:1,items:page.items.slice(1)};
  });
  assert.equal(updated.pager.items.length,38);
  assert.equal(updated.pager.nextPage,null);
  assert.ok(!updated.pager.items.some(i=>[1,2,22].includes(i.anidbId)));
  assert.equal(await refreshedSearchWindow(saved,1,n=>n===1?read(changed,n):read(ids(35),n)),undefined);
});
const episode=(id,number)=>({id,number,type:'Episode',title:'Test'});
const page=(n,id)=>({page:n,total:2,episodes:[episode(id,n)],title:'Show',anidbId:1,
  kind:'series',restricted:false,state:'details',nextPage:n===1?2:null,releaseState:'airing'});
test('changed rosters validate later pages, cancellation, release and identity',async()=>{
  const first=page(1,10), second=page(2,20);
  const old=createEpisodePager(first);
  old.append(second);
  for(const delta of [{number:3},{type:'Special'},{id:300}])
    assert.equal(sameEntry(first.episodes[0],{...first.episodes[0],...delta}),false);
  assert.equal(changedRoster(first,old,page(2,30)),true);
  assert.equal(changedRoster({...first,releaseState:'upcoming'},old,first),true);
  const fresh=await replacementPager(first,old,()=>page(2,30),()=>true);
  assert.deepEqual(fresh.episodes.map(e=>e.id),[10,30]);
  assert.equal(await replacementPager(first,old,()=>page(2,10),()=>true),undefined);
  assert.equal(await replacementPager(first,old,()=>second,()=>false),undefined);
});
