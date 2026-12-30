import { createHash } from 'node:crypto';
import { readBoundedText, readBoundedTexts, cancelResponseBody, fetchResponsesOrCancel } from '../http/bounded-response.mjs';
import { mapSonarrOwnership } from './sonarr-ownership-map.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const MAP_URL = 'https://github.com/cplieger/animap/releases/latest/download/animap.json';
const CHECKSUM_URL = `${MAP_URL}.sha256`;
const MAX_MAP_BYTES = 30_000_000;
const MAX_SONARR_BYTES = 5_000_000;
const MAP_CACHE_MS = 24 * 60 * 60_000;
const MAX_MAP_AGE_MS = 14 * 24 * 60 * 60_000;
const OWNERSHIP_FRESH_MS = 2 * 60_000;
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/sonarr-ownership-guard');

// A temporary, fail-closed cutover guard. No requests or torrent starts may
// use a stale Sonarr observation. The map is a versioned public release; the
// Sonarr API key stays in memory and is sent only to the configured LAN host.
export function createSonarrOwnershipGuard({ sonarrBaseUrl, sonarrApiKey,
  fetchImpl = fetch, now = Date.now } = {}) {
  let base;
  try { base = new URL(sonarrBaseUrl); } catch { /* Rejected below. */ }
  if (!base || base.protocol !== 'http:' || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash ||
      sonarrBaseUrl !== base.origin ||
      typeof sonarrApiKey !== 'string' || !/^[a-zA-Z0-9]{16,128}$/.test(sonarrApiKey) ||
      typeof fetchImpl !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid Sonarr ownership guard');
  }
  let cachedMap = null;
  let mapCheckedMs = null;
  let observation = null;
  let pending = null;
  const readMap = async (time) => {
    if (cachedMap && mapCheckedMs <= time && mapCheckedMs + MAP_CACHE_MS > time && Date.parse(cachedMap.generated_at) + MAX_MAP_AGE_MS > time) return cachedMap;
    const [mapResponse, digestResponse] = await fetchResponsesOrCancel([
      () => fetchImpl(MAP_URL, { signal: AbortSignal.timeout(20_000),
        headers: { Accept: 'application/json' } }),
      () => fetchImpl(CHECKSUM_URL, { signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'text/plain' } }),
    ]);
    if (mapResponse.status !== 200 || digestResponse.status !== 200) {
      await Promise.all([cancelResponseBody(mapResponse),cancelResponseBody(digestResponse)]);
      throw new Error('Ownership map unavailable');
    }
    const [raw, checksum] = await readBoundedTexts([
      [mapResponse, MAX_MAP_BYTES], [digestResponse, 256],
    ]);
    const expected = /^([0-9a-f]{64})\s+\*?animap\.json\s*$/i.exec(checksum)?.[1];
    if (!expected || createHash('sha256').update(raw).digest('hex') !==
        expected.toLowerCase()) throw new Error('Ownership map checksum mismatch');
    const map = JSON.parse(raw);
    const generatedMs = Date.parse(map?.generated_at);
    const finished = now();
    if (map?.version !== 2 || !Number.isSafeInteger(generatedMs) ||
        generatedMs > time + 24 * 60 * 60_000 ||
        generatedMs + MAX_MAP_AGE_MS <= time || !Number.isSafeInteger(finished) ||
        finished < time || generatedMs + MAX_MAP_AGE_MS <= finished) {
      throw new Error('Ownership map stale or unsupported');
    }
    cachedMap = map;
    mapCheckedMs = time;
    return map;
  };
  const refresh = ({ force = true } = {}) => {
    if (pending) return pending;
    const time = now();
    if (!force && observation && Number.isSafeInteger(time) && observation.checkedMs <= time &&
        Date.parse(cachedMap?.generated_at) + MAX_MAP_AGE_MS > time &&
        observation.checkedMs + 30_000 > time) {
      return Promise.resolve({ state: 'ready',
        monitoredSeries: observation.monitoredSeries,
        blockedTitles: observation.ownedAnidbIds.size });
    }
    pending = (async () => {
      observation = null;
      if (!Number.isSafeInteger(time) || time < 0) {
        return held('sonarr_ownership_unavailable');
      }
      let map;
      try { map = await readMap(time); }
      catch (error) { return heldAfter(error, 'ownership_map_unavailable'); }
      let series;
      try {
        const response = await fetchImpl(`${base.origin}/api/v3/series`, {
          signal: AbortSignal.timeout(8_000), redirect: 'manual',
          headers: { 'X-Api-Key': sonarrApiKey,
            Accept: 'application/json' },
        });
        if (response.status !== 200) { await cancelResponseBody(response); throw new Error('Sonarr unavailable'); }
        series = JSON.parse(await readBoundedText(response, MAX_SONARR_BYTES));
      } catch (error) { return heldAfter(error, 'sonarr_ownership_unavailable'); }
      const mapped = mapSonarrOwnership(map, series);
      if (mapped.state !== 'ready') return mapped;
      const finished = now();
      if (!Number.isSafeInteger(finished) || finished < time ||
          time + OWNERSHIP_FRESH_MS <= finished ||
          Date.parse(map.generated_at) + MAX_MAP_AGE_MS <= finished) {
        return held('sonarr_ownership_unavailable');
      }
      observation = { ...mapped, checkedMs: time };
      return { state: 'ready', monitoredSeries: mapped.monitoredSeries,
        blockedTitles: mapped.ownedAnidbIds.size };
    })().finally(() => { pending = null; });
    return pending;
  };
  return {
    refresh,
    status(anidbId) {
      const time = now();
      if (!validId(anidbId) || !observation || !Number.isSafeInteger(time) ||
          observation.checkedMs > time || Date.parse(cachedMap?.generated_at) + MAX_MAP_AGE_MS <= time ||
          observation.checkedMs + OWNERSHIP_FRESH_MS <= time) {
        return 'unavailable';
      }
      if (!observation.knownAnidbIds.has(anidbId)) return 'unmapped';
      return observation.ownedAnidbIds.has(anidbId) ? 'owned' : 'eligible';
    },
  };
}
