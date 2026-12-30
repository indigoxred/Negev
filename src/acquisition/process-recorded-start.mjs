import { evaluateStagingMountIsolation } from './staging-mount-isolation.mjs';
import { cancelResponseBody } from '../http/bounded-response.mjs';
import { deliveryPaths } from './staging-save-path.mjs';
import { parkOwnedRetainedPack, reconcileOwnedRetainedPack, reconcileRetainedPack } from './retained-pack-observation.mjs';
import { startStoppedCandidate } from './start-stopped-candidate.mjs';
import { observeStoppedManifest } from './observe-stopped-manifest.mjs';
import { qbittorrentSessionCookie } from './qbittorrent-session-cookie.mjs';
import { exceedsLegacyBatchLimit } from './torrent-file-limits.mjs';
import { checkAcquisitionAccess } from './acquisition-access.mjs';
import { recoverTorrentSelection } from './recover-torrent-selection.mjs';
import { runPrestartMismatchRetirement } from './run-prestart-mismatch-retirement.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/process-recorded-start');

// Explicit one-attempt continuation. Identity, hash and file plan come from
// the durable acquisition journal, never from a caller-supplied title or URL.
// The start gate still rechecks stopped qBittorrent, staging and absence proof.
export async function processRecordedStart({ attemptId, requests, acquisitions, authorizeRequest,
  stagingHostPath, qbitStagingRoot, qbittorrent, inspectMounts,
  verifyStagingRoot, realpathImpl, readEvidence, readPublicCoverage,
  readRelatedTitles, loadDetail, releaseQueries, readVideoExtensions, readBonusOwnership, offlineLookup, inspectCorrespondence, readRegisteredIdentity,
  publicLibraryIds, fetchImpl = fetch, renewQbittorrent, now = Date.now,
  legacyCopy = false, attemptOperationHeld = false, start = startStoppedCandidate } = {}) {
  if (!Number.isSafeInteger(attemptId) || attemptId < 1 ||
      typeof requests?.getRequest !== 'function' ||
      typeof acquisitions?.getAttempt !== 'function' ||
      typeof acquisitions?.getFilePlan !== 'function' ||
      typeof acquisitions?.recordTorrent !== 'function' ||
      typeof acquisitions?.getStart !== 'function' ||
      typeof stagingHostPath !== 'string' || !stagingHostPath ||
      typeof qbittorrent?.baseUrl !== 'string' ||
      typeof qbittorrent?.sessionId !== 'string' ||
      (typeof verifyStagingRoot !== 'function' &&
        (typeof inspectMounts !== 'function' || typeof realpathImpl !== 'function')) ||
      typeof readEvidence !== 'function' ||
      !Array.isArray(publicLibraryIds) || publicLibraryIds.length < 1 ||
      typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      typeof start !== 'function') {
    throw new TypeError('Invalid recorded start');
  }
  let attempt, plan, intent, selection;
  try {
    attempt = acquisitions.getAttempt(attemptId);
    if (!attempt) return held('attempt_missing');
    if (qbitStagingRoot?.importPath && !acquisitions.nativeDelivery(attemptId)) return held('delivery_not_recorded');
    intent = acquisitions.getStart(attemptId);
    if (intent) return { state: intent.status, sendNow: false };
    const mainPlan=acquisitions.getFilePlan(attemptId);
    plan=mainPlan?[...mainPlan,...(acquisitions.getBonusPlan?.(attemptId)??[])]:null;
    selection = acquisitions.getTorrentSelection?.(attemptId);
    if (selection && selection.torrentHash !== attempt.expectedHash) return held('torrent_conflict');
  } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
  const retained = acquisitions.getRetainedPack?.(attemptId);
  if(retained && legacyCopy) return held('retained_pack_unverified');
  if (retained && attempt.status === 'dispatch_unknown') {
    const expected = {hash:attempt.expectedHash,category:'negev',
      ...deliveryPaths(attempt.expectedHash,{saveRoot:qbitStagingRoot})};
    if(!selection) return held('retained_pack_unverified');
    const reconcile=attemptOperationHeld ? reconcileOwnedRetainedPack : reconcileRetainedPack;
    const recovered=await reconcile({ledger:acquisitions,attemptId,authorizeRequest,
      verifyStagingRoot,expected,expectedFiles:selection.files,
      ...qbittorrent,saveRoot:qbitStagingRoot,hostPath:stagingHostPath,fetchImpl,now});
    if(recovered.state!=='stopped_observed') return recovered;
    attempt=acquisitions.getAttempt(attemptId);
  }
  if (attempt.status === 'dispatch_unknown' && attempt.expectedHash) {
    // The indexer may no longer list the release after qBittorrent accepted
    // it. Reconcile the saved hash from qBittorrent; never send another add.
    const pending = { hash: attempt.expectedHash, category: 'negev',
      ...deliveryPaths(attempt.expectedHash,
        { saveRoot: qbitStagingRoot }) };
    let observed = await observeStoppedManifest({
      baseUrl: qbittorrent.baseUrl, sessionId: qbittorrent.sessionId,
      expected: pending, fetchImpl, saveRoot: qbitStagingRoot,
      allowSelectedPassive: true,
      plannedFileNames: plan?.map((file) => file.name),
      excludedFileNames: selection?.excludedFileNames, expectedFiles: selection?.files,
    });
    const signature = files => JSON.stringify(files.map(file =>
      [file.name, file.size]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    if (!selection && observed.state === 'manifest_safe' && plan &&
        signature(observed.videos) !== signature(plan) &&
        typeof acquisitions.recordTorrentSelection === 'function') {
      if (plan.some(file=>!observed.videos.some(item=>item.name===file.name && item.size===file.size))) return held('file_plan_mismatch');
      const recovered = await recoverTorrentSelection({ acquisitions, attemptId,
        expected: pending, plan, qbittorrent, fetchImpl });
      if (recovered.state !== 'selection_recovered') return recovered;
      const saved = acquisitions.recordTorrentSelection({ attemptId, hash: pending.hash,
        files: recovered.files, excludedFileNames: recovered.excludedFileNames, nowMs: now() });
      if (saved.state !== 'selection_recorded') return saved;
      selection = acquisitions.getTorrentSelection(attemptId);
      observed = await observeStoppedManifest({ baseUrl: qbittorrent.baseUrl,
        sessionId: qbittorrent.sessionId, expected: pending, fetchImpl,
        saveRoot: qbitStagingRoot, allowSelectedPassive: true,
        plannedFileNames: plan.map(file => file.name),
        excludedFileNames: selection.excludedFileNames, expectedFiles: selection.files });
    }
    if (observed.state === 'manifest_needs_exclusions') {
      try {
        if (typeof verifyStagingRoot === 'function') {
          if ((await verifyStagingRoot())?.state !== 'verified_staging_root') return held('staging_root_unverified');
        } else {
          const mounts=await inspectMounts();
          const isolation=evaluateStagingMountIsolation(mounts,{hostPath:stagingHostPath});
          if (isolation.state!=='isolated_mount') return isolation;
          if (await realpathImpl(stagingHostPath)!==stagingHostPath) return held('staging_path_not_canonical');
        }
      } catch { return held('staging_root_unverified'); }
      const access = await checkAcquisitionAccess(authorizeRequest, { attemptId, requestId: attempt.requestId });
      if (access.state === 'held') return access;
      const body = new URLSearchParams({ hash: pending.hash,
        id: observed.passive.map((file) => String(file.index)).join('|'),
        priority: '0' });
      try {
        const receipt = await fetchImpl(new URL('/api/v2/torrents/filePrio', qbittorrent.baseUrl), {
          method: 'POST', headers: { Cookie: qbittorrentSessionCookie(qbittorrent.sessionId),
            'Content-Type': 'application/x-www-form-urlencoded' },
          body, redirect: 'manual', signal: AbortSignal.timeout(10_000),
        });
        await cancelResponseBody(receipt);
      } catch { /* Re-observe the exact stopped torrent after an uncertain response. */ }
      observed = await observeStoppedManifest({
        baseUrl: qbittorrent.baseUrl, sessionId: qbittorrent.sessionId,
        expected: pending, fetchImpl, saveRoot: qbitStagingRoot,
        plannedFileNames: plan?.map((file) => file.name),
        excludedFileNames: selection?.excludedFileNames, expectedFiles: selection?.files,
      });
      if (observed.reason === 'unexpected_selected_file') {
        return held('passive_exclusion_unconfirmed');
      }
    }
    if (observed.state === 'manifest_needs_exclusions') {
      return held('passive_exclusion_unconfirmed');
    }
    if (observed.state !== 'manifest_safe') return observed;
    if (!plan || signature(observed.videos) !== signature(plan)) {
      return held('file_plan_mismatch');
    }
    let recorded;
    try { recorded = acquisitions.recordTorrent({ attemptId,
      hash: attempt.expectedHash, nowMs: now() }); }
    catch (error) { return heldAfter(error, 'attempt_unavailable'); }
    if (recorded.state !== 'torrent_observed') return recorded;
    attempt = acquisitions.getAttempt(attemptId);
  }
  if (attempt.status !== 'torrent_observed' || !attempt.torrentHash) {
    return held('torrent_not_observed');
  }
  if (!plan) return held('file_plan_missing');
  const expected = { hash: attempt.torrentHash, category: 'negev',
    ...deliveryPaths(attempt.torrentHash,
      { saveRoot: qbitStagingRoot }) };
  const retireSatisfiedPack = !retained && typeof verifyStagingRoot === 'function' &&
    typeof acquisitions.getSatisfiedPackRetirement === 'function'
    ? satisfiedPack => runPrestartMismatchRetirement({ ledger: acquisitions, attemptId, preserveRegistration:true,
      hash: expected.hash, baseUrl: qbittorrent.baseUrl, stagingRoot: stagingHostPath,
      saveRoot: qbitStagingRoot, verifyStagingRoot, fetchImpl, now, satisfiedPack,
      sessionGate: { get: async () => ({ state: 'authenticated', sessionId: qbittorrent.sessionId }) } })
    : undefined;
  const pendingRemoval = acquisitions.getSatisfiedPackRetirement?.(attemptId);
  if(retained?.phase==='parking') {
    if(!selection) return held('retained_pack_unverified');
    return parkOwnedRetainedPack({ledger:acquisitions,attemptId,verifyStagingRoot,expected,
      expectedFiles:selection.files,hostPath:stagingHostPath, ...qbittorrent,saveRoot:qbitStagingRoot,fetchImpl,now});
  }
  if (pendingRemoval === 'delete_unknown') return retireSatisfiedPack?.() ?? held('staging_root_unverified');
  if (pendingRemoval === 'requested') {
    // An interrupted pre-send intent cannot authorize a delete from old proof.
    const cancelled = acquisitions.cancelStalledRetirement({ attemptId, hash: expected.hash });
    if (cancelled.state !== 'retirement_cancelled') return cancelled;
  }
  if (legacyCopy && exceedsLegacyBatchLimit(attempt.episodeIds, plan)) {
    return held('legacy_batch_limit_exceeded');
  }
  return start({ ledger: acquisitions, attemptId, expected, authorizeRequest, legacyCopy,
    hostPath: stagingHostPath, inspectMounts, verifyStagingRoot, realpathImpl,
    saveRoot: qbitStagingRoot,
    baseUrl: qbittorrent.baseUrl, sessionId: qbittorrent.sessionId,
    readRequest: (id) => requests.getRequest(id), readEvidence, readPublicCoverage,
    readRelatedTitles, loadDetail, releaseQueries, readVideoExtensions, readBonusOwnership, offlineLookup, inspectCorrespondence, readRegisteredIdentity,
    publicLibraryIds, fetchImpl, renewQbittorrent, now, retireSatisfiedPack });
}
