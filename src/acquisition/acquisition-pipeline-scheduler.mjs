const baseStages = ['tickCompletions', 'tickStarts', 'tickRequests'];
const hasReviewHolds = (result) => [result?.requests, result?.starts,
  result?.completions]
  .some((queue) => Array.isArray(queue?.held) && queue.held.length > 0);

// One paced clock for the three durable acquisition stages. Each queue is
// reviewed before the first tick; unresolved claims stay excluded while
// independent work proceeds.
export function createPipelineScheduler({ pipeline,
  requestSlots = 1, inspectHydration, initialDelayMs = 15_000, stepDelayMs = 15_000,
  failureDelayMs = 5 * 60_000,
  now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (![1,2].includes(requestSlots) || typeof pipeline?.initialize !== 'function' ||
      typeof pipeline.close !== 'function' ||
      baseStages.some((name) => typeof pipeline[name] !== 'function') ||
      typeof now !== 'function' || typeof setTimer !== 'function' ||
      typeof clearTimer !== 'function' ||
      [initialDelayMs, stepDelayMs, failureDelayMs].some((value) =>
        !Number.isSafeInteger(value) || value < 1 || value > 86_400_000)) {
    throw new TypeError('Invalid pipeline scheduler');
  }
  let timer;
  let scheduledDueMs;
  const stages = baseStages;
  let running;
  const pending = new Set();
  let hydrationRead;
  const hydrated = new Set();
  let initialization;
  let stopping;
  let started = false;
  let closed = false;
  let stopped = false;
  let recoveryState = 'not_started';
  let stageIndex = 0;
  let lastResult = null;
  let activeStage = null;
  let lastStage = null;
  let lastFinishedMs = null;
  let requestLastResult = null;
  let requestLastFinishedMs = null;
  const recordFinished = (stage, result) => {
    const finished = now();
    lastResult = result;
    lastStage = stage;
    lastFinishedMs = Number.isSafeInteger(finished) && finished >= 0 ? finished : null;
    if (stage === 'requests') {
      requestLastResult = typeof result?.state === 'string' ? result.state : null;
      requestLastFinishedMs = lastFinishedMs;
    }
  };
  let reviewHeld = false;
  const freshRequests = [];
  const submittedRequests = new Set();
  const metadataRetries = new Map();
  let priorityServed = false;
  let resumeAt;
  // One Start can move into a quiet gap while a saved watch window
  // is ahead of its usual clock. Keep the existing cursor deadline.
  let windowUntilMs=0, startResumeAt, startUsed=false, anotherStart=false;
  let priorityTurns = 0;
  let consecutiveSaves = 0;
  const maxPriorityTurns = 3;
  const retryAfter = new Map();
  let issued=0, reported=0, cursorSettled=0;
  const outstandingPages=new Set();
  let preferReady=true;
  const activePriorities=new Set();
  const requestReady=id=>!activePriorities.has(id)&&!(now()<retryAfter.get(id));
  // An idle cursor may have finished the watch before its original wake.
  // Preserve that opportunity for waiting saves for one step only. This
  // never puts the watch back on the due list or overrides a retry.
  let spareDue=0;
  const earliestRetry=()=>{
    const due=metadataRetries.size?Math.min(...[...metadataRetries].map(
      ([id,due])=>Math.max(due,retryAfter.get(id)??0))):null;
    if(spareDue && now()>=spareDue-45000 && now()<spareDue+stepDelayMs && [...submittedRequests].some(requestReady))
      return Math.min(due??Infinity,spareDue);
    return due;
  };
  const canExpedite = () => !priorityServed && priorityTurns < maxPriorityTurns;
  const recordRequestResult = (result,eligible,borrowed) => {
    if (!Array.isArray(result?.results)) return;
    for (const item of result.results) {
      if (!Number.isSafeInteger(item?.requestId) || item.requestId < 1) continue;
      if(Number.isSafeInteger(item.spareDue) && item.spareDue>now() && item.spareDue<=now()+45000)
        spareDue=item.spareDue;
      if(Number.isSafeInteger(item.windowUntilMs) && item.windowUntilMs<=now()+360_000)
        windowUntilMs=Math.max(windowUntilMs,item.windowUntilMs);
      // A cursor can consume a queued priority. Preserve any later wake.
      if(eligible.has(item.requestId)){
        const index=freshRequests.indexOf(item.requestId);
        if(index>=0)freshRequests.splice(index,1);
        submittedRequests.delete(item.requestId);
        hydrated.delete(item.requestId);
      }
      if (Number.isSafeInteger(item.nextDueMs) && item.nextDueMs >= 0) {
        metadataRetries.set(item.requestId, item.nextDueMs);
        if (metadataRetries.size > 32) {
          const latest = [...metadataRetries].sort((a,b) => b[1]-a[1])[0][0];
          metadataRetries.delete(latest);
        }
      } else metadataRetries.delete(item.requestId);
      if (Number.isSafeInteger(item.continuationDueMs) &&
          item.continuationDueMs <= now() &&
          !freshRequests.includes(item.requestId) && freshRequests.length < 32) {
        freshRequests.push(item.requestId);
      }
    }
    const readyStart=now()<windowUntilMs && requestSlots===2 && !reviewHeld && !retryAfter.has('tickStarts') &&
      result.results.some(x=>x.state==='stopped_observed' && Number.isSafeInteger(x.attemptId) && x.attemptId>0);
    if(startUsed && readyStart)anotherStart=true;
    if (!closed && timer !== undefined) {
      // When three priority turns have used the allowance, spend an
      // otherwise idle gap on the ordinary cursor. Keep the next media
      // deadline and never borrow twice from the same gap.
      if (borrowed || resumeAt !== undefined || startResumeAt!==undefined) return;
      if (requestSlots === 2 && priorityTurns >= maxPriorityTurns &&
          pending.size === 1 && scheduledDueMs > now()+1000 &&
          result.results.some(x=>Number.isSafeInteger(x?.continuationDueMs) &&
            x.continuationDueMs <= now())) {
        resumeAt = scheduledDueMs;
        clearTimer(timer);
        schedule(1000);
        return;
      }
      const metadataDue = earliestRetry();
      const wantedDue = freshRequests.some(requestReady) && canExpedite()
        ? now() + 1_000 : metadataDue;
      if (wantedDue !== null && wantedDue < scheduledDueMs) {
        clearTimer(timer);
        schedule(Math.max(1_000, wantedDue - now()));
        return;
      }
      if(readyStart && !startUsed && scheduledDueMs>now()+1000 && !freshRequests.some(requestReady)){
        startResumeAt=scheduledDueMs;
        clearTimer(timer);
        schedule(1000);
        return;
      }
    }
  };
  const schedule = (delay) => {
    if (closed) return;
    scheduledDueMs = now() + delay;
    timer = setTimer(() => {
      timer = undefined;
      scheduledDueMs = undefined;
      running = tick().finally(() => { running = undefined; });
      return running;
    }, delay);
  };
  const tick = async () => {
    if(startResumeAt!==undefined){
      const due=startResumeAt;
      startResumeAt=undefined;
      startUsed=true;
      activeStage='starts';
      try { lastResult=await pipeline.tickStarts(); }
      catch { retryAfter.set('tickStarts',now()+failureDelayMs);
        lastResult={state:'held',reason:'worker_unavailable'}; }
      recordFinished(activeStage,lastResult);
      activeStage=null;
      schedule(Math.max(1,due-now()));
      return;
    }
    const borrowed = resumeAt !== undefined;
    if(!borrowed && inspectHydration && !hydrationRead && !closed){
      hydrationRead=Promise.resolve().then(inspectHydration).catch(()=>{}).finally(()=>{hydrationRead=undefined});
    }
    // RSS and metadata workers update durable due times outside this scheduler.
    // Refresh the small earliest-deadline page during a live run, not only startup.
    if (!borrowed && pending.size<requestSlots && typeof pipeline.listMetadataRetries === 'function') {
      try {
        const rows = pipeline.listMetadataRetries();
        metadataRetries.clear();
        for (const row of rows.slice(0, 32)) {
          if (Number.isSafeInteger(row.requestId) && row.requestId > 0 &&
              Number.isSafeInteger(row.nextDueMs) && row.nextDueMs >= 0) {
            metadataRetries.set(row.requestId, row.nextDueMs);
          }
        }
      } catch { /* Existing recorded deadlines remain the fallback. */ }
    }
    for(const [key,until] of retryAfter)if(until<=now())retryAfter.delete(key);
    const dueMetadataId = [...metadataRetries].find(([id, due]) => requestReady(id) && due <= now())?.[0];
    const readyId=freshRequests.find(id=>requestReady(id)&&hydrated.has(id));
    const freshId=freshRequests.find(id=>requestReady(id)&&submittedRequests.has(id)&&!hydrated.has(id));
    const submittedId=preferReady ? readyId??freshId : freshId??readyId;
    // The durable due list includes pack continuations. Treat it and
    // recovered work as one lane, never two votes against a fresh save.
    // Give new saves three turns per waiting continuation, retaining the
    // independent cursor slot below for work absent from either list.
    const dueId = dueMetadataId ?? freshRequests.find(id => requestReady(id)&&!submittedRequests.has(id));
    const pendingId = consecutiveSaves >= maxPriorityTurns && dueId !== undefined ? dueId : submittedId ?? dueId;
    // A request page contains just one item in production. Reserve a
    // durable cursor turn even during uninterrupted priority submissions.
    const prioritized = priorityTurns < maxPriorityTurns && pending.size < requestSlots && pendingId !== undefined &&
      (!priorityServed || stages[stageIndex] === 'tickRequests');
    const stage = borrowed || prioritized ? 'tickRequests' : stages[stageIndex];
    const priorityRequestId = prioritized ? pendingId : null;
    if (priorityRequestId !== null) {
      if(submittedRequests.has(priorityRequestId))preferReady=!hydrated.has(priorityRequestId);
      consecutiveSaves = submittedRequests.has(priorityRequestId) ? Math.min(maxPriorityTurns,consecutiveSaves+1) : 0;
      const index = freshRequests.indexOf(priorityRequestId);
      if (index >= 0) freshRequests.splice(index, 1);
      submittedRequests.delete(priorityRequestId);
      hydrated.delete(priorityRequestId);
    }
    if (priorityRequestId !== null) metadataRetries.delete(priorityRequestId);
    const extraTurn = prioritized && stages[stageIndex] !== 'tickRequests';
    if (!borrowed && !extraTurn) stageIndex = (stageIndex + 1) % stages.length;
    priorityServed = borrowed || extraTurn;
    activeStage = stage.slice(4).toLowerCase();
    const used=stage==='tickStarts' && startUsed;
    // A second Add might settle before the original Start slot. In
    // that case keep one slot outstanding until the next quiet turn.
    const carry=used && anotherStart && !reviewHeld && !retryAfter.has(stage);
    if(used){startUsed=carry;anotherStart=false;}
    const coolingDown = (used && !carry) || priorityRequestId===null && now() < retryAfter.get(stage);
    try {
      if (coolingDown) {
        // The ordinary cursor can cool without suppressing independent saves.
        if(stage==='tickRequests')priorityTurns=0;
      } else if (stage === 'tickRequests' && pending.size >= requestSlots) {
        // The detached lane is still working; this rotation is not a result.
      } else if (stage === 'tickRequests') {
        priorityTurns = prioritized ? priorityTurns+1 : 0;
        const eligible=new Set(freshRequests);
        outstandingPages.add(eligible);
        const sequence=++issued;
        if(priorityRequestId!==null)activePriorities.add(priorityRequestId);
        const report=result=>{
          if(priorityRequestId===null)cursorSettled=Math.max(cursorSettled,sequence);
          if(sequence<reported)return;
          reported=sequence;
          recordFinished('requests',result);
        };
        const task = Promise.resolve().then(() => pipeline[stage](
          priorityRequestId === null ? undefined : { priorityRequestId }))
          .then((result) => { report(result); recordRequestResult(result,eligible,borrowed); })
          .catch(() => {
            if(priorityRequestId===null&&sequence<cursorSettled)return;
            retryAfter.set(priorityRequestId??stage,now()+failureDelayMs);
            if(priorityRequestId!==null && !freshRequests.includes(priorityRequestId) && freshRequests.length<32)
              freshRequests.push(priorityRequestId);
            report({state:'held',reason:'worker_unavailable'});
          })
          .finally(() => { outstandingPages.delete(eligible); activePriorities.delete(priorityRequestId); pending.delete(task); });
        pending.add(task);
      } else {
        lastResult = await pipeline[stage](priorityRequestId === null
          ? undefined : { priorityRequestId });
      }
    }
    catch { retryAfter.set(stage,now()+failureDelayMs);
      lastResult = { state: 'held', reason: 'worker_unavailable' }; }
    if (!coolingDown && stage !== 'tickRequests') recordFinished(activeStage, lastResult);
    activeStage = null;
    if (borrowed) {
      const delay = Math.max(1, resumeAt - now());
      resumeAt = undefined;
      schedule(delay);
      return;
    }
    // Recheck unresolved claims after a complete stage cycle.
    if (!extraTurn && stageIndex === 0 && reviewHeld) {
      try {
        const checked = await pipeline.initialize();
        reviewHeld = checked?.state !== 'reconciled' || hasReviewHolds(checked);
      } catch { reviewHeld = true; }
      recoveryState = reviewHeld ? 'waiting_with_review' : 'waiting';
    }
    const finished = now();
    // A durable worker may hold one target while later targets remain ready.
    // Reserve the longer backoff for an actual worker failure.
    const nextMetadataMs = earliestRetry();
    const metadataDelayMs = nextMetadataMs === null ? stepDelayMs :
      Math.max(1_000, nextMetadataMs - finished);
    schedule(priorityTurns >= maxPriorityTurns ? stepDelayMs : Math.min(stepDelayMs,
      freshRequests.some(requestReady) && !priorityServed ? 1_000 :
        nextMetadataMs !== null && nextMetadataMs <= finished &&
        !priorityServed ? 1_000 : metadataDelayMs));
  };
  const scheduleRecovery = () => {
    if (closed) return;
    timer = setTimer(() => {
      timer = undefined;
      return reconcile().catch(() => {});
    }, failureDelayMs);
  };
  const reconcile = () => {
    recoveryState = 'reconciling';
    initialization = (async () => {
      try {
        const result = await pipeline.initialize();
        reviewHeld = result?.state === 'reconciled' && hasReviewHolds(result);
        recoveryState = result?.state === 'reconciled'
          ? reviewHeld ? 'waiting_with_review' : 'waiting' : 'reconciliation_held';
        if (result?.state === 'reconciled') {
          let unvisited = [];
          try { unvisited = pipeline.listUnvisited?.() ?? []; }
          catch { /* The ordinary cursor still owns fresh work. */ }
          for (const id of unvisited) {
            if (freshRequests.length >= 32) break;
            if (Number.isSafeInteger(id) && id>0 && !freshRequests.includes(id)) {
              freshRequests.splice(submittedRequests.size,0,id);
              submittedRequests.add(id);
            }
          }
          if (Array.isArray(result.resumedRequests)) {
            for (const id of result.resumedRequests) {
              if (Number.isSafeInteger(id) && id > 0 &&
                  !freshRequests.includes(id) && freshRequests.length < 32) {
                freshRequests.push(id);
              }
            }
          }
          if (typeof pipeline.listMetadataRetries === 'function') {
            for (const row of pipeline.listMetadataRetries()) {
              if (Number.isSafeInteger(row.requestId) && row.requestId > 0 &&
                  Number.isSafeInteger(row.nextDueMs) && row.nextDueMs >= 0) {
                metadataRetries.set(row.requestId, row.nextDueMs);
              }
            }
          }
          const soonest = metadataRetries.size > 0
            ? Math.min(...metadataRetries.values()) : null;
          schedule(freshRequests.length > 0 ? 1_000 : soonest === null
            ? initialDelayMs : Math.min(initialDelayMs,
              Math.max(1_000, soonest - now())));
        }
        else scheduleRecovery();
        return result;
      } catch (error) {
        recoveryState = 'reconciliation_failed';
        scheduleRecovery();
        throw error;
      }
    })();
    return initialization;
  };
  return {
    wakeRequest(requestId, ready = false) {
      if (!Number.isSafeInteger(requestId) || requestId < 1) {
        throw new TypeError('Invalid fresh request ID');
      }
      if (closed) return;
      for(const page of outstandingPages)page.delete(requestId);
      const queued = freshRequests.indexOf(requestId);
      if (ready && hydrated.size<32) hydrated.add(requestId);
      if (submittedRequests.has(requestId)) return;
      if (queued >= 0) freshRequests.splice(queued, 1);
      // FIFO among submissions, ahead of recovered continuations. Overflow
      // stays in the durable queue, never evicts an earlier submission.
      if (submittedRequests.size >= 32) return;
      if (freshRequests.length >= 32) freshRequests.pop();
      freshRequests.splice(submittedRequests.size,0,requestId);
      submittedRequests.add(requestId);
      // A new save takes precedence over an unspent early Start.
      if (timer !== undefined && startResumeAt !== undefined) {
        const due = startResumeAt;
        startResumeAt = undefined;
        clearTimer(timer);
        schedule(Math.max(1, due - now()));
      }
      metadataRetries.delete(requestId);
      if (timer !== undefined && recoveryState.startsWith('waiting') &&
          canExpedite() && scheduledDueMs > now()+1_000) {
        clearTimer(timer);
        schedule(1_000);
      }
    },
    start() {
      if (started || closed) throw new Error('Pipeline scheduler already started or stopped');
      started = true;
      return reconcile();
    },
    stop() {
      if (!stopping) {
        closed = true;
        // Stop admission before draining a live batch; its active claim keeps
        // the ledgers open until pipeline.close() below finishes shutdown.
        if (typeof pipeline.beginShutdown === 'function') pipeline.beginShutdown();
        if (timer !== undefined) clearTimer(timer);
        timer = undefined;
        stopping = (async () => {
          if (initialization) await Promise.allSettled([initialization]);
          if (running) await Promise.allSettled([running]);
          await Promise.allSettled([...pending,hydrationRead]);
          await pipeline.close();
          stopped = true;
        })();
      }
      return stopping;
    },
    getLastResult() { return lastResult; },
    getStatus() {
      return { state: stopped ? 'stopped' : closed ? 'stopping' :
        activeStage || pending.size ? 'running' : recoveryState,
      activeStage: activeStage ?? (pending.size ? 'requests' : null), lastStage,
      lastResult: typeof lastResult?.state === 'string'
        ? lastResult.state : null,
      lastFinishedMs,
      requestLane: { state: pending.size ? 'running' : 'idle',
        lastResult: requestLastResult, lastFinishedMs: requestLastFinishedMs } };
    },
  };
}
