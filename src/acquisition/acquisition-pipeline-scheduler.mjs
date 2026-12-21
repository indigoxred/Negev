const baseStages = ['tickCompletions', 'tickPublish', 'tickStarts', 'tickRequests'];
const hasReviewHolds = (result) => [result?.requests, result?.starts,
  result?.completions, result?.publishes]
  .some((queue) => Array.isArray(queue?.held) && queue.held.length > 0);

// One paced clock for the four durable acquisition stages. Each queue is
// reviewed before the first tick; unresolved claims stay excluded while
// independent work proceeds. A slow legacy read has its own tracked worker
// while this same clock keeps turning. The clock has no provider credentials.
export function createPipelineScheduler({ pipeline,
  initialDelayMs = 15_000, stepDelayMs = 15_000,
  failureDelayMs = 5 * 60_000,
  now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (typeof pipeline?.initialize !== 'function' ||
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
  const stages = pipeline.tickRecovery
    ? ['tickCompletions', 'tickPublish', 'tickRecovery',
      'tickStarts', 'tickRequests'] : baseStages;
  let running;
  let requestRunning;
  const backgroundMediaTasks = new Map();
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
  let priorityTurns = 0;
  const retryAfter = new Map();
  const canExpedite = () => !priorityServed && priorityTurns < stages.length - 1;
  const recordRequestResult = (result) => {
    if (!Array.isArray(result?.results)) return;
    for (const item of result.results) {
      if (!Number.isSafeInteger(item?.requestId) || item.requestId < 1) continue;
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
    if (!closed && timer !== undefined) {
      const metadataDue = metadataRetries.size > 0
        ? Math.min(...metadataRetries.values()) : null;
      const wantedDue = freshRequests.length > 0 && canExpedite()
        ? now() + 1_000 : metadataDue;
      if (wantedDue !== null && wantedDue < scheduledDueMs) {
        clearTimer(timer);
        schedule(Math.max(1_000, wantedDue - now()));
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
    // RSS and metadata workers update durable due times outside this scheduler.
    // Refresh the small earliest-deadline page during a live run, not only startup.
    if (typeof pipeline.listMetadataRetries === 'function') {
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
    const dueMetadataId = [...metadataRetries].find(([, due]) => due <= now())?.[0];
    const submittedId = freshRequests.find(id => submittedRequests.has(id));
    const pendingId = submittedId ?? dueMetadataId ?? freshRequests[0];
    // A request page contains just one item in production. Reserve a
    // durable cursor turn even during uninterrupted priority submissions.
    const prioritized = priorityTurns < stages.length - 1 && !requestRunning && pendingId !== undefined &&
      (!priorityServed || stages[stageIndex] === 'tickRequests');
    const stage = prioritized ? 'tickRequests' : stages[stageIndex];
    const priorityRequestId = prioritized ? pendingId : null;
    if (priorityRequestId !== null) {
      const index = freshRequests.indexOf(priorityRequestId);
      if (index >= 0) freshRequests.splice(index, 1);
      submittedRequests.delete(priorityRequestId);
    }
    if (priorityRequestId !== null) metadataRetries.delete(priorityRequestId);
    const extraTurn = prioritized && stages[stageIndex] !== 'tickRequests';
    if (!extraTurn) stageIndex = (stageIndex + 1) % stages.length;
    priorityServed = extraTurn;
    activeStage = stage.slice(4).toLowerCase();
    const backgroundMedia = stage === 'tickPublish' && pipeline.backgroundPublish === true ||
      pipeline.backgroundLegacyMedia === true && (stage === 'tickCompletions' || stage === 'tickPublish');
    const coolingDown = now() < retryAfter.get(stage);
    try {
      if (coolingDown) {
        // A thrown provider failure backs off this stage alone.
      } else if (stage === 'tickRequests' && requestRunning) {
        // The detached lane is still working; this rotation is not a result.
      } else if (stage === 'tickRequests') {
        priorityTurns = prioritized ? priorityTurns+1 : 0;
        requestRunning = Promise.resolve().then(() => pipeline[stage](
          priorityRequestId === null ? undefined : { priorityRequestId }))
          .then((result) => { recordFinished('requests', result); recordRequestResult(result); })
          .catch(() => { recordFinished('requests', { state: 'held',
            reason: 'worker_unavailable' }); })
          .finally(() => { requestRunning = undefined; });
      } else if (backgroundMedia) {
        const name = activeStage;
        if (!backgroundMediaTasks.has(name)) {
          const task = Promise.resolve().then(() => pipeline[stage]())
            .then(result => recordFinished(name, result))
            .catch(() => recordFinished(name, { state: 'held', reason: 'worker_unavailable' }))
            .finally(() => backgroundMediaTasks.delete(name));
          backgroundMediaTasks.set(name, task);
        }
      } else {
        lastResult = await pipeline[stage](priorityRequestId === null
          ? undefined : { priorityRequestId });
      }
    }
    catch { retryAfter.set(stage,now()+failureDelayMs);
      lastResult = { state: 'held', reason: 'worker_unavailable' }; }
    if (!coolingDown && stage !== 'tickRequests' && !backgroundMedia) recordFinished(activeStage, lastResult);
    activeStage = null;
    // Retry unresolved crash claims after a complete stage cycle. Their
    // queue rows stay excluded, but they cannot stall independent work.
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
    const nextMetadataMs = metadataRetries.size > 0
      ? Math.min(...metadataRetries.values()) : null;
    const metadataDelayMs = nextMetadataMs === null ? stepDelayMs :
      Math.max(1_000, nextMetadataMs - finished);
    schedule(priorityTurns >= stages.length - 1 ? stepDelayMs : Math.min(stepDelayMs,
      freshRequests.length > 0 && !priorityServed ? 1_000 :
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
    wakeRequest(requestId) {
      if (!Number.isSafeInteger(requestId) || requestId < 1) {
        throw new TypeError('Invalid fresh request ID');
      }
      if (closed) return;
      const queued = freshRequests.indexOf(requestId);
      if (submittedRequests.has(requestId)) return;
      if (queued >= 0) freshRequests.splice(queued, 1);
      // FIFO among submissions, ahead of recovered continuations. Overflow
      // stays in the durable queue, never evicts an earlier submission.
      if (submittedRequests.size >= 32) return;
      if (freshRequests.length >= 32) freshRequests.pop();
      freshRequests.splice(submittedRequests.size,0,requestId);
      submittedRequests.add(requestId);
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
          if (requestRunning) await Promise.allSettled([requestRunning]);
          await Promise.allSettled(backgroundMediaTasks.values());
          await pipeline.close();
          stopped = true;
        })();
      }
      return stopping;
    },
    getLastResult() { return lastResult; },
    getStatus() {
      const backgroundStage = backgroundMediaTasks.keys().next().value;
      return { state: stopped ? 'stopped' : closed ? 'stopping' :
        activeStage || backgroundStage || requestRunning ? 'running' : recoveryState,
      activeStage: activeStage ?? backgroundStage ?? (requestRunning ? 'requests' : null), lastStage,
      lastResult: typeof lastResult?.state === 'string'
        ? lastResult.state : null,
      lastFinishedMs,
      requestLane: { state: requestRunning ? 'running' : 'idle',
        lastResult: requestLastResult, lastFinishedMs: requestLastFinishedMs } };
    },
  };
}
