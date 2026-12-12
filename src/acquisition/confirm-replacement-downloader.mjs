import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { qbittorrentSessionCookie } from './qbittorrent-session-cookie.mjs';

import { stagingSavePath } from './staging-save-path.mjs';

export function stoppedPrivateEntry(row,privateHashes,saveRoot) {
  return privateHashes.includes(row?.hash) && row.category==='negev' &&
    row.save_path===stagingSavePath(row.hash,{saveRoot}) && row.auto_tmm===false &&
    row.force_start===false && ['pausedUP','stoppedUP'].includes(row.state) &&
    row.progress===1 && row.amount_left===0 && row.dlspeed===0 && row.upspeed===0;
}
export async function confirmReplacementDownloader({ hashes, privateHashes=[], saveRoot, baseUrl, sessionId, fetchImpl,
  timeoutMs = 10_000 }) {
  if (!hashes.length) return null;
  if (hashes.length > 20 || hashes.some(hash => !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash ?? ''))) {
    return { state: 'held', reason: 'replacement_scope_unverified' };
  }
  try {
    const url = new URL('/api/v2/torrents/info', baseUrl);
    url.searchParams.set('hashes', hashes.join('|'));
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
      headers: { Cookie: qbittorrentSessionCookie(sessionId), Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return { state: 'held', reason: response.status === 403 ? 'provider_http_403' : 'provider_unavailable' };
    }
    const torrents = await readBoundedJson(response, 100_000);
    if (!Array.isArray(torrents)) return { state: 'held', reason: 'provider_unavailable' };
    if (torrents.length && new Set(torrents.map(row=>row.hash)).size===torrents.length &&
        torrents.every(row=>hashes.includes(row.hash)&&stoppedPrivateEntry(row,privateHashes,saveRoot))) return null;
    return torrents.length ? { state: 'held', reason: 'torrent_still_present' } : null;
  } catch {
    return { state: 'held', reason: 'provider_unavailable' };
  }
}
