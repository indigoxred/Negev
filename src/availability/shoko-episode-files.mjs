import {historicalLeaf} from './historical-leaf.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readLocalFileRanges } from './shoko-file-ranges.mjs';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { evaluatePreview } from '../identity/evaluate-preview.mjs';
import { exactShokoOfflineLink } from './shoko-offline-link.mjs';
import { consistentFileEvidence, localRangeRelease, correctedLocalLink, normalizeShokoCoverage } from './shoko-coverage.mjs';

const unavailable = () => ({ state: 'unavailable' });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validPath = (value) => typeof value === 'string' &&
  value.length <= 4096 &&
  path.posix.isAbsolute(value) && path.posix.normalize(value) === value &&
  !value.includes('\0') && !value.includes('\r') && !value.includes('\n') &&
  !value.includes('\\');

const sortedRecords = (records) => records.map(record => JSON.stringify(record)).sort();

function rescanNominations(files) {
  const fileIds = files.map(file => file?.ID);
  if (!fileIds.every(validId) || new Set(fileIds).size !== fileIds.length || files.some(file =>
    !validId(file.Size) || !Array.isArray(file.Locations) || file.Locations.length > 20 ||
    file.Locations.some(location => typeof location?.IsAccessible !== 'boolean' ||
      location.IsAccessible && !validPath(location.AbsolutePath)))) return unavailable();

  // On a resumed read, an unchanged ID list is insufficient. Track reported
  // locations and link evidence so exact file reads from a superseded cohort
  // cannot supply either a match or a negative.
  const records = files.map(file => [file.ID, file.Size, file.Updated ?? null,
    sortedRecords(file.Locations.map(location => [location.IsAccessible,
      location.IsAccessible ? location.AbsolutePath : null])),
    Array.isArray(file.Release?.CrossReferences) ? sortedRecords(file.Release.CrossReferences.map(ref =>
      [ref?.AnidbAnimeID, ref?.AnidbEpisodeID, ref?.PercentageStart, ref?.PercentageEnd])) : null,
    Array.isArray(file.SeriesIDs) ? sortedRecords(file.SeriesIDs.map(series =>
      [series?.SeriesID?.ID, series?.SeriesID?.AniDB,
        Array.isArray(series?.EpisodeIDs) ? sortedRecords(series.EpisodeIDs.map(episode =>
          [episode?.ID, episode?.AniDB])) : null])) : null]);
  const fingerprint = createHash('sha256').update(JSON.stringify(sortedRecords(records))).digest('hex');
  return { state: 'file_ids', fileIds, fingerprint };
}

// A single-episode, read-only Shoko observation. The availability-only mode
// accepts a Shoko User link as local episode evidence so the separate Plex
// card/physical-file check can prove playback. New acquisition and handoff
// identity checks retain the registered AniDB-file default. A missing local
// episode never proves absence without catalogue and Import checks.
export async function readShokoEpisodeFiles({ baseUrl, apiKey, anidbId, episodeId,
  purpose = 'registered', fetchImpl = fetch, timeoutMs = 10_000, metadataCache, reviewedExclusions, historical }) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Shoko URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== '/' ||
      typeof apiKey !== 'string' || !apiKey ||
      !validId(anidbId) || !validId(episodeId) ||
      !['registered', 'availability', 'first_time', 'handoff', 'rescan', 'replacement'].includes(purpose) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      typeof fetchImpl !== 'function' ||
      (metadataCache !== undefined && !(metadataCache instanceof Map))) throw new TypeError('Invalid Shoko episode observation');
  const url = new URL(`/api/v3/Episode/AniDB/${episodeId}/Episode`, base);
  url.searchParams.set('includeFiles', 'true');
  url.searchParams.set('includeReleaseInfo', 'true');
  url.searchParams.set('includeXRefs', 'true');
  url.searchParams.set('includeAbsolutePaths', 'true');
  const metadataKey = anidbId + ':' + episodeId;
  const exactMetadataExists = async () => {
    // Only immutable positive AniDB identity is reused within one observation.
    // Local file absence is always read again; failures are never cached.
    if (metadataCache?.get(metadataKey) === true) return 'exists';
    try {
      const metadataUrl = new URL(`/api/v3/Episode/AniDB/${episodeId}`, base);
      const response = await fetchImpl(metadataUrl, { method: 'GET',
        redirect: 'manual', headers: { Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (response.status !== 200) {
        await cancelResponseBody(response);
        return response.status === 404 ? 'missing' : 'unavailable';
      }
      const metadata = await readBoundedJson(response, 100_000);
      if (metadata?.ID !== episodeId || metadata.AnimeID !== anidbId) return 'unavailable';
      metadataCache?.set(metadataKey, true);
      return 'exists';
    } catch { return 'unavailable'; }
  };
  let episode;
  try {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 404) {
      await cancelResponseBody(response);
      if(reviewedExclusions?.length)return unavailable();
      // Shoko uses this 404 both for absent AniDB metadata and for an AniDB
      // episode with no local Shoko episode. Confirm which case occurred.
      const metadata = await exactMetadataExists();
      if (metadata === 'exists') return purpose === 'rescan' ? rescanNominations([]) :
        { state: 'not_imported', anidbId, episodeId };
      if (purpose === 'first_time' && metadata === 'missing') {
        return { state: 'metadata_missing', anidbId, episodeId };
      }
      return unavailable();
    }
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return unavailable();
    }
    episode = await readBoundedJson(response, 2_000_000);
  } catch { return unavailable(); }
  if (episode?.IDs?.AniDB !== episodeId || !Array.isArray(episode.Files) ||
      episode.Files.length > 50) return unavailable();
  if (purpose === 'rescan') {
    // Keep every nominated record. Rescan recovery uses the exact file reads
    // to verify links and locations, including records unavailable to Plex.
    return rescanNominations(episode.Files);
  }
  // The caller can nominate a reviewed registration only after current
  // physical verification. Require the live response to agree exactly.
  if (reviewedExclusions?.length && ['first_time','replacement'].includes(purpose)) {
    if(episode.Files.length!==reviewedExclusions.length ||
       new Set(episode.Files.map(f=>f?.ID)).size!==episode.Files.length ||
       !episode.Files.every(f=>reviewedExclusions.some(x=>x.file===f?.ID&&x.size===f.Size&&
         f.IsIgnored===false&&f.Locations?.length===1&&f.Locations[0].FileID===f.ID&&
         f.Locations[0].IsAccessible===true&&f.Locations[0].AbsolutePath===x.path&&
         f.Release?.CrossReferences?.length===1&&f.Release.CrossReferences[0].AnidbAnimeID===anidbId&&
         f.Release.CrossReferences[0].AnidbEpisodeID===episodeId&&
         (f.Release.CrossReferences[0].PercentageStart??0)===0&&
         (f.Release.CrossReferences[0].PercentageEnd??100)===100&&
         consistentFileEvidence(f,f.Release,{anidbId,episodeId,ids:episode.IDs}))))return unavailable();
    episode={...episode,Files:[]};
  }
  const missing = historical && !reviewedExclusions?.length &&
    ['availability','replacement'].includes(purpose) && await historicalLeaf(episode.Files,
      {anidbId,episodeId},historical.ids,historical.mount);
  if (missing && purpose === 'availability') return {state:'historical_gap',anidbId,episodeId};
  if (purpose === 'replacement') {
    if (episode.Files.length && !missing) return { state: 'linked_or_pending' };
    const { ID: shokoEpisodeId, ParentSeries: shokoSeriesId, TMDB, TvDB } = episode.IDs;
    const validIds = ids => Array.isArray(ids) && ids.length <= 20 &&
      ids.every(validId) && new Set(ids).size === ids.length;
    if (!validId(shokoEpisodeId) || !validId(shokoSeriesId) ||
        !validIds(TMDB?.Episode) || !validIds(TvDB) ||
        await exactMetadataExists() !== 'exists') return unavailable();
    return { state: 'replacement_identity', anidbId, episodeId, shokoEpisodeId, shokoSeriesId,
      ...(missing ? {missing} : {}),
      ...(reviewedExclusions?.length?{reviewedExclusions}:{}),
      tmdbEpisodeIds: [...TMDB.Episode].sort((a, b) => a - b),
      tvdbEpisodeIds: [...TvDB].sort((a, b) => a - b) };
  }
  // Shoko can create an episode row before importing any file. For a first
  // acquisition, confirm its AniDB anime identity before treating it as empty.
  if (purpose === 'first_time' && episode.Files.length === 0) {
    const metadata = await exactMetadataExists();
    if (metadata === 'exists') return { state: 'empty_episode', anidbId, episodeId };
    if (metadata === 'missing') return { state: 'metadata_missing', anidbId, episodeId };
    return unavailable();
  }
  const files = [];
  let incomplete = false;
  let unscopedUserEpisodeVerified;
  let rangeReads = 0;
  for (const file of episode.Files) {
    if (!validId(file?.ID) || !Number.isSafeInteger(file.Size) || file.Size <= 0 ||
        file.IsIgnored !== false || !Array.isArray(file.Hashes) ||
        !Array.isArray(file.Locations) || file.Locations.length === 0 ||
        file.Locations.length > 20 || !Array.isArray(file.Release?.CrossReferences)) {
      incomplete = true; continue;
    }
    // A public playback-status observation may use an existing flagged file.
    // Registered acquisition still rejects it before import.
    if (file.Release.IsCorrupted !== false &&
        !(purpose === 'availability' &&
          file.Release.ProviderName === 'AniDB' &&
          file.Release.IsCorrupted === true)) {
      incomplete = true; continue;
    }
    const ed2k = file.Hashes.find((hash) => hash?.Type === 'ED2K')?.Value;
    const refs = file.Release.CrossReferences;
    const unscopedUserRef = purpose === 'availability' &&
      file.Release.ProviderName === 'User' && file.Release.ID == null &&
      refs.length === 1 && refs[0]?.AnidbAnimeID === null &&
      refs[0].AnidbEpisodeID === episodeId;
    if (!/^[0-9A-F]{32}$/.test(ed2k) || refs.length === 0 ||
        refs.some((ref) => (ref?.AnidbAnimeID !== anidbId &&
          !(unscopedUserRef && ref.AnidbAnimeID === null)) ||
          !validId(ref.AnidbEpisodeID)) ||
        !refs.some((ref) => ref.AnidbEpisodeID === episodeId) ||
        new Set(refs.map(ref=>ref.AnidbEpisodeID)).size !== refs.length) {
      incomplete = true; continue;
    }
    if (unscopedUserRef) {
      if (unscopedUserEpisodeVerified === undefined) {
        try {
          const metadataUrl = new URL(`/api/v3/Episode/AniDB/${episodeId}`, base);
          const response = await fetchImpl(metadataUrl, { method: 'GET',
            redirect: 'manual', headers: { Authorization: `Bearer ${apiKey}`,
              Accept: 'application/json' },
            signal: AbortSignal.timeout(timeoutMs) });
          if (response.status !== 200) await cancelResponseBody(response);
          const metadata = response.status === 200
            ? await readBoundedJson(response, 100_000) : null;
          unscopedUserEpisodeVerified = metadata?.ID === episodeId &&
            metadata.AnimeID === anidbId;
        } catch { unscopedUserEpisodeVerified = false; }
      }
      if (!unscopedUserEpisodeVerified) { incomplete = true; continue; }
    }
    let release=file.Release;
    if (purpose === 'availability') {
      const expected = {anidbId, episodeId, ids:episode.IDs};
      const serialized = release.ProviderName === 'AniDB' &&
        refs.some(ref=>ref.PercentageStart===0 && ref.PercentageEnd===0);
      if (serialized && file.SeriesIDs != null) {
        release = localRangeRelease(file,anidbId) ?? release;
      } else if (file.SeriesIDs == null && (serialized || correctedLocalLink(file))) {
        if (rangeReads >= 8) { incomplete = true; continue; }
        rangeReads++;
        release = await readLocalFileRanges({base,apiKey,file,expected,ed2k,fetchImpl,timeoutMs});
      }
      if (!release || !consistentFileEvidence(file,release,expected)) { incomplete = true; continue; }
    }
    const normalized=purpose==='availability' ? normalizeShokoCoverage(release.CrossReferences) : null;
    if (purpose==='availability') {
      if (!normalized) { incomplete=true; continue; }
      const active=release.CrossReferences.filter((_,i)=>normalized[i].start<normalized[i].end);
      if (!active.some(ref=>ref.AnidbEpisodeID===episodeId)) { incomplete=true; continue; }
      release={...release,CrossReferences:active};
    }
    const episodeIds = release.CrossReferences.map((ref) => ref.AnidbEpisodeID);
    let identity = evaluatePreview({ status: 200, release },
      { ed2k, size: file.Size, animeId: anidbId, episodeIds });
    if (identity.state !== 'accepted' && purpose === 'availability' &&
        ((file.Release.ProviderName === 'User' && file.Release.ID == null) || correctedLocalLink(file))) {
      const coverage = normalizeShokoCoverage(release.CrossReferences);
      if (coverage) identity = { state: 'accepted', fileId: null,
        coverage, releaseEvidence: 'shoko_user_link' };
    }
    if (identity.state !== 'accepted' &&
        ['availability', 'handoff'].includes(purpose) &&
        exactShokoOfflineLink(file.Release, anidbId, episodeId)) {
      identity = { state: 'accepted', fileId: null,
        coverage: [{ episodeId, start: 0, end: 100 }],
        releaseEvidence: 'shoko_offline_link' };
    }
    if (identity.state !== 'accepted') { incomplete = true; continue; }
    if (purpose === 'availability' && identity.isCorrupted === true) {
      identity = { ...identity, releaseEvidence: 'anidb_flagged' };
    }
    const sourcePaths = [];
    let invalidLocation = false;
    for (const location of file.Locations) {
      if (location?.FileID !== file.ID || typeof location.IsAccessible !== 'boolean') {
        invalidLocation = true; break;
      }
      if (!location.IsAccessible) continue;
      if (!validPath(location.AbsolutePath)) { invalidLocation = true; break; }
      sourcePaths.push(location.AbsolutePath);
    }
    if (invalidLocation || sourcePaths.length === 0 || new Set(sourcePaths).size !== sourcePaths.length) {
      incomplete = true; continue;
    }
    files.push({ fileId: file.ID, anidbFileId: identity.fileId,
      ...(typeof file.Updated === 'string' && Number.isFinite(Date.parse(file.Updated))
        ? { updated: file.Updated } : {}),
      ...(identity.releaseEvidence ? { releaseEvidence: identity.releaseEvidence } : {}),
      ...(identity.releaseEvidence === 'shoko_offline_link'
        ? { releaseId: file.Release.ID } : {}),
      ed2k,
      anidbId, episodeIds, coverage: identity.coverage,
      size: file.Size, sourcePaths });
  }
  if (incomplete && files.length === 0) return unavailable();
  const movieIds = episode.IDs.TMDB?.Movie;
  return { state: 'ok', complete: !incomplete,
    shokoEpisodeId: validId(episode.IDs.ID) ? episode.IDs.ID : null,
    shokoSeriesId: validId(episode.IDs.ParentSeries) ?
      episode.IDs.ParentSeries : null,
    tmdbMovieIds: Array.isArray(movieIds) && movieIds.length <= 20 &&
      movieIds.every(validId) && new Set(movieIds).size === movieIds.length
      ? movieIds : [], files };
}
