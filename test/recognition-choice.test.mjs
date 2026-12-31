import assert from 'node:assert/strict';
import test from 'node:test';
import {chooseReleaseProposal} from '../src/acquisition/release-selection.mjs';
import {createAcquisitionRequestProcessor} from '../src/acquisition/acquisition-request-processor.mjs';

const option=(n,{res=1080,peers=8,state='unknown',exact=false,tags='',size=1000000}={},pack=true)=>{
  const episodeIds=pack?[101,102]:[101];
  const files=episodeIds.map((id,i)=>({name:'S01E0'+(i+1)+'.mkv',size,episodeIds:[id]}));
  return {candidate:{guid:'item-'+n,indexerId:2,seeders:peers,evidence:'unverified',size:size*files.length,
    title:'[Team] Example '+(pack?'[Batch]':'S01E01')+' ['+res+'p] '+tags},
    preview:{state:'preflight',requestId:5,anidbId:51,episodeIds,identityTitle:'Example',completeSeason:pack,
      files,torrentHash:String(n).repeat(40),shokoPreview:exact?'exact':'uncertain',
      correspondence:{files:files.map((f,i)=>({...f,state,anidbFileId:801+i}))}}};
};
async function run(options,pack,preview=x=>x.preview){
  let page=0;
  const episodeIds=options[0].preview.episodeIds;
  let picked;
  const worker=createAcquisitionRequestProcessor({
    readRequest:()=>({id:5,anidbId:51,kind:'series',status:'held',episodeIds}),
    requireReleasePolicy:true,preferRegisteredCorrespondence:true,preferShokoPreview:true,
    discoverCandidates:async()=>({state:'candidates',requestId:5,anidbId:51,items:options.map(x=>x.candidate),
      releaseState:pack?'completed':'airing'}),
    previewCandidate:async({candidate:c})=>preview(options.find(o=>o.candidate.guid===c.guid),page),
    loadDetail:async()=>({state:'details',title:'Example',anidbId:51,kind:'series',restricted:false,
      total:episodeIds.length,complete:true,episodes:episodeIds.map((id,i)=>({id,number:i+1,type:'Episode'}))}),
    submitCandidate:async({candidate})=>{picked=candidate.guid;return {state:'stopped_observed',attemptId:10};}});
  let turn={requestId:5};
  for(let i=0;i<5&&!picked;i++){
    page++;
    const next=await worker(turn);
    if(!next.nextCandidateFingerprint)break;
    turn={requestId:5,candidateOffset:next.nextCandidateOffset,candidateFingerprint:next.nextCandidateFingerprint};
  }
  return picked;
}
for(const pack of [false,true])for(const [reason,a,b,expected] of [
  ['verified HD',{res:1440,peers:9},{state:'previously_verified'},2],
  ['full HD correspondence',{res:1440,peers:9},{state:'likely'},2],
  ['protect viability',{res:1440,peers:12},{state:'likely'},1],
  ['protect source',{res:1440,tags:'BD'},{state:'likely'},1],
  ['protect subtitles',{res:1440,tags:'[ENG Subs]'},{state:'likely'},1],
  ['no lower floor',{peers:9},{state:'previously_verified',res:720},1],
  ['prediction only',{res:1440,peers:9},{exact:true},1],
  ['unknown exact',{peers:9},{exact:true,size:1000001},2],
  ['unknown weaker tier',{peers:10},{exact:true},1],
  ['unknown same peers',{peers:8},{exact:true,size:1000001},2],
  ['preserve registration',{peers:8,state:'likely'},{exact:true,peers:9},1],
  ['no supply',{peers:9},{state:'likely',peers:2},1],
]){
  test('recognition comparison '+reason+', pack='+pack,async()=>{
    const choices=[option(1,a,pack),option(2,b,pack)];
    for(const options of [choices,[...choices].reverse()]){
      const interactive=chooseReleaseProposal(options).selection?.candidate.guid;
      const automatic=await run(options,pack);
      assert.deepEqual([interactive,automatic],Array(2).fill('item-'+expected));
    }
  });
}
for(const evidence of ['registered','predicted'])for(const size of [4,8])
for(const changed of [true,false])test('bounded recheck of '+evidence+' pack '+size+', changed='+changed,async()=>{
  const group=Array.from({length:size},(_,i)=>option(i+1,
    i===size-1?(evidence==='registered'?{state:'likely'}:{exact:true}):
      {res:evidence==='registered'?1440:1080,peers:9}));
  const reads=[];
  const picked=await run(group,true,(item,turn)=>{
    reads.push([item.candidate.guid,turn]);
    if(item===group.at(-1)&&changed&&reads.filter(([id])=>id===item.candidate.guid).length>1)
      return option(size,{res:1080},true).preview;
    return item.preview;
  });
  assert.equal(picked,changed?'item-1':'item-'+size);
  assert.equal(reads.filter(([id])=>id==='item-'+size).length,2);
  assert.ok(reads.every(([,turn])=>reads.filter(r=>r[1]===turn).length<=3));
});

test('fixed reference prevents chained size promotions and keeps exact coverage',()=>{
  const sequence=[option(1,{peers:9}),option(2,{peers:8,size:1007500,exact:true}),
    option(3,{peers:8,size:1015000,exact:true})];
  for(const order of [[0,1,2],[2,1,0],[1,0,2],[2,0,1],[1,2,0],[0,2,1]]){
    const options=order.map(i=>sequence[i]);
    assert.equal(chooseReleaseProposal(options).selection,sequence[1]);
  }
  assert.equal(chooseReleaseProposal(sequence,{allowPreference:false}).selection,sequence[0]);
  for(const change of [
    o=>o.missed=true,
    o=>o.preview.shokoPreviewConflict='absolute_number_offset',
    o=>o.preview.episodeIds=[101,103],
    o=>o.preview.torrentHash=sequence[0].preview.torrentHash,
    o=>o.candidate.seeders=5,
    o=>o.candidate.size=2020001,
  ]){
    const rival=structuredClone(sequence[1]);
    change(rival);
    assert.equal(chooseReleaseProposal([sequence[0],rival]).selection,sequence[0]);
  }
});

for(const tags of ['WEB JPN Audio Eng Subs','WEB Japanese Audio Eng Subs']){
 for(const state of ['unknown','likely','previously_verified']){
  test('equivalent inspected packs keep listing audio order for '+tags+' '+state,async()=>{
   const preferred=option(1,{tags,state,peers:12});
   const dual=option(2,{tags:'WEB Dual Audio Eng Subs',state,peers:30});
   for(const options of [[preferred,dual],[dual,preferred]]){
    const interactive=chooseReleaseProposal(options).selection;
    const automatic=await run(options,true);
    assert.deepEqual([interactive.candidate.guid,automatic],['item-1','item-1']);
   }
  });
 }
}

for(const [base,rival] of [['unknown','likely'],['unknown','previously_verified'],['likely','previously_verified']])
test('stronger supporting evidence stays ahead of an audio tie '+base+' / '+rival,async()=>{
 const options=[option(1,{tags:'WEB Japanese Audio Eng Subs',state:base}),
   option(2,{tags:'WEB Dual Audio Eng Subs',state:rival})];
 const interactive=chooseReleaseProposal(options).selection;
 assert.equal(interactive.candidate.guid,'item-2');
});

for(const [audio,winner] of [['Japanese Audio',1],['[Audio Japanese]',1],['Japanese',2],['',2]]){
 test('same viable tier with 10 versus 80 peers requires explicit audio: '+audio,async()=>{
  const first=option(1,{tags:'WEB '+audio+' Eng Subs',peers:10});
  const dual=option(2,{tags:'WEB Dual Audio Eng Subs',peers:80});
  for(const pair of [[first,dual],[dual,first]]){
   assert.equal(chooseReleaseProposal(pair).selection.candidate.guid,'item-'+winner);
   assert.equal(await run(pair,true),'item-'+winner);
  }
 });
}
