import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestCandidateDiscovery} from '../src/acquisition/request-candidate-discovery.mjs';
import {searchReleaseCandidates} from '../src/acquisition/prowlarr-search.mjs';

const indexerIds=Array.from({length:9},(_,i)=>i+3);
const baseUrl='http://prowlarr:9696/';
function offers(){
  return Array.from({length:202},(_,i)=>{
    const indexerId=indexerIds[i%9],guid='offer'+i;
    return {indexerId,guid,protocol:'torrent',seeders:12,size:220000000,
      title:'[Team] Example S01E0'+(i===200?3:i===201?4:2)+' WEB 1080p',
      downloadUrl:baseUrl+indexerId+'/download?apikey=synthetic&link='+guid+'&file=release'};
  });
}
const read=(input,rows)=>searchReleaseCandidates({query:'Example',limit:25,includeRemaining:true,
  watchMatch:()=>false,watchOverflow:item=>item.title.includes('E03'),...input,indexerIds,
  includeProxyUrl:true,apiKey:'synthetic',baseUrl,fetchImpl:async()=>Response.json(rows)});

for(const mode of ['normal','duplicate','mirror','changed','full','next','untrusted'])
test('series overflow keeps existing work: '+mode,async()=>{
  const rows=offers();
  rows[198].title=rows[200].title;
  if(mode==='full')for(const row of rows.slice(25,200))row.title=rows[200].title;
  if(mode==='duplicate')rows[191].guid=rows[200].guid;
  if(mode==='mirror'||mode==='changed'){
    rows[200].infoHash='b'.repeat(40);
    rows[198].infoHash='B'.repeat(40);
    if(mode==='changed')rows[200].size++;
  }
  if(mode==='untrusted')rows[200].downloadUrl='https://other.invalid/';
  const args={remainingRound:mode==='next'?1:0};
  const prior=await read({...args,watchOverflow:undefined},rows);
  const result=await read(args,rows);
  assert.deepEqual(result.items,prior.items);
  assert.equal(result.items.length+result.remainingItems.length,mode==='next'?27:200);
  if(mode==='normal'){
    assert.equal(result.remainingItems.at(-1).guid,'offer200');
    assert.deepEqual(result.remainingItems.slice(0,-1),prior.remainingItems.slice(0,-1));
    assert.ok(!JSON.stringify(result.omitted).includes('download'));
  }else if(mode==='full')assert.deepEqual(result,{...prior,pendingWatchTail:true});
  else assert.deepEqual(result,prior);
});

test('shared queries isolate changed missing coordinates, subscriptions and negative supply',async()=>{
  const episodes=[1,2,3,4].map(number=>({id:1000+number,number,type:'Episode',title:'Story '+number,airDate:'2026-01-01'}));
  let preference=null,seriesReads=0,now=Date.UTC(2026,10,23),overlap=false;
  const discover=createRequestCandidateDiscovery({
    pause:async()=>{},now:()=>now,readSubscription:()=>preference,
    readRequest:id=>({id,requesterId:1,anidbId:42,kind:'series',episodeIds:episodes.map(e=>e.id),monitorFuture:true,title:'Example',status:'held'}),
    loadDetail:async()=>({state:'details',anidbId:42,kind:'series',restricted:false,title:'Example',format:'TV Series',
      page:1,total:4,complete:true,nextPage:null,episodes,airDate:'2026-01-01',endDate:null,episodeCount:12}),
    searchReleases:input=>{
      const rows=offers();
      if(input.query==='Example'){
        seriesReads++;
        if(overlap)rows[199].seeders=0;
        return read(input,rows);
      }
      return read(input,overlap&&input.query==='Example 03'?[{...rows[199],title:rows[200].title}]:[]);
    }
  });
  const lookup=(id,target,candidateWindow)=>discover({requestId:id,searchTargetEpisodeId:target,
    coveredEpisodeIds:episodes.map(e=>e.id).filter(x=>x!==target),candidateWindow});
  const [a,b,c]=await Promise.all([lookup(1,1003),lookup(2,1004),lookup(3,1003)]);
  assert.equal(seriesReads,2);
  for(const [id,target,first,guid] of [[1,1003,a,'offer200'],[2,1004,b,'offer201'],[3,1003,c,'offer200']]){
    assert.equal(first.remainingWindow.length,2);
    const again=await lookup(id,target,first.remainingWindow);
    assert.deepEqual(again.items.map(x=>x.guid),[guid]);
  }
  preference={group:'Other',strict:true,resolution:1080,audio:'japanese',createdMs:now,knownEpisodeIds:[]};
  assert.equal((await lookup(1,1003,a.remainingWindow)).remainingWindow,undefined);
  preference=null;
  now+=300001;
  overlap=true;
  const result=await lookup(1,1003);
  assert.equal(result.items.find(x=>x.guid==='offer199')?.seeders,0);
});

test('a later rotation can use the unvisited segment without replaying the previous one',async()=>{
  const ids=Array.from({length:20},(_,i)=>3+i);
  const rows=Array.from({length:500},(_,i)=>{
    const indexerId=ids[i%20],guid='item'+i;
    return {indexerId,guid,protocol:'torrent',seeders:12,size:220000000,
      title:'[Team] Example S01E0'+([199,374,499].includes(i)?3:2)+' WEB 1080p',
      downloadUrl:baseUrl+indexerId+'/download?apikey=synthetic&link='+guid+'&file=release'};
  });
  const result=await searchReleaseCandidates({query:'Example',limit:25,includeRemaining:true,
    remainingRound:1,watchMatch:()=>false,watchOverflow:item=>item.title.includes('E03'),indexerIds:ids,
    includeProxyUrl:true,apiKey:'synthetic',baseUrl,fetchImpl:async()=>Response.json(rows)});
  assert.equal(result.items.length+result.remainingItems.length,200);
  assert.deepEqual(result.remainingItems.filter(x=>x.title.includes('E03')).map(x=>x.guid),['item374','item499']);
});

for(const sources of [1,3])for(const n of [200,201,376,500,501])
test('bounded over-return from '+sources+' sources, '+n+' rows',async()=>{
  const ids=indexerIds.slice(0,sources);
  const rows=Array.from({length:n},(_,i)=>{
    const indexerId=ids[i%sources],guid='x'+i;
    return {indexerId,guid,protocol:'torrent',seeders:10,size:210000000,
      title:'[Team] Example S01E0'+(i===n-1?3:2)+' WEB 1080p',
      downloadUrl:baseUrl+indexerId+'/download?apikey=synthetic&link='+guid+'&file=release'};
  });
  let calls=0;
  const result=await searchReleaseCandidates({query:'Example',limit:25,includeRemaining:true,
    watchMatch:()=>false,watchOverflow:item=>item.title.includes('E03'),indexerIds:ids,includeProxyUrl:true,
    apiKey:'synthetic',baseUrl,fetchImpl:async url=>{
      calls++;
      assert.equal(new URL(url).searchParams.get('limit'),'25');
      return Response.json(rows);
    }});
  assert.equal(calls,1);
  assert.deepEqual(result.items.map(x=>x.guid),rows.slice(0,25).map(x=>x.guid));
  assert.equal(result.remainingItems.length,175);
  assert.equal(result.remainingItems.some(x=>x.guid==='x'+(n-1)),n<=500);
});

for(const count of [24,25,26,50,76,175,176])
test('series tail uses only ineligible vacancies for '+count+' plausible late rows',async()=>{
  const rows=Array.from({length:500},(_,i)=>{
    const indexerId=indexerIds[i%9],guid='tail'+i;
    return {indexerId,guid,protocol:'torrent',seeders:12,size:220000000,
      title:'[Team] Example S01E0'+(i===25 || i>=500-count?3:2)+' WEB 1080p',
      downloadUrl:baseUrl+indexerId+'/download?apikey=synthetic&link='+guid+'&file=release'};
  });
  const prior=await read({watchOverflow:undefined},rows);
  const result=await read({},rows);
  assert.deepEqual(result.items,prior.items);
  assert.equal(result.remainingItems.length,175);
  if(count>25){
    assert.deepEqual(result,{...prior,pendingWatchTail:true});
    return;
  }
  const kept=rows.slice(500-count);
  assert.deepEqual(result.remainingItems.filter(x=>x.title.includes('E03')).map(x=>x.guid),
    ['tail25',...kept.map(x=>x.guid)]);
  assert.equal(result.omitted.length,kept.length);
  assert.ok(result.omitted.every(x=>!x.proxyUrl && !x.title));
});

test('a matching pair uses spare space together or keeps the complete segment pending',async()=>{
  for(const n of [0,23,24,25]){
    const rows=offers();
    const lead=rows[200];
    lead.infoHash='a'.repeat(40);
    Object.assign(rows[201],{title:lead.title,infoHash:lead.infoHash,seeders:10});
    for(let i=0;i<n;i++){
      const indexerId=indexerIds[rows.length%9],guid='peer'+i;
      rows.push({...lead,indexerId,guid,infoHash:undefined,
        downloadUrl:baseUrl+indexerId+'/download?apikey=synthetic&link='+guid+'&file=release'});
    }
    const match=item=>item.title.includes('E03');
    const result=await read({watchMatch:match},rows);
    assert.equal(result.items.length,25);
    assert.equal(result.remainingItems.length,175);
    if(n<=23){
      assert.deepEqual(result.remainingItems.slice(-2).map(item=>item.guid),['offer200','offer201']);
      assert.equal(result.omitted.length,n+2);
    }else{
      const prior=await read({watchOverflow:undefined},rows);
      assert.deepEqual(result,{...prior,pendingWatchTail:true});
    }
  }
});

test('an ambiguous or stronger later mirror cannot replace a current result',async()=>{
  for(const change of [{seeders:30},{size:1},{guid:'offer198'},{title:'Example S02E03 WEB 1080p'}]){
    const rows=offers();
    rows[198].title=rows[200].title;
    rows[198].infoHash=rows[200].infoHash='b'.repeat(40);
    Object.assign(rows[200],change);
    const watchMatch=item=>item.title.includes('E03');
    const prior=await read({watchMatch,watchOverflow:undefined},rows);
    assert.deepEqual(await read({watchMatch},rows),change.seeders?{...prior,pendingWatchTail:true}:prior);
  }
});
