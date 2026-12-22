import { MAX_TORRENT_FILES, MAX_ACQUISITION_TARGETS } from '../acquisition/torrent-file-limits.mjs';
import { evaluateHandoffEvidence } from
  '../acquisition/handoff-evidence.mjs';
import { publishedFileName, validPublishedNames } from '../acquisition/published-file-name.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('availability/partition-owned-pending-imports');
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const ownedPrefix = /^negev-([1-9][0-9]*)-([0-9a-f]{16})$/;
const relative = (value) => typeof value === 'string' &&
  value.length > 0 && value.length <= 4_096 &&
  !value.startsWith('/') && !value.includes('\\') &&
  !/[\x00-\x1f\x7f]/.test(value) &&
  value.split('/').every((part) => part && part !== '.' && part !== '..');
const folderRelative = (value) => typeof value === 'string' &&
  value.startsWith('/') && !value.startsWith('//') ? value.slice(1) : value;

// Only a previously verified, durably published Negev batch with exact
// Shoko ED2K and Import locations can be attributed to another target.
// Manual, partially published or ambiguous files stay in the baseline and
// continue to hold. This is attribution, not proof of Shoko import or Plex.
export function partitionOwnedPendingImports({ diskFiles, shokoPage,
  managedFolderId, getHandoff, getPureMove, target, ownedSubtree = '',
  settled, maxEntries = 256, nowMs = Date.now() } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      maxEntries > 1_000 || !Array.isArray(diskFiles) ||
      diskFiles.length > maxEntries ||
      !Array.isArray(shokoPage?.List) || shokoPage.List.length > maxEntries ||
      shokoPage.Total !== shokoPage.List.length ||
      !validId(managedFolderId) || typeof getHandoff !== 'function' ||
      (getPureMove !== undefined && typeof getPureMove !== 'function') ||
      (ownedSubtree !== '' && (!relative(ownedSubtree) ||
        ownedSubtree.includes('/'))) ||
      !validId(target?.anidbId) || !Array.isArray(target.episodeIds) ||
      target.episodeIds.length < 1 || target.episodeIds.length > MAX_ACQUISITION_TARGETS ||
      target.episodeIds.some((id) => !validId(id))) {
    throw new TypeError('Invalid pending Import attribution');
  }
  const groups = new Map();
  const subtreePrefix = ownedSubtree ? `${ownedSubtree}/` : '';
  for (const file of diskFiles) {
    if (!relative(file?.relativePath) || !Number.isSafeInteger(file.size) ||
        file.size < 0) return held('import_inventory_unverified');
    if (!file.relativePath.startsWith(subtreePrefix)) continue;
    const prefix = file.relativePath.slice(subtreePrefix.length).split('/')[0];
    if (!ownedPrefix.test(prefix)) continue;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(file);
  }
  if (groups.size > 16) return held('pending_batch_budget_exceeded');
  const excludedPaths = new Set();
  const excludedIds = new Set();
  const unrelatedPendingKeys = [];
  let unrelatedPending = 0;
  for (const [prefix, files] of groups) {
    const [, rawId, shortDigest] = ownedPrefix.exec(prefix);
    const attemptId = Number(rawId);
    if (!validId(attemptId)) return held('pending_handoff_unverified');
    let handoff;
    try { handoff = getHandoff(attemptId); }
    catch (error) { return heldAfter(error, 'pending_handoff_unverified'); }
    let expected;
    let videos;
    if (handoff) {
      const manifest = handoff.manifest;
      const evidence = evaluateHandoffEvidence({ anidbId: manifest?.anidbId,
        torrentHash: manifest?.torrentHash, files: manifest?.videos,
        subtitles: manifest?.subtitles });
      if (handoff.status !== 'published_observed' ||
          handoff.publishName !== prefix ||
          handoff.evidenceDigest !== evidence.digest ||
          shortDigest !== evidence.digest?.slice(0, 16) ||
          evidence.state !== 'valid') return held('pending_handoff_unverified');
      expected = [...evidence.manifest.videos, ...evidence.manifest.subtitles];
      videos = evidence.manifest.videos;
    } else {
      // Pure moves have a separate validated ledger and use the torrent hash
      // in their published directory name. Never infer ownership from a path
      // alone: only a durable published intent can make it unrelated.
      let move;
      try { move = getPureMove?.(attemptId); }
      catch (error) { return heldAfter(error, 'pending_handoff_unverified'); }
      const manifest = move?.manifest;
      if (move?.status !== 'published_observed' ||
          manifest?.attemptId !== attemptId ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(manifest.torrentHash) ||
          manifest.torrentHash.slice(0, 16) !== shortDigest ||
          typeof manifest.holdingPath !== 'string' ||
          manifest.holdingPath.split('/').at(-1) !== prefix ||
          !Array.isArray(manifest.files) || manifest.files.length < 1 ||
          manifest.files.length > MAX_TORRENT_FILES ||
          manifest.files.some((file) => !relative(file?.name) ||
            !validId(file.size)) ||
          new Set(manifest.files.map((file) => file.name)).size !== manifest.files.length ||
          !validPublishedNames(manifest.files)) return held('pending_handoff_unverified');
      expected = manifest.files.map(file => ({ ...file, name: publishedFileName(file) }));
      videos = expected.filter((file) => Array.isArray(file.episodeIds));
      if (videos.length === 0 || videos.some((video) =>
        video.episodeIds.length === 0 ||
        video.episodeIds.some((id) => !validId(id)))) {
        return held('pending_handoff_unverified');
      }
    }
    // Require proof for every surviving path. An overlapping target, an
    // unexplained extra file or even one remaining Shoko import row vetoes it.
    const base=subtreePrefix+prefix+'/';
    if(!handoff && settled && files.every(f=>settled.has(f.relativePath) &&
       expected.some(e=>base+e.name===f.relativePath&&e.size===f.size)) &&
       !videos.some(v=>v.episodeIds.some(id=>target.episodeIds.includes(id))) &&
       !shokoPage.List.some(row=>row.Locations?.some(l=>folderRelative(l.RelativePath)?.startsWith(base)))){
      for(const f of files){
        excludedPaths.add(f.relativePath);
        unrelatedPendingKeys.push(managedFolderId+':'+f.relativePath);
      }
      continue;
    }
    const actual = new Map(files.map((file) => [file.relativePath, file]));
    if (actual.size !== expected.length || files.length !== expected.length ||
        expected.some((file) => actual.get(`${subtreePrefix}${prefix}/${file.name}`)?.size !==
          file.size)) return held('pending_handoff_tree_changed');
    const rows = new Map();
    for (const file of videos) {
      const expectedPath = `${subtreePrefix}${prefix}/${file.name}`;
      const matches = shokoPage.List.filter((row) =>
        row?.Locations?.some((location) =>
          location?.ManagedFolderID === managedFolderId &&
          folderRelative(location.RelativePath) === expectedPath));
      if (matches.length !== 1) return held('pending_shoko_identity_unverified');
      const row = matches[0];
      if (!validId(row.ID) || rows.has(row.ID) ||
          row.Size !== file.size || !Array.isArray(row.SeriesIDs) ||
          row.SeriesIDs.length !== 0 || !Array.isArray(row.Hashes) ||
          !row.Hashes.some((hash) => hash?.Type === 'ED2K' &&
            typeof hash.Value === 'string' &&
            /^[0-9a-f]{32}$/i.test(hash.Value) &&
            (file.ed2k === undefined ||
              hash.Value.toUpperCase() === file.ed2k)) ||
          !Array.isArray(row.Locations) || row.Locations.length !== 1 ||
          row.Locations[0].IsAccessible !== true) {
        return held('pending_shoko_identity_unverified');
      }
      rows.set(row.ID, expectedPath);
    }
    if (shokoPage.List.some((row) => row?.Locations?.some((location) =>
      location?.ManagedFolderID === managedFolderId &&
      typeof location.RelativePath === 'string' &&
      folderRelative(location.RelativePath).startsWith(`${subtreePrefix}${prefix}/`) &&
      !rows.has(row.ID)))) return held('pending_shoko_identity_unverified');
    if (videos.some((file) => file.episodeIds.some((id) =>
      target.episodeIds.includes(id)))) return held('target_pending_import');
    for (const file of files) excludedPaths.add(file.relativePath);
    for (const id of rows.keys()) excludedIds.add(id);
    for (const path of rows.values()) {
      unrelatedPendingKeys.push(`${managedFolderId}:${path}`);
    }
    unrelatedPending += videos.length;
  }
  // Shoko can retain an inaccessible row long after a published batch
  // leaves the watched tree. Never excuse any actual file from inventory.
  const stale = [];
  const List = shokoPage.List.filter(row => {
    if (excludedIds.has(row.ID)) return false;
    const loc = row.Locations?.[0], series = row.SeriesIDs?.[0];
    const path = folderRelative(loc?.RelativePath);
    if (!getPureMove || !validId(row.ID) || row.IsIgnored !== false ||
        !Array.isArray(row.Locations) || row.Locations.length !== 1 ||
        loc?.FileID !== row.ID || loc.ManagedFolderID !== managedFolderId ||
        loc.IsAccessible !== false || !relative(path) || !path.startsWith(subtreePrefix) ||
        !Array.isArray(row.SeriesIDs) || row.SeriesIDs.length !== 1 ||
        !validId(series?.SeriesID?.AniDB) ||
        !Array.isArray(series.EpisodeIDs) || series.EpisodeIDs.length !== 1 ||
        typeof row.Updated !== 'string' || !(nowMs - Date.parse(row.Updated) >= 86_400_000)) return true;
    const prefix = path.slice(subtreePrefix.length).split('/')[0];
    const match = ownedPrefix.exec(prefix);
    // AniDB episode IDs are global. An old episode must not block another
    // episode of its own series either. Any overlap retains the hold.
    const episode = series.EpisodeIDs[0]?.AniDB;
    if (!match || groups.has(prefix) || !validId(Number(match[1])) || !validId(episode) ||
        target.episodeIds.includes(episode) || shokoPage.List.some(other => other !== row &&
          (other.ID === row.ID || other.Locations?.some(l => folderRelative(l.RelativePath)?.startsWith(subtreePrefix + prefix + '/'))))) return true;
    let move;
    try { move = getPureMove(Number(match[1])); } catch { return true; }
    const m = move?.manifest, video = m?.files?.[0];
    if (move?.status !== 'published_observed' || m?.attemptId !== Number(match[1]) ||
        m.holdingPath?.split('/').at(-1) !== prefix || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(m.torrentHash) ||
        !m.torrentHash.startsWith(match[2]) || video?.scope === 'bonus' ||
        m.files?.length !== 1 || video?.episodeIds?.length !== 1 || video.episodeIds[0] !== episode ||
        video.size !== row.Size || !validId(row.Size) ||
        path !== subtreePrefix + prefix + '/' + publishedFileName(video) ||
        !Array.isArray(row.Hashes) || !row.Hashes.some(h => h?.Type === 'ED2K' &&
          typeof h.Value === 'string' && /^[a-f0-9]{32}$/i.test(h.Value) &&
          (!video.registeredEd2k || video.registeredEd2k === h.Value.toUpperCase()))) return true;
    stale.push(row.ID);
    return false;
  });
  return { state: 'partitioned',
    ...(stale.length ? { stale } : {}),
    diskFiles: diskFiles.filter((file) => !excludedPaths.has(file.relativePath)),
    shokoPage: { Total: List.length, List }, unrelatedPending,
    unrelatedPendingKeys: unrelatedPendingKeys.sort() };
}
