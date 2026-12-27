// Fastify limits poster GETs separately from HEAD. A healthy HEAD after
// a failed image therefore cannot clear a GET hold. Keep native private
// browser caching and route every retry through the same visibility queue.
export function attachPosterRecovery(image, { schedule=setTimeout, cancel=clearTimeout,
  now=Date.now, retry=source=>{image.src=source}, hold=()=>{},
  probe=source=>fetch(source,{method:'HEAD',credentials:'same-origin',
    signal:AbortSignal.timeout(10_000)}) }={}) {
  let retried=false, timer=null, loaded=false;
  const missing=()=>image.classList?.add('missing-art');
  image.addEventListener('load',()=>{
    loaded=true;
    image.classList?.remove('missing-art');
    if(timer!==null){cancel(timer);timer=null}
  });
  image.addEventListener('error',async()=>{
    if(retried)return missing();
    retried=true;
    const source=image.getAttribute('src');
    const current=()=>!loaded && image.isConnected && image.getAttribute('src')===source;
    if(!current())return;
    let delay=61_000;
    try{
      const response=await probe(source);
      if(!current())return;
      if(response.status===200 || response.status===429){
        if(response.status===429) delay=Math.max(delay,cooldown(response,now())+1000);
        if(delay<=300_000)hold(delay);
      }else if(response.status===408 || response.status>=500){
        delay=cooldown(response,now());
      }else return missing();
    }catch{ /* One delayed attempt on connection loss. */ }
    if(!current())return;
    if(delay>300_000)return missing();
    timer=schedule(()=>{
      if(timer===null)return;
      timer=null;
      if(current())retry(source);
    },delay);
  });
}
function cooldown(response,now){
  const raw=response.headers.get('retry-after');
  const delay=/^\d+$/.test(raw??'')?Number(raw)*1000:Date.parse(raw)-now;
  return Number.isNaN(delay)?61_000:Math.max(1000,delay);
}

export function createPosterQueue({Observer=globalThis.IntersectionObserver,limit=4,
  height=()=>globalThis.innerHeight,now=Date.now,schedule=setTimeout,cancel=clearTimeout,
  probe=source=>fetch(source,{method:'HEAD',credentials:'same-origin',
    signal:AbortSignal.timeout(10_000)})}={}){
  const sources=new WeakMap(),waiting=new Map(),active=new Set();
  const buckets=new Map();
  let observer,wake,deadline=Infinity;
  function resume(at){
    if(at>=deadline)return;
    if(wake!==undefined)cancel(wake);
    deadline=at;
    wake=schedule(()=>{deadline=Infinity;wake=undefined;drain()},at-now());
  }
  function observe(image){
    if(observer)observer.observe(image);
    else {waiting.set(image,0);drain()}
  }
  function drain(){
    for(const [image] of [...waiting].sort((a,b)=>a[1]-b[1])){
      const {source,bucket}=sources.get(image);
      if(observer && !image.isConnected){waiting.delete(image);observer.unobserve(image);continue}
      if(bucket.pending)continue;
      if(active.size>=limit && !active.has(source))continue;
      const {reads}=bucket;
      while(reads.length && reads[0]+61_000<=now())reads.shift();
      const until=Math.max(bucket.until,reads.length>=180?reads[0]+61_000:0);
      const recent=bucket.loaded.get(source)>now()-61_000;
      if(bucket.until>now() || (!recent && until>now())){resume(until);continue}
      waiting.delete(image);
      observer?.unobserve(image);
      if(!active.has(source)){
        if(!recent)reads.push(now());
        // A successful native GET is privately cacheable for an hour.
        // Never persist image data or credentials; even a repeat uses the
        // original URL and remains subject to the service's account limit.
        image.addEventListener('load',()=>{
          if(!recent)bucket.loaded.set(source,now());
          if(bucket.loaded.size>360)bucket.loaded.delete(bucket.loaded.keys().next().value);
        },{once:true});
        image.addEventListener('error',()=>bucket.loaded.delete(source),{once:true});
        active.add(source);
        let done=false;
        const finish=()=>{
          if(done)return;
          done=true;
          cancel(timeout);
          active.delete(source);
          drain();
        };
        const timeout=schedule(finish,30_000);
        image.addEventListener('load',finish,{once:true});
        image.addEventListener('error',finish,{once:true});
      }
      image.loading='eager';
      image.src=source;
    }
  }
  return (image,source)=>{
    const key=source.includes('/anidb/')?'anidb':'uid';
    if(!buckets.has(key))buckets.set(key,{reads:[],until:0,loaded:new Map()});
    const bucket=buckets.get(key);
    sources.set(image,{source,bucket});
    attachPosterRecovery(image,{now,schedule,cancel,retry:()=>observe(image),
      hold:delay=>{bucket.until=Math.max(bucket.until,now()+delay)},
      async probe(url){
        // Only one probe at a time per route. A missing poster tells us
        // nothing about its neighbours. A rate hold applies to all of them.
        while(bucket.pending)await bucket.pending.catch(()=>{});
        if(bucket.until>now())return {status:200};
        bucket.pending=Promise.resolve().then(()=>probe(url));
        try{
          const response=await bucket.pending;
          if(response.status===200 || response.status===429)bucket.until=now()+61_000;
          return response;
        }finally{bucket.pending=null;drain()}
      }});
    if(Observer && typeof image.getBoundingClientRect==='function'){
      observer??=new Observer(entries=>{
        for(const {target,isIntersecting,boundingClientRect:rect} of entries){
          if(!sources.has(target))continue;
          if(!isIntersecting)waiting.delete(target);
          else waiting.set(target,Math.max(0,-rect.bottom,rect.top-height()));
        }
        drain();
      },{rootMargin:'180px 0px'});
    }
    observe(image);
  };
}
