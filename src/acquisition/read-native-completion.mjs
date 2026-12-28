import { validQbittorrentSessionId } from
  './qbittorrent-session-cookie.mjs';
import { observeTorrentCompletion } from './qbittorrent-observation.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/read-native-completion');

export async function readNativeCompletion({ baseUrl, sessionId, expected, startedMs, observedMs,
  fetchImpl = fetch, observe = observeTorrentCompletion,
  renewQbittorrent, stallSelection, onEmpty, onTransfer } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid qBittorrent URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash ||
      !validQbittorrentSessionId(sessionId) ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(expected?.hash) ||
      expected?.category !== 'negev' ||
      typeof expected.savePath !== 'string' || !expected.savePath.startsWith('/') ||
      typeof fetchImpl !== 'function' || typeof observe !== 'function' ||
      (onTransfer !== undefined && typeof onTransfer !== 'function') ||
      (renewQbittorrent !== undefined && typeof renewQbittorrent !== 'function')) {
    throw new TypeError('Invalid qBittorrent observation configuration');
  }
  let activeSessionId = sessionId;
  let activeFetch = fetchImpl;
  let renewedOnce = false;
  const input = () => ({ baseUrl, sessionId: activeSessionId,
    expected, startedMs, observedMs, requireStopped:true, fetchImpl: activeFetch, ...(stallSelection?{stallSelection,onEmpty}:{}), ...(onTransfer?{onTransfer}:{}) });
  const renewSession = async () => {
    if (!renewQbittorrent || renewedOnce) return held('provider_http_403');
    renewedOnce = true;
    let renewed;
    try { renewed = await renewQbittorrent(activeSessionId); }
    catch (error) { return heldAfter(error, 'authentication_unavailable'); }
    if (renewed?.state !== 'authenticated') return held(
      typeof renewed?.reason === 'string' ? renewed.reason : 'authentication_unavailable');
    if (!validQbittorrentSessionId(renewed.sessionId) ||
        typeof renewed.fetchImpl !== 'function') return held('authentication_unavailable');
    activeSessionId = renewed.sessionId;
    activeFetch = renewed.fetchImpl;
    return { state: 'authenticated' };
  };
  let before;
  try { before = await observe(input()); }
  catch (error) { return heldAfter(error, 'torrent_unavailable'); }
  if (before?.reason === 'provider_http_403') {
    const renewed = await renewSession();
    if (renewed.state !== 'authenticated') return renewed;
    try { before = await observe(input()); }
    catch (error) { return heldAfter(error, 'torrent_unavailable'); }
  }
  return before ?? held('torrent_unavailable');
}
