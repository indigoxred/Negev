export async function drafts({el,row,refresh,wait,advance,stats,set,extra}) {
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
