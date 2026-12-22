import { closeInOrder, closeSyncInOrder } from '../runtime/close-in-order.mjs';
import { openAcquisitionRequestQueue, createAcquisitionPageWorker,
  reconcileUnresolvedAcquisitionClaims } from './acquisition-request-queue.mjs';
import { openStartQueue, createStartWorker } from './start-queue.mjs';
import { openCompletionQueue, createCompletionWorker } from './completion-queue.mjs';
import { openHandoffPublishQueue, createHandoffPublishWorker } from
  './handoff-publish-queue.mjs';
import { createAcquisitionSessionRunners } from
  './acquisition-session-runners.mjs';
import { recoverOrphanedHolding } from './orphaned-holding-recovery.mjs';

const held = (reason) => ({ state: 'held', reason });

// Source-only composition of the four existing durable queues. It exposes
// explicit ticks, not a timer or HTTP route. Legacy verification and
// publication run separately with a shared read budget. The start, completion
// and publish queues require distinct durable phases of each attempt. Supply
// guarded processors and finish restart reconciliation before running ticks.
export function openAcquisitionPipeline({ dbPath, acquisitions, holdingRoot,
  recognitionRecoveries = null, shokoRescans = null,
  processRequest, processStart, processCompletion, processPublish,
  recheckRequestReleaseDate,
  processRecovery, processRescan, processBonus, readinessGate = null,
  qbBaseUrl, sessionGate, allowedAnidbIds = null, ownershipGate = null,
  fetchImpl = fetch, now = Date.now, pureMode = false, advisoryRegistration = false,
  requestPageLimit = 3 } = {}) {
  if (typeof dbPath !== 'string' || !dbPath ||
      typeof acquisitions?.inspectRequestAttempts !== 'function' ||
      (readinessGate!==null && typeof readinessGate!=='function') ||
      !Number.isSafeInteger(requestPageLimit) || requestPageLimit < 1 ||
      requestPageLimit > 3 ||
      [processRequest, processStart, processCompletion, processPublish, now]
        .some((fn) => typeof fn !== 'function') ||
      (recognitionRecoveries &&
        (typeof recognitionRecoveries.listPending !== 'function' ||
         typeof processRecovery !== 'function')) ||
      (shokoRescans &&
        (typeof shokoRescans.listDue !== 'function' ||
         typeof shokoRescans.isEnrolled !== 'function' ||
         typeof shokoRescans.getAttemptStatus !== 'function' ||
         typeof shokoRescans.endAttempt !== 'function' ||
         typeof processRescan !== 'function'))) {
    throw new TypeError('Invalid acquisition pipeline');
  }
  const sessionRunners = createAcquisitionSessionRunners({ qbBaseUrl,
    sessionGate, fetchImpl, processRequest, processStart,
    processCompletion, processPublish, processRecovery });
  const queues = [];
  try {
    queues.push(openAcquisitionRequestQueue(dbPath, {
      allowedAnidbIds, ownershipGate }));
    queues.push(openStartQueue(dbPath, { acquisitions }));
    queues.push(openCompletionQueue(dbPath, { pureMode }));
    queues.push(openHandoffPublishQueue(dbPath, { pureMode, advisoryRegistration }));
  } catch (error) {
    closeSyncInOrder([...queues].reverse().map((queue,index)=>[`acquisition queue ${index}`,()=>queue.close()]),error);
  }
  const [requestQueue, startQueue, completionQueue, publishQueue] = queues;
  const requestWorker = createAcquisitionPageWorker({ queue: requestQueue,
    processRequest: sessionRunners.processRequest, now,
    limit: requestPageLimit });
  const mediaReads = new AbortController();
  const withMediaRead = process => input => process({ ...input, signal: mediaReads.signal });
  const startWorker = createStartWorker({ queue: startQueue,
    processAttempt: sessionRunners.processStart, now });
  const completionWorker = createCompletionWorker({ queue: completionQueue,
    processAttempt: pureMode ? sessionRunners.processCompletion : withMediaRead(sessionRunners.processCompletion), now });
  // Lend the locked publication lane to one small, untouched job at a
  // file boundary. Same journal, byte pacer and signal. No nested batches.
  const publish = withMediaRead(sessionRunners.processPublish);
  const smallWorker = pureMode && createHandoffPublishWorker({ now,
    queue: { claimNext: input => publishQueue.claimNext({...input, smallOnly:true}),
      recordResult: input => publishQueue.recordResult(input) },
    processAttempt: publish });
  const publishWorker = createHandoffPublishWorker({ queue: publishQueue, now,
    processAttempt: !pureMode ? publish : input => {
      let remaining = 3;
      return publish({...input, betweenFiles: async () => {
        if (closed || !remaining || mediaRecoveryNeeded.publishes ||
            (readinessGate && readinessGate()?.state !== 'ready')) return;
        const result = await smallWorker.runOnce();
        if (result.reason === 'queue_unavailable') mediaRecoveryNeeded.publishes = true;
        if (result.state !== 'idle') remaining--;
        // Only a journalled rejection of this file is local to the job.
        // Stop lending on missing prerequisites, unknown outcomes or queue failures.
        if (result.state !== 'idle' && !(result.state === 'processed' &&
            (result.result?.state === 'published_observed' ||
             result.result?.state === 'held' && result.result.reason === 'file_wrong_identity'))) {
          remaining = 0;
        }
      }});
    } });
  const active = new Set();
  let initialization;
  let recovery;
  let requestRecoveryNeeded = false;
  const mediaRecoveryNeeded={starts:false,completions:false,publishes:false};
  let closed = false;
  let closing;
  const running = { request: false, media: false, bonus: false,
    starts: false, completions: false, publishes: false };
  const mediaLane = stage => pureMode && stage !== 'publishes' ? 'media' : stage;
  const beginShutdown = () => {
    closed = true;
    mediaReads.abort();
  };
  // Optional bonus files are observed one at a time. A bonus whose check
  // could not save a later due time (for example a plan conflict, or a
  // journal error) would otherwise stay first in line and starve the rest,
  // so skip any bonus this process already tried within the last minute.
  // Traverse a finite due cohort: failed writes cannot monopolize a turn,
  // and newly due work cannot extend the current round indefinitely.
  const BONUS_RETRY_MS = 60_000;
  const triedBonuses = new Map();
  let bonusCursor;
  let bonusRoundMs;
  const bonusPosition = item => Number.isSafeInteger(item?.attemptId)&&typeof item?.name==='string'
    ? {nextCheckMs:item.nextCheckMs,attemptId:item.attemptId,name:item.name} : undefined;
  const bonusWorker = typeof processBonus === 'function' &&
    typeof acquisitions.listPendingBonuses === 'function' ? {
      runOnce: async () => {
        const nowMs = now();
        for (const [key, triedMs] of triedBonuses) {
          if (nowMs - triedMs >= BONUS_RETRY_MS || nowMs < triedMs) triedBonuses.delete(key);
        }
        const key = (item) => `${item.attemptId}\u0000${item.name}`;
        let item;
        if(bonusRoundMs===undefined || nowMs<bonusRoundMs){bonusRoundMs=nowMs;bonusCursor=undefined;}
        for(let pageNumber=0;pageNumber<2;pageNumber++) {
          const page=acquisitions.listPendingBonuses({nowMs:bonusRoundMs,limit:20,order:'due',
            ...(bonusCursor?{after:bonusCursor}:{})});
          item=page.find(candidate=>!triedBonuses.has(key(candidate)));
          // Capture the complete due tuple before processing can move its date.
          if(item){bonusCursor=bonusPosition(item);break;}
          if(page.length===20)bonusCursor=bonusPosition(page.at(-1));
          else if(bonusCursor || bonusRoundMs<nowMs){bonusCursor=undefined;bonusRoundMs=nowMs;}
          else break;
        }
        if (!item) return { state: 'idle' };
        triedBonuses.set(key(item), nowMs);
        return processBonus({ item });
      },
    } : null;
  let holdingRecovered = false;
  let recoveryAfterId = 0;
  let preferRecognitionRecovery = false;
  // Reserve every fourth turn for oldest-first maintenance even when slow
  // providers leave room for only one check. A fast second read is always
  // oldest-first. No extra reads or retries on a hold.
  let rescanTurn = 0;
  const withLane = async (lane, previous, action) => {
    if (running[lane]) {
      return { state: 'deferred', resolved: [],
        held: Array.isArray(previous?.held) ? previous.held : [] };
    }
    running[lane] = true;
    try { return await action(); } finally { running[lane] = false; }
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
    if (running[lane]) return Promise.resolve(held('pipeline_busy'));
    running[lane] = true;
    const task = Promise.resolve().then(() => worker.runOnce());
    active.add(task);
    void task.finally(() => {
      active.delete(task);
      running[lane] = false;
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
  // Legacy media stays at one attempt per turn. Preserve stage fairness even
  // when a backlog is large or a provider is failing.
  const runMediaBatch = async (worker, afterEach = () => {}, starting = false) => {
    const beganMs = now();
    const results = [];
    const limit = pureMode ? (starting ? 2 : 10) : 1;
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
    backgroundLegacyMedia: !pureMode,
    backgroundPublish: pureMode,
    initialize() {
      if(readinessGate && !closed){
        let ready;
        try{ready=readinessGate();}catch(error){return Promise.reject(error);}
        if(ready?.state!=='ready')return Promise.resolve(held(typeof ready?.reason==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(ready.reason)?ready.reason:'readiness_unverified'));
      }
      if (closed) return Promise.resolve(held('pipeline_closed'));
      if (recovery && !requestRecoveryNeeded && !Object.values(mediaRecoveryNeeded).some(Boolean) && [recovery.requests, recovery.starts,
        recovery.completions, recovery.publishes]
        .every((result) => result.held.length === 0)) return Promise.resolve(recovery);
      if (!initialization) {
        initialization = (async () => {
          if (holdingRoot && !holdingRecovered) {
            await recoverOrphanedHolding({ holdingRoot, dbPath });
            holdingRecovered = true;
          }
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
          const starts = await withLane(mediaLane('starts'), previous?.starts,
            () => reconcileMedia(startQueue,'starts'));
          const completions = await withLane(mediaLane('completions'), previous?.completions,
            () => reconcileMedia(completionQueue,'completions'));
          const publishes = await withLane(mediaLane('publishes'), previous?.publishes,
            () => reconcileMedia(publishQueue,'publishes'));
          // Each queue excludes its own unresolved claims. Keep those claims
          // for review while independent items continue through the workers.
          recovery = { state: 'reconciled', requests, resumedRequests, starts,
            completions, publishes };
          return recovery;
        })().finally(() => { initialization = undefined; });
      }
      return initialization;
    },
    tickRequests: ({ priorityRequestId = null } = {}) => run({ runOnce: async () => {
      // This callback owns the request lane, so a failed result write is now
      // a finished worker claim, never a live search. Reuse crash recovery's
      // ledger proof: no attempt can retry; any durable attempt stays held.
      if (requestRecoveryNeeded) {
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
    listMetadataRetries: () => closed ? [] :
      requestQueue.listMetadataRetries({ nowMs: now() }),
    // Only a journalled intent can yield to a second independent claim.
    // The first intent stays excluded even when acknowledgement is unknown.
    tickStarts: () => run({ runOnce: () => runMediaBatch({
      runOnce: () => runMediaWorker(startWorker, startQueue, 'starts')
    }, undefined, true) }, mediaLane('starts')),
    ...(recognitionRecoveries || shokoRescans ? { tickRecovery: () => run({
      runOnce: async () => {
        const due = shokoRescans?.listDue({ nowMs: now(), limit: 1,
          preferUrgent: rescanTurn !== 3 })[0];
        const inspect = async due => {
          preferRecognitionRecovery = true;

          if (!due.manifest) {
            const reason = 'shoko_rescan_manifest_invalid';
            shokoRescans.endAttempt({ attemptId: due.attemptId,
              review: true, reason, nowMs: now() });
            return held(reason);
          }
          const result = await processRescan({ item: due });
          if (result?.state === 'linked') {
            requestQueue.wakeRecognitionRecovery({
              requestId: result.requestId, nowMs: now() });
          }
          return result;
        };
        const runRescan = async () => {
          rescanTurn = (rescanTurn + 1) % 4;
          const began = now();
          const first = await inspect(due);
          // Drain normal linked imports in pairs. A hold, dispatch, slow
          // read or shutdown yields immediately. Re-read oldest due work.
          if (first?.state !== 'linked' || closed || now() - began >= 5_000) return first;
          rescanTurn = 0; // This turn already includes oldest-first service.
          const next = shokoRescans.listDue({ nowMs: now(), limit: 1,
            preferUrgent: false })[0];
          return next && next.attemptId !== due.attemptId ? inspect(next) : first;
        };
        if (due && (!preferRecognitionRecovery || !recognitionRecoveries)) return runRescan();
        if (!recognitionRecoveries) return { state: 'idle' };
        let page = recognitionRecoveries.listPending({
          afterAttemptId: recoveryAfterId, limit: 20 });
        if (page.length === 0 && recoveryAfterId !== 0) {
          recoveryAfterId = 0;
          page = recognitionRecoveries.listPending({ limit: 20 });
        }
        const item = page.find((candidate) =>
          !shokoRescans?.isEnrolled(candidate.attemptId) ||
          shokoRescans.getAttemptStatus(candidate.attemptId) === 'review');
        if (!item && page.length > 0) recoveryAfterId = page.at(-1).attemptId;
        if (!item) return due ? runRescan() : { state: 'idle' };
        preferRecognitionRecovery = false;
        recoveryAfterId = item.attemptId;
        const result = await sessionRunners.processRecovery({
          attemptId: item.attemptId });
        if (result?.state === 'recovered') {
          requestQueue.wakeRecognitionRecovery({
            requestId: result.requestId, nowMs: now() });
        }
        return result;
      },
    }) } : {}),
    tickCompletions: () => run({ runOnce: async () => {
      if(bonusWorker)void run(bonusWorker,'bonus').catch(()=>{});
      return runMediaBatch({runOnce:()=>runMediaWorker(completionWorker,completionQueue,'completions')}, async (result) => {
        if (result?.result?.reason === 'media_retired' &&
            Number.isSafeInteger(result.attemptId)) {
          const attempt = acquisitions.getAttempt(result.attemptId);
          if (Number.isSafeInteger(attempt?.requestId)) {
            requestQueue.wakeAfterMediaRetirement({
              requestId: attempt.requestId, nowMs: now() });
          }
        }
      });
    } }, mediaLane('completions')),
    tickPublish: () => run({ runOnce: () => runMediaBatch({runOnce:()=>runMediaWorker(publishWorker,publishQueue,'publishes')}) }, mediaLane('publishes')),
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

