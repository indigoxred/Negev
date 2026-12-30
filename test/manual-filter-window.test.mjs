import assert from 'node:assert/strict';
import test from 'node:test';
import { searchReleaseCandidates } from '../src/acquisition/prowlarr-search.mjs';
import { createRequestCandidateDiscovery } from '../src/acquisition/request-candidate-discovery.mjs';

const title='Clifftop Library';
function row(indexerId,i,pack=false) {
  return {indexerId,guid:String(i),title:title+(pack?' Batch':' - 04')+' 1080p',
    protocol:'torrent',seeders:12,size:2000};
}
const filters={quality:'1080',audio:'japanese_dual',packsOnly:true};
function make(rows){
  const calls=[];
  const discover=createRequestCandidateDiscovery({
    readRequest:()=>({id:5,requesterId:1,anidbId:8,kind:'series',episodeIds:[101,102],status:'held'}),
    loadDetail:async()=>({state:'details',anidbId:8,title,kind:'series',page:1,total:2,restricted:false,
      airDate:'2017-04-01',endDate:'2017-06-30',nextPage:null,complete:true,
      episodes:[1,2].map(number=>({id:100+number,type:'Episode',number,title:'Chapter '+number}))}),
    pause:async()=>{},
    searchReleases:input=>searchReleaseCandidates({...input,extended:true,baseUrl:'http://example.invalid/',
      apiKey:'fixture',indexerIds:[1,2],fetchImpl:async url=>{
        calls.push(url.searchParams.get('limit'));
        return Response.json(rows);
      }})
  });
  return {calls,page:(resultOffset=0,f=filters)=>discover({requestId:5,interactive:true,resultOffset,filters:f})};
}
for(const position of [100,101,120])test('Manual filters both sources before cutting at position '+position,async()=>{
  const rows=[1,2].flatMap(id=>Array.from({length:120},(_,i)=>row(id,i+1,id===1&&i+1===position)));
  const {page,calls}=make(rows);
  const first=await page();
  assert.deepEqual(first.items.map(x=>x.guid),[String(position)]);
  assert.equal(first.filteredOut,239);
  assert.equal(first.nextOffset,null);
  assert.equal(first.searchIncomplete,undefined);
  assert.deepEqual(await page(),first);
  assert.deepEqual(calls,['200','200']);
  const different=await page(0,{...filters,packsOnly:false});
  assert.equal(different.items.length,50);
  assert.equal(different.filteredOut,0);
  assert.equal(different.searchIncomplete,true);
});
test('duplicates cost no Manual slots, capped matches are disclosed and both sources participate',async()=>{
  const rows=[1,2].flatMap(id=>Array.from({length:120},(_,i)=>row(id,i,true)));
  const {page,calls}=make([...Array(100).fill(rows[0]),...rows]);
  const keys=new Set();
  for(const offset of [0,50,100,150]){
    const r=await page(offset);
    assert.equal(r.searchIncomplete,true);
    assert.deepEqual(new Set(r.items.map(x=>x.indexerId)),new Set([1,2]));
    for(const x of r.items)keys.add(x.indexerId+':'+x.guid);
    assert.equal(r.nextOffset,offset===150?null:offset+50);
  }
  assert.deepEqual(calls,['200','200']);
  assert.equal(keys.size,200);
});

import {createReleaseSelection} from '../src/acquisition/release-selection.mjs';

for(const completed of [true,false])test('manual recovery targets the current uncovered episode before discovery, completed='+completed,async()=>{
 const request={id:5,requesterId:1,anidbId:8,kind:'series',episodeIds:[101,102,103],status:'held'};
 const requests={getRequest:()=>request,getReleaseControl:()=>({mode:'auto',phase:'consumed',revision:4}),
   manualRecovery:()=>({exhausted:true,eligible:[102,103],owned:[101]})};
 const queries=[];
 const discoverCandidates=createRequestCandidateDiscovery({
   pause:async()=>{},readRequest:requests.getRequest,loadDetail:async()=>({state:'details',anidbId:8,title,kind:'series',page:1,total:3,restricted:false,
    airDate:'2017-04-01',endDate:completed?'2017-06-30':null,nextPage:null,complete:true,
    episodes:[1,2,3].map(number=>({id:100+number,type:'Episode',number,title:'Chapter '+number}))}),
   searchReleases:async({query})=>{
    queries.push(query);
    return {state:'candidates',items:[1,2,3].map(i=>({...row(1,i),evidence:'unverified',title:title+' S01E0'+i+' 1080p',seeders:30-i}))};
   }});
 const picker=createReleaseSelection({requests,discoverCandidates,readRecoveryHints:()=>({availableEpisodeIds:[102]}),
   readPublicCoverage:()=>assert.fail("discovery must not revalidate media")});
 const result=await picker.search(5,'',0,{...filters,packsOnly:false});
 assert.equal(result.state,'candidates',JSON.stringify(result));assert.match(queries[0],/03/);
 assert.ok(queries.includes(title));
 assert.ok(queries.length<=4);
 assert.equal(result.items[0].title,title+' S01E03 1080p');
 assert.deepEqual(result.recoveryNumbers,[3]);
});

for(const timing of ['before','during','after'])test('manual recovery rechecks claims '+timing+' search',async()=>{
 let eligible=[102],calls=0;
 const requests={getRequest:()=>({id:5,anidbId:8,kind:'series',episodeIds:[101,102],status:'held'}),
  getReleaseControl:()=>({mode:'auto',phase:'consumed',revision:1}),
  manualRecovery:()=>({exhausted:true,eligible}),
  saveReleaseControl:()=>assert.fail('stale selection saved')};
 const picker=createReleaseSelection({requests,discoverCandidates:async()=>{
   calls++;if(timing==='during')eligible=[];
   return {state:'candidates',releaseState:'completed',items:[{...row(1,1),title:title+' S01E02 1080p'}]};
  },readRecoveryHints:()=>({availableEpisodeIds:timing==='before'?[102]:[]}),
  readPublicCoverage:async()=>({availableEpisodeIds:[]}),
  previewCandidate:async()=>({state:'preflight',torrentHash:'c'.repeat(40),episodeIds:[102],files:[]})});
 const result=await picker.search(5,'',0,{...filters,packsOnly:false});
 assert.equal(calls,timing==='before'?0:1);
 if(timing!=='after'){assert.equal(result.reason,'stale_release_selection');return;}
 const selected=await picker.choose(5,result.items[0].token,1,false,async()=>{eligible=[];});
 assert.equal(selected.reason,'stale_release_selection');
});
