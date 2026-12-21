import {inspectTracks,trackVerdict} from './handoff-media.mjs';
import { openQualityInspectionRetry } from './quality-inspection-retry.mjs';
import { processBonusImport } from './process-bonus-import.mjs';
import { includesProvenFile } from '../availability/multipart-availability.mjs';
import { createBonusOwnershipReader } from './bonus-ownership.mjs';
import { readShokoEpisodeMetadata } from './shoko-episode-metadata.mjs';
import { createAcquisitionRequestProcessor } from './acquisition-request-processor.mjs';
import { submitMissingCandidate } from './submit-missing-candidate.mjs';
import { processRecordedStart } from './process-recorded-start.mjs';
import { processCompletedAttempt } from './process-completed-attempt.mjs';
import { checkExistingShokoBatch } from './existing-shoko-batch.mjs';
import { readShokoEpisodeFiles } from '../availability/shoko-episode-files.mjs';
import { processRecordedHandoff } from './process-recorded-handoff.mjs';
import { processPureCompletedAttempt } from './process-pure-completed-attempt.mjs';
import { processPurePublish } from './process-pure-publish.mjs';
import { previewAniDbRelease } from '../identity/shoko-preview.mjs';
import { evaluatePreview } from '../identity/evaluate-preview.mjs';
import { needsPublicationIdentity } from './publish-pure-move.mjs';
import { previewOfflineRelease } from '../identity/shoko-offline-preview.mjs';
import { verifyHandoffMountRoots } from './handoff-mount-roots.mjs';
import { ensureImportChild } from './ensure-import-child.mjs';
import { makeBytePacer } from '../identity/read-pacer.mjs';
import { ED2K_CHUNK_SIZE } from '../identity/ed2k.mjs';
import { readShokoEd2kMode } from '../identity/shoko-ed2k-mode.mjs';
import { readAniDbRelatedTitles } from '../catalogue/shoko-related-titles.mjs';
import { readShokoVideoExtensions } from './shoko-video-extensions.mjs';
import { readShokoPathFile, readShokoFileById } from './shoko-path-file.mjs';
import { readShokoUnrecognizedFile } from './shoko-unrecognized-file.mjs';
import { readStoppedRecoveryTorrent } from './read-stopped-recovery-torrent.mjs';
import { processRecognitionRecovery } from './process-recognition-recovery.mjs';
import { processShokoRescan } from './process-shoko-rescan.mjs';
import { requestShokoFileRescan } from './request-shoko-file-rescan.mjs';
import { readShokoImportActivity } from '../availability/shoko-import-activity.mjs';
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
  handoffs, pureMoves = null, recognitionRecoveries = null,
  shokoRescans = null, pureMode = false, publishedNameMaxBytes,
  discoverCandidates, previewCandidate, loadDetail, hydrateMetadata = null, selectAutoRelease,
  readRegisteredIdentity, inspectCorrespondence, recordDecision,
  releaseQueries, readEvidence, readPublicCoverage, observePublicTarget,
  publicSections, prowlarr,
  stagingHostPath, qbitStagingRoot, holdingRoot, importRoot, inspectMounts,
  verifyStagingRoot, realpathImpl,
  verifyShokoSource,
  readRelatedTitles, readStoryRelations,
  ownershipGate = null, canAcquireRestrictedBonuses = () => false, authorizeRequest,
  readSelectedBonusRelease = null,
  shoko, shokoMount = null, shokoSourcePath = null,
  providerFetchImpl = fetch, readPacer, now = Date.now,
  today = () => new Date(now()).toISOString().slice(0, 10),
  verifyHandoffMounts = verifyHandoffMountRoots,
  ensureImportRoot = ensureImportChild,
  readEd2kMode = readShokoEd2kMode,
  readVideoExtensions = () => readShokoVideoExtensions({
    baseUrl: shoko.baseUrl, apiKey: shoko.apiKey,
    fetchImpl: providerFetchImpl }),
  firstTimePolicy = 'strict' } = {}) {
  const episode = publicSections?.episode;
  const movie = publicSections?.movie;
  if (typeof requests?.getRequest !== 'function' ||
      typeof acquisitions?.getAttempt !== 'function' ||
      typeof handoffs?.getHandoff !== 'function' ||
      typeof pureMode !== 'boolean' ||
      (pureMode && (typeof pureMoves?.getIntent !== 'function' ||
        typeof pureMoves?.recordIntent !== 'function' ||
        typeof pureMoves?.markPrepared !== 'function')) ||
      [discoverCandidates, previewCandidate, loadDetail, releaseQueries,
        readEvidence, readPublicCoverage, realpathImpl, providerFetchImpl, now, today,
        verifyHandoffMounts, ensureImportRoot, readEd2kMode,
        readVideoExtensions,
        verifyShokoSource]
        .some((fn) => typeof fn !== 'function') ||
      (shokoRescans && typeof observePublicTarget !== 'function') ||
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
      [stagingHostPath, holdingRoot, importRoot]
        .some((value) => typeof value !== 'string' || !value) ||
      (typeof verifyStagingRoot !== 'function' && typeof inspectMounts !== 'function') ||
      (readPacer !== undefined && typeof readPacer?.afterBytes !== 'function') ||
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
  // Legacy verification and publication can advance independently, but
  // they share the old disk throughput budget. Idle time earns no burst.
  const verificationPacer = readPacer ?? makeBytePacer({
    bytesPerSecond: 16 * 1024 ** 2, maxIdleCreditMs: 0 });
  const legacyReadPacer = !pureMode ? verificationPacer : undefined;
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
  const lookup = ({ ed2k, size }) => previewAniDbRelease({
    baseUrl: shoko.baseUrl, providerId: shoko.providerId,
    apiKey: shoko.apiKey, ed2k, size, fetchImpl: providerFetchImpl });
  const offlineLookup = ({ filename }, signal) => previewOfflineRelease({ signal,
    baseUrl: shoko.baseUrl, apiKey: shoko.apiKey,
    filename, fetchImpl: providerFetchImpl });
  const verifyPublicationBytes = async (file, ed2k, animeId) => {
    const expected = { ed2k, size: file.size, animeId, episodeIds: file.episodeIds };
    const result = evaluatePreview(await lookup(expected), expected);
    if (!['lookup_inconclusive','provider_unavailable'].includes(result.reason) || !inspectCorrespondence?.readActualIdentity) return result;
    // Shoko can answer 204 during a provider ban. The mirror can expose a
    // definitive contradiction, but cannot prove coverage or corruption flags.
    const actual = await inspectCorrespondence.readActualIdentity(expected);
    if (actual.state === 'rejected') return actual;
    const reason = {
      matching: 'registry_match_without_full_proof',
      ambiguous: 'registry_match_ambiguous',
      unknown: 'registry_no_matching_digest',
      unavailable: 'registry_provider_unavailable',
    }[actual.state];
    return reason ? { ...result, reason } : result;
  };
  const readHandoffEpisode = ({ anidbId, episodeId }, fetchImpl = providerFetchImpl) =>
    readShokoEpisodeFiles({ baseUrl: shoko.baseUrl, apiKey: shoko.apiKey,
      anidbId, episodeId, purpose: 'handoff', fetchImpl });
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
  const checkExisting = (verified, fetchImpl = providerFetchImpl) =>
    checkExistingShokoBatch({ verified,
      readEpisode: (target) => readHandoffEpisode(target, fetchImpl),
    });
  const handoffMountReady = async () => {
    try {
      if ((await verifyShokoSource())?.state !== 'verified_shoko_source') {
        return false;
      }
      const child = await ensureImportRoot({ holdingRoot, importRoot,
        verifyHandoffMounts });
      if (child?.state !== 'import_child_ready') return false;
      const result = await verifyHandoffMounts({ holdingRoot, importRoot });
      return result?.state === 'mounted_handoff_roots';
    } catch { return false; }
  };
  const stagingMountReady = async () => {
    try {
      return (await verifyStagingRoot?.())?.state === 'verified_staging_root';
    } catch { return false; }
  };
  const selectedEd2kMode = async (files) => {
    if (!Array.isArray(files) || !files.some((file) =>
      Number.isSafeInteger(file?.size) && file.size > 0 &&
      file.size % ED2K_CHUNK_SIZE === 0)) return undefined;
    try {
      const result = await readEd2kMode({ baseUrl: shoko.baseUrl,
        apiKey: shoko.apiKey, fetchImpl: providerFetchImpl });
      return result?.state === 'mode' && result.mode === 'edonkey' &&
        result.basis === 'forced_sharp' ? result.mode : null;
    } catch { return null; }
  };
  return {
    ...(pureMode && typeof observePublicTarget==='function' && typeof acquisitions.getBonusPlan==='function' ? {
      processBonus:({item})=>processBonusImport({item,acquisitions,pureMoves,readEpisode:readHandoffEpisode,shokoMount,now,
        verifyPublic:async input=>{
          const observed=await observePublicTarget({anidbId:input.anidbId,episodeId:input.episodeId,
            fileId:input.fileId,storageKey:input.storageKey,kind:input.kind==='movie'?'movie':'series'});
          return includesProvenFile(observed,input.fileId,input.storageKey)?{...input,state:'playable'}:{state:'unknown'};
        }})
    }:{}),
    ...(shokoRescans ? { async processRescan({ item } = {}) {
      if (!pureMode || !await handoffMountReady()) {
        return held('rescan_unavailable');
      }
      return processShokoRescan({ item, ledger: shokoRescans,
        importRoot, shokoMount, shokoSourcePath, nowMs: now(), now, hydrateMetadata,
        readMetadata: (target) => readShokoEpisodeMetadata({
          baseUrl:shoko.baseUrl,apiKey:shoko.apiKey,...target,fetchImpl:providerFetchImpl}),
        readUnrecognized: ({fileId}) => readShokoUnrecognizedFile({
          baseUrl:shoko.baseUrl,apiKey:shoko.apiKey,fileId,fetchImpl:providerFetchImpl}),
        readQueue: () => readShokoImportActivity({ baseUrl: shoko.baseUrl,
          apiKey: shoko.apiKey, fetchImpl: providerFetchImpl }),
        readFile: async ({ sourcePath }) => {
          const result = await readShokoPathFile({ baseUrl: shoko.baseUrl,
            apiKey: shoko.apiKey, sourcePath, fetchImpl: providerFetchImpl });
          if (result.state !== 'files') throw new Error('Shoko file unavailable');
          return result.items;
        },
        readFileById: async ({fileId}) => {
          const result=await readShokoFileById({baseUrl:shoko.baseUrl,apiKey:shoko.apiKey,fileId,fetchImpl:providerFetchImpl});
          if(result.state!=='files')throw Error('Shoko file unavailable');
          return result.items[0];
        },
        findFileIds: async ({anidbId,episodeId}) => {
          const result=await readShokoEpisodeFiles({baseUrl:shoko.baseUrl,apiKey:shoko.apiKey,
            anidbId,episodeId,purpose:'rescan',fetchImpl:providerFetchImpl});
          if(result.state!=='file_ids')throw Error('Shoko episode unavailable');
          return { fileIds: result.fileIds, fingerprint: result.fingerprint };
        },
        rescan: ({ fileId }) => requestShokoFileRescan({
          baseUrl: shoko.baseUrl, apiKey: shoko.apiKey, fileId,
          fetchImpl: providerFetchImpl }),
        verifyPlex: ({ requestId, anidbId, episodeId, fileId, storageKey }) => {
          const request = requests.getRequest(requestId);
          if (request?.anidbId !== anidbId ||
              !['series', 'movie'].includes(request.kind)) {
            return { state: 'unknown' };
          }
          return observePublicTarget({ anidbId, episodeId, fileId, storageKey,
            kind: request.kind });
        },
      });
    } } : {}),
    async processRecovery({ attemptId, qbittorrent, fetchImpl } = {}) {
      if (!pureMode || !recognitionRecoveries || !await handoffMountReady()) {
        return held('recovery_unavailable');
      }
      return processRecognitionRecovery({ attemptId,
        recovery: recognitionRecoveries, pureMoves,
        importRoot, holdingRoot, shokoMount, shokoSourcePath,
        nowMs: now(),
        readQueue: () => readShokoImportActivity({ baseUrl: shoko.baseUrl,
          apiKey: shoko.apiKey, fetchImpl: providerFetchImpl }),
        readFile: async ({ sourcePath }) => {
          const result = await readShokoPathFile({ baseUrl: shoko.baseUrl,
            apiKey: shoko.apiKey, sourcePath, fetchImpl: providerFetchImpl });
          if (result.state !== 'files') throw new Error('Shoko file unavailable');
          return result.items;
        },
        readUnrecognized: ({ fileId }) => readShokoUnrecognizedFile({
          baseUrl: shoko.baseUrl, apiKey: shoko.apiKey, fileId,
          fetchImpl: providerFetchImpl }),
        checkTorrent: ({ hash }) => readStoppedRecoveryTorrent({
          baseUrl: qbittorrent.baseUrl, sessionId: qbittorrent.sessionId,
          hash, saveRoot: qbitStagingRoot, fetchImpl }),
      });
    },
    async processRequest({ qbittorrent, fetchImpl, providerFetchImpl: searchFetch,
      renewQbittorrent,
      ...claim } = {}) {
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
        readRequest: (id) => requests.getRequest(id),
        readReleaseControl: requests.getReleaseControl?.bind(requests),
        selectAutoRelease,
        consumeReleaseChoice: requests.consumeReleaseChoice?.bind(requests),
        retryOverBudgetAuto: (id, revision, when) =>
          requests.updateReleaseControl?.(id, revision, { mode: 'auto', phase: 'consumed' }, when),
        checkPreferredRelease: requests.checkPreferredRelease?.bind(requests),
        getPreferredFallback: requests.getPreferredFallback?.bind(requests),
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
        ...(pureMode ? {
          readBoundRequestGroupPack: acquisitions.getBoundRequestGroupPack?.bind(acquisitions),
          isSelectedPackAnchor: acquisitions.isSelectedPackAnchor?.bind(acquisitions),
          recoverUnlistedRequestGroupPack: acquisitions.recoverUnlistedRequestGroupPack?.bind(acquisitions),
          settleAvailableRequestGroupPack: acquisitions.settleAvailableRequestGroupPack?.bind(acquisitions),
        } : {}),
        readPublicCoverage,
        releaseUnlistedRequestReservations: acquisitions.releaseUnlistedRequestReservations?.bind(acquisitions),
        stallChoiceCurrent:acquisitions.stallChoiceCurrent?.bind(acquisitions),
        discoveryScope: acquisitions.discoveryScope?.bind(acquisitions),
        offerStallChoice: acquisitions.offerStallChoice?.bind(acquisitions),
        inspectCandidateTargets: acquisitions.inspectCandidateTargets?.bind(acquisitions),
        ...(recognitionRecoveries ? {
          readRecoveredTargets: (requestId) =>
            recognitionRecoveries.getReleasedTargets(requestId),
        } : {}),
        discoverCandidates, previewCandidate, loadDetail, releaseQueries, offlineLookup, readRegisteredIdentity,
        preferShokoPreview: true, requireReleasePolicy: true, legacyCopy: !pureMode,
        ...(readRelatedTitles ? { readRelatedTitles: relatedTitleReader } : {}),
        submitCandidate: async ({ request, ...selected }) => {
          const ownership = await checkOwnership(request.anidbId);
          if (ownership) return ownership;
          return submitMissingCandidate({ request, ...selected, authorizeRequest: authorizeSend,
            releaseQueries, readEvidence, readPublicCoverage, offlineLookup, readRegisteredIdentity, inspectCorrespondence,
            readRelatedTitles: relatedTitleReader, readStoryRelations, loadDetail: input=>loadDetail(input),
            readVideoExtensions, readBonusOwnership: pureMode
              ? selectedBonusOwnership(selected.packGroup?.extras, request.anidbId) : undefined,
            readSharedBonusOwnership: extras => selectedBonusOwnership(extras, request.anidbId),
            allowRestrictedBonuses: canAcquireRestrictedBonuses(request)===true,
            ledger: acquisitions, firstTimePolicy, legacyCopy: !pureMode,
            renewQbittorrent,
            publicLibraryIds: publicLibraryIds(request.kind), now,
            prowlarr: { ...prowlarr, fetchImpl: searchFetch },
            qbittorrent: { ...qbittorrent, hostPath: stagingHostPath,
              saveRoot: qbitStagingRoot, inspectMounts, verifyStagingRoot,
              realpathImpl, fetchImpl },
          });
        },
      });
      return process(claim);
    },
    async processStart({ attemptId, qbittorrent, fetchImpl,
      renewQbittorrent } = {}) {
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
      return processRecordedStart({ attemptId, requests, acquisitions, authorizeRequest: authorizeSend, legacyCopy: !pureMode,
        attemptOperationHeld: true,
        stagingHostPath, qbitStagingRoot, qbittorrent, inspectMounts,
        verifyStagingRoot, realpathImpl,
        readEvidence, readPublicCoverage, publicLibraryIds: publicLibraryIds(request.kind),
        readRelatedTitles: relatedTitleReader, loadDetail, releaseQueries, offlineLookup, inspectCorrespondence,
        readVideoExtensions, readBonusOwnership: selectedBonusOwnership(relatedExtras, request.anidbId),
        fetchImpl, renewQbittorrent, now });
    },
    async processCompletion({ attemptId, qbittorrent, fetchImpl,
      shokoFetchImpl, renewQbittorrent, signal } = {}) {
      if (!await stagingMountReady()) return held('staging_root_unverified');
      if (!await handoffMountReady()) return held('handoff_mount_unavailable');
      if (pureMode) return processPureCompletedAttempt({ attemptId, requests,
        acquisitions, pureMoves, stagingHostPath, qbitStagingRoot,
        holdingRoot, importRoot, publishedNameMaxBytes, qbittorrent, fetchImpl, renewQbittorrent,
        verifyStagingRoot, verifyHandoffMounts,
        nowMs: now() });
      let planned;
      try { planned = acquisitions.getFilePlan?.(attemptId); }
      catch (error) { return heldAfter(error, 'file_plan_unavailable'); }
      const ed2kMode = await selectedEd2kMode(planned);
      if (ed2kMode === null) return held('ed2k_boundary_mode_unverified');
      return processCompletedAttempt({ attemptId, requests, acquisitions,
        handoffs, stagingHostPath, qbitStagingRoot, holdingRoot, importRoot,
        qbittorrent, shoko, fetchImpl, shokoFetchImpl, renewQbittorrent,
        readPacer: legacyReadPacer, signal, verifyHandoffMounts, verifyStagingRoot: stagingMountReady,
        checkExisting: (verified) => checkExisting(verified,
          shokoFetchImpl ?? providerFetchImpl),
        nowMs: now(), ed2kMode });
    },
    async processPublish({ attemptId, signal, betweenFiles } = {}) {
      if (pureMode) {
        if (!await handoffMountReady()) return held('handoff_mount_unavailable');
        if (!await stagingMountReady()) return held('staging_root_unverified');
        let target = null, checkedFiles = [], publishUnknown = false, checkMedia;
        try {
          const attempt = acquisitions.getAttempt(attemptId);
          const request = requests.getRequest(attempt?.requestId);
          const move = pureMoves.getIntent(attemptId);
          publishUnknown = move?.status === 'publish_unknown';
          const canStillRename = move && ['moving', 'prepared', 'publish_unknown'].includes(move.status);
          if (canStillRename && (!request || attempt.anidbId !== request.anidbId)) {
            return held('attempt_unavailable');
          }
          if (canStillRename && acquisitions.getFilePlan) {
            const plan = acquisitions.getFilePlan(attemptId);
            const policy = acquisitions.getTrackPolicy?.(attemptId) ?? {};
            checkMedia = async ({file,pathname,stat,signal}) => {
              if (file.scope !== 'bonus' && (attempt.status !== 'torrent_observed' ||
                  file.episodeIds.some(id=>!attempt.episodeIds.includes(id)) ||
                  attempt.expectedHash !== move.manifest.torrentHash || attempt.torrentHash !== attempt.expectedHash ||
                  !plan?.some(p=>p.name===file.name && p.size===file.size &&
                    JSON.stringify(p.episodeIds)===JSON.stringify(file.episodeIds)))) return 'selection_changed';
              return trackVerdict(await inspectTracks(pathname,stat,signal),policy);
            };
          }
          if (canStillRename) {
            checkedFiles = move.manifest.files.filter(file => needsPublicationIdentity(file, true));
          }
          const episodeIds = [...new Set(move?.manifest?.files
            ?.filter(file=>file.scope!=='bonus').flatMap((file) => file.episodeIds ?? []) ?? [])];
          if (request?.anidbId && episodeIds.length > 0) {
            target = { anidbId: request.anidbId, episodeIds };
          }
        } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
        if (checkedFiles.some(file => !file.registeredEd2k && file.scope !== 'bonus') && !target) {
          return held('attempt_unavailable');
        }
        const ed2kMode = publishUnknown ? undefined : await selectedEd2kMode(checkedFiles);
        if (ed2kMode === null) return held('ed2k_boundary_mode_unverified');
        return processPurePublish({ attemptId, betweenFiles, nowMs: now(), now, pureMoves,
          stagingHostPath, holdingRoot, importRoot, target, shokoMount,
          ...(checkedFiles.length ? { readPacer: verificationPacer, ed2kMode, signal,
            ...(publishUnknown ? { getEd2kMode: () => selectedEd2kMode(checkedFiles) } : {}),
            verifyMainIdentity: true, checkMedia,
            readExtraIdentity: ({ file, ed2k }) => verifyPublicationBytes(file, ed2k,
              file.scope === 'bonus' ? file.anidbId : target.anidbId),
          } : {}),
          readEpisode: readHandoffEpisode });
      }
      let handoff;
      try { handoff = handoffs.getHandoff(attemptId); }
      catch (error) { return heldAfter(error, 'handoff_unavailable'); }
      if (handoff?.status === 'published_observed') {
        return processRecordedHandoff({ attemptId, ledger: handoffs,
          holdingRoot, importRoot, lookup, offlineLookup,
          readPacer: legacyReadPacer, signal, nowMs: now() });
      }
      if (!await handoffMountReady()) return held('handoff_mount_unavailable');
      const ed2kMode = await selectedEd2kMode(handoff?.manifest?.videos);
      if (ed2kMode === null) return held('ed2k_boundary_mode_unverified');
      return processRecordedHandoff({ attemptId, ledger: handoffs,
        holdingRoot, importRoot, lookup, offlineLookup, readPacer: legacyReadPacer, signal, ed2kMode,
        verifyHandoffMounts, checkExisting, readEpisode: readHandoffEpisode,
        nowMs: now() });
    },
  };
}
