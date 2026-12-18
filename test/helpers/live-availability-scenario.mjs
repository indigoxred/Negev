export async function liveScenario(scenario) {
  const el = s => document.querySelector(s);
  const wait = async (label,f) => {
    for(let i=0;i<450;i++){
      if(f())return;
      await new Promise(r=>setTimeout(r,25));
    }
    throw Error(label);
  };
  const assert = (x,m) => { if (!x) throw Error(m); };
  const out = document.createElement('pre');
  out.id='availability-test';
  const report = {};
  try {
    const fetchReal = window.fetch.bind(window);
    const clock=Date.now;
    let elapsed=0;
    Date.now=()=>clock()+elapsed;
    let bonus, detailResponse, postCount=0;
    let roster=12, only, titleReads=0, rows=[], calls=0, failed=false, delay, hidden=false;
    const row = (id,count) => ({anidbId:id,title:'Fixture '+id,adult:false,
      verifiedEpisodeCount:count,lastVerifiedMs:1,regularCoverage:{
        kind:'series',total:12,verified:count,aired:12,verifiedAired:count,upcoming:0,undated:0}});
    const presence = item => ({state:'in_library',verifiedEpisodeCount:item.verifiedEpisodeCount,
      regularCoverage:item.regularCoverage});
    const send = (x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}});
    Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
    const visibility = value => {hidden=value;document.dispatchEvent(new Event('visibilitychange'));};
    const refresh = () => {elapsed+=61000;visibility(true);visibility(false);};
    let lastQuery, delivered, holdDiscover, releaseDiscover;
    const drawTimes=[];
    const observer=new MutationObserver(()=>{
      if(delivered!==undefined){
        el('#library-list').getBoundingClientRect();
        drawTimes.push(performance.now()-delivered);
        delivered=undefined;
      }
    });
    window.fetch = async (url,...args)=>{
      const u=new URL(url,location.href), params=u.searchParams;
      if(args[0]?.method==='POST')postCount++;
      if(detailResponse&&u.pathname==='/api/catalogue/42')return send(detailResponse());
      if(u.pathname==='/api/seasons' && holdDiscover)
        await new Promise(resolve=>{releaseDiscover=resolve;});
      if(bonus&&u.pathname==='/api/catalogue/42/extras')return send({state:'extras',
        options:[{anidbId:42,episodeId:bonus,kind:'special',title:'Bonus',label:'Bonus',
          restricted:false,availability:'unconfirmed',relation:'same_title'}]});
      if(u.pathname==='/api/catalogue/42'){
        titleReads++;
        const n=rows[0].verifiedEpisodeCount;
        return send({anidbId:42,title:'Navigation fixture',restricted:false,state:'details',kind:'series',
          episodeCount:scenario?2:12,page:1,nextPage:null,total:roster,releaseState:scenario?'airing':'finished',libraryPresence:presence(rows[0]),
          regularSeason:scenario?{...rows[0].regularCoverage,total:2,aired:roster}:rows[0].regularCoverage,episodes:Array.from({length:roster},(_,i)=>({
            number:i+1,id:100+i,type:'Episode',title:'Episode '+(i+1),airDate:'2020-01-01',
            availability:(only?100+i===only:i<n)?'available':'unknown',directLink:false}))});
      }
      if(u.pathname==='/api/library'){
        const after=Number(params.get('afterAnidbId')||0);
        lastQuery=params;
        const filtered=rows.filter(x=>x.anidbId>after &&
          (params.get('filter')!=='complete'||x.verifiedEpisodeCount===12));
        const items=filtered.slice(0,20);
        const payload={state:'current_proofs',items,nextAfterAnidbId:filtered.length>20?items.at(-1).anidbId:null};
        calls++;
        if(delay)await delay;
        if(params.has('live')&&!failed)delivered=performance.now();
        return failed?send({},503):send(payload);
      }
      if(u.pathname==='/api/catalogue/search'&&params.has('library')){
        calls++;
        const page=Number(params.get('page')||1);
        if(params.has('live') && delay)await delay;
        return send({state:'results',items:rows.slice((page-1)*20,page*20).map(x=>({...x,verifiedLibraryPresence:presence(x)})),total:rows.length,page});
      }
      if(u.pathname==='/api/catalogue/visible') {
        calls++;
        return send({items:rows.map(x=>({anidbId:x.anidbId,presence:{...presence(x),revision:JSON.stringify([roster,only,x.verifiedEpisodeCount])}}))});
      }
      return fetchReal(url,...args);
    };
    await wait('startup',()=>el('#season-list .poster-card'));
    if(scenario){
      out.textContent=JSON.stringify(await scenario({el,row,refresh,wait,advance:()=>{elapsed+=61000;},
        detail:f=>{detailResponse=f;},posts:()=>postCount,
        hold:p=>{delay=p;},extra:id=>{bonus=id;},stats:()=>calls,set:(items,count=12,selected)=>{rows=items;roster=count;only=selected;}}));
      document.body.append(out);
      return;
    }
    const list='#library-list ', card=id=>el(list+'[data-anidb-id="'+id+'"]');
    const count=(id,n)=>card(id)?.textContent.includes(n+'/12');
    rows=[row(42,10)];
    location.hash='#/library';
    await wait('initial',()=>count(42,10));
    observer.observe(el('#library-list'),{subtree:true,childList:true,characterData:true});
    const original=card(42), img=original.querySelector('img'), link=original.querySelector('a');
    link.focus();
    const change=async (n,label)=>{
      rows=[row(42,n)];
      refresh();
      await wait(label,()=>count(42,n));
      assert(card(42)===original&&card(42).querySelector('img')===img&&document.activeElement===link,label+' identity');
    };
    await change(12,'complete');
    await change(11,'withdraw');
    await change(12,'restore');
    rows.unshift(row(21,5));refresh();await wait('entry',()=>count(21,5));
    rows.shift();refresh();await wait('leave',()=>!card(21));
    report.badgesAndMembership=true;
    const before=calls;
    visibility(true);visibility(true);
    assert(calls===before,'hidden calls');
    rows=[row(42,8)];elapsed+=61000;visibility(false);await wait('visible',()=>count(42,8));
    failed=true;
    rows=[row(42,7)];
    const prior=calls;
    refresh();
    await wait('failure',()=>calls>prior);
    await new Promise(r=>setTimeout(r,50));
    assert(count(42,8),'preserve on failure');
    failed=false;await change(7,'service recovery');
    report.failureRecovery=true;
    elapsed+=61000;
    const filter=el('#library-filter');
    filter.value='complete';filter.dispatchEvent(new Event('change'));
    await wait('filter out',()=>!card(42)&&el(list+'.empty-state'));
    rows=[row(42,12)];refresh();await wait('filter in',()=>count(42,12));
    assert(filter.value==='complete'&&lastQuery.get('filter')==='complete','filter retained');
    rows=[row(42,11)];refresh();await wait('last leaves',()=>!card(42));
    location.hash='#/library?q=fixture';
    await wait('query',()=>el('#library-search-results').textContent.includes('11/12'));
    rows=[row(42,12)];refresh();
    await wait('query refresh',()=>el('#library-search-results').textContent.includes('12/12'));
    assert(el('#library-query').value==='fixture','search retained');
    const search=el('#library-search-results');
    rows=Array.from({length:40},(_,i)=>row(i+1,11));
    refresh();
    await wait('search continuation',()=>search.querySelector(':scope > button'));
    search.querySelector(':scope > button').click();
    const tail=()=>search.querySelector('[data-anidb-id="40"]');
    await wait('search end',tail);
    tail().scrollIntoView({block:'end'});
    rows[39]=row(40,12);
    refresh();
    await wait('last search page refresh',()=>tail()?.textContent.includes('12/12'));
    assert(search.querySelectorAll('.tracked-title').length===40,'retained search pages');
    report.visibilityFilterSearch=true;
    rows=[row(42,12)];
    const previousCard=el('#season-list .poster-card');
    holdDiscover=true;
    location.hash='#/discover';
    await wait('Discover pending',()=>releaseDiscover);
    previousCard.scrollIntoView({block:'center'});
    const pendingReads=calls;
    refresh();
    await new Promise(resolve=>setTimeout(resolve,60));
    assert(calls===pendingReads,'outgoing Discover card refreshed');
    holdDiscover=false;
    releaseDiscover();
    await wait('Discover',()=>!el('#view-discover').hidden&&!previousCard.isConnected&&el('#season-list .poster-card'));
    el('#season-list .poster-card').scrollIntoView({block:'center'});
    const reads=calls;
    refresh();await wait('Discover request',()=>calls>reads);
    await wait('Discover refreshed',()=>el('#season-list').textContent.includes('12/12'));
    elapsed+=61000;
    rows=Array.from({length:400},(_,i)=>row(i+1,10));
    filter.value='all';
    location.hash='#/library';
    await wait('return',()=>card(1));
    const listNode=el('#library-list');
    for(let page=2;page<=20;page++){
      elapsed+=61000;
      if(!card(page*20)) listNode.querySelector('.library-page-marker button')?.click();
      await wait('library page '+page,()=>card(page*20));
    }
    // Measure only the change caused by refresh. Let pending font and
    // navigation layout work finish before taking the baseline.
    listNode.getBoundingClientRect();
    await document.fonts.ready;
    await new Promise(r=>setTimeout(r,100));
    const deep=card(271);
    deep.scrollIntoView({block:'start'});
    deep.querySelector('a').focus({preventScroll:true});
    const top=deep.getBoundingClientRect().top;
    const y=scrollY, focus=document.activeElement, start=calls;
    rows[270]=row(271,12);
    refresh();
    await wait('deep update',()=>count(271,12));
    assert(y>1000,'deep initial scroll '+y);
    assert(card(271)===deep,'deep card replaced');
    assert(focus===document.activeElement,'deep focus moved');
    assert(scrollY===y,'deep scroll '+y+' to '+scrollY+' card top '+top+' to '+deep.getBoundingClientRect().top);
    assert(listNode.querySelectorAll('.tracked-title').length===400,'deep count');
    assert(calls-start===1&&Number(lastQuery.get('afterAnidbId'))>200,'bounded read');
    report.deep={cards:400,reads:calls-start,scroll:y,after:Number(lastQuery.get('afterAnidbId'))};
    report.drawMs=drawTimes;observer.disconnect();
    let release;
    delay=new Promise(ok=>{release=ok;});
    rows[270]=row(271,7);refresh();
    await wait('delayed call',()=>calls>start+1);
    location.hash='#/discover';await wait('leave route',()=>!el('#view-discover').hidden);
    release();delay=null;
    await new Promise(r=>setTimeout(r,100));
    assert(count(271,12),'stale response');
    report.navigation=true;
    rows=[row(42,11)];
    location.hash='#/title/42';
    const twelfth=()=>el('#detail [data-episode-id="111"]');
    await wait('detail rows',twelfth);
    const details=el('#detail .availability-evidence');
    details.open=true;
    const retained=twelfth();
    rows=[row(42,12)];refresh();
    await wait('title arrival',()=>twelfth().textContent.includes('Playable in Plex'));
    const readsAfter=titleReads;
    refresh();
    await new Promise(r=>setTimeout(r,80));
    assert(readsAfter===titleReads,'unchanged title reloaded');
    rows=[row(42,11)];refresh();
    await wait('title withdrawal',()=>!twelfth().textContent.includes('Playable in Plex'));
    assert(details.open&&twelfth()===retained,'detail expansion');
    report.detail=true;
    report.calls=calls;
    out.textContent=JSON.stringify(report);
  }catch(e){out.textContent='ERROR '+e.message+' '+e.stack;}
  document.body.append(out);
}