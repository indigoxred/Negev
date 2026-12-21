import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { consistentFileEvidence, localRangeRelease } from './shoko-coverage.mjs';

// Availability only. Installed episode responses omit SeriesIDs even when
// XRefs were requested. Bind the exact file reply to the same physical
// source before trusting omitted corrections or repairing serialized ranges.
export async function readLocalFileRanges({ base, apiKey, file, anidbId, expected = {anidbId}, ed2k, fetchImpl, timeoutMs }) {
  try {
    const url = new URL('/api/v3/File/'+file.ID, base);
    url.searchParams.set('include','XRefs,AbsolutePaths');
    const response = await fetchImpl(url,{method:'GET',redirect:'manual',
      headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'},signal:AbortSignal.timeout(timeoutMs)});
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return null;
    }
    const exact = await readBoundedJson(response,2_000_000);
    // The exact route can include additional hardlink aliases. Require
    // every claimed accessible path, without treating extra paths as proof.
    const sameLocations = () => Array.isArray(exact.Locations) && exact.Locations.length <= 20 &&
      file.Locations.every(l => l.IsAccessible === false || exact.Locations.some(other =>
        other?.FileID === file.ID && other.IsAccessible === true && other.AbsolutePath === l.AbsolutePath));
    if (exact?.ID !== file.ID || exact.Size !== file.Size || exact.IsIgnored !== false ||
        !exact.Hashes?.some(h=>h?.Type === 'ED2K' && h.Value === ed2k) ||
        (file.Updated && exact.Updated && file.Updated !== exact.Updated) ||
        (exact.Locations != null && !sameLocations()) ||
        !exact.SeriesIDs?.length) return null;
    const joined = {...exact,Release:file.Release};
    const release = localRangeRelease(joined,expected.anidbId) ?? file.Release;
    return consistentFileEvidence(joined,release,expected) ? release : null;
  } catch { return null; }
}
