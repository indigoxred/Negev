import { closeInOrder, closeSyncInOrder } from '../runtime/close-in-order.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker,
  reconcileUnresolvedAcquisitionClaims } from './acquisition-request-queue.mjs';
import { openStartQueue, createStartWorker } from './start-queue.mjs';
import { openCompletionQueue, createCompletionWorker } from './completion-queue.mjs';
import { createAcquisitionSessionRunners } from
  './acquisition-session-runners.mjs';

const held = (reason) => ({ state: 'held', reason });

export function openAcquisitionPipeline({ dbPath, acquisitions,
  processRequest, processStart, processCompletion,
  recheckRequestReleaseDate,
  readinessGate = null,
  qbBaseUrl, sessionGate, allowedAnidbIds = null, ownershipGate = null,
  fetchImpl = fetch, now = Date.now,
  requestSlots = 1, requestPageLimit = 3 } = {}) {
  if (typeof dbPath !== 'string' || !dbPath ||
      typeof acquisitions?.inspectRequestAttempts !== 'function' ||
      (readinessGate!==null && typeof readinessGate!=='function') ||
      ![1,2].includes(requestSlots) || !Number.isSafeInteger(requestPageLimit) || requestPageLimit < 1 ||
      requestPageLimit > 3 ||
      [processRequest, processStart, processCompletion, now]
        .some((fn) => typeof fn !== 'function')) {
    throw new TypeError('Invalid acquisition pipeline');
  }
  const sessionRunners = createAcquisitionSessionRunners({ qbBaseUrl,
    sessionGate, fetchImpl, processRequest, processStart,
    processCompletion });
  const queues = [];
  try {
    queues.push(openAcquisitionRequestQueue(dbPath, {
      allowedAnidbIds, ownershipGate }));
    queues.push(openStartQueue(dbPath, { acquisitions }));
    queues.push(openCompletionQueue(dbPath, { native: true }));
  } catch (error) {
    closeSyncInOrder([...queues].reverse().map((queue,index)=>[`acquisition queue ${index}`,()=>queue.close()]),error);
  }
  const [requestQueue, startQueue, completionQueue] = queues;
  const requestWorker = createAcquisitionPageWorker({ queue: requestQueue,
    processRequest: sessionRunners.processRequest, now,
    slots: requestSlots, limit: requestPageLimit });
  const startWorker = createStartWorker({ queue: startQueue,
    processAttempt: sessionRunners.processStart, now });
  const completionWorker = createCompletionWorker({ queue: completionQueue,
    processAttempt: sessionRunners.processCompletion, now });
  const active = new Set();
  let initialization;
  let recovery;
  let requestRecoveryNeeded = false;
  const mediaRecoveryNeeded={starts:false,completions:false};
  let closed = false;
  let closing;
  const running = { request: 0, media: 0 };
  const beginShutdown = () => { closed = true; };
  const withLane = async (lane, previous, action) => {
    if (running[lane]) {
      return { state: 'deferred', resolved: [],
        held: Array.isArray(previous?.held) ? previous.held : [] };
    }
    running[lane]++;
    try { return await action(); } finally { running[lane]--; }
  };
  const reconcileRequests = async () => {
    const reviewed = await reconcileUnresolvedAcquisitionClaims({
      queue: requestQueue, now,
      inspectRequest: requestId => acquisitions.inspectRequestAttempts(requestId),
    });
    requestRecoveryNeeded = reviewed.held.length > 0;
    return reviewed;
  };
  const run = (worker, lane = 'media') => {
    if (closed) return Promise.resolve(held('pipeline_closed'));
    if (!recovery) return Promise.resolve(held('reconciliation_required'));
    // Never admit another claim during reconciliation. Multiple request
    // slots share the same transactional cursor and the same submit gate.
    if (running[lane] >= (lane==='media'||initialization||requestRecoveryNeeded ? 1 : requestSlots))
      return Promise.resolve(held('pipeline_busy'));
    running[lane]++;
    const task = Promise.resolve().then(() => worker.runOnce());
    active.add(task);
    void task.finally(() => {
      active.delete(task);
      running[lane]--;
    }).catch(() => {});
    return task;
  };
  const reconcileMedia=(queue,key)=>{
    const reviewed=queue.reconcileUnresolved({nowMs:now()});
    mediaRecoveryNeeded[key]=reviewed.held.length>0;
    return reviewed;
  };
  // Called only while owning the worker lane. A failed result save
  // belongs to a finished worker, so the existing crash journal can reconcile
  // it without mistaking a currently running operation for a crash leftover.
  const runMediaWorker=async(worker,queue,key)=>{
    if(mediaRecoveryNeeded[key]){
      try{reconcileMedia(queue,key);}catch{return held('queue_unavailable');}
    }
    const result=await worker.runOnce();
    if(result?.reason==='queue_unavailable')mediaRecoveryNeeded[key]=true;
    return result;
  };
  const runMediaBatch = async (worker, afterEach = () => {}, starting = false) => {
    const beganMs = now();
    const results = [];
    const limit = starting ? 2 : 10;
    for (let index = 0; index < limit; index++) {
      if (closed && index > 0) break;
      const result = await worker.runOnce();
      if (result?.state !== 'processed') return results.length > 0
        ? { ...(result?.reason==='queue_unavailable'?result:results.at(-1)),
          processedCount: results.length, results } : result;
      results.push(result);
      await afterEach(result);
      if (now() - beganMs >= 5_000 ||
          (starting && result.result?.state !== 'start_unknown') ||
          ['provider_http_error', 'provider_http_403', 'provider_timeout',
            'provider_transport', 'provider_invalid_response', 'provider_unavailable',
            'authentication_unavailable', 'authentication_backoff',
            'stop_outcome_unknown', 'torrent_unavailable', 'torrent_unavailable_after_stop']
            .includes(result.result?.reason)) break;
    }
    return results.length === 1 ? results[0] :
      { ...results.at(-1), processedCount: results.length, results };
  };
  return {
    initialize() {
      if(readinessGate && !closed){
        let ready;
        try{ready=readinessGate();}catch(error){return Promise.reject(error);}
        if(ready?.state!=='ready')return Promise.resolve(held(typeof ready?.reason==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(ready.reason)?ready.reason:'readiness_unverified'));
      }
      if (closed) return Promise.resolve(held('pipeline_closed'));
      if (recovery && !requestRecoveryNeeded && !Object.values(mediaRecoveryNeeded).some(Boolean) && [recovery.requests, recovery.starts,
        recovery.completions]
        .every((result) => result.held.length === 0)) return Promise.resolve(recovery);
      if (!initialization) {
        initialization = (async () => {
          // An unfinished claim is only a crash leftover when its lane is not
          // running. A repeated reconciliation can happen while the scheduler
          // has a live request search, so hold that lane for the duration and
          // skip it, keeping its earlier holds, when it is already in use.
          const previous = recovery;
          let resumedRequests = [];
          const requests = await withLane('request', previous?.requests,
            async () => {
              const reviewed = await reconcileRequests();
              resumedRequests = requestQueue.resumeObservedAttemptHolds({
                nowMs: now() });
              return reviewed;
            });
          const starts = await withLane('media', previous?.starts,
            () => reconcileMedia(startQueue,'starts'));
          const completions = await withLane('media', previous?.completions,
            () => reconcileMedia(completionQueue,'completions'));
          // Each queue excludes its own unresolved claims. Keep those claims
          // for review while independent items continue through the workers.
          recovery = { state: 'reconciled', requests, resumedRequests, starts,
            completions };
          return recovery;
        })().finally(() => { initialization = undefined; });
      }
      return initialization;
    },
    tickRequests: ({ priorityRequestId = null } = {}) => run({ runOnce: async () => {
      // This callback owns the request lane, so a failed result write is now
      // a finished worker claim, never a live search. Reuse crash recovery's
      // ledger proof: no attempt can retry; any durable attempt stays held.
      if (requestRecoveryNeeded && running.request===1) {
        const requests = await reconcileRequests();
        recovery = { ...recovery, requests };
      }
      if (ownershipGate) {
        const result = await ownershipGate.refresh();
        if (result?.state !== 'ready') return held('sonarr_ownership_unavailable');
      }
      const resumed = requestQueue.resumeObservedAttemptHolds({ nowMs: now() });
      const releaseDateChanged = priorityRequestId === null && resumed.length === 0
        ? await recheckRequestReleaseDate?.() : null;
      const result = await requestWorker.runOnce({ priorityRequestId:
        priorityRequestId ?? resumed[0] ?? releaseDateChanged ?? null });
      if (result?.reason === 'queue_unavailable') requestRecoveryNeeded = true;
      return result;
    } }, 'request'),
    wakeRequest: (input) => closed ? held('pipeline_closed') :
      requestQueue.wakePreferredGroupWait(input),
    wakeHydratedTitle: (input) => closed ? [] :
      requestQueue.wakeHydratedTitle(input),
    listUnvisited: () => closed ? [] : requestQueue.listUnvisited({ nowMs: now() }),
    listMetadataRetries: () => closed ? [] :
      requestQueue.listMetadataRetries({ nowMs: now() }),
    // Only a journalled intent can yield to a second independent claim.
    // The first intent stays excluded even when acknowledgement is unknown.
    tickStarts: () => run({ runOnce: () => runMediaBatch({
      runOnce: () => runMediaWorker(startWorker, startQueue, 'starts')
    }, undefined, true) }, 'media'),
    tickCompletions: () => run({ runOnce: () => runMediaBatch({
      runOnce: () => runMediaWorker(completionWorker, completionQueue, 'completions')
    }) }),
    beginShutdown,
    closeUnstarted() {
      if (initialization || recovery || active.size || Object.values(running).some(Boolean)) {
        throw new Error('Cannot synchronously close a started pipeline');
      }
      if (closing) return;
      closed = true;
      closing = Promise.resolve();
      closeSyncInOrder([...queues].reverse().map((queue,index)=>['acquisition queue '+index,()=>queue.close()]));
    },
    close() {
      if (!closing) {
        beginShutdown();
        closing = (async () => {
          if (initialization) await Promise.allSettled([initialization]);
          await Promise.allSettled([...active]);
          await closeInOrder([...queues].reverse().map((queue,index)=>[`acquisition queue ${index}`,()=>queue.close()]));
        })();
      }
      return closing;
    },
  };
}
