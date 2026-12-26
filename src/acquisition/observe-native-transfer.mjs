import { MAX_ACQUISITION_VIDEOS } from './torrent-file-limits.mjs';
import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import { readNativeCompletion } from './read-native-completion.mjs';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';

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
  let attempt, request, start, plan;
  try {
    attempt = acquisitions.getAttempt(attemptId);
    request = requests.getRequest(attempt?.requestId);
    start = acquisitions.getStart(attemptId);
    plan = acquisitions.getFilePlan(attemptId);
  } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
  if (attempt?.status !== 'torrent_observed' ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(attempt.torrentHash) ||
      start?.torrentHash !== attempt.torrentHash ||
      request?.id !== attempt.requestId || request.status !== 'held' ||
      request.anidbId !== attempt.anidbId ||
      !Array.isArray(plan) || plan.length < 1 || plan.length > MAX_ACQUISITION_VIDEOS) {
    return held('invalid_batch_plan');
  }
  const planned = new Map();
  const targetIds = new Set();
  for (const file of plan) {
    if (torrentFileKind(file?.name) !== 'video' || planned.has(file.name) ||
        !Number.isSafeInteger(file.size) || file.size < 1 ||
        !Array.isArray(file.episodeIds) || file.episodeIds.length < 1 ||
        file.episodeIds.some((id) => !Number.isSafeInteger(id) || id < 1 ||
          targetIds.has(id))) return held('invalid_batch_plan');
    planned.set(file.name, file);
    for (const id of file.episodeIds) targetIds.add(id);
  }
  if (!Array.isArray(attempt.episodeIds) || targetIds.size !== attempt.episodeIds.length ||
      attempt.episodeIds.some((id) => !targetIds.has(id))) {
    return held('target_coverage_mismatch');
  }
  const bonuses=acquisitions.getBonusPlan?.(attemptId)??[];
  if(!Array.isArray(bonuses)||bonuses.length>20)return held('invalid_bonus_plan');
  for(const file of bonuses){
    if(torrentFileKind(file?.name)!=='video'||planned.has(file.name)||!Number.isSafeInteger(file.size)||file.size<1||!Number.isSafeInteger(file.anidbId)||file.anidbId<1||!['special','ova','movie','extra'].includes(file.kind)||!Array.isArray(file.episodeIds)||file.episodeIds.length!==1||!Number.isSafeInteger(file.episodeIds[0])||file.episodeIds[0]<1)return held('invalid_bonus_plan');
    planned.set(file.name,{...file,scope:'bonus'});
  }
  const selectedCount=plan.length+bonuses.length;
  const expected = { hash: attempt.torrentHash, category: 'negev',
    ...deliveryPaths(attempt.torrentHash, {saveRoot:qbitStagingRoot}) };
  if (delivery.hash !== expected.hash || delivery.savePath !== expected.savePath ||
      delivery.downloadPath !== expected.downloadPath) return held('storage_path_changed');
  let transfer = null;
  const completed = await read({ baseUrl: qbittorrent.baseUrl,
    sessionId: qbittorrent.sessionId, expected, fetchImpl, renewQbittorrent,
    stallSelection: bonuses.length ? null : acquisitions.getTorrentSelection?.(attemptId),
    onEmpty: sample => { if(transfer) transfer.emptySample=sample; },
    onTransfer: snapshot => { transfer = snapshot; } });
  if (completed?.state === 'completed_before_move')
    return acquisitions.recordNativeCompletion(attemptId, expected, nowMs);
  if (completed?.state !== 'complete') return completed?.state === 'held' &&
    completed.reason === 'incomplete' && transfer ? { ...completed, transfer } :
    completed ?? held('torrent_unavailable');
  if (!Array.isArray(completed.files) || completed.files.length !== selectedCount ||
      completed.files.some((file) => !planned.has(file.name) ||
        (planned.get(file.name).size !== undefined &&
          planned.get(file.name).size !== file.size)) ||
      new Set(completed.files.map((file) => file.name)).size !== selectedCount ||
      !Array.isArray(completed.subtitles) || completed.files.length + completed.subtitles.length > MAX_TORRENT_FILES) {
    return held('manifest_or_budget_mismatch');
  }
  return acquisitions.recordNativeCompletion(attemptId, expected, nowMs);
}
