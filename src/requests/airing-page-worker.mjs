// One durable page per explicit tick. The caller supplies the existing paced
// catalogue poll; this worker neither schedules itself nor dispatches media.
export function createAiringPageWorker({ ledger, pollPage, limit = 3 } = {}) {
  if (typeof ledger?.getAiringCursor !== 'function' ||
      typeof ledger?.advanceAiringCursor !== 'function' ||
      typeof pollPage !== 'function' ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
    throw new TypeError('Invalid Airing page worker');
  }
  let busy = false;
  let first = true;
  let retriedDenial = false;
  let deniedThrough = null;
  let mixedRetry = null;
  return {
    async runOnce() {
      if (busy) return { state: 'held', reason: 'poll_in_progress' };
      busy = true;
      const startup = first;
      first = false;
      try {
        // Consume the previous proof before polling. A failed page, replaced
        // worker or discontinuous cursor cannot certify a whole denied cycle.
        const previous = deniedThrough;
        deniedThrough = null;
        const retryDenied = mixedRetry;
        mixedRetry = null;
        const afterId = ledger.getAiringCursor();
        const page = await pollPage({ afterId, limit, ...(retryDenied && !afterId ? {retryDenied} : {}) });
        if (page?.state !== 'page') return page;
        const nextAfterId = page.nextAfterId ?? 0;
        if (!Number.isSafeInteger(nextAfterId) || nextAfterId < 0 ||
            (nextAfterId !== 0 && nextAfterId <= afterId)) {
          return { state: 'held', reason: 'invalid_poll_page' };
        }
        const advance = ledger.advanceAiringCursor({ expectedAfterId: afterId, nextAfterId });
        if (advance.state !== 'advanced') return advance;
        // A full last page is followed by an empty cursor-reset page.
        // Only an uninterrupted run of first-read denials spent no budget.
        const continuous = afterId === 0 || previous === afterId;
        const denied = continuous && page.allReadsDenied === true;
        if (nextAfterId !== 0) {
          if (denied) deniedThrough = nextAfterId;
          return { state: 'page', results: page.results, afterId: nextAfterId };
        }
        const emptyTail = afterId !== 0 && continuous && page.results?.length === 0;
        if (!retriedDenial && !afterId && page.retryDenied) mixedRetry = page.retryDenied;
        const retry = !retriedDenial && (mixedRetry !== null || denied || (emptyTail &&
          ledger.listActiveAirings({ limit: 1, nowMs: page.emptyAtMs }).length > 0));
        retriedDenial = retry;
        // Only an empty initial page can align to a persisted deadline.
        // Never accelerate a completed cycle, cursor reset or denied read.
        if (startup && !afterId && !retry && page.results?.length === 0 &&
            Number.isSafeInteger(page.emptyAtMs) && page.emptyAtMs >= 0) {
          // Wake once for the whole original hourly cohort. Waking at
          // the first deadline can push its later siblings into the next hour.
          const due = ledger.lastAiringInCycleMs?.(page.emptyAtMs, page.emptyAtMs + 3_600_000);
          if (Number.isSafeInteger(due) && due > page.emptyAtMs) {
            return { state: 'page', results: [], afterId: 0, initialDueInMs: due - page.emptyAtMs };
          }
        }
        return { state: 'page', results: page.results, afterId: 0,
          ...(retry ? { continueSoon: true } : {}) };
      } finally { busy = false; }
    },
  };
}
