import { readNativeCompletion } from './read-native-completion.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/observe-native-transfer');
import { deliveryPaths } from './staging-save-path.mjs';

// Completion is a downloader receipt. Only independent availability evidence
// can mark a requested episode playable.
export async function observeNativeTransfer({requests, acquisitions, attemptId,
  qbitStagingRoot, nowMs, qbittorrent, fetchImpl, renewQbittorrent, read = readNativeCompletion}) {
  const delivery = acquisitions.nativeDelivery(attemptId);
  if (!delivery) return held('delivery_not_recorded');
  let attempt, request, start;
  try {
    attempt = acquisitions.getAttempt(attemptId);
    request = requests.getRequest(attempt?.requestId);
    start = acquisitions.getStart(attemptId,true);
  } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
  if (attempt?.status !== 'torrent_observed' ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(attempt.torrentHash) ||
      start?.torrentHash !== attempt.torrentHash ||
      request?.id !== attempt.requestId || request.status !== 'held' ||
      request.anidbId !== attempt.anidbId) return held('torrent_ownership_changed');
  const expected = { hash: attempt.torrentHash, category: 'negev',
    ...deliveryPaths(attempt.torrentHash, {saveRoot:qbitStagingRoot}) };
  if (delivery.hash !== expected.hash || delivery.savePath !== expected.savePath ||
      delivery.downloadPath !== expected.downloadPath) return held('storage_path_changed');
  let transfer = null;
  const completed = await read({ baseUrl: qbittorrent.baseUrl,
    sessionId: qbittorrent.sessionId, expected, startedMs:start.createdMs, observedMs:nowMs, fetchImpl, renewQbittorrent,
    stallSelection: () => acquisitions.getTorrentSelection?.(attemptId),
    onEmpty: sample => { if(transfer) transfer.emptySample=sample; },
    onTransfer: snapshot => { transfer = snapshot; } });
  if (completed?.state === 'completed_before_move')
    return acquisitions.recordNativeCompletion(attemptId, expected, nowMs);
  if (completed?.state !== 'complete') return completed?.state === 'held' &&
    completed.reason === 'incomplete' && transfer ? { ...completed, transfer } :
    completed ?? held('torrent_unavailable');
  return acquisitions.recordNativeCompletion(attemptId, expected, nowMs);
}
