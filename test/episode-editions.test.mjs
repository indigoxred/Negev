import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeNumberedEditions, deriveEpisodeEdition, projectEpisodeEdition, openEpisodeEditions } from '../src/catalogue/episode-editions.mjs';
import { createHeldRequestSubmitter } from '../src/requests/submit-held-request.mjs';

const row = (id,number,title,type='Episode')=>({id,type,title,number,airDate:'2020-08-12'});
const aliasRows = [
  row(41,2,'Mayoi Hell - Part 1 of 2','Other'), row(42,3,'Mayoi Hell - Part 2 of 2','Other'),
  row(43,5,'Hitagi Rendezvous - Part 1 of 2','Other'), row(44,6,'Hitagi Rendezvous - Part 2 of 2','Other'),
  row(45,7,'Ougi Dark - Part 1 of 3','Other'), row(46,8,'Ougi Dark - Part 2 of 3','Other'),
  row(47,9,'Ougi Dark - Part 3 of 3','Other'),
];
const shokoFixture=() => ({
  kind:'series', state:'details', anidbId:13, format:'TVSpecial', page:1, nextPage:null, complete:true,
  title:'Owarimonogatari (2017)',restricted:false,airDate:'2020-08-12',endDate:'2020-08-12',
  total:11, episodeCount:2, episodes:[row(20,1,'Mayoi Hell / Hitagi Rendezvous'),row(21,2,'Ougi Dark'),
    row(30,1,'An unrelated Special','Special'),row(31,1,'Extra edit','Other'),...aliasRows]
});
const parts = aliasRows.map((e,i)=>({fileId:10+i,partId:20+i,ratingKey:30+i,libraryId:102,
  parentShowKey:50,splitEpisode:true}));
const proofs=() => [
  {episodeId:20,...parts[0],parts:parts.slice(0,4)},{episodeId:21,...parts[4],parts:parts.slice(4)},
  ...aliasRows.map((e,i)=>({episodeId:e.id,...parts[i],parts:null})),
];
test('split edition is one exact alias per verified part across the complete canonical roster', () => {
  const detail=shokoFixture();
  const known=deriveEpisodeEdition(detail,proofs());
  assert.deepEqual(known.episodeIds,[41,42,43,44,45,46,47]);
  const projected=projectEpisodeEdition(detail,known);
  assert.deepEqual(projected.episodes.filter(e=>e.type==='Episode').map(e=>[e.id,e.number,e.title]),
    aliasRows.map((e,i)=>[e.id,i+1,e.title]));
  assert.equal(projected.episodeCount,7);
  assert.deepEqual(projectEpisodeEdition(detail,known,{selectedIds:[20]}),detail);
  const exact=projectEpisodeEdition(detail,known,{selectedIds:[45],request:true});
  assert.equal(exact.episodes.find(e=>e.id===45).editionAlias,true);
  assert.equal(exact.episodes.find(e=>e.id===45).number,7,'keep provider acquisition numbering');
  assert.equal(deriveEpisodeEdition(detail,proofs().slice(0,-1)),null);
  assert.equal(deriveEpisodeEdition(detail,[...proofs(),{...proofs().at(-1),episodeId:31}]),null);
});
test('a learned edition remains stable without available files and rejects a changed source roster after reopen',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'negev-edition-roster-'));
  const db=join(dir,'state.sqlite');
  let index=openEpisodeEditions(db);
  t.after(async()=>{index.close();await rm(dir,{recursive:true,force:true});});
  const detail=shokoFixture();
  index.observe(detail,proofs());
  index.close();
  index=openEpisodeEditions(db);
  assert.equal(projectEpisodeEdition(detail,index.get(13)).episodeCount,7);
  assert.equal(projectEpisodeEdition({...detail,episodes:detail.episodes.slice(0,-1)},index.get(13)).episodeCount,2);
});
test('a named whole and competing numbered runs count as complete editions rather than additive episodes',()=>{
  const complete={kind:'series',format:'TV Special',episodes:[row(20,1,'TV Special'),
    row(21,2,'Part 1 of 2'),row(22,3,'Part 2 of 2'),
    row(31,4,'Part 1 of 3'),row(32,5,'Part 2 of 3'),row(33,6,'Part 3 of 3')]};
  assert.deepEqual(deriveEpisodeEdition(complete,[31,32,33].map(episodeId=>({episodeId}))).episodeIds,[31,32,33]);
  assert.deepEqual(deriveEpisodeEdition(complete,[{episodeId:20}]).episodeIds,[20]);
  assert.equal(deriveEpisodeEdition(complete,[21,32,33].map(episodeId=>({episodeId}))),null);
  assert.deepEqual(deriveEpisodeEdition(complete,[20,31,32,33].map(episodeId=>({episodeId}))).episodeIds,[20]);
  assert.equal(deriveEpisodeEdition({...complete,format:'TV'},[20].map(episodeId=>({episodeId}))),null);
});

test('alternate edition choices show only validated groups and cannot use evidence across competing edits',async()=>{
  const detail={...shokoFixture(),format:'TV Special',total:6,episodeCount:6,episodes:[row(20,1,'TV Special'),
    row(21,2,'Part 1 of 2'),row(22,3,'Part 2 of 2'),row(31,4,'Part 1 of 3'),
    row(32,5,'Part 2 of 3'),row(33,6,'Part 3 of 3')]};
  const verified=new Set([20,21,31]);
  const chosen=deriveEpisodeEdition(detail,[{episodeId:20}]);
  const choices=describeNumberedEditions(detail,chosen,verified);
  assert.deepEqual(choices.map(({label,episodeIds,verified})=>[label,episodeIds,verified]),[
    ['2-part edition',[21,22],1],['3-part edition',[31,32,33],1],
  ]);
  assert.deepEqual(describeNumberedEditions({...detail,episodes:detail.episodes.slice(0,-1)},chosen,verified),[]);
  let saved;
  const submit=createHeldRequestSubmitter({
    authorizeRequester:()=>({active:true,adultAllowed:false}),confirmKnownTitle:()=>true,
    loadDetail:async()=>detail,recentlyAvailable:target=>verified.has(target.episodeId),
    projectEdition:(source,{episodeIds})=>projectEpisodeEdition(source,chosen,{selectedIds:episodeIds,request:true}),
    ledger:{findSubmission:()=>null,submit:({intent})=>{saved=intent;return {state:'held',requestId:1};}},
    now:()=>0,today:()=> '2026-12-10',
  });
  const command={anidbId:13,requesterId:1,requestKey:'edition-two',scope:'episodes'};
  assert.equal((await submit({...command,episodeIds:choices[0].episodeIds})).requestId,1);
  assert.deepEqual(saved.episodeIds,[22]);
  assert.deepEqual(await submit({...command,episodeIds:[22,32]}),{state:'held',reason:'invalid_episode_selection'});
  assert.deepEqual(saved.episodeIds,[22]);
});

test('for each individual missing alias, both availability and saved request selection use the same episode identity',async t=>{
  const detail=shokoFixture();
  const edition=deriveEpisodeEdition(detail,proofs());
  for (const [index,row] of aliasRows.entries()) {
    await t.test(row.title,async()=>{
      const visible=projectEpisodeEdition(detail,edition);
      const verified=new Set(edition.episodeIds.filter(id=>id!==row.id));
      const main=visible.episodes.filter(item=>item.type==='Episode');
      assert.equal(main.filter(item=>verified.has(item.id)).length,6);
      assert.deepEqual(main.filter(item=>!verified.has(item.id)).map(item=>[item.id,item.number]),[[row.id,index+1]]);
      let saved;
      const submit=createHeldRequestSubmitter({
        authorizeRequester:()=>({active:true,adultAllowed:false}),
        confirmKnownTitle:()=>true,
        loadDetail:async()=>detail,
        recentlyAvailable:target=>verified.has(target.episodeId),
        projectEdition:(source,{episodeIds})=>projectEpisodeEdition(source,edition,{selectedIds:episodeIds,request:true}),
        ledger:{findSubmission:()=>null,submit:({intent})=>{saved=intent;return {state:'held',requestId:1};}},
        now:()=>0,today:()=> '2026-12-10',
      });
      for (const selection of [{scope:'installment'},{scope:'episodes',episodeIds:[row.id]}]) {
        assert.equal((await submit({anidbId:13,requesterId:1,requestKey:'test-alias',...selection})).requestId,1);
        assert.deepEqual(saved.episodeIds,[row.id]);
        assert.equal(saved.monitorFuture,false);
      }
      verified.add(row.id);
      assert.equal(main.filter(item=>verified.has(item.id)).length,7);
      assert.deepEqual(await submit({anidbId:13,requesterId:1,requestKey:'test-secondary',scope:'episodes',episodeIds:[31]}),
        {state:'held',reason:'invalid_episode_selection'});
    });
  }
});

import {indexEpisodeEdition} from '../src/catalogue/episode-editions.mjs';
import {completeFilmComponentGroups} from '../src/web/public/film-editions.mjs';
test('compact index drops superseded alias after a restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'episode-review-')),file=join(dir,'db');let store=openEpisodeEditions(file);
 try{
  const d=shokoFixture(),known=store.observe(d,proofs());
  const index={regularIds:[20,21],alternateIds:[41,42,43,44,45,46,48]};
  assert.equal(indexEpisodeEdition(index,known),index);
  d.episodes=d.episodes.map(e=>e.id===47?{...e,id:48}:e);
  assert.equal(store.observe(d,proofs()),null);store.close();store=openEpisodeEditions(file);
  assert.equal(store.get(13),null);
 }finally{store.close();await rm(dir,{recursive:true,force:true})}
});
test('short cut names separate film versions',()=>{
 const cuts=['Theatrical','Extended','Uncut','Remastered','Theatrical Cut','Extended Cut'];
 for(const a of cuts)for(const b of cuts)assert.equal(completeFilmComponentGroups([
 row(1,1,'Part 1 of 2: '+a),row(2,2,'Part 2 of 2: '+b)]).length,Number(a===b));
});
import {openLibraryEpisodeIndex} from '../src/catalogue/library-episode-index.mjs';
test('numbered presentations retain their own denominator after both indexes restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'numbered-')),file=join(dir,'db');
 let store=openEpisodeEditions(file),compact=openLibraryEpisodeIndex(file);
 try{
  const episodes=[row(20,1,'TV Special'),row(21,2,'Part 1 of 2'),row(22,3,'Part 2 of 2'),
    row(31,4,'Part 1 of 3'),row(32,5,'Part 2 of 3'),row(33,6,'Part 3 of 3')];
  for(const ids of [[20],[21,22],[31,32,33]]){
    const id=ids[0],d={...shokoFixture(),anidbId:id,format:'TV Special',episodes,total:6,episodeCount:6};
    store.observe(d,ids.map(episodeId=>({episodeId})));
    assert.equal(compact.put(id,d),true);
    store.close();compact.close();store=openEpisodeEditions(file);compact=openLibraryEpisodeIndex(file);
    const learned=store.get(id);
    assert.equal(projectEpisodeEdition(d,learned).episodeCount,ids.length);
    assert.deepEqual(indexEpisodeEdition(compact.get(id),learned).regularIds,ids);
    compact.put(id,{...d,episodes:[{...episodes[0],title:'different'},...episodes.slice(1)]},Date.now(),true);
    assert.equal(indexEpisodeEdition(compact.get(id),learned).episodeCount,6);
  }
 }finally{store.close();compact.close();await rm(dir,{recursive:true,force:true})}
});

import { openRequestLedger } from '../src/requests/request-ledger.mjs';
import { openAcquisitionRequestQueue } from '../src/acquisition/acquisition-request-queue.mjs';

for (const releaseMode of ['auto','manual']) test('real broadcast shape and mixed dates survive the request queue restart · '+releaseMode,async()=>{
  const root=await mkdtemp(join(tmpdir(),'negev-broadcast-'));
  const db=join(root,'requests.sqlite');
  let ledger=openRequestLedger(db), queue;
  try {
    const base={...shokoFixture(),anidbId:13,format:'TV Special',episodeCount:1,total:6,
      episodes:[row(20,1,'TV Special'),row(21,2,'Part 1 of 2'),row(22,3,'Part 2 of 2'),
        row(31,4,'Part 1 of 3'),row(32,5,'Part 2 of 3'),row(33,6,'Part 3 of 3')]};
    const season={...base,anidbId:14,format:'TV Series',episodeCount:193,total:193,
      episodes:Array.from({length:193},(_,i)=>({...row(1001+i,i+1,'Episode '+(i+1)),
        airDate:i===100?null:'2020-08-12'}))};
    const preferred=deriveEpisodeEdition(base,[31,32,33].map(episodeId=>({episodeId})));
    const submit=createHeldRequestSubmitter({ledger,authorizeRequester:()=>({active:true,adultAllowed:true}),
      confirmKnownTitle:()=>true,loadDetail:async({anidbId})=>anidbId===13?base:season,
      recentlyAvailable:({episodeId:id})=>id>=1001?![1101,1121].includes(id):preferred.episodeIds.includes(id),
      projectEdition:(detail,{episodeIds})=>projectEpisodeEdition(detail,preferred,{selectedIds:episodeIds,request:true}),
      now:()=>1000,today:()=> '2026-12-14'});
    const cmd={anidbId:13,requesterId:1,releaseMode,scope:'installment',requestKey:'all'};
    assert.equal((await submit(cmd)).reason,'already_available');
    assert.equal((await submit({...cmd,scope:'episodes',episodeIds:[20,22],requestKey:'mix'})).reason,'invalid_episode_selection');
    const alt=await submit({...cmd,scope:'episodes',episodeIds:[21,22],requestKey:'alt'});
    const aired=await submit({...cmd,anidbId:14,requestKey:'dated'});
    ledger.close();
    ledger=openRequestLedger(db);
    assert.deepEqual(ledger.getRequest(alt.requestId).episodeIds,[21,22]);
    assert.deepEqual(ledger.getRequest(aired.requestId).episodeIds,[1121]);
    queue=openAcquisitionRequestQueue(db);
    assert.equal(queue.claimNext({nowMs:2000,priorityRequestId:aired.requestId}).requestId,aired.requestId);
  } finally {
    queue?.close(); ledger.close();
    await rm(root,{recursive:true,force:true});
  }
});
