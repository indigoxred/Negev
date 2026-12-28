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
  const updateOffsets = sources.map(() => 0);
  const updateTurns = sources.map(() => 0);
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
    const added = !arrival && visits[current] % recentEvery === 0;
    const eligible = burst || (!arrival && !added);
    if (eligible) updateTurns[current]++;
    const updated = recentEvery >= 4 && eligible &&
      updateTurns[current] % (recentEvery - 1) === Math.floor(recentEvery / 2);
    const action = burst || updated || added ? tickRecent : tickPage;
    const offsets = updated ? updateOffsets : recentOffsets;
    const input = updated ? { ...source, updated: true, offset: offsets[current] } :
      burst ? { ...source, offset: offsets[current] } : source;
    inFlight = Promise.resolve().then(() => action(input));
    try {
      const result = await inFlight;
      if ((burst || updated) && result?.state === 'page_indexed') {
        offsets[current] = result.nextOffset === 0 ? 0 :
          offsets[current] >= 10 ? 0 : offsets[current] + 5;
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
