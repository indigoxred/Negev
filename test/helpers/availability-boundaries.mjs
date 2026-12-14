export async function boundaries({el,row,set,refresh,wait,advance,stats}) {
  const pause=()=>new Promise(ok=>setTimeout(ok,100));
  const ids=sel=>[...document.querySelectorAll(sel+' .tracked-title')].map(n=>Number(n.dataset.anidbId));
  const list='#library-list', search='#library-search-results';
  const make=n=>Array.from({length:n},(_,i)=>row(i+1,10));
  const results={};
  const update=async()=>{
    const before=stats();
    refresh();
    await wait('refresh read',()=>stats()>before);
    await pause();
  };
  // Exercise explicit continuation without the viewport prefetching page two.
  window.IntersectionObserver=class extends IntersectionObserver {
    observe(node){if(!node.matches('.library-page-marker'))super.observe(node);}
  };
  set(make(40));
  location.hash='#/library';
  await wait('first page',()=>ids(list).length===20);
  set(make(40).filter(x=>x.anidbId!==20));
  await update();await update();
  results.first=ids(list);
  advance();
  el(list+' .library-page-marker button')?.click();
  await wait('continuation',()=>ids(list).includes(40));
  results.more=ids(list);
  set(make(21));
  location.hash='#/library?q=fixture';
  await wait('search ready',()=>el(search+' > button'));
  const more=async n=>{
    advance();
    el(search+' > button').click();
    await wait('page '+n,()=>ids(search).includes(n));
    const last=el(search+' [data-anidb-id="'+n+'"]');
    last.style.minHeight='130vh';
    last.style.gridColumn='1 / -1';
    el(search+' [data-anidb-id="'+n+'"]').scrollIntoView({block:'end'});
    await pause();
  };
  await more(21);
  set(make(20));await update();
  results.shrank=ids(search).length;
  set(make(21));await update();await update();
  if (!ids(search).includes(21) && el(search+' > button')) await more(21);
  results.restored=ids(search).includes(21)&&ids(search).length===21;
  set([row(42,1)],1);
  location.hash='#/title/42';
  const ep=id=>el('#detail [data-episode-id="'+id+'"]');
  await wait('first ep',()=>ep(100));
  const details=el('#detail .availability-evidence');
  if(details)details.open=true;
  set([row(42,2)],2);
  await update();
  results.growth=!!ep(101)?.textContent.includes('Playable in Plex');
  set([row(42,1)],2,101);
  await update();
  results.withdrawn=!!ep(100)&&!ep(100).textContent.includes('Playable in Plex')&&!!ep(101)?.textContent.includes('Playable in Plex');
  return results;
}
