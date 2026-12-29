import test from 'node:test';import assert from 'node:assert/strict';
import {seriesFixture,details,settle} from './helpers/series-controller-fixture.mjs';

test('a saved season arriving during review keeps an independently selected extra',async()=>{
  const extra={kind:'special',anidbId:42,episodeId:777,title:'Special',availability:'unconfirmed',restricted:false};
  const read=async()=>({state:'extras',options:[extra]});
  const x=seriesFixture({data:savedSeason(42,[null]),api:read,releaseSearch:true});
  await x.find('.season-request-trigger').click();
  await x.button('Select all shown').click();
  const panel=x.all().find(n=>n.tag==='details' && n!==x.find('.season-request-chooser'));
  panel.open=true;await panel.emit('toggle');await settle();
  const choice=()=>x.all().find(n=>n.tag==='input'&&n.parentNode?.classList.contains('season-extra-option'));
  choice().checked=true;await choice().emit('change');
  await x.controller.reconcileOpen(savedSeason(42,[8203]),read,()=>true);
  assert.equal(choice()?.checked,true);
  assert.equal(x.find('.season-request-row').querySelector('input').disabled,true);
  assert.equal(x.find('.roster-change').hidden,false);
});

test('an inconsistent gap roster cannot suppress a new request',()=>{
  const data=savedSeason(42,['playable',8203],{regularEpisodeGaps:{all:[1]}});
  const x=seriesFixture({data,releaseSearch:true});
  assert.equal(x.find('.season-request-trigger').hidden,false);
  assert.equal(x.find('.season-request-trigger').disabled,false);
});

test('a first page or duplicate episode cannot stand for every saved episode',()=>{
  const data=savedSeason(42,[8203,8203]);
  for (const change of [{episodeCount:3},{monitorFuture:null},{regularSeason:{total:3,verified:0}},
     {episodes:[data.episodes[0],data.episodes[0]]},{episodes:[data.episodes[0],{...data.episodes[1],number:1}]}]) {
    const x=seriesFixture({data:{...data,...change},releaseSearch:true});
    assert.equal(x.find('.season-request-trigger').hidden,false,JSON.stringify(change));
  }
  const paged=seriesFixture({data,releaseSearch:true});
  paged.view.pager.nextPage=2;paged.view.refreshRequestAction();
  assert.equal(paged.find('.season-request-trigger').disabled,false);
});


function savedSeason(id, requests, extra={}) {
  const episodes=requests.map((value,i)=>({
    id:id*100+i+1, number:i+1, type:'Episode',
    availability:value==='playable'?'available':'unknown',
    ...(typeof value==='number'?{existingRequest:{requestId:value,state:'searching'}}:{})
  }));
  return details(id,{episodeCount:episodes.length,episodes,releaseState:'completed',monitorFuture:false,
    regularSeason:{total:episodes.length,verified:requests.filter(n=>n==='playable').length},...extra});
}

for (const saved of [[8201,8201],['playable',8201]]) {
  test('a reopened season with every gap saved leads directly to its request '+saved,async()=>{
    const x=seriesFixture({data:savedSeason(42,saved),releaseSearch:true});
    const link=x.find('.request-receipt-link');
    assert.equal(link.hidden,false);
    assert.equal(link.href,'#/requests?requestId=8201');
    assert.equal(x.find('.season-request-trigger').hidden,true);
    assert.equal(x.find('.season-extras-trigger').disabled,false);
    assert.equal(x.find('.missing-review').hidden,false);
    assert.equal(x.button('Auto-Pick').disabled,true);
    await x.find('.missing-review').click();
    assert.ok(x.find('.missing-review-list').querySelector('a'));
  });
}

test('a saved main season leaves only its unsaved sequel in the next Auto batch',async()=>{
  let sent;
  const x=seriesFixture({entries:[42,43],data:savedSeason(42,[8204,8204]),releaseSearch:true,
    cache:new Map([[43,savedSeason(43,[null,null])]]),
    api:async(url,init)=>{if(init?.method==='POST')sent=JSON.parse(init.body);return {items:[]};}});
  const trigger=x.find('.season-request-trigger');
  assert.equal(trigger.hidden,false);
  await trigger.click();
  await x.button('Select all shown').click();
  await x.button('Auto-Pick').click();await settle();
  assert.deepEqual(sent.seasons.map(r=>r.anidbId),[43]);
});

test('a saved related season has its own receipt and does not enter a manual preview',async()=>{
  const x=seriesFixture({entries:[42,43],data:savedSeason(42,[null,null]),releaseSearch:true,
    cache:new Map([[43,savedSeason(43,['playable',8203])]])});
  await x.find('.season-request-trigger').click();
  const row=x.find('.season-request-row[data-anidb-id="43"]');
  assert.equal(row.querySelector('input').disabled,true);
  assert.equal(row.querySelector('a')?.href,'#/requests?requestId=8203');
  await x.button('Select all shown').click();
  await x.button('Manual Pick').click();await settle();
  assert.deepEqual(x.opened[0].jobs.map(j=>j.body.anidbId),[42]);
});

test('an existing episode receipt leaves a real gap and a future watch selectable',async()=>{
  for(const data of [savedSeason(42,[8203,null]),savedSeason(42,[8203,8203],{monitorFuture:true,releaseState:'airing'})]){
    const x=seriesFixture({data,releaseSearch:true});
    assert.equal(x.find('.request-receipt-link').href,'#/requests?requestId=8203');
    assert.equal(x.find('.season-request-trigger').hidden,false);
    assert.equal(x.find('.season-request-trigger').disabled,false);
    await x.find('.season-request-trigger').click();
    await x.button('Select all shown').click();
    assert.equal(x.button('Auto-Pick').disabled,false);
  }
});

test('saved gaps are re-evaluated as a second request appears or is cancelled',async()=>{
  const x=seriesFixture({data:savedSeason(42,[8202,null]),releaseSearch:true});
  const link=x.find('.request-receipt-link');
  const trigger=x.find('.season-request-trigger');
  x.view.pager.episodes=savedSeason(42,[8202,8203]).episodes;
  x.view.refreshRequestAction();
  assert.equal(trigger.hidden,true);
  assert.equal(link.href,'#/requests');
  await x.find('.missing-review').click();
  assert.deepEqual(x.find('.missing-review-list').querySelectorAll('a').map(a=>a.href),
    ['#/requests?requestId=8202','#/requests?requestId=8203']);
  x.view.pager.episodes=savedSeason(42,[null,null]).episodes;
  x.view.refreshRequestAction();
  assert.equal(trigger.hidden,false);
  assert.equal(trigger.disabled,false);
  assert.equal(link.hidden,true);
  assert.equal(x.find('.missing-review-list').hidden,true);
});


test('watched root keeps a retry reachable after a sibling detail failure',async()=>{
 const x=seriesFixture({entries:[42,43],data:details(42,{futureEpisodesMonitored:true}),get:async()=>({state:'detail_unavailable'})});await settle();
 assert.equal(x.find('.season-request-trigger').hidden,false);assert.equal(x.find('.season-request-trigger').disabled,false);
 await x.find('.season-request-trigger').click();await settle();assert.ok(x.reads.length>=2);
});
test('watched root can reach a ninth installment beyond the initial inspection budget',async()=>{
 const cache=new Map(Array.from({length:7},(_,i)=>[43+i,details(43+i,{regularSeason:{total:1,verified:1}})]));
 const x=seriesFixture({entries:Array.from({length:9},(_,i)=>42+i),cache,data:details(42,{futureEpisodesMonitored:true})});await settle();
 assert.equal(x.find('.season-request-trigger').hidden,false);assert.equal(x.find('.season-request-trigger').disabled,false);
 await x.find('.season-request-trigger').click();await settle();assert.ok(x.reads.includes(50));
});
test('a newly populated sibling detail cache updates existing chooser rows',async()=>{
 const x=seriesFixture({entries:[42,43],data:details(42,{futureEpisodesMonitored:true}),get:async()=>({state:'detail_unavailable'})});await settle();
 x.cache.set(43,details(43));x.view.syncSeasonRows();
 const row=x.all().find(n=>n.dataset.anidbId==='43');assert.equal(row.querySelector('input').disabled,false);
});
test('mixed Auto review retains earlier successful requests across a retry exactly once',async()=>{
 let turn=0;const x=seriesFixture({entries:[42,43],releaseSearch:true,api:async()=>({items:++turn===1?[{anidbId:42,status:202,result:{state:'held',requestId:1,targetIds:[1],created:true}},{anidbId:43,status:503,result:{reason:'detail_unavailable'}}]:[{anidbId:43,status:202,result:{state:'held',requestId:2,targetIds:[2],created:true}}]})});
 await settle();await x.selectAll();await x.button('Auto-Pick').click();await settle();assert.equal(x.opened.length,0);
 await x.button('Auto-Pick').click();await settle();assert.deepEqual(x.opened[0]?.jobs.map(j=>j.requestId),[1,2]);
});
test('a stale Manual click explains lost capability without closing the chooser',async()=>{
 const x=seriesFixture({releaseSearch:true});await x.selectAll();assert.equal(x.find('dialog').open,true);
 x.view.state.releaseSearch=false;await x.button('Manual Pick').click();await settle();
 assert.equal(x.find('dialog').open,true);assert.match(x.panel.textContent,/release search.*unavailable/i);assert.equal(x.opened.length,0);
});
test('an open chooser gains and loses current release actions',async()=>{
 const x=seriesFixture();await x.selectAll();x.view.state.releaseSearch=true;x.controller.refreshCapabilities();
 assert.equal(x.button('Manual Pick').hidden,false);assert.equal(x.button('Manual Pick').disabled,false);
 x.view.state.releaseSearch=false;x.controller.refreshCapabilities();assert.equal(x.button('Manual Pick').hidden,true);
});

test('explicit automatic confirmation recovers from a previous Manual choice after capability loss',async()=>{
 let calls=0;const x=seriesFixture({releaseSearch:true,api:async()=>{calls++;return{items:[{anidbId:42,status:202,result:{state:'held',requestId:1,created:true,targetIds:[1]}}]}}});
 await x.selectAll();await x.button('Manual Pick').click();await settle();
 x.view.state.releaseSearch=false;x.controller.refreshCapabilities();await x.find('.season-request-trigger').click();
 const submit=x.button('Request season');await submit.click();await submit.click();await settle();assert.equal(calls,1);
});
for(const requestedReview of [false,true])test('review intent follows the submitted action across a capability flip (review='+requestedReview+')',async()=>{
 const gate=Promise.withResolvers();let sent;
 const x=seriesFixture({releaseSearch:requestedReview,api:async(url,options)=>{sent=JSON.parse(options.body);return gate.promise}});await x.selectAll();
 if(requestedReview)await x.button('Auto-Pick').click();else{const submit=x.button('Request season');await submit.click();void submit.click();}
 await settle();x.view.state.releaseSearch=!requestedReview;x.controller.refreshCapabilities();gate.resolve({items:[{anidbId:42,status:202,result:{state:'held',requestId:1,targetIds:[1],created:true}}]});await settle();
 assert.equal(sent.seasons[0].releaseMode,requestedReview?'auto_review':undefined);assert.equal(x.opened.length,0);
 if(requestedReview){x.view.state.releaseSearch=true;x.controller.refreshCapabilities();const review=x.button('Review saved requests');assert.ok(review&&!review.hidden&&!review.disabled);await review.click();assert.deepEqual(x.opened[0].jobs.map(j=>j.requestId),[1]);await x.controller.refreshCapabilities();assert.equal(x.opened.length,1);}
});

for(const mode of ['Manual Pick','Auto-Pick'])test(mode+' only submits the main continuity',async()=>{
 let submitted;
 const x=seriesFixture({entries:[42,43,44,45],relations:{
  43:{relatedFrom:42,relation:'SideStory'},44:{relatedFrom:43,relation:'Sequel'},45:{relatedFrom:42,relation:'Prequel'}},
  releaseSearch:true,api:async(url,init)=>{if(init?.method==='POST')submitted=JSON.parse(init.body).seasons;return {items:[]}}});
 await x.find('.season-request-trigger').click();await settle();
 await x.button('Select main seasons').click();await x.button(mode).click();await settle();
 const jobs=mode==='Manual Pick'?x.opened[0]?.jobs.map(job=>job.body):submitted;
 assert.deepEqual(jobs?.map(job=>job.anidbId),[42,45]);
});

test('multiple saved seasons have individual receipt links and a shared Requests destination',async()=>{
 const x=seriesFixture({entries:[42,43],releaseSearch:true,api:async()=>({items:[42,43].map(id=>({
  anidbId:id,status:202,result:{state:'held',requestId:id+100,targetIds:[id],created:true,autoReviewPending:false}
 }))})});
 await settle();await x.selectAll();await x.button('Auto-Pick').click();await settle();
 assert.equal(x.find('.request-receipt-link').href,'#/requests');
 assert.deepEqual(x.all().filter(el=>el.tag==='a'&&el.href?.startsWith('#/requests?requestId=')).map(el=>el.href),
   ['#/requests?requestId=142','#/requests?requestId=143']);
});

for(const partial of [false,true])test('saved links remain on the title when Auto review closes the chooser '+partial,async()=>{
 let first=true;
 const x=seriesFixture({entries:[42,43],releaseSearch:true,api:async()=>{
  const fail=partial&&first;first=false;
  return {items:[{anidbId:42,status:200,result:{state:'held',requestId:142,targetIds:[42],created:false}},
   fail?{anidbId:43,status:503,result:{reason:'detail_unavailable'}}:
    {anidbId:43,status:202,result:{state:'held',requestId:143,targetIds:[43],created:true,autoReviewPending:true}}]};
 }});
 await settle();await x.selectAll();await x.button('Auto-Pick').click();await settle();
 if(partial){assert.equal(x.opened.length,0);await x.button('Auto-Pick').click();await settle();}
 assert.equal(x.find('dialog').open,false);
 assert.deepEqual(x.opened[0].jobs.map(j=>j.requestId),[143]);
 const list=x.find('.saved-season-links');
 assert.equal(list?.parentNode,x.panel);
 assert.equal(list.hidden,false);
 assert.deepEqual(list.querySelectorAll('a').map(el=>el.href),['#/requests?requestId=142','#/requests?requestId=143']);
});
