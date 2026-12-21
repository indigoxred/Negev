// Availability interpretation only. Callers validate every raw anime/episode
// identity before using this projection; empty links cannot hide wrong IDs.
export function normalizeShokoCoverage(refs) {
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > 100 ||
      refs.some(ref => !Number.isSafeInteger(ref?.AnidbEpisodeID) || ref.AnidbEpisodeID < 1 ||
        !Object.hasOwn(ref,'PercentageStart') || !Object.hasOwn(ref,'PercentageEnd') ||
        ((ref.PercentageStart === null) !== (ref.PercentageEnd === null)) ||
        (ref.PercentageStart !== null && (!Number.isFinite(ref.PercentageStart) ||
          !Number.isFinite(ref.PercentageEnd) || ref.PercentageStart < 0 || ref.PercentageEnd > 100 ||
          ref.PercentageStart > ref.PercentageEnd ||
          (ref.PercentageStart === ref.PercentageEnd && ref.PercentageStart !== 0)))) ||
      new Set(refs.map(ref=>ref.AnidbEpisodeID)).size !== refs.length) return null;
  return refs.map(ref=>({episodeId:ref.AnidbEpisodeID,
    start:ref.PercentageStart ?? 0,end:ref.PercentageEnd ?? 100}));
}

// A Release's 0–0 can be a serialization artifact. Only the same fetched
// local file's complete AniDB links may replace it; absent local ranges keep
// the empty link empty. No title or episode-number inference is involved.
export function localRangeRelease(file, anidbId) {
  const refs=file?.Release?.CrossReferences;
  if (!normalizeShokoCoverage(refs) || !Array.isArray(file.SeriesIDs) ||
    file.SeriesIDs.length<1 || file.SeriesIDs.length>100) return null;
  const ranges=new Map();
  for(const series of file.SeriesIDs) {
    if(series?.SeriesID?.AniDB!==anidbId || !Array.isArray(series.EpisodeIDs) || series.EpisodeIDs.length>500) return null;
    for(const episode of series.EpisodeIDs) {
      const id=episode?.AniDB,start=episode?.Percentage?.Start,end=episode?.Percentage?.End;
      if(episode?.Source!=='AniDB' || !Number.isSafeInteger(id) || id<1 || ranges.has(id) ||
        !Number.isFinite(start) || !Number.isFinite(end) || start<0 || end>100 || start>=end) return null;
      ranges.set(id,{start,end});
    }
  }
  if(ranges.size!==refs.length || refs.some(ref=>ref.AnidbAnimeID!==anidbId || !ranges.has(ref.AnidbEpisodeID))) return null;
  return {...file.Release,CrossReferences:refs.map(ref=>ref.PercentageStart===0 && ref.PercentageEnd===0
    ? {...ref,PercentageStart:ranges.get(ref.AnidbEpisodeID).start,PercentageEnd:ranges.get(ref.AnidbEpisodeID).end} : ref)};
}

// A Shoko user correction can retain the original registration envelope.
// Treat only its exact, locally corroborated story as a playback link.
// Never export this as a registered release or use it for acquisition.
export function correctedLocalLink(file) {
  const release = file.Release;
  if (release?.ProviderName !== 'AniDB+User' || release.IsCorrupted !== false ||
      release.FileSize !== file.Size || !Array.isArray(file.Hashes) ||
      !Array.isArray(release.Hashes) || !Array.isArray(release.CrossReferences) ||
      release.CrossReferences.length !== 1) return false;
  const [ref] = release.CrossReferences;
  const hashes = list => list.filter(h => h?.Type === 'ED2K').map(h => h.Value);
  const local = hashes(file.Hashes), registered = hashes(release.Hashes);
  return Number.isSafeInteger(ref?.AnidbAnimeID) && ref.AnidbAnimeID > 0 &&
    ref.PercentageStart === 0 && ref.PercentageEnd === 100 &&
    typeof local[0] === 'string' && /^[A-F0-9]{32}$/.test(local[0]) && registered.length > 0 &&
    [...local, ...registered].every(hash => hash === local[0]) &&
    release.ID === 'anidb://' + local[0] + '+' + file.Size;
}

// Episode responses can omit SeriesIDs altogether. When supplied, the
// associations must describe these exact release links, including inactive
// ones. Shoko's 0..0 serialization is normalized before this comparison.
export function consistentFileEvidence(file, release, expected = {}) {
  if (release.FileSize != null && release.FileSize !== file.Size) return false;
  const hashes = new Map();
  for (const list of [file.Hashes, release.Hashes]) {
    if (list == null) continue;
    if (!Array.isArray(list)) return false;
    for (const hash of list) {
      if (!hash?.Type || typeof hash.Value !== 'string') return false;
      const value = hash.Value.toUpperCase();
      if (hashes.has(hash.Type) && hashes.get(hash.Type) !== value) return false;
      hashes.set(hash.Type,value);
    }
  }
  if (file.SeriesIDs == null) return true;
  const refs = release.CrossReferences;
  const ranges = normalizeShokoCoverage(refs);
  if (!ranges || !Array.isArray(file.SeriesIDs) || !file.SeriesIDs.length ||
      file.SeriesIDs.length > refs.length) return false;
  const remaining = new Map(refs.map((ref,i)=>[ref.AnidbEpisodeID, {ref,range:ranges[i]}]));
  const valid = n => Number.isSafeInteger(n) && n > 0;
  const seen = new Set();
  for (const group of file.SeriesIDs) {
    const series = group?.SeriesID;
    if (!valid(series?.AniDB) || (series.ID != null && !valid(series.ID)) ||
        !Array.isArray(group.EpisodeIDs) || !group.EpisodeIDs.length ||
        group.EpisodeIDs.length > refs.length) return false;
    for (const link of group.EpisodeIDs) {
      const entry = remaining.get(link?.AniDB);
      if (!entry || (entry.ref.AnidbAnimeID ?? expected.anidbId ?? series.AniDB) !== series.AniDB ||
          (link.ID != null && (!valid(link.ID) || seen.has(link.ID))) ||
          (link.FileSize != null && link.FileSize !== file.Size) ||
          (link.ED2K != null && link.ED2K !== hashes.get('ED2K'))) return false;
      if (link.AniDB === expected.episodeId &&
          ((expected.ids?.ParentSeries != null && series.ID != null && series.ID !== expected.ids.ParentSeries) ||
           (expected.ids?.ID != null && link.ID != null && link.ID !== expected.ids.ID))) return false;
      if (link.Percentage != null) {
        const {Start, End, Size} = link.Percentage;
        if (Start !== entry.range.start || End !== entry.range.end ||
            (Size != null && Size !== End - Start)) return false;
      }
      if (link.ID != null) seen.add(link.ID);
      remaining.delete(link.AniDB);
    }
  }
  return remaining.size === 0;
}
