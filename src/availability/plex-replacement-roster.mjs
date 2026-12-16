import { createHash } from 'node:crypto';
import { parsePlexCardParts } from './plex-item-parts.mjs';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';

const pageSize = 500;
const maximumCards = 25_000;
const episodeGuid = /^tv\.plex\.agents\.custom\.shoko:\/\/episode\/e([1-9]\d*)(?:p[1-9]\d*)?$/;
const showGuid = /^tv\.plex\.agents\.custom\.shoko:\/\/show\/([1-9]\d*)$/;
const integer = value => {
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};
const unavailable = () => ({ state: 'unavailable' });

export const replacementCardTopology = item => JSON.stringify([item.guid, item.grandparentGuid,
  item.Media.map(media => [media.id ?? null, media.Part.map(part => [part.id, part.file, part.size])])]);

// Replacement is uncommon. Read current identity metadata across the whole
// authorized section. Media topology is used only for the relevant cards,
// and the bulk read never asks Plex to check every physical file.
export async function readPlexReplacementRoster({ baseUrl, token, libraryId, identity,
  fetchImpl = fetch, signal = AbortSignal.timeout(16_000), includeParts = false }) {
  const targets = new Set([
    ...identity.tmdbEpisodeIds.map(id => 'tmdb://' + id),
    ...identity.tvdbEpisodeIds.map(id => 'tvdb://' + id),
  ]);
  const candidates = [];
  const unattributed = [];
  const parts = [];
  const cohort = [];
  const seen = new Set();
  const hash = createHash('sha256');
  let total = null, section = null;
  try {
    const base = new URL(baseUrl);
    if (base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
        !['http:', 'https:'].includes(base.protocol)) return unavailable();
    for (let offset = 0; total === null || offset < total; offset += pageSize) {
      const url = new URL('/library/sections/' + libraryId + '/all', base);
      url.search = `type=4&sort=addedAt%3Adesc&includeMedia=${includeParts ? 1 : 0}&includeGuids=1`;
      const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal,
        headers: { 'X-Plex-Token': token, Accept: 'application/json',
          'X-Plex-Container-Start': String(offset), 'X-Plex-Container-Size': String(pageSize) } });
      if (response.status !== 200) {
        await cancelResponseBody(response);
        return unavailable();
      }
      const { MediaContainer: page } = await readBoundedJson(response, 2_500_000);
      const currentTotal = integer(page?.totalSize);
      const rows = page?.Metadata ?? (currentTotal === 0 ? [] : null);
      if (integer(page?.librarySectionID) !== libraryId || integer(page?.offset) !== offset ||
          typeof page?.librarySectionUUID !== 'string' || !page.librarySectionUUID ||
          section !== null && page.librarySectionUUID !== section ||
          currentTotal === null || currentTotal > maximumCards || total !== null && currentTotal !== total ||
          !Array.isArray(rows) || integer(page.size) !== rows.length ||
          rows.length !== Math.min(pageSize, currentTotal - offset)) return unavailable();
      total = currentTotal;
      section = page.librarySectionUUID;
      for (const row of rows) {
        const key = integer(row?.ratingKey);
        const episode = integer(episodeGuid.exec(row?.guid)?.[1]);
        const show = integer(showGuid.exec(row?.grandparentGuid)?.[1]);
        const external = row?.Guid ?? [];
        if (!key || seen.has(key) || !show || row.type !== 'episode' ||
            row.librarySectionID != null && integer(row.librarySectionID) !== libraryId ||
            !Array.isArray(external) || external.length > 20 ||
            external.some(entry => typeof entry?.id !== 'string' || entry.id.length > 256) ||
            !episode && !/^local:\/\/[1-9]\d*$/.test(row.guid)) return unavailable();
        seen.add(key);
        const guids = external.map(entry => entry.id).sort();
        const matching = episode === identity.shokoEpisodeId || guids.some(guid => targets.has(guid));
        const disputed=identity.reviewedExclusions?.some(x=>x.library===libraryId&&x.rating===key);
        if (matching&&!disputed) candidates.push(key);
        // Shoko Relay can place a file on another canonical episode card in
        // the same show. Verify its physical parts before excluding that card.
        else if (disputed || !episode || show === identity.shokoSeriesId) {
          unattributed.push(key);
          if (includeParts) {
            const card = parsePlexCardParts({ item: row, containerLibraryId: libraryId,
              ratingKey: key, expectedType: 'episode', libraryId });
            if (card.state !== 'ok' || !card.parts.length || card.parts.length > 10) return unavailable();
            // Include version membership, even when several single-file
            // versions appear on one card. Provider checkFiles is separate.
            const topology = replacementCardTopology(row);
            cohort.push([key, guids, topology]);
            for (const { partId, plexPath, size } of card.parts) {
              parts.push({ libraryId, ratingKey: key, partId, plexPath, size,
                cardPartCount: card.parts.length, topology });
            }
          }
        }
        // Every page is validated, and any change to the complete roster or
        // the relevant versions invalidates persisted physical exclusions.
        hash.update(JSON.stringify([key, row.guid, show, guids]));
      }
      if (candidates.length > 20) return unavailable();
    }
    return { state: 'complete', keys: candidates, unattributed, ...(includeParts ? {
      parts: parts.sort((a, b) => a.ratingKey - b.ratingKey || a.partId - b.partId),
      cohort: createHash('sha256').update(JSON.stringify([section,
        cohort.sort((a, b) => a[0] - b[0])])).digest('hex'),
    } : {}), fingerprint: hash.update(section).digest('hex') };
  } catch {
    return unavailable();
  }
}
