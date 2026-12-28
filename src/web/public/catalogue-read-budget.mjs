// Keep only request times. No URLs, queries, tokens or response data leave
// the tab. Web Locks serialize reservations, never network or body reads.
export function catalogueBucket(url) {
  const path=url.split('?')[0];
  if (/^\/api\/catalogue\/\d+$/.test(path)) return 'title';
  if (/^\/api\/catalogue\/\d+\/extras$/.test(path)) return 'extras';
  return ({'/api/catalogue/search':'search','/api/catalogue/visible':'visible',
    '/api/library':'library','/api/seasons':'seasons','/api/airing':'airing'})[path];
}
export function createReadBudget({clock=()=>Date.now(),storage,locks=globalThis.navigator?.locks,
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
  const memory=new Map(), unwritten=new Map();
  try { storage??=globalThis.window?.localStorage; } catch { /* Private browsing. */ }
  function change(user,bucket,fn) {
    const key='negev.read.v1.'+user+'.'+bucket;
    function transact() {
      const now=clock();
      let state=memory.get(key);
      // Add only reservations which this tab failed to persist. The stored
      // prefix may already include other tabs' reservations at the same time.
      const local=unwritten.get(key)??[];
      try {
        const shared=JSON.parse(storage?.getItem(key)??'null');
        if(Array.isArray(shared?.starts)){
          shared.starts.push(...local);
          if(local.length)shared.starts.sort((a,b)=>a[0]-b[0]);
          for(const field of ['until','quiet'])shared[field]=Math.max(shared[field]||0,state?.[field]||0);
          state=shared;
        }
      } catch {}
      if(!Array.isArray(state?.starts)) state={starts:[]};
      state.starts=state.starts.filter(x=>Array.isArray(x)&&x[0]>now-61000&&x[0]<=now);
      const before=state.starts.length;
      const result=fn(state,now);
      memory.set(key,state);
      try {
        storage?.setItem(key,JSON.stringify(state));
        unwritten.delete(key);
      } catch {
        unwritten.set(key,local.filter(x=>x[0]>now-61000).concat(state.starts.slice(before)));
      }
      return result;
    }
    return locks && storage ? locks.request(key,async()=>transact()) : transact();
  }
  return {
    async reserve(user,bucket,background,current) {
      for (;;) {
        const delay=await change(user,bucket,(state,now)=>{
          if(!current())throw Error('Catalogue read superseded');
          const ceiling=bucket==='title'?54:bucket==='seasons'?10:18;
          const starts=state.starts;
          const due=Math.max(state.until||0,background?state.quiet||0:0,
            starts.length>=ceiling?starts[0][0]+61000:0);
          if(background && (starts.length>=ceiling-2 || starts.filter(x=>x[1]).length>=6 ||
              due>now)) throw Error('Automatic refresh deferred');
          if(due>now)return due-now;
          starts.push([now,background]);
          return 0;
        });
        if(!delay)return;
        if(!current())throw Error('Catalogue read superseded');
        await sleep(Math.min(delay,1000));
      }
    },
    defer(user,bucket,value,fallback,backgroundOnly=false) {
      return change(user,bucket,(state,now)=>{
        const date=/^\d+$/.test(value??'')?now+Number(value)*1000:Date.parse(value);
        const field=backgroundOnly?'quiet':'until';
        state[field]=Math.max(state[field]||0,Number.isFinite(date)&&date>now?date:now+fallback);
      });
    }
  };
}
