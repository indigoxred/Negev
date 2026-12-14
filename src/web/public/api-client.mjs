import { catalogueBucket, createReadBudget } from './catalogue-read-budget.mjs';
import { createCatalogueReadPacer } from './search-pages.mjs';
import { isSavedRequestReceipt } from './request-feedback.mjs';

// Owns authenticated API requests and catalogue pacing. Construction does not register event handlers.
export function createApiClient({ clearWorkspace, requestKeys, sessionResponses, state, refreshSession, budget = globalThis.window ? createReadBudget() : null, fetch = globalThis.fetch }) {
  const cataloguePacers = { seasons: createCatalogueReadPacer(), library: createCatalogueReadPacer() };
  const cancelSupersededCatalogueReads=()=>{for(const pacer of Object.values(cataloguePacers))pacer.cancelSuperseded();};

  const pending=new Map();
  async function api(url,options={}) {
    // Only identical, interactive GETs may share a response. A foreground
    // search never joins or waits on a background refresh.
    if(!budget || catalogueBucket(url)!=='search' || options.signal || options.method ||
        options.catalogueBackground) return request(url,options);
    const key=JSON.stringify([state.user?.id,sessionResponses.current(),state.showAdult,state.showChinese,url]);
    const prior=pending.get(key);
    if(prior && prior.current())return structuredClone(await prior.result);
    const job={current:options.catalogueCurrent??(()=>true),result:request(url,options)};
    pending.set(key,job);
    try{return await job.result;}finally{if(pending.get(key)===job)pending.delete(key);}
  }

  async function request(url, options) {
    cancelSupersededCatalogueReads();
    const { catalogueBackground=false, catalogueCurrent, catalogueForeground = false, catalogueOnStart, ...fetchOptions } = options;
    const pacer = /^\/api\/seasons(?:\?|$)/.test(url) ? cataloguePacers.seasons :
      /^\/api\/library(?:\?|$)/.test(url) ? cataloguePacers.library : null;
    const userId = state.user?.id;
    const session = sessionResponses.current();
    const bucket=budget && userId && (!fetchOptions.method || fetchOptions.method==='GET') && catalogueBucket(url);
    const current=()=>sessionResponses.isCurrent(session) && state.user?.id===userId &&
      !fetchOptions.signal?.aborted && (!catalogueCurrent || catalogueCurrent());
    const read = async (pacerSignal) => {
      const headers = { Accept: 'application/json', ...fetchOptions.headers };
      if (fetchOptions.body !== undefined) headers['Content-Type'] = 'application/json';
      if (fetchOptions.method && fetchOptions.method !== 'GET' && state.csrf) headers['x-negev-csrf'] = state.csrf;
      // The signed-out form stays hidden until this read settles. Bound both
      // headers and body, even when the caller supplies a cancellation signal.
      const sessionDeadline = url === '/api/session' ? AbortSignal.timeout(15_000) : null;
      const signals=[fetchOptions.signal,pacerSignal,sessionDeadline].filter(Boolean);
      let signal=signals.length>1?AbortSignal.any(signals):signals[0];
      signal?.throwIfAborted();
      if(bucket){
        if(catalogueBackground)headers['X-Negev-Refresh']='1';
        await budget.reserve(userId,bucket,catalogueBackground,current);
        signal?.throwIfAborted();
        if(!current())throw Error('Catalogue read superseded');
      }
      // Budget waits (including Retry-After) are outside the network deadline.
      if(pacer)signal=AbortSignal.any([signal,AbortSignal.timeout(30_000)]);
      const response = await fetch(url, { credentials: 'same-origin', ...fetchOptions, headers, signal });
      // Provider budgets apply even when an obsolete body read is cancelled.
      const quiet=catalogueBackground && response.headers?.get('X-Negev-Refresh')==='deferred';
      if(bucket && (response.status===429 || response.status===503)){
        const retry=response.headers?.get('Retry-After');
        // A single unavailable episode page is not a route-wide rate limit.
        // Back off automatic reads but allow an explicit retry. Any provider
        // Retry-After and all ordinary 429s still gate interactive reads.
        const localFailure=bucket==='title' && response.status===503 && !retry;
        await budget.defer(userId,bucket,retry,response.status===429?60000:5000,quiet||localFailure);
      }
      if (!quiet && pacer && [429, 503].includes(response.status)) pacer.defer(response.headers.get('Retry-After'), response.status === 429 ? 60_000 : 5000);
      const body = response.status===204 ? {} : await response.json().catch(error => {
        if(response.ok && !(url==='/api/requests' && fetchOptions.method==='POST'))throw new Error('The response was interrupted. Refresh to confirm the result.');
        if (signal?.aborted) throw error;
        return {};
      });
      signal?.throwIfAborted();
      const data = body && typeof body === 'object' ? body : {};
      if(response.ok && (!body || typeof body!=='object' ||
          url==='/api/airing/preferences' && !Array.isArray(data.trackedAnidbIds) ||
          fetchOptions.method==='POST' && /^\/api\/admin\/review\/\d+$/.test(url) &&
            !validReviewReceipt(fetchOptions.body,data))) {
        throw new Error('The response was incomplete. Refresh to confirm the result.');
      }
      const adultAllowed = response.headers?.get('x-negev-adult-allowed');
      if (url !== '/api/session' && typeof refreshSession === 'function' &&
          sessionResponses.isCurrent(session) && state.user?.id === userId &&
          ((['true', 'false'].includes(adultAllowed) &&
            (adultAllowed === 'true') !== state.user.adultAllowed) ||
            data.reason === 'adult_access_disabled' && state.user.adultAllowed !== false)) {
        await refreshSession({ background: true });
      }
      if (pacer && data.state === 'unavailable') pacer.defer(null, 30_000);
      if (!response.ok) {
        if (data.reason === 'request_cancelled' && sessionResponses.isCurrent(session) &&
            state.user?.id === userId && ['/api/requests', '/api/release-previews'].includes(url)) {
          const body = JSON.parse(fetchOptions.body ?? '{}');
          const selections = body.scope === 'episodes' && body.episodeIds?.length === 1
            ? [`episode-${body.episodeIds[0]}`, `film-entry-${body.episodeIds[0]}`] : ['installment'];
          for (const selection of selections) requestKeys.rejected({ userId,
            anidbId: body.anidbId, selection }, data, body.requestKey);
        }
        if (response.status === 401 && !['/api/login', '/api/register', '/api/session'].includes(url) &&
            sessionResponses.isCurrent(session)) clearWorkspace({ applyPendingLink: true });
        const error = new Error(data.error || data.reason || 'Request failed ('+response.status+')');
        error.status = response.status; error.reason = data.reason; error.field = data.field;
        error.retryAfter = response.headers?.get('Retry-After'); throw error;
      }
      if (url === '/api/requests' && fetchOptions.method === 'POST' &&
          !isSavedRequestReceipt(data)) {
        throw Object.assign(new Error('Request save could not be confirmed'), {
          reason: 'request_receipt_unconfirmed',
        });
      }
      return data;
    };
    return pacer ? pacer.run(signal => {
      catalogueOnStart?.();
      return read(signal);
    }, catalogueCurrent ??
      (() => sessionResponses.isCurrent(session) && state.user?.id === userId),
    { foreground: catalogueForeground, background:catalogueBackground }) : read();
  }
  api.cancelSupersededCatalogueReads=cancelSupersededCatalogueReads;
  return { api, cancelSupersededCatalogueReads };
}

function validReviewReceipt(body,data) {
  let action;
  try { action=JSON.parse(body).action; } catch { return false; }
  if(action==='preview')return data.state==='preview' && /^[a-f0-9]{40}$/.test(data.hash) &&
    /^[a-f0-9]{64}$/.test(data.confirmation) &&
    [data.bytes,data.seeders,data.indexerId].every(n=>Number.isSafeInteger(n)&&n>0);
  return ['removal_confirmed','released','retry_scheduled','search_scheduled'].includes(data.state);
}
