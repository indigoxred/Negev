import { observeNativeTransfer } from './observe-native-transfer.mjs';
import { openQualityInspectionRetry } from './quality-inspection-retry.mjs';
import { createBonusOwnershipReader } from './bonus-ownership.mjs';
import { createAcquisitionRequestProcessor } from './acquisition-request-processor.mjs';
import { submitMissingCandidate } from './submit-missing-candidate.mjs';
import { processRecordedStart } from './process-recorded-start.mjs';
import { readShokoEpisodeFiles } from '../availability/shoko-episode-files.mjs';
import { previewOfflineRelease } from '../identity/shoko-offline-preview.mjs';
import { readAniDbRelatedTitles } from '../catalogue/shoko-related-titles.mjs';
import { readShokoVideoExtensions } from './shoko-video-extensions.mjs';
import { checkAcquisitionAccess } from './acquisition-access.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { hasFutureOnlyConsent, futureOnlyExcludedTargets } from './release-control.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/acquisition-stage-processors');

// Bind the real guarded stages to one service's journals and providers. This
// does not create a timer or perform I/O. The caller must still prove installed
// availability, path, credential and Import gates before starting a pipeline.
export function createAcquisitionStageProcessors({ requests, acquisitions,
  qualityInspectionRetry = openQualityInspectionRetry(),
  discoverCandidates, previewCandidate, loadDetail, hydrateMetadata = null, selectAutoRelease, priorMiss,
  readRegisteredIdentity, inspectCorrespondence, recordDecision,
  releaseQueries, readEvidence, readPublicCoverage, observePublicTarget,
  publicSections, prowlarr,
  stagingHostPath, qbitStagingRoot, pureMode=false, inspectMounts,
  verifyStagingRoot, realpathImpl,
  readRelatedTitles, readStoryRelations,
  ownershipGate = null, canAcquireRestrictedBonuses = () => false, authorizeRequest,
  readSelectedBonusRelease = null,
  shoko,
  providerFetchImpl = fetch, now = Date.now,
  today = () => new Date(now()).toISOString().slice(0, 10),
  readVideoExtensions = () => readShokoVideoExtensions({
    baseUrl: shoko.baseUrl, apiKey: shoko.apiKey,
    fetchImpl: providerFetchImpl }),
  firstTimePolicy = 'strict' } = {}) {
  const episode = publicSections?.episode;
  const movie = publicSections?.movie;
  if (typeof requests?.getRequest !== 'function' ||
      typeof acquisitions?.getAttempt !== 'function' ||
      [discoverCandidates, previewCandidate, loadDetail, releaseQueries,
        readEvidence, readPublicCoverage, realpathImpl, providerFetchImpl, now, today,
        readVideoExtensions,
      ].some((fn) => typeof fn !== "function") ||
      !Array.isArray(episode) || episode.length < 1 || episode.length > 20 ||
      !Array.isArray(movie) || movie.length > 20 ||
      [...episode, ...movie].some((id) => !validId(id)) ||
      new Set([...episode, ...movie]).size !== episode.length + movie.length ||
      !['strict', 'single_uncertain_attempt'].includes(firstTimePolicy) ||
      typeof prowlarr?.baseUrl !== 'string' ||
      typeof prowlarr?.apiKey !== 'string' ||
      !Array.isArray(prowlarr?.indexerIds) ||
      typeof shoko?.baseUrl !== 'string' ||
      typeof shoko?.apiKey !== 'string' ||
      typeof shoko?.providerId !== 'string' ||
      [stagingHostPath]
        .some((value) => typeof value !== 'string' || !value) ||
      (typeof verifyStagingRoot !== 'function' && typeof inspectMounts !== 'function') ||
      (readRelatedTitles !== undefined && typeof readRelatedTitles !== 'function') ||
      (readStoryRelations !== undefined && typeof readStoryRelations !== 'function') ||
      (readSelectedBonusRelease !== null && typeof readSelectedBonusRelease !== 'function') ||
      (ownershipGate !== null && (typeof ownershipGate?.refresh !== 'function' ||
        typeof ownershipGate?.status !== 'function'))) {
    throw new TypeError('Invalid acquisition stage providers');
  }
  const authorizeSend = async input => {
    const access = await checkAcquisitionAccess(authorizeRequest, input);
    if (access.state === 'held') return access;
    const attempt = input.attemptId === undefined ? null : acquisitions.getAttempt(input.attemptId);
    const requestId = input.requestId ?? attempt?.requestId;
    const control = requests.getReleaseControl?.(requestId, now());
    if (!hasFutureOnlyConsent(control)) return { restricted: false, ...access };
    const episodeIds = attempt?.episodeIds ?? input.episodeIds;
    if (!control.futureOnlyOptedInOn || !episodeIds?.length) return held('release_selection_pending');
    const request = requests.getRequest(requestId);
    if (request?.status !== 'held') return held('request_missing');
    const detail = await loadDetail({ anidbId: request.anidbId });
    if (detail?.state === 'busy') return held('metadata_reader_busy');
    if (!isCompleteAniDbDetail(detail, request.anidbId) || typeof detail.restricted !== 'boolean') {
      return held('detail_unavailable');
    }
    const blocked = futureOnlyExcludedTargets(control, detail, episodeIds, today());
    if (blocked.length) {
      const configured = control.futureOnlyExcludedEpisodeIds;
      if (!Array.isArray(configured) || blocked.some(id => configured.includes(id))) {
        return held('release_selection_pending');
      }
      const dates = new Map(detail.episodes.filter(episode => episode.type === 'Episode')
        .map(episode => [episode.id, parsePartialDate(episode.airDate, true)?.first]));
      if (blocked.some(id => dates.has(id) && dates.get(id) <= control.futureOnlyOptedInOn)) {
        return held('release_selection_pending');
      }
      return held(blocked.every(id => dates.get(id)) ? 'episode_not_aired' : 'detail_unavailable');
    }
    return { ...access, restricted: access.restricted === true || detail.restricted,
      futureOnlyEvidence: { revision: control.revision, episodeIds: [...episodeIds] } };
  };
  authorizeSend.needsDirectStoryCheck = id => authorizeRequest?.needsDirectStoryCheck?.(id) ||
    hasFutureOnlyConsent(requests.getReleaseControl?.(id, now()));
  const checkOwnership = async (anidbId) => {
    if (!ownershipGate) return null;
    try {
      if ((await ownershipGate.refresh())?.state !== 'ready') {
        return held('sonarr_ownership_unavailable');
      }
      const status = ownershipGate.status(anidbId);
      return status === 'eligible' ? null :
        held(status === 'owned' ? 'sonarr_title_owned' :
          status === 'unmapped' ? 'sonarr_identity_unmapped' :
            'sonarr_ownership_unavailable');
    } catch (error) { return heldAfter(error, 'sonarr_ownership_unavailable'); }
  };
  const publicLibraryIds = (kind) => kind === 'movie'
    ? [...episode, ...movie] : [...episode];
  const relatedTitleReader = readRelatedTitles ?? (({ anidbId }) =>
    readAniDbRelatedTitles({ baseUrl: shoko.baseUrl,
      apiKey: shoko.apiKey, anidbId, fetchImpl: providerFetchImpl }));
  const createLookup = (providerScope = {}) => ({ filename }, signal) => previewOfflineRelease({ signal, providerScope,
    baseUrl: shoko.baseUrl, apiKey: shoko.apiKey,
    filename, fetchImpl: providerFetchImpl });
  const readBonusOwnership=createBonusOwnershipReader({readEpisode:target=>readShokoEpisodeFiles({baseUrl:shoko.baseUrl,apiKey:shoko.apiKey,...target,purpose:'first_time',fetchImpl:providerFetchImpl})});
  const selectedBonusOwnership = (extras, parentId) => {
    if (!extras?.length || !ownershipGate && !readSelectedBonusRelease) return readBonusOwnership;
    const selected = new Set(extras.map(extra => `${extra.anidbId}:${extra.episodeId}`));
    const byTitle = Map.groupBy(extras, extra => extra.anidbId);
    const ownershipChecks = new Map();
    const releaseChecks = new Map();
    return async target => {
      if (selected.has(`${target.anidbId}:${target.episodeId}`)) {
        if (target.anidbId !== parentId && ownershipGate) {
          if (!ownershipChecks.has(target.anidbId)) {
            ownershipChecks.set(target.anidbId, checkOwnership(target.anidbId));
          }
          const denied = await ownershipChecks.get(target.anidbId);
          if (['sonarr_title_owned', 'sonarr_identity_unmapped'].includes(denied?.reason)) {
            return { state: 'owned' };
          }
        }
        if (readSelectedBonusRelease) {
          if (!releaseChecks.has(target.anidbId)) {
            releaseChecks.set(target.anidbId, readSelectedBonusRelease(byTitle.get(target.anidbId)));
          }
          const release = (await releaseChecks.get(target.anidbId)).get(target.episodeId);
          if (['selected_extra_not_released', 'selected_extra_release_unknown'].includes(release?.reason)) {
            return { state: 'uncertain' };
          }
        }
        // Temporary read failures still go through the fresh new-send guard.
      }
      return readBonusOwnership(target);
    };
  };
  // Request claims can overlap. Keep slow evaluation and all submission
  // side effects serial, independent of the paced listing reads.
  let evaluations=Promise.resolve();
  const serial=fn=>{
    const result=evaluations.then(fn);
    evaluations=result.then(()=>{},()=>{});
    return result;
  };
  return {
    async processRequest({ qbittorrent, fetchImpl, providerFetchImpl: searchFetch,
      renewQbittorrent,
      ...claim } = {}) {
      const offlineLookup = createLookup();
      if (typeof fetchImpl !== 'function' ||
          typeof searchFetch !== 'function' ||
          typeof qbittorrent?.baseUrl !== 'string' ||
          typeof qbittorrent?.sessionId !== 'string') {
        return Promise.resolve(held('provider_unavailable'));
      }
      if (ownershipGate) {
        let request;
        try { request = requests.getRequest(claim.requestId); }
        catch (error) { return heldAfter(error, 'request_unavailable'); }
        const ownership = await checkOwnership(request?.anidbId);
        if (ownership) return ownership;
      }
      const process = createAcquisitionRequestProcessor({ qualityInspectionRetry, now, today, recordDecision,
        adaptive:true, maxPreflights:5,
        readRequest: (id) => requests.getRequest(id),
        rememberSubscription(id,revision,available) {
          const profile=acquisitions.suggestedSubscription?.(id,episode=>available.has(episode));
          if (!profile || profile.resolution>=2160) return;
          const current=requests.getRequest(id);
          if (!current?.monitorFuture || current.watchClosed || current.status!=='held' ||
              current.episodeIds.some(episode=>!available.has(episode))) return;
          const time=now();
          requests.updateReleasePreference(id,revision,{...profile,strict:true,automatic:true,
            knownEpisodeIds:[...available],createdMs:time},time);
        },
        readReleaseControl: requests.getReleaseControl?.bind(requests),
        selectAutoRelease, priorMiss,
        consumeReleaseChoice: requests.consumeReleaseChoice?.bind(requests),
        retryOverBudgetAuto: (id, revision, when) =>
          requests.updateReleaseControl?.(id, revision, { mode: 'auto', phase: 'consumed' }, when),
        checkPreferredRelease: requests.checkPreferredRelease?.bind(requests),
        getPreferredFallback: requests.getPreferredFallback?.bind(requests),
        getPreferredWait: requests.getPreferredWait?.bind(requests),
        closePreferredWaits: requests.closePreferredWaits?.bind(requests),
        readChosenAttempt: input=>{
          const selected=acquisitions.getObservedReleaseChoice?.(input);
          if(selected)return selected;
          const owned=acquisitions.getOwnedObservedCandidate?.(input);
          if(owned?.state!=='owned_observed')return null;
          const attempt=acquisitions.getAttempt(owned.attemptId);
          const plan=acquisitions.getFilePlan?.(owned.attemptId);
          return {torrentHash:attempt?.torrentHash,files:plan};
        },
        preferRegisteredCorrespondence: true,
          readBoundRequestGroupPack: acquisitions.getBoundRequestGroupPack?.bind(acquisitions),
          isSelectedPackAnchor: acquisitions.isSelectedPackAnchor?.bind(acquisitions),
          recoverUnlistedRequestGroupPack: acquisitions.recoverUnlistedRequestGroupPack?.bind(acquisitions),
          settleAvailableRequestGroupPack: acquisitions.settleAvailableRequestGroupPack?.bind(acquisitions),
        readPublicCoverage,
        releaseUnlistedRequestReservations: acquisitions.releaseUnlistedRequestReservations?.bind(acquisitions),
        stallChoiceCurrent:acquisitions.stallChoiceCurrent?.bind(acquisitions),
        discoveryScope: acquisitions.discoveryScope?.bind(acquisitions),
        offerStallChoice: acquisitions.offerStallChoice?.bind(acquisitions),
        previousPackHash: acquisitions.previousPackHash?.bind(acquisitions),
        inspectCandidateTargets: acquisitions.inspectCandidateTargets?.bind(acquisitions),
        discoverCandidates, previewCandidate:input=>serial(()=>previewCandidate(input)), loadDetail, releaseQueries, offlineLookup, readRegisteredIdentity,
        preferShokoPreview: true, requireReleasePolicy: true, legacyCopy: !qbitStagingRoot?.importPath && !pureMode,
        ...(readRelatedTitles ? { readRelatedTitles: relatedTitleReader } : {}),
        submitCandidate: ({ request, ...selected }) => serial(async()=>{
          const ownership = await checkOwnership(request.anidbId);
          if (ownership) return ownership;
          return submitMissingCandidate({ request, ...selected, authorizeRequest: authorizeSend,
            releaseQueries, readEvidence, readPublicCoverage, offlineLookup, readRegisteredIdentity, inspectCorrespondence,
            readRelatedTitles: relatedTitleReader, readStoryRelations, loadDetail: input=>loadDetail(input),
            readVideoExtensions, readBonusOwnership: selectedBonusOwnership(selected.packGroup?.extras, request.anidbId),
            readSharedBonusOwnership: extras => selectedBonusOwnership(extras, request.anidbId),
            allowRestrictedBonuses: canAcquireRestrictedBonuses(request)===true,
            ledger: acquisitions, firstTimePolicy, legacyCopy: !qbitStagingRoot?.importPath && !pureMode,
            renewQbittorrent,
            publicLibraryIds: publicLibraryIds(request.kind), now,
            prowlarr: { ...prowlarr, fetchImpl: searchFetch },
            qbittorrent: { ...qbittorrent, hostPath: stagingHostPath,
              saveRoot: qbitStagingRoot, inspectMounts, verifyStagingRoot,
              realpathImpl, fetchImpl },
          });
        }),
      });
      return process(claim);
    },
    async processStart({ attemptId, qbittorrent, fetchImpl,
      renewQbittorrent } = {}) {
      const offlineLookup = createLookup();
      let attempt, request;
      try {
        attempt = acquisitions.getAttempt(attemptId);
        if (!attempt) return held('attempt_missing');
        request = requests.getRequest(attempt.requestId);
      } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
      if (!['series', 'movie'].includes(request?.kind)) {
        return held('request_unavailable');
      }
      const ownership = await checkOwnership(request.anidbId);
      if (ownership) return ownership;
      const relatedExtras = acquisitions.getSelectedExtraTargets?.({ requestId: request.id, attemptId });
      return processRecordedStart({ attemptId, requests, acquisitions, authorizeRequest: authorizeSend, legacyCopy: !qbitStagingRoot?.importPath && !pureMode,
        attemptOperationHeld: true,
        stagingHostPath, qbitStagingRoot, qbittorrent, inspectMounts,
        verifyStagingRoot, realpathImpl,
        readEvidence, readPublicCoverage, publicLibraryIds: publicLibraryIds(request.kind),
        readRelatedTitles: relatedTitleReader, loadDetail, releaseQueries, offlineLookup, inspectCorrespondence, readRegisteredIdentity,
        readVideoExtensions, readBonusOwnership: selectedBonusOwnership(relatedExtras, request.anidbId),
        fetchImpl, renewQbittorrent, now });
    },
    processCompletion: input => observeNativeTransfer({ ...input, requests, acquisitions, qbitStagingRoot, nowMs: now() }),
  };
}
