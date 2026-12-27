import { localRangeRelease, normalizeShokoCoverage } from './shoko-coverage.mjs';
import { createHash } from 'node:crypto';
import {normalizeManagedRelativePath} from './shoko-folder-path.mjs';
import { cancelResponseBody, malformedResponse, readBoundedJson } from '../http/bounded-response.mjs';
import { normalizeShokoFile } from './shoko-file-page.mjs';
import { matchingShokoReleaseReferences, normalizeShokoFileCandidate } from './shoko-file-candidate.mjs';

// Targeted event follow-up. A 404 is inconclusive during Shoko's import
// pipeline and never by itself removes an availability claim. The optional
// not_found result supports fenced recent-queue cleanup, not absence proof.
export async function readShokoOneFile({ baseUrl, apiKey, fileId,
  includePaths = false, includeMissing = false, includeLinkEvidence = false,
  fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Shoko URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== '/' ||
      typeof apiKey !== 'string' || !apiKey ||
      !Number.isSafeInteger(fileId) || fileId < 1 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      typeof includeMissing !== 'boolean' || typeof includePaths !== 'boolean' ||
      typeof includeLinkEvidence !== 'boolean' || typeof fetchImpl !== 'function') throw new TypeError('Invalid Shoko file observation');
  const url = new URL(`/api/v3/File/${fileId}`, base);
  url.searchParams.append('include', includePaths ? 'XRefs,ReleaseInfo,AbsolutePaths' : 'XRefs,ReleaseInfo');
  try {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return includeMissing && response.status===404 ? {state:'not_found',fileId} : { state: 'unavailable' };
    }
    const raw=await readBoundedJson(response,100_000);
    const item = normalizeShokoFile(raw);
    if(!item)malformedResponse(response);
    let metadataHint;
    // A targeted XRefs response can contradict a proof without changing
    // Shoko's Updated field. Retain a canonical fingerprint of the metadata
    // actually returned; missing optional fields never invent an observation.
    if(item && Array.isArray(raw?.Release?.CrossReferences) && raw.Release.CrossReferences.length<=100) {
      const animeIds=new Set(item.pairs.map(pair=>pair.anidbId));
      // Match the availability parser's effective coverage, including local
      // AniDB ranges that repair a Release's serialized empty 0-0 links.
      const release=raw.Release.ProviderName==='AniDB' && animeIds.size===1
        ? localRangeRelease(raw,[...animeIds][0])??raw.Release : raw.Release;
      const coverage=normalizeShokoCoverage(release.CrossReferences);
      const refs=release.CrossReferences.map((ref,i)=>[ref.AnidbAnimeID,ref.AnidbEpisodeID,
        coverage?.[i]?.start??null,coverage?.[i]?.end??null]).map(JSON.stringify).sort();
      const identities=(raw.SeriesIDs??[]).flatMap(series=>(series.EpisodeIDs??[]).map(episode=>
        JSON.stringify([series.SeriesID?.AniDB,series.SeriesID?.ID,episode.AniDB,episode.ID,
          [...(episode.TMDB?.Movie??[])].sort((a,b)=>a-b)]))).sort();
      const hashes = Array.isArray(raw.Hashes)
        ? raw.Hashes.map(hash => JSON.stringify([hash?.Type, hash?.Value])).sort() : null;
      const locations = Array.isArray(raw.Locations) ? raw.Locations.map(location => JSON.stringify([
        location?.FileID, location?.IsAccessible, location?.AbsolutePath,
        location?.ManagedFolderID, location?.RelativePath,
      ])).sort() : null;
      const fileIdentity = [item.fileId, raw.Size, raw.IsIgnored, hashes, locations, identities,
        raw.Release.ID, raw.Release.ProviderName, raw.Release.ReleaseURI, raw.Release.IsCorrupted,
        release.CrossReferences.map(ref => JSON.stringify([ref.AnidbAnimeID, ref.AnidbEpisodeID])).sort()];
      const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      item.metadataSignature = digest([fileIdentity, refs]);
      // A range-only classification needs the same complete identity and
      // playable links required by the file availability observer.
      const candidate = normalizeShokoFileCandidate(raw, fileId, item);
      const checksums = Array.isArray(raw.Hashes) ? raw.Hashes.filter(hash => hash?.Type === 'ED2K') : [];
      if (candidate.state === 'candidate' && coverage && candidate.pairs.length === item.pairs.length &&
          checksums.length === 1 && /^[a-f0-9]{32}$/i.test(checksums[0].Value)) {
        if (includePaths) metadataHint = { size: candidate.size, sourcePaths: [...candidate.sourcePaths].sort() };
        const ranges = item.pairs.map(({ anidbId, episodeId }) => {
          const { start, end } = coverage.find(range => range.episodeId === episodeId);
          return [anidbId, episodeId, start, end];
        }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        item.coverageClassification = {
          identity: digest(fileIdentity), ranges,
        };
      }
    }
    const observedPaths=includePaths&&Array.isArray(raw?.Locations)&&raw.Locations.length<=20
      ? raw.Locations.filter(l=>l?.FileID===fileId&&l.IsAccessible===true&&Number.isSafeInteger(l.ManagedFolderID)&&l.ManagedFolderID>0&&typeof l.RelativePath==='string')
        .map(l=>({ManagedFolderID:l.ManagedFolderID,RelativePath:normalizeManagedRelativePath(l.RelativePath)})).filter(l=>l.RelativePath!==null) : [];
    const explicitLinks = includeLinkEvidence && item && item.state !== 'unverified' &&
      Number.isSafeInteger(raw.Size) && raw.Size > 0 && typeof raw.IsIgnored === 'boolean' &&
      Array.isArray(raw.SeriesIDs) && item.pairs.length <= 100 &&
      matchingShokoReleaseReferences(raw.Release, item.pairs) !== null;
    return item?.fileId === fileId ? { state: 'file', item, ...(includePaths?{observedPaths,unlinkedSource:item.state==='provisional' && raw.IsIgnored===false &&
        raw.Locations?.length===1 && raw.SeriesIDs?.length===0 && !raw.Release &&
        (raw.MetadataCrossReferences===undefined || raw.MetadataCrossReferences?.length===0) ? {size:raw.Size,locationId:raw.Locations[0].ID} : null}:{}) ,
      ...(explicitLinks ? { explicitLinks: true } : {}),
      ...(metadataHint ? { metadataHint } : {}) } : { state: 'unavailable' };
  } catch { return { state: 'unavailable' }; }
}
