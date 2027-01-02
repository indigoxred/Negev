import { hasBlockedReleaseGroup } from './blocked-release-group.mjs';
import { fetchProwlarrTorrentBytes } from './prowlarr-torrent-bytes.mjs';
import { inspectTorrentMetainfo } from './inspect-torrent-metainfo.mjs';
import { buildStoppedTorrentAddForm } from './qbittorrent-add-form.mjs';
import { deliveryPaths } from './staging-save-path.mjs';

import { torrentFileKind } from './evaluate-stopped-manifest.mjs';

// Server-only preparation. The returned form is never sent here. A future
// dispatcher must first persist one-time intent and verify staging paths.
export async function prepareStoppedCandidate(options) {
  if (hasBlockedReleaseGroup(options.candidate?.title)) {
    return { state: 'held', reason: 'blocked_release_group' };
  }
  const retrieved = await fetchProwlarrTorrentBytes(options);
  if (retrieved.state !== 'torrent_bytes') return retrieved;
  const metadata = inspectTorrentMetainfo({ bytes: retrieved.bytes, includeRootName:true });
  if (metadata.state !== 'metainfo_checked') return metadata;
  // A comparable v1 listing can veto a conflicting descriptor. The
  // client-facing hybrid and v2 keys use a different digest convention.
  const { infoHash, v1Checks = [] } = options.candidate;
  if (metadata.version === 'v1' && [infoHash, ...v1Checks].some(value =>
      typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) && value.toLowerCase() !== metadata.hash)) {
    return { state: 'held', reason: 'preflight_torrent_changed' };
  }
  if (metadata.files.some(file => torrentFileKind(file.name) === 'video' &&
      hasBlockedReleaseGroup(file.name))) {
    return { state: 'held', reason: 'blocked_release_group' };
  }
  const expected = { hash: metadata.hash, category: 'negev',
    ...deliveryPaths(metadata.hash, { saveRoot: options.saveRoot }) };
  const form = buildStoppedTorrentAddForm({ torrentBytes: retrieved.bytes,
    category: expected.category, savePath: expected.savePath,
    saveRoot: options.saveRoot });
  return { state: 'prepared_stopped', expected, version: metadata.version,
    ...(metadata.rootName ? {rootName:metadata.rootName} : {}),
    totalBytes: metadata.totalBytes, files: metadata.files, form };
}
