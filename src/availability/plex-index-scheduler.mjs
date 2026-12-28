import { heldReporter } from '../runtime/held-diagnostics.mjs';
import { createTimerLoop } from '../runtime/timer-loop.mjs';
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('availability/plex-index-scheduler');

// Opt-in, single-flight scheduler. It starts after one full interval, never
// reads more than one bounded page per tick, and periodically revisits the
// newest page so a long backfill does not hide a new Plex arrival for days.
export function createPlexIndexScheduler({ sections, tickPage, tickRecent,
  intervalMs = 60_000, recentEvery = 10,
  hasRecentArrival = () => false, burstIntervalMs = 15_000 } = {}) {
  if (!sections || !['episode', 'movie'].every((kind) =>
    Array.isArray(sections[kind]) && sections[kind].length <= 20 &&
    sections[kind].every(validId) &&
    new Set(sections[kind]).size === sections[kind].length) ||
      sections.episode.length + sections.movie.length === 0 ||
      typeof tickPage !== 'function' || typeof tickRecent !== 'function' ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 15_000 ||
      intervalMs > 300_000 ||
      typeof hasRecentArrival !== 'function' ||
      !Number.isSafeInteger(burstIntervalMs) || burstIntervalMs < 15_000 ||
      burstIntervalMs > intervalMs ||
      !Number.isSafeInteger(recentEvery) || recentEvery < 2 || recentEvery > 100) {
    throw new TypeError('Invalid Plex index scheduler');
  }
  const sources = [
    ...sections.episode.map((libraryId) => ({ kind: 'episode', libraryId })),
    ...sections.movie.map((libraryId) => ({ kind: 'movie', libraryId })),
  ];
  let inFlight;
  let closed = false;
  let position = 0;
  const visits = sources.map(() => 0);
  const recentOffsets = sources.map(() => 0);
  const burstVisits = sources.map(() => 0);
  const runOnce = async () => {
    if (closed) return held('scheduler_closed');
    if (inFlight) return held('scheduler_busy');
    const current = position;
    const source = sources[current];
    position = (position + 1) % sources.length;
    const arrival = hasRecentArrival();
    // Reserve a full sweep/retry turn after three burst pages per source.
    const burst = arrival && ++burstVisits[current] % 4 !== 0;
    if (!arrival) burstVisits[current] = 0;
    if (!burst) visits[current]++;
    // A rematch can keep its old addedAt. Reuse one ordinary page turn
    // midway between new-card visits, never the reserved burst retry.
    const updated = !arrival && recentEvery >= 4 && visits[current] % recentEvery === Math.floor(recentEvery / 2);
    const action = burst || updated || (!arrival && visits[current] % recentEvery === 0) ? tickRecent : tickPage;
    const input = burst ? { ...source, offset: recentOffsets[current] } : updated ? { ...source, updated: true } : source;
    inFlight = Promise.resolve().then(() => action(input));
    try {
      const result = await inFlight;
      if (burst && result?.state === 'page_indexed') {
        recentOffsets[current] = result.nextOffset === 0 ? 0 :
          recentOffsets[current] >= 10 ? 0 : recentOffsets[current] + 5;
      }
      return result;
    }
    catch (error) { return heldAfter(error, 'plex_index_unavailable'); }
    finally { inFlight = null; }
  };
  const nextDelay = () => (hasRecentArrival() ? burstIntervalMs : intervalMs);
  const loop = createTimerLoop({ failureDelayMs: intervalMs,
    run: async () => { await runOnce(); return nextDelay(); } });
  const close = async () => {
    closed = true;
    await loop.close();
    if (inFlight) await Promise.allSettled([inFlight]);
  };
  return {
    runOnce,
    start() { if (!closed) loop.start(nextDelay()); },
    close,
    stop: close,
  };
}
