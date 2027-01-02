import { heldReporter } from '../runtime/held-diagnostics.mjs';
import { MAX_LISTING_RETRY_MS } from './release-candidate-limits.mjs';

const heldAfter=heldReporter('acquisition/discovery-budget');

// At most two request claims plus interactive reads. Keep the provider
// stream serial, without building an unbounded queue of browser requests.
export function paceListingSearch(search,now=Date.now,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),cooldowns){
  let previous=Promise.resolve(),next=0,waiting=0;
  // One client per configured Prowlarr service. Never carry a failure
  // across indexer combinations, RSS, descriptors or another client.
  const failures=new Map();
  return async input=>{
    if(waiting>=4)return {state:'held',reason:'provider_unavailable',deferred:true};
    waiting++;
    const turn=previous.then(async()=>{
      const scope=Array.isArray(input?.indexerIds)?JSON.stringify([input.baseUrl,
        [...input.indexerIds].sort(),input.categories??[]]):null;
      const prior=failures.get(scope);
      if(prior?.until>now())return {...prior.failure,deferred:true,retryAtMs:prior.until};
      const delay=next-now();
      if(delay>0)await pause(Math.min(1000,delay));
      // Check after the pacing wait. A different saved request or a
      // partially inspected page can be due before the provider is ready.
      if(scope && cooldowns){
        const at=now();
        let saved;
        try { saved=cooldowns.read(scope,at); }
        catch { return heldAfter('Listing deadline read failed','provider_unavailable',{deferred:true}); }
        if(saved){
          const remaining=Math.min(MAX_LISTING_RETRY_MS,saved.untilMs-at);
          return {state:'unavailable',status:saved.status,deferred:true,
            retryAfterMs:remaining,retryAtMs:at+remaining};
        }
      }
      try{
        const result=await search(input);
        if(!scope)return result;
        failures.delete(scope);
        if(result?.state!=='unavailable'||(!result.timeout&&!result.transportFailure&&
          ![429,500,502,503,504].includes(result.status)))return result;
        const at=now();
        const kind=result.status??(result.timeout?'timeout':'transport');
        const count=prior && !prior.until && prior.kind===kind && at-prior.at<60_000?
          prior.count+1:1;
        const wait=result.retryAfterMs??(count>=3?30_000:0);
        const until=wait?at+wait:0;
        failures.set(scope,{count,at,until,kind,failure:result});
        if(failures.size>64)failures.delete(failures.keys().next().value);
        // Only provider instructions survive restart. Keep short local
        // failure counters, responses and ordinary pacing in memory.
        if(cooldowns && [429,503].includes(result.status) &&
            Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs>0 &&
            result.retryAfterMs<=MAX_LISTING_RETRY_MS && Number.isSafeInteger(until)){
          try { cooldowns.record(scope,result.status,until,at); }
          catch {
            // Keep both the in-memory refusal and the caller's retry deadline.
            heldAfter('Listing deadline write failed','provider_unavailable');
          }
        }
        return until?{...result,retryAtMs:until}:result;
      }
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
