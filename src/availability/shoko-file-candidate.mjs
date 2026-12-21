import { createHash } from 'node:crypto';
import path from 'node:path';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { evaluatePreview } from '../identity/evaluate-preview.mjs';
import { normalizeShokoFile } from './shoko-file-page.mjs';
import { exactShokoOfflineLink } from './shoko-offline-link.mjs';
import { consistentFileEvidence, correctedLocalLink, normalizeShokoCoverage, localRangeRelease } from './shoko-coverage.mjs';

const unavailable = () => ({ state: 'unavailable' });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validPath = (value) => typeof value === 'string' &&
  value.length <= 4096 && path.posix.isAbsolute(value) &&
  path.posix.normalize(value) === value && !/[\0\r\n\\]/.test(value);
const pairKey = (pair) => `${pair.anidbId}:${pair.episodeId}`;
const isUserLink = release => release.ProviderName === 'User' && release.ID == null;

// Compare the two representations before using a release's episode links.
// User references may omit the anime ID when their episode resolves uniquely.
export function matchingShokoReleaseReferences(release, pairs) {
  const refs = release?.CrossReferences;
  if (!Array.isArray(refs) || refs.length !== pairs.length) return null;
  const linked = new Set(pairs.map(pairKey));
  const userLink = isUserLink(release);
  const keys = refs.map(ref => {
    if (!validId(ref?.AnidbEpisodeID)) return null;
    if (validId(ref.AnidbAnimeID)) return `${ref.AnidbAnimeID}:${ref.AnidbEpisodeID}`;
    if (!userLink || ref.AnidbAnimeID !== null) return null;
    const matches = pairs.filter(pair => pair.episodeId === ref.AnidbEpisodeID);
    return matches.length === 1 ? pairKey(matches[0]) : null;
  });
  return keys.every(key => linked.has(key)) && new Set(keys).size === refs.length ? keys : null;
}

// Backfill may retire a stale retry for this exact linked file. The location
// evidence is independent of whether this release can earn a Plex proof.
function inaccessibleFile(file, fileId, item) {
  if (item?.fileId !== fileId || item.state !== 'linked' ||
      item.pairs.length > 100 || file.IsIgnored !== false || !validId(file.Size) ||
      !matchingShokoReleaseReferences(file.Release, item.pairs) ||
      !Array.isArray(file.Locations) || file.Locations.length < 1 ||
      file.Locations.length > 20) return null;
  const paths = new Set();
  for (const location of file.Locations) {
    if (location?.FileID !== fileId || location.IsAccessible !== false ||
        !validPath(location.AbsolutePath) || paths.has(location.AbsolutePath)) return null;
    paths.add(location.AbsolutePath);
  }
  const locationSignature = createHash('sha256')
    .update(JSON.stringify([...paths].sort())).digest('hex');
  return { state: 'inaccessible', fileId, updated: item.updated,
    pairs: item.pairs, locationSignature };
}

// Positive candidate discovery for a file already named by Shoko. Its
// episode links and source paths still need exact public Plex card and
// same-file proof before any Available status can be published.
export async function readShokoFileCandidate({ baseUrl, apiKey, fileId,
  fetchImpl = fetch, timeoutMs = 10_000, includeInaccessible = false } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Shoko URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== '/' ||
      typeof apiKey !== 'string' || !apiKey || !validId(fileId) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      typeof fetchImpl !== 'function' || typeof includeInaccessible !== 'boolean') {
    throw new TypeError('Invalid Shoko file candidate configuration');
  }
  const url = new URL(`/api/v3/File/${fileId}`, base);
  url.searchParams.set('include', 'XRefs,ReleaseInfo,AbsolutePaths');
  let file;
  try {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return unavailable();
    }
    file = await readBoundedJson(response, 200_000);
  } catch { return unavailable(); }
  const item = normalizeShokoFile(file);
  const inaccessible = includeInaccessible && inaccessibleFile(file, fileId, item);
  return inaccessible || normalizeShokoFileCandidate(file, fileId, item);
}

export function normalizeShokoFileCandidate(file, fileId, item = normalizeShokoFile(file)) {
  // This reader nominates existing files for public Plex availability only.
  // An AniDB-flagged release still needs exact registration and same-file
  // proof; the acquisition verifier keeps its separate clean-release rule.
  if (item?.fileId !== fileId || item.state !== 'linked' ||
      file.IsIgnored !== false || !validId(file.Size) ||
      !Array.isArray(file.Locations) || file.Locations.length < 1 ||
      file.Locations.length > 20 ||
      ![true, false].includes(file.Release?.IsCorrupted) ||
      (file.Release.IsCorrupted && file.Release.ProviderName !== 'AniDB')) return unavailable();
  const referenceKeys = matchingShokoReleaseReferences(file.Release, item.pairs);
  if (!referenceKeys) return unavailable();
  const identities = [];
  for (const series of file.SeriesIDs) {
    const shokoSeriesId = series?.SeriesID?.ID;
    if (!validId(shokoSeriesId)) return unavailable();
    for (const episode of series.EpisodeIDs) {
      const shokoEpisodeId = episode?.ID;
      const tmdbMovieIds = episode?.TMDB?.Movie ?? [];
      if (!validId(shokoEpisodeId) || !Array.isArray(tmdbMovieIds) ||
          tmdbMovieIds.length > 20 || tmdbMovieIds.some((id) => !validId(id)) ||
          new Set(tmdbMovieIds).size !== tmdbMovieIds.length) return unavailable();
      identities.push({ anidbId: series.SeriesID.AniDB,
        episodeId: episode.AniDB, shokoSeriesId, shokoEpisodeId,
        tmdbMovieIds });
    }
  }
  const animeIds = new Set(item.pairs.map(pair=>pair.anidbId));
  const release = file.Release.ProviderName === 'AniDB' && animeIds.size === 1
    ? localRangeRelease(file,[...animeIds][0]) ?? file.Release : file.Release;
  const refs=release.CrossReferences;
  const coverage=normalizeShokoCoverage(refs);
  if (!coverage || !consistentFileEvidence(file, release)) return unavailable();
  const activeRefs = refs.filter((_,i) => coverage[i].start < coverage[i].end);
  const activeKeys = new Set(referenceKeys.filter((_, index) =>
    coverage[index].start < coverage[index].end));
  const activePairs = item.pairs.filter((pair) => activeKeys.has(pairKey(pair)));
  const activeIdentities = identities.filter((identity) =>
    activeKeys.has(pairKey(identity)));
  if (activeRefs.length === 0 || activePairs.length !== activeRefs.length ||
      activeIdentities.length !== activeRefs.length) return unavailable();
  let anidbFileId = null;
  let releaseEvidence;
  if (file.Release.ProviderName === 'AniDB') {
    const animeIds = new Set(item.pairs.map((pair) => pair.anidbId));
    const digest = Array.isArray(file.Hashes)
      ? file.Hashes.find((hash) => hash?.Type === 'ED2K')?.Value : null;
    if (animeIds.size !== 1 || !/^[0-9A-F]{32}$/.test(digest)) {
      return unavailable();
    }
    const decision = evaluatePreview({ status: 200,
      release: { ...release, CrossReferences: activeRefs } },
      { ed2k: digest, size: file.Size, animeId: [...animeIds][0],
        episodeIds: activePairs.map((pair) => pair.episodeId) });
    if (decision.state !== 'accepted') return unavailable();
    anidbFileId = decision.fileId;
    releaseEvidence = decision.isCorrupted === true
      ? 'anidb_flagged' : 'registered';
  } else if (isUserLink(file.Release) || correctedLocalLink(file)) {
    releaseEvidence = 'shoko_user_link';
  } else if (item.pairs.length === 1 &&
      exactShokoOfflineLink(file.Release, item.pairs[0].anidbId,
        item.pairs[0].episodeId)) {
    releaseEvidence = 'shoko_offline_link';
  } else return unavailable();
  const sourcePaths = [];
  for (const location of file.Locations) {
    if (location?.FileID !== fileId ||
        typeof location.IsAccessible !== 'boolean') return unavailable();
    if (!location.IsAccessible) continue;
    if (!validPath(location.AbsolutePath)) return unavailable();
    sourcePaths.push(location.AbsolutePath);
  }
  if (sourcePaths.length === 0 || new Set(sourcePaths).size !== sourcePaths.length) {
    return unavailable();
  }
  return { state: 'candidate', fileId, updated: item.updated,
    size: file.Size,
    anidbFileId, releaseEvidence, pairs: activePairs,
    ...(coverage.some(r=>r.start>0 || (r.end>0 && r.end<100))
      ? {coverage:coverage.filter(r=>r.start<r.end)} : {}),
    identities: activeIdentities, sourcePaths };
}
