import { storageMatches } from './staging-save-path.mjs';
import {emptyTransfer,connected} from './stall-observation.mjs';
import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { qbittorrentSessionCookie, validQbittorrentSessionId } from
  './qbittorrent-session-cookie.mjs';

const held = (reason) => ({ state: 'held', reason });

// Read file priorities only for a possible zero-byte pre-completion stall.
export async function observeTorrentCompletion({
  baseUrl, sessionId, expected, fetchImpl = fetch, timeoutMs = 10_000,
  stallSelection, onEmpty, onTransfer, requireStopped = false, startedMs, observedMs,
}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid qBittorrent URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== '/' ||
      !validQbittorrentSessionId(sessionId) ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(expected?.hash) ||
      typeof expected.category !== 'string' || !expected.category ||
      typeof expected.savePath !== 'string' || !expected.savePath.startsWith('/') ||
      typeof requireStopped !== 'boolean' ||
      (onTransfer !== undefined && typeof onTransfer !== 'function') ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError('Invalid qBittorrent observation configuration');
  }
  const headers = { Cookie: qbittorrentSessionCookie(sessionId),
    Accept: 'application/json' };
  let providerFailure = 'provider_unavailable';
  const timedOut = (error) => ['TimeoutError', 'AbortError'].includes(error?.name);
  const read = async (endpoint, parameter, maxChars) => {
    const url = new URL(`/api/v2/torrents/${endpoint}`, base);
    url.searchParams.set(parameter, expected.hash);
    let response;
    try {
      response = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      providerFailure = timedOut(error) ? 'provider_timeout' : 'provider_transport';
      throw error;
    }
    if (response.status !== 200) {
      await cancelResponseBody(response);
      providerFailure = response.status === 403 ? 'provider_http_403' : 'provider_http_error';
      throw new Error('qBittorrent read failed');
    }
    try { return await readBoundedJson(response, maxChars); }
    catch (error) {
      providerFailure = timedOut(error) ? 'provider_timeout' : 'provider_invalid_response';
      throw error;
    }
  };
  let before, beforePaths, files, after, afterPaths, filesAfter;
  try {
    const first = await read('info', 'hashes', 100_000);
    if (!Array.isArray(first) || first.length !== 1 ||
        first[0]?.hash?.toLowerCase() !== expected.hash.toLowerCase()) {
      return held('torrent_unavailable');
    }
    before = first[0];
    beforePaths = await read('properties', 'hash', 100_000);
    if (stallSelection && onEmpty && before.progress===0 && !(before.completion_on>0) &&
        ['stalledDL','stoppedDL'].includes(before.state)) files = await read('files', 'hash', 2_000_000);
    const final = await read('info', 'hashes', 100_000);
    if (!Array.isArray(final) || final.length !== 1 ||
        final[0]?.hash?.toLowerCase() !== expected.hash.toLowerCase()) {
      return held('torrent_changed');
    }
    after = final[0];
    afterPaths = await read('properties', 'hash', 100_000);
    if (files && after.state===before.state && after.progress===0 && !(after.completion_on>0)) filesAfter = await read('files', 'hash', 2_000_000);
  } catch { return held(providerFailure); }
  if ([beforePaths, afterPaths].some((value) =>
    typeof value?.save_path !== 'string' ||
    typeof value?.download_path !== 'string')) return held('storage_path_unverified');
  const safePath = value => storageMatches(expected, value);
  if (beforePaths?.save_path !== afterPaths?.save_path ||
      beforePaths?.download_path !== afterPaths?.download_path) {
    return held('storage_path_changed');
  }
  if (!safePath(beforePaths) || !safePath(afterPaths)) {
    return held('incomplete_path_outside_staging');
  }
  const sameOwner = before.hash === after.hash &&
    before.category === expected.category && after.category === expected.category &&
    before.save_path === expected.savePath && after.save_path === expected.savePath &&
    before.auto_tmm === false && after.auto_tmm === false &&
    before.force_start === false && after.force_start === false;
  if (sameOwner && expected.downloadPath !== undefined) {
    // The two existing snapshots must describe one registration. qBit
    // timestamps are in seconds, while the durable Start is in milliseconds.
    if (before.added_on !== after.added_on) return held('torrent_changed');
    const added=after.added_on, end=after.completion_on;
    const start=Math.floor(startedMs/1000), now=Math.floor(observedMs/1000);
    if (added!=null && (!Number.isSafeInteger(added) || added>start+2)) return held('torrent_changed');
    if (before.progress===1 && after.progress===1 && before.completion_on!==end) return held('torrent_changed');
    if (end>0 && (!Number.isSafeInteger(end) || end<added || end<start || end>now+2))
      return held('torrent_changed');
  }
  // After Shoko relocates completed data, qBittorrent can restart with
  // missingFiles and zero progress. Completion time survives the move.
  if (expected.downloadPath !== undefined && sameOwner && before.state === 'missingFiles' &&
      after.state === 'missingFiles' && Number.isSafeInteger(before.completion_on) &&
      before.completion_on > 0 && before.completion_on === after.completion_on) {
    return {state:'completed_before_move'};
  }
  if (sameOwner && expected.downloadPath !== undefined && after.state === 'missingFiles') {
    return held('transfer_interrupted');
  }
  if (sameOwner && onTransfer &&
      ['downloading', 'forcedDL', 'stalledDL', 'queuedDL', 'pausedDL', 'stoppedDL'].includes(after.state) &&
      Number.isFinite(after.progress) && after.progress >= 0 && after.progress < 1 &&
      Number.isSafeInteger(after.amount_left) && after.amount_left >= 0) {
    const eta = Number.isSafeInteger(after.eta) && after.eta > 0 &&
      after.eta <= 7 * 24 * 60 * 60 ? after.eta : null;
    const speed = Number.isSafeInteger(after.dlspeed) && after.dlspeed >= 0 &&
      after.dlspeed <= 10 * 1024 ** 3 ? after.dlspeed : null;
    const transferState = ['downloading', 'forcedDL'].includes(after.state)
      ? 'active' : after.state === 'stalledDL' ? 'stalled' :
        after.state === 'queuedDL' ? 'queued' : 'paused';
    const usefulProgress=[before,after].some(row=>['progress','downloaded','completed','pieces_have','downloaded_session','dlspeed'].some(k=>row[k]>0)) ||
      [files,filesAfter].some(list=>Array.isArray(list)&&list.some(f=>f?.progress>0));
    try { onTransfer({ ...(usefulProgress && after.progress<0.0001?{usefulProgress:true}:{}),progressBasisPoints: Math.floor(after.progress * 10_000),
      etaSeconds: eta, speedBytesPerSecond: speed, transferState }); }
    catch { /* Display telemetry must never authorize or block an import. */ }
  }
  if (!sameOwner) return held('torrent_changed');
  const complete = row => row.progress===1 && row.amount_left===0 &&
    ['uploading','pausedUP','queuedUP','stalledUP','forcedUP','stoppedUP'].includes(row.state);
  if (complete(after) && before.progress<1 && before.amount_left>0) return held('completion_transition');
  if (complete(before)!==complete(after)) return held('torrent_changed');
  if (complete(after)) {
    if (requireStopped && (before.state!=='stoppedUP'||after.state!=='stoppedUP')) return held('torrent_not_stopped');
    return {state:'complete'};
  }
  if (Array.isArray(files) && files.length && files.length<=MAX_TORRENT_FILES &&
      Array.isArray(filesAfter) && files.length===filesAfter.length &&
      JSON.stringify(files)===JSON.stringify(filesAfter)) {
    const selection=typeof stallSelection==='function'?stallSelection():stallSelection;
    const sample=emptyTransfer(before,after,filesAfter,selection);
    if(sample && await connected(base,headers,fetchImpl,timeoutMs))onEmpty(sample);
  }
  return held('incomplete');
}
