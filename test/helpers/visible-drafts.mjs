export async function drafts({el,row,refresh,wait,advance,stats,set,extra,hold}) {
  const pause=()=>new Promise(r=>setTimeout(r,120));
  const result={};
  const update=async()=>{
    const n=stats();refresh();await wait('read',()=>stats()>n);await pause();
  };
  const make=n=>Array.from({length:21},(_,i)=>row(i+1,i===20?n:10));
  set(make(10));
  location.hash='#/library?q=fixture';
  const list='#library-search-results';
  await wait('first search',()=>el(list+' > button'));
  advance();el(list+' > button').click();
  const card=n=>el(list+' [data-anidb-id="'+n+'"]');
  await wait('second page',()=>card(21));
  const original=card(21);
  // Deterministic zoomed viewport spanning two pages.
  for(let i=1;i<=21;i++)card(i).getBoundingClientRect=()=>i<16?
    {top:-90,bottom:-10,height:80}:{top:30,bottom:110,height:80};
  const start=stats();
  set(make(12));
  for(let i=0;i<4;i++)await update();
  result.last=card(21).textContent;
  result.reads=stats()-start;
  result.same=original===card(21);
  // Exercise an actual zoomed grid too, with three visible pages.
  for(let i=1;i<=21;i++) delete card(i).getBoundingClientRect;
  const grid=el(list);
  document.body.style.zoom='0.15';
  grid.style.gridTemplateColumns='repeat(10,minmax(0,1fr))';
  const wide=n=>Array.from({length:41},(_,i)=>row(i+1,n));
  set(wide(10));await update();
  let release;
  hold(new Promise(resolve=>{release=resolve;}));
  const prior=stats();
  refresh();await wait('pending visible page',()=>stats()>prior);
  advance();el(list+' > button').click();
  await wait('third page',()=>card(41));
  hold(null);release();await pause();
  const loaded=[...grid.querySelectorAll('.tracked-title')].map(n=>Number(n.dataset.anidbId));
  result.concurrent=loaded.length===41&&loaded.every((n,i)=>n===i+1);
  grid.scrollIntoView({block:'start'});
  const visible=n=>card(n).getBoundingClientRect().bottom>0 &&
    card(n).getBoundingClientRect().top<innerHeight;
  if(![1,21,41].every(visible))throw Error('zoom layout did not span three pages');
  const img=card(21).querySelector('img');
  const focus=card(21).querySelector('a');
  focus.focus({preventScroll:true});
  const y=scrollY;
  set(wide(12));await update();
  result.wide=[1,21,41].every(i=>card(i).textContent.includes('12/12'));
  result.stable=scrollY===y&&document.activeElement===focus&&img===card(21).querySelector('img');
  document.body.style.zoom='';
  extra(303);
  set([row(42,1)],1);
  location.hash='#/title/42';
  await wait('extras button',()=>el('.season-extras-trigger:not([hidden])'));
  el('.season-extras-trigger').click();
  const choice=()=>el('.season-extra-option input');
  await wait('special',choice);
  choice().click();choice().focus();
  if(!choice().checked)throw Error('not selected');
  set([row(42,2)],2);
  await update();
  result.open=!!el('.season-request-dialog[open]');
  result.kept=!!choice()?.checked;
  result.focus=document.activeElement===choice();
  if(result.open){
    extra(304);
    set([row(42,1)],1);
    await update();
    result.remapped=!choice()?.checked;
    result.notice=el('.season-request-dialog').textContent.includes('changed');
  }
  return result;
}
