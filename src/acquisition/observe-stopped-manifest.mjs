import { storageMatches } from './staging-save-path.mjs';
import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import { readBoundedJson, cancelResponseBody } from '../http/bounded-response.mjs';
import { evaluateStoppedManifest, torrentFileKind, validTorrentFileSize } from './evaluate-stopped-manifest.mjs';
import { matchesStagingSavePath } from './staging-save-path.mjs';
import { qbittorrentSessionCookie, validQbittorrentSessionId } from
  './qbittorrent-session-cookie.mjs';

const held = (reason) => ({ state: 'held', reason });
// Phase 4 in the existing bounded submit trace. Only report a field number,
// never either value. Append fields to keep previously recorded codes stable.
const changed = safetyCause => ({ ...held('torrent_changed'), safetyPhase: 4, safetyCause });
const snapshotFields = ['hash','category','save_path','state','progress','downloaded',
  'amount_left','auto_tmm','force_start','added_on'];
const providerRejected = Symbol('qBittorrent session rejected');

// Read-only, double-observed qBittorrent manifest. It never starts a torrent.
export async function observeStoppedManifest(input) {
  const snapshot = await readStoppedTorrentSnapshot(input);
  if (snapshot.state !== 'torrent_snapshot') return snapshot;
  const { expected, allowSelectedPassive, plannedFileNames, excludedFileNames, saveRoot } = input;
  return evaluateStoppedManifest({ ...snapshot, expected, allowSelectedPassive,
    plannedFileNames, excludedFileNames, saveRoot });
}

export async function readStoppedTorrentSnapshot({
  baseUrl, sessionId, expected, fetchImpl = fetch, timeoutMs = 10_000, expectedFiles, saveRoot,
}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid qBittorrent URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== '/' ||
      !validQbittorrentSessionId(sessionId) ||
      !matchesStagingSavePath(expected, { saveRoot }) || expected.category !== 'negev' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError('Invalid stopped-manifest configuration');
  }
  const headers = { Cookie: qbittorrentSessionCookie(sessionId),
    Accept: 'application/json' };
  const read = async (endpoint, parameter, maxChars) => {
    const url = new URL(`/api/v2/torrents/${endpoint}`, base);
    url.searchParams.set(parameter, expected.hash);
    const response = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) await cancelResponseBody(response);
    if (response.status === 403) throw providerRejected;
    if (response.status !== 200) throw new Error('qBittorrent read failed');
    return readBoundedJson(response, maxChars);
  };
  let before, after, beforePaths, afterPaths, files, filesAfter;
  try {
    const first = await read('info', 'hashes', 100_000);
    if (!Array.isArray(first) || first.length !== 1 ||
        first[0]?.hash?.toLowerCase() !== expected.hash.toLowerCase()) return held('torrent_unavailable');
    before = first[0];
    beforePaths = await read('properties', 'hash', 100_000);
    files = await read('files', 'hash', 2_000_000);
    const final = await read('info', 'hashes', 100_000);
    if (!Array.isArray(final) || final.length !== 1 ||
        final[0]?.hash?.toLowerCase() !== expected.hash.toLowerCase()) return changed(1);
    after = final[0];
    afterPaths = await read('properties', 'hash', 100_000);
    filesAfter = await read('files', 'hash', 2_000_000);
  } catch (error) {
    return held(error === providerRejected ? 'provider_http_403' : 'provider_unavailable');
  }
  if ([beforePaths, afterPaths].some((value) =>
    typeof value?.save_path !== 'string' ||
    typeof value?.download_path !== 'string')) return held('storage_path_unverified');
  if (beforePaths.save_path !== afterPaths.save_path ||
      beforePaths.download_path !== afterPaths.download_path) {
    return held('storage_path_changed');
  }
  const safePath = value => storageMatches(expected, value);
  if (!safePath(beforePaths) || !safePath(afterPaths)) {
    return held('incomplete_path_outside_staging');
  }
  if (!Array.isArray(files) || !Array.isArray(filesAfter) ||
      files.length > MAX_TORRENT_FILES || filesAfter.length > MAX_TORRENT_FILES) return held('invalid_file_manifest');
  const index = snapshotFields.findIndex(key => before[key] !== after[key]);
  if (index >= 0) return changed(index + 2);
  if (beforePaths.piece_size !== afterPaths.piece_size) return changed(12);
  const fingerprint = (items) => JSON.stringify(items.map((file) => [
    file.index, file.name, file.size, file.priority, file.progress, file.piece_range,
  ]));
  if (fingerprint(files) !== fingerprint(filesAfter)) return held('manifest_changed');
  if (expectedFiles !== undefined) {
    if (!Array.isArray(expectedFiles) || expectedFiles.length < 1 ||
        expectedFiles.length > MAX_TORRENT_FILES || expectedFiles.some((file) =>
          typeof file?.name !== 'string' || !file.name ||
          !validTorrentFileSize(torrentFileKind(file.name), file.size))) {
      throw new TypeError('Invalid expected torrent files');
    }
    const signature = (items) => items.map((file) =>
      `${file.name}\0${file.size}`).sort();
    if (JSON.stringify(signature(filesAfter)) !== JSON.stringify(signature(expectedFiles))) {
      return held('metainfo_manifest_mismatch');
    }
  }
  return { state: 'torrent_snapshot', torrent: after, files: filesAfter, properties: afterPaths };
}
