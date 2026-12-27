// At most two request claims plus interactive reads. Keep the provider
// stream serial, without building an unbounded queue of browser requests.
export function paceListingSearch(search,now=Date.now,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))){
  let previous=Promise.resolve(),next=0,waiting=0;
  return async input=>{
    if(waiting>=4)return {state:'held',reason:'provider_unavailable'};
    waiting++;
    const turn=previous.then(async()=>{
      const delay=next-now();
      if(delay>0)await pause(Math.min(1000,delay));
      try{return await search(input)}
      finally{next=now()+1000}
    });
    previous=turn.then(()=>{},()=>{});
    try{return await turn}finally{waiting--}
  };
}

// Keep names in the current pass only. Persist counters, never names,
// provider addresses, tokens or response bodies. Elapsed is cumulative
// lookup time including discovery, not exclusive wall time for the request.
const names=new WeakMap();
export function measurePredictions(scope,clock=()=>performance.now()){
  const seen=names.get(scope)??new Set();
  if(scope instanceof Map)names.set(scope,seen);
  // provider lists, prediction calls, extensions, repeat calls, ms,
  // inconclusive HTTP 204, failed operations.
  const counts=[0,0,0,0,0,0,0];
  return {counts,
    extensions:fetch=>(...args)=>{counts[2]++;return fetch(...args)},
    async run(filename,lookup,fetch){
      const start=clock();
      try{
        const result=await lookup((url,...args)=>{
          if(url.pathname.endsWith('/Preview/By-Release')){
            counts[1]++;
            if(seen.has(filename))counts[3]++;
            if(seen.size<4096)seen.add(filename);
          }else counts[0]++;
          return fetch(url,...args);
        });
        if(result.status===204)counts[5]++;
        else if(result.status!==200)counts[6]++;
        return result;
      }catch(error){counts[6]++;throw error}
      finally{counts[4]+=Math.round(clock()-start)}
    }};
}
