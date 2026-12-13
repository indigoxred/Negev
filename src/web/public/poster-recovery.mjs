// Native image errors do not expose Retry-After. One same-origin HEAD probe
// distinguishes a missing image from a temporary hold, then schedules at most
// one native lazy retry after that hold. No cache-busting or recurring polling.
export function attachPosterRecovery(image, { schedule = setTimeout,
  cancel = clearTimeout, now = Date.now,
  probe = source => fetch(source, { method: 'HEAD', credentials: 'same-origin',
    signal: AbortSignal.timeout(10_000) }) } = {}) {
  let retried = false, timer = null, loaded = false;
  image.addEventListener('load', () => {
    loaded = true;
    image.classList.remove('missing-art');
    if (timer !== null) { cancel(timer); timer = null; }
  });
  image.addEventListener('error', async () => {
    loaded = false;
    image.classList.add('missing-art');
    if (retried) return;
    retried = true;
    const source = image.getAttribute('src');
    let delay = 60_000;
    try {
      const response = await probe(source);
      if (response.status === 200) delay = 0;
      else if ([408, 429, 503].includes(response.status) || response.status >= 500) {
        const raw = response.headers.get('retry-after');
        const deadline = /^\d+$/.test(raw ?? '') ? now() + Number(raw) * 1000 : Date.parse(raw);
        if (Number.isFinite(deadline)) delay = Math.max(1000, deadline - now());
      } else return; // A real 404, authorization failure or invalid image is not retried.
    } catch { /* One delayed retry is still useful after a failed connection. */ }
    // Do not create years-long or overflowing timers from an invalid header.
    if (!Number.isFinite(delay) || delay > 300_000 || loaded ||
        !image.isConnected || image.getAttribute('src') !== source) return;
    timer = schedule(() => {
      if (timer === null) return;
      timer = null;
      if (!image.isConnected || image.getAttribute('src') !== source) return;
      image.classList.remove('missing-art');
      image.src = source;
    }, delay);
  });
}

// Native lazy loading can release an entire grid at once. Admit only nearby
// cards, share in-flight URLs through the browser cache and bound distinct reads.
export function createPosterQueue({Observer=globalThis.IntersectionObserver, limit=4,
  height=()=>globalThis.innerHeight}={}) {
  const sources = new WeakMap(), waiting = new Map(), active = new Set();
  function drain() {
    const queue = [...waiting].sort((a,b)=>a[1]-b[1]);
    for (const [image] of queue) {
      const source = sources.get(image);
      if (!image.isConnected) {waiting.delete(image);continue;}
      if (active.size >= limit && !active.has(source)) continue;
      waiting.delete(image);
      observer.unobserve(image);
      if (!active.has(source)) {
        active.add(source);
        let done=false;
        const finish=()=>{
          if(done)return;
          done=true;
          clearTimeout(deadline);
          active.delete(source);
          drain();
        };
        const deadline=setTimeout(finish,30000);
        image.addEventListener('load',finish,{once:true});
        image.addEventListener('error',finish,{once:true});
      }
      image.loading='eager';
      image.src=source;
    }
  }
  let observer;
  return (image,source)=>{
    if (!Observer || typeof image.getBoundingClientRect!=='function') {image.src=source; return;}
    sources.set(image,source);
    observer ??= new Observer(entries=>{
      for(const {target,isIntersecting,boundingClientRect:rect} of entries) {
        if (!sources.has(target) || target.getAttribute('src')) continue;
        if (!isIntersecting) waiting.delete(target);
        else waiting.set(target,Math.max(0,-rect.bottom,rect.top-height()));
      }
      drain();
    },{rootMargin:'180px 0px'});
    observer.observe(image);
  };
}
