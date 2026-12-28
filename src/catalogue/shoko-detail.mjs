import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';

const SERIES_TYPES = new Set(['TV', 'TVSeries', 'TVShort', 'OVA', 'TVSpecial', 'Web', 'Other']);

export async function readJson(url, apiKey, fetchImpl, timeoutMs, maxBytes = 2_000_000) {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) await cancelResponseBody(response);
    if (response.status !== 200) return { status: response.status };
    return { status: 200, value: await readBoundedJson(response, maxBytes) };
  } catch { return { status: 0 }; }
}

function normalizeEpisode(item, anidbId) {
  if (!Number.isSafeInteger(item?.ID) || item.ID <= 0 || item.AnimeID !== anidbId ||
      !Number.isSafeInteger(item.EpisodeNumber) || item.EpisodeNumber <= 0 ||
      typeof item.Type !== 'string' || typeof item.Title !== 'string' ||
      (item.AirDate != null && typeof item.AirDate !== 'string')) return null;
  return { id: item.ID, number: item.EpisodeNumber, type: item.Type,
    title: item.Title, airDate: item.AirDate ?? null };
}

export async function readAniDbEpisode({ baseUrl, apiKey, anidbId, episodeId,
  fetchImpl = fetch, timeoutMs = 10_000 }) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || typeof apiKey !== 'string' || !apiKey ||
      ![anidbId, episodeId].every(id => Number.isSafeInteger(id) && id > 0) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw new TypeError('Invalid AniDB episode lookup');
  const response = await readJson(new URL(`/api/v3/Episode/AniDB/${episodeId}`, base),
    apiKey, fetchImpl, timeoutMs, 100_000);
  if (response.status !== 200) return null;
  const episode = normalizeEpisode(response.value, anidbId);
  return episode?.id === episodeId ? episode : { state: 'invalid' };
}

// Reads only metadata Shoko already has. An unowned title normally has no
// detail row; this function never invokes Shoko's metadata refresh action.
export async function loadAniDbDetail({
  baseUrl, apiKey, anidbId, page = 1, pageSize = 100,
  fetchImpl = fetch, timeoutMs = 10_000, reportMissingTitle = false,
}) {
  if (!Number.isSafeInteger(anidbId) || anidbId <= 0 ||
      !Number.isSafeInteger(page) || page < 1 || page > 1000 ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
      typeof apiKey !== 'string' || !apiKey ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      typeof reportMissingTitle !== 'boolean') {
    throw new TypeError('Invalid AniDB detail request');
  }
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Shoko base URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new TypeError('Invalid Shoko base URL');
  }

  const detailUrl = new URL(`/api/v3/Series/AniDB/${anidbId}`, base);
  const detail = await readJson(detailUrl, apiKey, fetchImpl, timeoutMs);
  if (detail.status === 404) return { state: 'detail_pending', anidbId,
    ...(reportMissingTitle ? { titleMissing: true } : {}) };
  if (detail.status !== 200) return { state: 'unavailable' };
  const anime = detail.value;
  if (anime?.ID !== anidbId || typeof anime.Title !== 'string' || !anime.Title.trim()) {
    return { state: 'unavailable' };
  }
  if ((anime.AirDate != null && typeof anime.AirDate !== 'string') ||
      (anime.EndDate != null && typeof anime.EndDate !== 'string') ||
      (anime.EpisodeCount != null && (!Number.isSafeInteger(anime.EpisodeCount) || anime.EpisodeCount < 0)) ||
      (anime.Restricted != null && typeof anime.Restricted !== 'boolean')) {
    return { state: 'unavailable' };
  }
  const kind = anime.Type === 'Movie' ? 'movie' : SERIES_TYPES.has(anime.Type) ? 'series' : null;
  if (!kind) return { state: 'detail_pending', anidbId };

  const episodesUrl = new URL(`/api/v3/Series/AniDB/${anidbId}/Episode`, base);
  episodesUrl.searchParams.set('page', String(page));
  episodesUrl.searchParams.set('pageSize', String(pageSize));
  episodesUrl.searchParams.set('includeMissing', 'true');
  episodesUrl.searchParams.set('includeUnaired', 'true');
  const response = await readJson(episodesUrl, apiKey, fetchImpl, timeoutMs);
  if (response.status === 404) return { state: 'detail_pending', anidbId };
  if (response.status !== 200) return { state: 'unavailable' };
  const data = response.value;
  if (!Number.isSafeInteger(data?.Total) || data.Total < 0 ||
      !Array.isArray(data.List) || data.List.length > pageSize) {
    return { state: 'unavailable' };
  }
  const episodes = data.List.map(item => normalizeEpisode(item, anidbId));
  if (episodes.some(episode => episode === null)) {
    return { state: 'unavailable' };
  }
  return {
    state: 'details', anidbId, title: anime.Title, kind, format: anime.Type,
    airDate: anime.AirDate ?? null, endDate: anime.EndDate ?? null,
    episodeCount: anime.EpisodeCount ?? null, restricted: anime.Restricted ?? null,
    total: data.Total, page,
    complete: page === 1 && data.List.length === data.Total,
    nextPage: page * pageSize < data.Total ? page + 1 : null,
    episodes,
    requestable: false,
  };
}

