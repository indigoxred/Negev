import { checkedPublicCoverage } from './checked-public-coverage.mjs';
import { MAX_ACQUISITION_TARGETS } from './torrent-file-limits.mjs';
import { confirmMissingTargets } from './confirm-missing-targets.mjs';
import { checkAcquisitionAccess } from './acquisition-access.mjs';

const held = (reason, episodeId) => ({ state: 'held', reason,
  ...(episodeId === undefined ? {} : { episodeId }) });
const validId = (id) => Number.isSafeInteger(id) && id > 0;

// The observation must be one fresh, complete snapshot for the chosen
// targets. A Shoko import waiting for Plex is not an absent target.
export async function reserveMissingTargets({ request, candidate, episodeIds, activeEpisodeIds = [],
  readEvidence, readPublicCoverage, publicLibraryIds, ledger, authorizeRequest,
  firstTimePolicy = 'strict', now = Date.now, beforeReserve, park, preparedHash, plannedFiles, claimPreparedTorrent, unsentReplacements=[] }) {
  if (!validId(request?.id) || !validId(request.anidbId) || request.status !== 'held' ||
      !Array.isArray(request.episodeIds) || request.episodeIds.length === 0 ||
      request.episodeIds.some((id) => !validId(id)) ||
      !Array.isArray(episodeIds) || episodeIds.length === 0 || episodeIds.length > MAX_ACQUISITION_TARGETS ||
      episodeIds.some((id) => !validId(id) || !request.episodeIds.includes(id)) ||
      new Set(episodeIds).size !== episodeIds.length ||
      !validId(candidate?.indexerId) || typeof candidate.guid !== 'string' || !candidate.guid ||
      !Array.isArray(publicLibraryIds) || publicLibraryIds.length === 0 ||
      publicLibraryIds.some((id) => !validId(id)) ||
      typeof readEvidence !== 'function' || typeof ledger?.reserve !== 'function' ||
      (beforeReserve !== undefined && typeof beforeReserve !== 'function') ||
      !['strict', 'single_uncertain_attempt'].includes(firstTimePolicy) ||
      typeof now !== 'function') {
    throw new TypeError('Invalid missing-target reservation');
  }
  // An observed torrent already owns these exact targets. Report that
  // ownership before asking for a new absence fence, which may be temporarily
  // unavailable while Shoko is processing the earlier download. This path
  // never reserves a new attempt or authorizes a second torrent send.
  let owned;
  try { owned = ledger.getOwnedObservedCandidate?.({ requestId: request.id,
    candidate, episodeIds }); }
  catch { return held('claim_unavailable'); }
  if (owned !== undefined && owned !== null) {
    return owned.state === 'owned_observed' && validId(owned.attemptId) ?
      { state: 'existing', attemptId: owned.attemptId,
        status: 'torrent_observed' } : held('claim_unavailable');
  }
  const access = await checkAcquisitionAccess(authorizeRequest, { requestId: request.id, episodeIds });
  if (access.state === 'held') return access;
  const checked = await confirmMissingTargets({ request, episodeIds,
    readEvidence, publicLibraryIds, firstTimePolicy, now });
  if (checked.state !== 'missing_confirmed') return checked;
  let preflight;
  if (beforeReserve) {
    try { preflight = await beforeReserve(); }
    catch { return held('candidate_preflight_unavailable'); }
    if (preflight?.state !== 'ready') return preflight?.state === 'held' &&
      typeof preflight.reason === 'string' ? preflight :
      held('candidate_preflight_unavailable');
  }
  const coverage = await checkedPublicCoverage(readPublicCoverage, request, now);
  if (coverage.state === 'held') return coverage;
  // A newer public witness supersedes the missing snapshot. Replan before
  // registering the torrent, leaving replacement and existing claims alone.
  const overlap = coverage.availableEpisodeIds.find(id => episodeIds.includes(id));
  if (!park && overlap !== undefined) return held('availability_evidence_stale', overlap);
  // Journal the reservation time, even when the preceding provider reads
  // took time. Empty-search recovery compares its evidence against this write.
  let parked;
  if(park){
    if(!readPublicCoverage || coverage.availableEpisodeIds.some(id=>episodeIds.includes(id))||
      preflight?.absentTorrentHash!==preparedHash || preflight.retainedTorrent ||
      now()-checked.observedAtMs>30000)return held('stall_predecessor_changed');
    const access=await checkAcquisitionAccess(authorizeRequest,{requestId:request.id,episodeIds});
    if(access.state==='held')return access;
    parked=await park({candidate,hash:preparedHash,plannedFiles,checkedMs:checked.observedAtMs,
      availableEpisodeIds:coverage.availableEpisodeIds,activeEpisodeIds,restricted:access.restricted,
      futureOnlyEvidence:access.futureOnlyEvidence});
    if(!parked)return held('stall_predecessor_changed');
  }
  const reservedAtMs = now();
  if (!Number.isSafeInteger(reservedAtMs) || reservedAtMs < checked.checkedAtMs) {
    return held('availability_clock_invalid');
  }
  if (checked.historical && preflight?.retainedTorrent) return held('replacement_scope_unverified');
  // Coverage can yield to a newer observation on the shared registration reader.
  if (preflight?.registeredCurrent && !preflight.registeredCurrent()) return held('provider_unavailable');
  const reservation = ledger.reserve({ requestId: request.id, candidate, episodeIds, activeEpisodeIds, availableEpisodeIds:coverage.availableEpisodeIds, restricted: access.restricted,
    futureOnlyEvidence: access.futureOnlyEvidence,
    unsentReplacements,...(parked?{parked}:{}),
    ...(preparedHash===undefined?{}:{preparedHash,plannedFiles}),
    ...(claimPreparedTorrent ? { claimPreparedTorrent } : {}),
    evidencePolicy: checked.evidencePolicy ?? 'strict',
    ...(preflight?.absentTorrentHash === preparedHash && typeof preparedHash === 'string'
      ? { absentTorrentHash: preflight.absentTorrentHash, absentTorrentObservedMs: preflight.observedAtMs,
        absentPredecessorHashes: preflight.absentPredecessorHashes,
      } : {}),
    ...(preflight?.retainedTorrent ? { retainedTorrent:preflight.retainedTorrent } : {}),
    ...(beforeReserve && claimPreparedTorrent && preparedHash
      ? { missingEvidenceObservedMs: checked.observedAtMs } : {}),
    nowMs: reservedAtMs });
  return checked.historical ? {...reservation, historical:true} : reservation;
}
