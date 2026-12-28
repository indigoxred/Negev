import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';

// Only the selected provider id is reused within a single inspection.
// Shared admission for existing Shoko preview calls only. A provider
// list cooldown does not invalidate a still usable operation-local ID.
const cooldowns=new Map();
function cooldown(key,time,response,wall){
  const prior=cooldowns.get(key);
  const current=prior && prior.until>time && time>=prior.start;
  if(!current)cooldowns.delete(key);
  else if(!response)return {status:prior.status};
  if(![429,503].includes(response?.status))return;
  const header=response.headers?.get?.('retry-after')?.trim();
  if(!header)return;
  const delta=/^\d+$/.test(header)?Number(header)*1000:
    /GMT$/i.test(header)?Date.parse(header)-wall:NaN;
  if(!Number.isFinite(delta)||delta<=0)return;
  if(current && prior.until>=time+delta)return {status:prior.status};
  if(!current && cooldowns.size>=64)cooldowns.delete(cooldowns.keys().next().value);
  cooldowns.set(key,{start:time,until:time+Math.min(delta,86400000),status:response.status});
  return {status:response.status};
}
const providersByOperation = new WeakMap();
const providerId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A filename preview predicts an episode. It does not prove file bytes,
// import, or public Plex availability.
export async function previewOfflineRelease({ baseUrl, apiKey, filename,
  providerScope, signal, now = Date.now, elapsed = () => performance.now(), fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  let base;
  try { base = new URL(baseUrl); }
  catch { throw new TypeError('Invalid Shoko offline preview configuration'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username ||
      base.password || base.search || base.hash ||
      typeof apiKey !== 'string' || !apiKey ||
      typeof filename !== 'string' || !filename || filename.length > 255 ||
      /[\\/\x00-\x1f\x7f]/.test(filename) ||
      typeof fetchImpl !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      timeoutMs > 60_000) {
    throw new TypeError('Invalid Shoko offline preview configuration');
  }
  const options = () => ({ method: 'GET', redirect: 'manual',
    headers: { Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
  try {
    const listKey=base.origin+'/Provider', previewKey=base.origin+'/Preview/By-Release';
    const wait=cooldown(previewKey,elapsed());
    if(wait)return wait;
    const cached = providersByOperation.get(providerScope);
    let id = cached?.origin === base.origin && cached.until > performance.now() ? cached.id : null;
    if (!id) {
      const paused=cooldown(listKey,elapsed());
      if(paused)return paused;
      const listing = await fetchImpl(new URL('/api/v3/ReleaseInfo/Provider',
        base), options());
      if (listing.status !== 200) {
        const delay=cooldown(listKey,elapsed(),listing,now());
        await cancelResponseBody(listing);
        return delay??{status:0};
      }
      const providers = await readBoundedJson(listing, 128_000);
      if (!Array.isArray(providers) || providers.length > 100) return { status: 0 };
      const enabled = providers.filter((item) =>
        item?.Name === 'Offline Importer' && item.IsEnabled === true &&
        providerId.test(item.ID));
      if (enabled.length !== 1) return { status: 0 };
      id = enabled[0].ID;
      if (providerScope) providersByOperation.set(providerScope,
        { id, origin: base.origin, until: performance.now() + 15000 });
    }
    const url = new URL(`/api/v3/ReleaseInfo/Provider/${id}` +
      '/Preview/By-Release', base);
    url.searchParams.set('id', `search://${filename}`);
    signal?.throwIfAborted();
    const blocked=cooldown(previewKey,elapsed());
    if(blocked)return blocked;
    const response = await fetchImpl(url, options());
    if(response.status===429||response.status===503)cooldown(previewKey,elapsed(),response,now());
    if (response.status !== 200) {
      if (response.status !== 204) providersByOperation.delete(providerScope);
      await cancelResponseBody(response);
    }
    if (response.status !== 200) return { status: response.status };
    return { status: 200,
      release: await readBoundedJson(response, 1_000_000) };
  } catch {
    providersByOperation.delete(providerScope);
    // The caller never receives a URL, file name, or API key in an error.
    return { status: 0 };
  }
}
