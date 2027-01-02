import {weeklyCoordinates} from './weekly-coordinates.mjs';
import {paceListingSearch,measurePredictions} from '../acquisition/discovery-budget.mjs';
import { createSeasonReleaseReader } from '../catalogue/season-release-evidence.mjs';
import { collectReplacementAbsence } from '../acquisition/collect-replacement-absence.mjs';
import { createMediaReconciliation } from './media-reconciliation.mjs';
import { loadIdentityInstallation } from '../availability/identity-installation.mjs';
import { libraryBrowse } from './library-browse.mjs';
import { createHash } from 'node:crypto';
const presenceDigest = ids => createHash('sha256').update(JSON.stringify(ids)).digest('base64url');
import { closeInOrder } from '../runtime/close-in-order.mjs';
import { createAcquisitionAccess } from '../acquisition/acquisition-access.mjs';
import { queueCompositeObservation } from '../availability/queue-composite-observation.mjs';
import { createWatchingScheduleReader } from './watching-schedule.mjs';
import { createCatalogueFetch } from '../catalogue/catalogue-fetch.mjs';
import { createBonusOwnershipReader } from '../acquisition/bonus-ownership.mjs';
import { cachedRegularCoverage } from './card-coverage.mjs';
import { createReleasePreviews } from '../requests/release-previews.mjs';
import { createReleaseWake, observedReleaseEpisodes } from '../acquisition/release-wake.mjs';
import { createReleaseSelection, comparisonFields } from '../acquisition/release-selection.mjs';
import { hasFutureOnlyConsent, needsFutureOnlyReconfirmation } from '../acquisition/release-control.mjs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openAccountLedger } from '../auth/account-ledger.mjs';
import { openRequestLedger } from '../requests/request-ledger.mjs';
import { openAcquisitionRequestQueue } from '../acquisition/acquisition-request-queue.mjs';
import { openPendingTitleLedger } from '../requests/pending-title-ledger.mjs';
import { createPendingTitleWorker } from '../requests/pending-title-worker.mjs';
import { openRequestProgress } from '../requests/request-progress.mjs';
import { observeProviders } from '../acquisition/operations.mjs';
import { openAcquisitionLedger } from '../acquisition/acquisition-ledger.mjs';
import { openStartQueue } from '../acquisition/start-queue.mjs';
import { openCompletionQueue } from '../acquisition/completion-queue.mjs';
import { reconcilePendingRemoval } from '../acquisition/reconcile-pending-removal.mjs';
import { listOperationalReview } from '../acquisition/operational-review.mjs';
import { deleteAccount as deleteAccountData } from '../auth/delete-account.mjs';
import { createHeldRequestSubmitter, requestReleaseState } from '../requests/submit-held-request.mjs';
import { regularEpisodeCanRelease } from '../requests/regular-episode-release.mjs';
import { checkDirectStoryRelease, checkStoryExtraRelease, createStoryExtrasReader, readLargeExactEpisode, readRequestedReleaseDate,
  checkDatedFilmRelease, readStoryExtraReleaseChecks, storyExtraReleaseDate } from '../requests/story-extras.mjs';
import { checkSelectedExtraOwnership, createStoryExtrasService } from './story-extras-service.mjs';
import { autoTrackSavedAiringRequest } from './auto-track-request.mjs';
import { openHydrationLedger } from '../catalogue/hydration-ledger.mjs';
import { createObservedTitleRegistry } from '../catalogue/observed-title-registry.mjs';
import { createCatalogueHydrator } from '../catalogue/catalogue-hydrator.mjs';
import { createAniDbTitleSource } from '../catalogue/anidb-title-source.mjs';
import { createAniDbWeeklySchedule } from '../catalogue/anidb-weekly-schedule.mjs';
import { createSeasonalCatalogue } from '../catalogue/seasonal-catalogue.mjs';
import { openAniListRankingCache } from '../catalogue/anilist-ranking-cache.mjs';
import { openMappedScoreCache } from '../catalogue/mapped-score-cache.mjs';
import { openSeasonalSnapshot } from '../catalogue/seasonal-snapshot.mjs';
import { createAniDbDisplayReader } from '../catalogue/anidb-display-reader.mjs';
import { createAniMapRawDetailReader } from '../catalogue/animap-raw-detail.mjs';
import { createLibraryEpisodeIndexRefresh, openLibraryEpisodeIndex, preferSavedLibraryRoster } from '../catalogue/library-episode-index.mjs';
import { deriveEpisodeEdition, describeNumberedEditions, openEpisodeEditions, isEditionCandidate, projectEpisodeEdition, indexEpisodeEdition } from '../catalogue/episode-editions.mjs';
import { createFastDetailReader } from '../catalogue/fast-detail-reader.mjs';
import { createAniDbMapFactsReader } from '../catalogue/anidb-map-facts.mjs';
import { createAniDbGroupReader } from '../catalogue/anidb-group-reader.mjs';
import { mergeDisplayFacts } from '../catalogue/merge-display-facts.mjs';
import { createKnownTitleResolver } from '../catalogue/known-title-resolver.mjs';
import { searchAniDbTitles } from '../catalogue/shoko-search.mjs';
import { createShokoPosterReader } from '../catalogue/shoko-poster-reader.mjs';
import { createPosterReader } from '../catalogue/poster-reader.mjs';
import { readAniDbRelatedTitles } from '../catalogue/shoko-related-titles.mjs';
import { readAniDbRelatedTitles as readArchiveRelatedTitles,
  createCachedDisplayRelations, readDisplayRelations } from
  '../catalogue/anidb-related-titles.mjs';
import { loadAniDbDetail, readAniDbEpisode, readJson as readCatalogueJson } from '../catalogue/shoko-detail.mjs';
import { createStoryRelationReader } from '../catalogue/story-relations.mjs';
import { requestAniDbHydration } from '../catalogue/shoko-hydration.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { completeRegularRoster } from '../catalogue/complete-regular-roster.mjs';
import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { regularEpisodeSchedule } from './public/episode-schedule.mjs';
import { pollAiringWatches } from '../requests/airing-watch-poll.mjs';
import { createAiringPageWorker } from '../requests/airing-page-worker.mjs';
import { buildUserApp } from './user-app.mjs';
import { createMetadataLimiter } from './metadata-limiter.mjs';
import { readShokoFilePage } from '../availability/shoko-file-page.mjs';
import { nativeSearchHistory, offerDeliveryContext } from '../acquisition/native-search-history.mjs';
import { readShokoOneFile } from '../availability/shoko-one-file.mjs';
import { currentDisplayAvailability } from '../availability/current-display-availability.mjs';
import { readShokoRecentPage } from '../availability/shoko-recent-catchup.mjs';
import { readShokoFileIdPage } from '../availability/shoko-fileid-catchup.mjs';
import { openShokoRecentLedger } from '../availability/shoko-recent-ledger.mjs';
import { createShokoRecentWorker } from '../availability/shoko-recent-worker.mjs';
import { createShokoEventConsumer } from '../availability/shoko-event-consumer.mjs';
import { createShokoInventoryWorker, openShokoInventoryLedger } from
  '../availability/shoko-inventory-worker.mjs';
import { createShokoFullReconciliation } from
  '../availability/shoko-full-reconciliation.mjs';
import { createPlexAvailabilityService } from
  '../availability/plex-availability-service.mjs';
import { readShokoFileCandidate } from '../availability/shoko-file-candidate.mjs';
import { openDirectAvailabilityQueue, createDirectAvailabilityWorker,
  createFileAvailabilityWorker } from
  '../availability/direct-availability-queue.mjs';
import { openTitleCheckLedger } from '../availability/title-check-ledger.mjs';
import { createTitleCheckWorker } from '../availability/title-check-worker.mjs';
import { recentPublicCoverage } from '../availability/recent-public-coverage.mjs';
import { openFileBackfillCursor } from
  '../availability/file-backfill-cursor.mjs';
import { openFileProofLedger } from '../availability/file-proof-ledger.mjs';
import { createRecordArrivalProof } from
  '../availability/record-arrival-proof.mjs';
import { countVerifiedRegularEpisodes, summarizeRegularEpisodeGaps } from
  '../availability/regular-season-proof.mjs';
import { episodeDisplayAvailability } from
  '../availability/episode-display-availability.mjs';
import { createFileBackfillWorker } from '../availability/file-backfill-worker.mjs';
import { createRequestCandidateDiscovery } from
  '../acquisition/request-candidate-discovery.mjs';
import { searchReleaseCandidates } from '../acquisition/prowlarr-search.mjs';
import { previewRequestCandidate } from '../acquisition/request-candidate-preflight.mjs';
import { createAniDbCorrespondence } from '../identity/anidb-correspondence.mjs';
import { previewAniDbRelease } from '../identity/shoko-preview.mjs';
import { evaluatePreview } from '../identity/evaluate-preview.mjs';
import { openCandidateCheckCache } from '../acquisition/candidate-check-cache.mjs';
import { readPreviouslyVerifiedFile } from '../identity/previously-verified-file.mjs';
import { readShokoVideoExtensions } from '../acquisition/shoko-video-extensions.mjs';
import { previewOfflineRelease } from '../identity/shoko-offline-preview.mjs';
import { createIndirectInstallmentReader, readRelatedEvidence } from '../acquisition/read-related-evidence.mjs';
import { createArchiveRelationReader } from '../acquisition/independent-archive-relations.mjs';
import { prepareStoppedCandidate } from '../acquisition/prepare-stopped-candidate.mjs';
import { probeTargetPresence } from '../acquisition/probe-target-presence.mjs';
import { collectTargetScopedUncertain } from
  '../acquisition/collect-target-scoped-uncertain.mjs';
import { readAcquisitionAvailability, verifyCachedPositiveCoverage } from
  '../acquisition/verify-cached-positive-coverage.mjs';
import { refreshFirstTimeMetadata } from
  '../acquisition/refresh-first-time-metadata.mjs';
import { openAcquisitionRuntime } from '../acquisition/acquisition-runtime.mjs';
import { readShokoEpisodeFiles } from '../availability/shoko-episode-files.mjs';
import { readShokoImportActivity } from '../availability/shoko-import-activity.mjs';
import {observeStallImport} from '../availability/stall-import.mjs';
import { observeImportPair } from '../availability/combined-import-activity.mjs';
import { importFeedState } from
  '../acquisition/import-quiet-window.mjs';
import { runPrestartMismatchRetirement } from
  '../acquisition/run-prestart-mismatch-retirement.mjs';

const withinRoot = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

// Account-backed catalogue and held requests. No acquisition dispatch or
// public Plex availability is connected until their installed gates pass.
export async function createUserService({ dbPath, shokoBaseUrl, shokoApiKey,
  dataDir = null, logger = false,
  shokoImportRoot = null, shokoImportFolderId = null,
  acquisitionImportParent = null, acquisitionImportFolderId = null,
  acquisition = null, nativeRecovery = null,
  qbitSidecarObserver = null,
  acquisitionAllowedAnidbIds = null,
  acquisitionOwnershipGate = null,
  sessionKey, publicOrigin, localOrigin = null,
  secureCookies = true, shokoHydration = false,
  titleCheck = false, fileBackfill = false, fileProofLifetimeMs = null,
  fileBackfillFilesPerTick = 1,
  shokoRecent = false, shokoInventoryHints = false, anidbTitleDump = false,
  plex = null, plexWebUrl = null, prowlarr = null, fetchImpl = fetch,
  onShokoReconciliationNeeded,
  readShokoConnectionState = () => ({ state: 'disconnected' }),
  importFenceTrace,
  now = Date.now, timeZone, today = () => new Date().toISOString().slice(0, 10) } = {}) {
  if (typeof dbPath !== 'string' || !dbPath ||
      typeof shokoBaseUrl !== 'string' || !shokoBaseUrl ||
      typeof shokoApiKey !== 'string' || !shokoApiKey ||
      (dataDir !== null && (typeof dataDir !== 'string' ||
        !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir)) ||
      typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      typeof today !== 'function' || typeof shokoHydration !== 'boolean' ||
      typeof titleCheck !== 'boolean' || (titleCheck && !plex) ||
      typeof fileBackfill !== 'boolean' ||
      (fileProofLifetimeMs !== null && (!plex ||
        !Number.isSafeInteger(fileProofLifetimeMs) ||
        fileProofLifetimeMs < 30 * 60_000 ||
        fileProofLifetimeMs > 7 * 24 * 60 * 60_000)) ||
      !Number.isSafeInteger(fileBackfillFilesPerTick) ||
      fileBackfillFilesPerTick < 1 || fileBackfillFilesPerTick > 10 ||
      (fileBackfill && (!plex || !shokoInventoryHints ||
        !Number.isSafeInteger(fileProofLifetimeMs) ||
        fileProofLifetimeMs < 30 * 60_000 ||
        fileProofLifetimeMs > 7 * 24 * 60 * 60_000)) ||
      (shokoImportRoot !== null &&
        (typeof shokoImportRoot !== 'string' ||
         !path.isAbsolute(shokoImportRoot) ||
         path.parse(shokoImportRoot).root === shokoImportRoot ||
         path.normalize(shokoImportRoot) !== shokoImportRoot ||
         /[\0\r\n]/.test(shokoImportRoot))) ||
      (shokoImportFolderId !== null &&
        (!Number.isSafeInteger(shokoImportFolderId) ||
         shokoImportFolderId < 1 || shokoImportRoot === null)) ||
      ((acquisitionImportParent === null) !==
        (acquisitionImportFolderId === null)) ||
      (acquisitionImportParent !== null &&
        (typeof acquisitionImportParent !== 'string' ||
         !path.isAbsolute(acquisitionImportParent) ||
         path.parse(acquisitionImportParent).root === acquisitionImportParent ||
         path.normalize(acquisitionImportParent) !== acquisitionImportParent ||
         /[\0\r\n]/.test(acquisitionImportParent) ||
         !Number.isSafeInteger(acquisitionImportFolderId) ||
         acquisitionImportFolderId < 1 ||
         acquisitionImportFolderId === shokoImportFolderId ||
         shokoImportRoot === null ||
         withinRoot(shokoImportRoot, acquisitionImportParent) ||
         withinRoot(acquisitionImportParent, shokoImportRoot))) ||
      (qbitSidecarObserver !== null &&
        (shokoImportFolderId === null ||
         typeof qbitSidecarObserver.readTorrent !== 'function' ||
         typeof qbitSidecarObserver.importSavePath !== 'string' ||
         !qbitSidecarObserver.importSavePath.startsWith('/'))) ||
      typeof shokoRecent !== 'boolean' ||
      typeof shokoInventoryHints !== 'boolean' ||
      typeof anidbTitleDump !== 'boolean' ||
      (onShokoReconciliationNeeded !== undefined &&
        typeof onShokoReconciliationNeeded !== 'function') ||
      typeof readShokoConnectionState !== 'function' ||
      (importFenceTrace !== undefined &&
        typeof importFenceTrace !== 'function') ||
      (prowlarr !== null && (typeof prowlarr?.baseUrl !== 'string' ||
        typeof prowlarr.apiKey !== 'string' || !prowlarr.apiKey ||
        !Array.isArray(prowlarr.indexerIds) ||
        prowlarr.indexerIds.length < 1 || prowlarr.indexerIds.length > 20))) {
    throw new TypeError('Invalid user service configuration');
  }
  let accounts;
  let requests;
  let candidateChecks;
  let pendingTitles;
  let acquisitions;
  let startReview;
  let completionReview;
  let progress;
  let hydration;
  let inventory;
  let recent;
  let directAvailability;
  let titleChecks;
  let plexObserver;
  let scoreCache;
  let rankings;
  let seasonalSnapshot;
  let fileCursor;
  let fileProofs, reviewed;
  const resolveReview = target => reviewed?.resolve(target);
  const project = (id, ids, entries, results) => reviewed?.project(id, ids, entries, results) ?? ids;
  const durableIds = anidbId => project(anidbId,new Set(fileProofs?.getRecentAvailableIds({anidbId}) ?? []));
  let libraryEpisodeIndex;
  let episodeEditions;
  let app, wakeRelease, eventConsumer, acquisitionRuntime;
  const observations = new Set();
  let stopping = false;
  let stopPromise;
  try {
    accounts = openAccountLedger(dbPath, { now });
    requests = openRequestLedger(dbPath, { independentExtraRequests: true });
    pendingTitles = openPendingTitleLedger(dbPath);
    // Only the service host can supply the independent recovery credentials.
    acquisitions = openAcquisitionLedger(dbPath, {nativeRecovery: nativeRecovery && {
      now, readSnapshot:nativeRecovery.readSnapshot, readApproval: nativeRecovery.readApproval, readDisposition: nativeRecovery.readDisposition,
      readDeliveryReceipt: nativeRecovery.readDeliveryReceipt
    }});
    const monitored={Shoko:shokoBaseUrl,Plex:plex?.plexBaseUrl,Prowlarr:prowlarr?.baseUrl,qBittorrent:null};
    fetchImpl=observeProviders(fetchImpl,monitored,acquisitions.operations);
    if (prowlarr) candidateChecks = openCandidateCheckCache(dbPath, { now });
    startReview = openStartQueue(dbPath);
    completionReview = openCompletionQueue(dbPath,{ native:true });
    progress = openRequestProgress(dbPath,{ native:true });
    hydration = openHydrationLedger(dbPath);
    inventory = openShokoInventoryLedger(dbPath);
    if (shokoRecent) recent = openShokoRecentLedger(dbPath);
    directAvailability = openDirectAvailabilityQueue(dbPath, { evidenceTrusted: () => plexObserver?.isScopeCurrent() === true });
    if (titleCheck) titleChecks = openTitleCheckLedger(dbPath, { requireProof: true,
      evidenceTrusted: () => plexObserver?.isScopeCurrent() === true,
      cachedAvailable: target => (resolveReview(target) ?? fileProofs?.getCurrent(target))?.state === 'available' });
    const metadata = createMetadataLimiter();
    // Keep one Prowlarr metainfo preview at a time without taking Shoko's slot.
    const releaseMetainfo = createMetadataLimiter();
    const catalogueFetch = createCatalogueFetch({ fetchImpl, now });
    const cataloguePosters = createPosterReader({ fetchImpl: catalogueFetch, now });
    const shokoPosters = createShokoPosterReader({ baseUrl: shokoBaseUrl,
      apiKey: shokoApiKey, fetchImpl, now });
    const displayReader = createAniDbDisplayReader({ fetchImpl: catalogueFetch, now });
    const mapFacts = createAniDbMapFactsReader({ fetchImpl: catalogueFetch, now });
    const groupRegistry = createAniDbGroupReader({ fetchImpl: catalogueFetch, now });
    const readGroupRegistry = () => groupRegistry.read();
    const rawDetailReader = createAniMapRawDetailReader({ fetchImpl: catalogueFetch, now });
    if (fileProofLifetimeMs !== null) libraryEpisodeIndex = openLibraryEpisodeIndex(dbPath, { now });
    const weeklySchedule = createAniDbWeeklySchedule({ fetchImpl: catalogueFetch, now });
    scoreCache = openMappedScoreCache({ dbPath, fetchImpl: catalogueFetch, now });
    rankings = openAniListRankingCache({ dbPath, fetchImpl: catalogueFetch, now });
    seasonalSnapshot = openSeasonalSnapshot(dbPath);
    const seasonalCatalogue = createSeasonalCatalogue({ fetchImpl: catalogueFetch, now,
      readSchedule: weeklySchedule.read, scoreCache, rankings,
      snapshotStore: seasonalSnapshot });
    const titleSource = anidbTitleDump ? createAniDbTitleSource({ fetchImpl, now,
      ...(dataDir === null ? {} : {
        cachePath: path.join(dataDir, 'anime-titles.dat.gz') }) }) : null;
    const englishTitleFor = async (anidbId) => {
      const fromDump = titleSource?.getEnglishTitle(anidbId);
      if (fromDump) return fromDump;
      const display = await displayReader.read({ anidbId });
      return display.state === 'display' ? display.englishTitle : null;
    };
    const cachedEnglishTitleFor = (anidbId) => {
      const fromDump = titleSource?.getEnglishTitle(anidbId);
      if (fromDump) return fromDump;
      const display = displayReader.peek({ anidbId });
      if (!display) void displayReader.read({ anidbId }).catch(() => {});
      return display?.state === 'display' ? display.englishTitle : null;
    };
    if (plex) {
      plexObserver = createPlexAvailabilityService({ dbPath,
        shokoBaseUrl, shokoApiKey, ...plex, fetchImpl, now, enforceScope: true,
        runReplacementShoko: metadata.run,
        readSourceRevision:fileId=>inventory.getFile(fileId),
        readProviderRevision: fileId => inventory.getProviderRevision(fileId),
        readSavedMultipart: target => inventory.readSavedMultipart(target),
        readFileMutationRevision:fileId=>inventory.getFileMutationRevision(fileId),
        readWitnessVersion: () => inventory.getWitnessVersion(),
        hasWitnessMutation: (part, version, target) => inventory.hasWitnessMutation(part, version, target),
        hasMultipartWithdrawal: (target, part, version) => inventory.hasMultipartWithdrawal(target, part, version),
        onMetadataContradiction: contradiction => inventory.withdrawContradictedProofs({
          ...contradiction, observedMs: now() }) });
    }
    if (fileBackfill) {
      // Resume the saved sweep and bounded proofs after restart. Accepted
      // Shoko/Plex changes withdraw only the affected exact proof rows.
      fileCursor = openFileBackfillCursor(dbPath);
    }
    if (plex && fileProofLifetimeMs !== null) {
      episodeEditions = openEpisodeEditions(dbPath);
      fileProofs = openFileProofLedger(dbPath, {
        positiveLifetimeMs: fileProofLifetimeMs, now, evidenceTrusted: () => plexObserver?.isScopeCurrent() === true });
    }
    if (fileCursor && fileProofs) {
      for (const change of inventory.recentRelinks(now())) fileCursor.prioritizeFile(change);
    }
    if (fileProofs) reviewed = loadIdentityInstallation(dbPath,{
      index: id => rawLibraryCardIndex(id), sections:new Set(plex.publicSections.episode),
      trusted:()=>plexObserver?.isScopeCurrent() === true, witness:fileProofs.reviewedWitness(plex) });
    if (plexObserver) void plexObserver.ensureScope();
    let recentImportUntilMs = 0;
    const acquisitionCoverageCache = new Map();
    const acquisitionCoverage = {
      cache: acquisitionCoverageCache,
      readRevision: target => JSON.stringify([plexObserver.getScopeGeneration(),
        inventory.getObservedFileIds(target).map(fileId => [fileId, inventory.getFile(fileId)?.observedMs]),
        directAvailability.getObservation(target)?.observedMs]),
      isWitnessCurrent: input => directAvailability.isWitnessCurrent(input),
    };
    const readAcquisitionDisplay = (target, nowMs) => plexObserver?.isScopeCurrent() === true
      ? readAcquisitionAvailability({ ...acquisitionCoverage, target, nowMs }) : null;
    const enqueueChangedFile = ({ before, after, affectedPairs, observedMs,
      priority = 'reconcile' }) => {
      if (after?.state === 'linked' && after.pairs?.length &&
          (priority === 'event' || before?.pairs?.length && after.pairs.some(pair =>
            !before.pairs.some(old => old.anidbId === pair.anidbId && old.episodeId === pair.episodeId)))) {
        recentImportUntilMs = Math.max(recentImportUntilMs,
          observedMs + 10 * 60_000);
        fileCursor?.prioritizeFile({ fileId: after.fileId, observedMs });
      }
      const pairs = new Map();
      for (const pair of affectedPairs ?? [...(before?.pairs ?? []), ...(after?.pairs ?? [])]) {
        pairs.set(`${pair.anidbId}:${pair.episodeId}`, pair);
      }
      for (const pair of pairs.values()) {
        candidateChecks?.invalidateTarget(pair);
        acquisitionCoverageCache.delete(`${pair.anidbId}:series:${pair.episodeId}`);
        acquisitionCoverageCache.delete(`${pair.anidbId}:movie:${pair.episodeId}`);
        const previous = directAvailability.getObservation(pair);
        directAvailability.enqueue({ ...pair,
          observedMs: Math.max(observedMs, (previous?.observedMs ?? -1) + 1),
          priority });
        try { titleChecks?.invalidateTarget({ ...pair, observedMs }); }
        catch { /* Direct import reconciliation must still proceed. */ }
      }
    };
    const inventoryWorker = createShokoInventoryWorker({ ledger: inventory, now,
      onChangedFile: enqueueChangedFile,
      readFile: fileId => metadata.run(() => readShokoOneFile({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, fileId, fetchImpl, includePaths: true,
        includeLinkEvidence: true,
      })),
      readPage: (input) => metadata.run(() => readShokoFilePage({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input,
        includeHints: shokoInventoryHints, includeLinkEvidence: true, fetchImpl,
      })) });
    const titleRegistry = createObservedTitleRegistry({ now });
    const confirmKnownTitle = createKnownTitleResolver({
      registry: titleRegistry, source: titleSource,
      isVerifiedBrowseTitle: seasonalCatalogue.hasVerifiedTitle });
    const loadDetail = ({ anidbId, page }) => loadAniDbDetail({
      baseUrl: shokoBaseUrl, apiKey: shokoApiKey, anidbId, page, fetchImpl,
    });
    // Cold title pages and the initial save need time for HTTP/auth overhead
    // inside the five-second UI budget. Exact resolution runs later.
    const readCurrentCataloguePage = async input => {
      const detail=await metadata.run(() => loadAniDbDetail({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey,
        ...input, fetchImpl, timeoutMs: 3_000 }));
      return detail?.state==='details' ? {...detail,releaseDateSource:'shoko'} : detail;
    };
    const loadFastDetail = createFastDetailReader({ deadlineMs: 3_000,
      archive: (input) => rawDetailReader.read(input),
      shoko: readCurrentCataloguePage,
    });
    const loadCurrentDetail = createFastDetailReader({ prefer: 'shoko',
      archive: (input) => rawDetailReader.read(input),
      shoko: (input) => metadata.run(() => loadDetail(input)),
    });
    const learnEpisodeEdition=(detail, anidbId=detail?.anidbId)=>{
      if (!episodeEditions || !isEditionCandidate(detail) || !plexObserver?.isScopeCurrent()) return null;
      const known=episodeEditions.get(anidbId);
      if (known && projectEpisodeEdition(detail,known)!==detail) return known;
      return episodeEditions.observe({...detail,anidbId},fileProofs.getEditionEvidence(anidbId));
    };
    const readReleaseDetail = createFastDetailReader({ prefer: 'shoko', fallbackOnExplicitMissing: true,
      archive: (input) => rawDetailReader.read(input),
      shoko: (input) => metadata.run(() => loadAniDbDetail({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input, fetchImpl, timeoutMs: 3_000,
        reportMissingTitle: true,
      })),
    });
    const withSavedEpisodeEdition = read => async ({editionEpisodeIds,...input}) => {
      const detail=await read(input);
      if (!editionEpisodeIds?.length || !episodeEditions || !isEditionCandidate(detail)) return detail;
      return projectEpisodeEdition(detail,episodeEditions.get(input.anidbId),{
        selectedIds:editionEpisodeIds,request:true });
    };
    const loadReleaseDetail = withSavedEpisodeEdition(readReleaseDetail);
    const readCurrentEpisode = input => metadata.run(() => readAniDbEpisode({
      baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input, fetchImpl,
    }));
    const verifyReleaseDates = async ({ anidbId, episodeIds }) => {
      const detail = await loadReleaseDetail({ anidbId, page: 1, editionEpisodeIds:episodeIds });
      if (detail?.state === 'busy') return { state: 'held', reason: 'metadata_reader_busy' };
      if (detail?.state !== 'details') return { state: 'held', reason: 'detail_unavailable' };
      return checkDirectStoryRelease({ detail, episodeIds,
        loadPage: loadReleaseDetail, readEpisode: readCurrentEpisode, today: today() });
    };
    const authorizeRequest = createAcquisitionAccess({
      today,
      readRequest: id => requests.getRequest(id),
      readAttempt: id => acquisitions.getAttempt(id),
      readUser: userId => accounts.getActiveUser({ userId }),
      readBonuses: attemptId => acquisitions.getBonusPlan(attemptId),
      loadDetail: loadReleaseDetail,
      readEpisode: readCurrentEpisode,
      checkSelectedExtras: async ({ requestId, attemptId, episodeIds }) => {
        const targets = acquisitions.getSelectedExtraTargets?.({ requestId, attemptId, episodeIds });
        if (!targets?.length) return null;
        const release = await checkStoryExtraRelease({ targets, loadPage: loadReleaseDetail,
          readEpisode: readCurrentEpisode, today: today() });
        if (release.state === 'held') return release;
        const ownership = await checkSelectedExtraOwnership([...new Set(targets.map(target => target.anidbId))],
          { allowedAnidbIds: acquisitionAllowedAnidbIds, ownershipGate: acquisitionOwnershipGate });
        return ownership ?? release;
      },
    });
    const observeCurrentPublic = (target, observedShoko,
      includeProof = false, authorizeCommit) => {
      const identityChanged = directAvailability.getObservation(target) &&
        inventory.getObservedFileIds(target).length === 0;
      return metadata.run(async () => {
        const denied = authorizeCommit?.();
        if (denied) return denied;
        const result = await plexObserver.observeTarget(target, observedShoko,
          { includeProof, authorizeCommit });
        // Multipart has independently re-read every selected file's current
        // metadata. A sparse inventory cannot veto that live proof; scalar
        // observations retain their existing unlink protection.
        return identityChanged && result.state==='available' && result.multipart!==true
          ? {state:'unknown',reason:'shoko_identity_changed'} : result;
      });
    };
    const observeDisplayPublic = async (target, { authorizeCommit } = {}) => {
      const reviewedResult=resolveReview(target);
      if (reviewedResult) return reviewedResult;
      const live = await observeCurrentPublic(target, undefined, true, authorizeCommit);
      const denied = authorizeCommit?.();
      if (denied) return denied;
      if (live?.state === 'available') {
        const canonical=fileProofs?.getCurrent(target);
        queueCompositeObservation({ queue: directAvailability, target, result: live,
          nowMs: now(), canonicalAvailable: canonical?.state === 'available',
          canonicalPresentation: canonical?.presentation });
        return live.proof?.presentation==='alternate_card'?{...live,presentation:'alternate_card'}:live;
      }
      const hasShokoFile = target.kind === 'series' &&
        inventory.getObservedFileIds(target).length > 0;
      const file = hasShokoFile ? fileProofs?.getCurrent(target) : null;
      return currentDisplayAvailability({ live, file, hasShokoFile });
    };
    const onRecordedAvailable = fileCursor
      ? createRecordArrivalProof({ inventory, proofs: fileProofs,
        cursor: fileCursor, now }) : () => {};
    const directWorker = createDirectAvailabilityWorker({ queue: directAvailability,
      now, requireProof: true,
      onRecordedAvailable,
      backgroundDisposition: (target) => {
        const roster = rawDetailReader.cachedEpisodeIndex(target.anidbId, { includeSpecials: true }) ??
          libraryEpisodeIndex?.get(target.anidbId);
        return roster?.supplementalIds?.includes(target.episodeId) ? 'supplemental' : null;
      },
      observeTarget: async (target, { routine } = {}) => {
        if (!plexObserver) return { state: 'unknown' };
        if (inventory.getObservedFileIds(target).length === 0) {
          return { state: 'unknown' };
        }
        const detail = await metadata.run(() => loadDetail({
          anidbId: target.anidbId, page: 1 }));
        if (detail?.state === 'busy') return detail;
        if (detail?.state !== 'details') return { state: 'unknown' };
        if (routine && detail.episodes?.some(episode => episode.id === target.episodeId &&
            (episode.type === 'Credit' || episode.type === 'Trailer'))) {
          return { state: 'unknown', backgroundDisposition: 'supplemental' };
        }
        return observeCurrentPublic({ ...target, kind: detail.kind },
          undefined, true);
      } });
    const fileWorker = createFileAvailabilityWorker({
      queue: directAvailability, inventory, now,
      onRecordedAvailable,
      readCandidate: ({ fileId }) => metadata.run(() =>
        readShokoFileCandidate({ baseUrl: shokoBaseUrl,
          apiKey: shokoApiKey, fileId, fetchImpl })),
      resolveKind: async ({ anidbId }) => {
        const detail = await metadata.run(() => loadDetail({ anidbId, page: 1 }));
        if (detail?.state === 'busy') return detail;
        return detail?.state === 'details' ? detail.kind : null;
      },
      observeCandidate: (input) => metadata.run(() =>
        plexObserver.observeFileCandidate(input)),
      observeFallback: async (target) => {
        const detail = await metadata.run(() => loadDetail({
          anidbId: target.anidbId, page: 1 }));
        if (detail?.state === 'busy') return detail;
        return detail?.state === 'details' ? observeCurrentPublic({
          ...target, kind: detail.kind }, undefined, true) : { state: 'unknown' };
      },
    });
    const physicalTick=fileBackfill?inventory.physicalRenewal(plex,now):null;
    const backfillWorker = fileBackfill ? createFileBackfillWorker({
      isSupplemental: ({anidbId,episodeId}) => {
        const index=rawLibraryCardIndex(anidbId);
        return index?.supplementalIds?.includes(episodeId)&&!index.regularIds.includes(episodeId)&&
          !index.specialEpisodes?.some(row=>row.id===episodeId)&&!index.alternateIds?.includes(episodeId);
      },
      cursor: fileCursor, inventory, proofs: fileProofs, directQueue: directAvailability, now,
      maxFilesPerTick: fileBackfillFilesPerTick,
      readCandidate: ({ fileId }) => metadata.run(() =>
        readShokoFileCandidate({ baseUrl: shokoBaseUrl,
          apiKey: shokoApiKey, fileId, fetchImpl, includeInaccessible: true })),
      resolveKind: async ({ anidbId }) => {
        const detail = await metadata.run(() => loadDetail({ anidbId, page: 1 }));
        if (['busy', 'unavailable'].includes(detail?.state)) return detail;
        return detail?.state === 'details' ? detail.kind : null;
      },
      observeCandidate: (input) => metadata.run(() =>
        plexObserver.observeFileCandidate(input)),
    }) : null;
    const titleWorker = titleChecks ? createTitleCheckWorker({
      ledger: titleChecks, now,
      onRecordedAvailable,
      loadDetail: (input) => metadata.run(() => loadDetail(input)),
      observeTarget: (target) => observeCurrentPublic(target, undefined, true),
    }) : null;
    const signalReady=anidbId=>{
      try {
        candidateChecks?.invalidateTitle(anidbId);
        acquisitionRuntime?.wakeHydratedTitle(anidbId);
      } catch { /* Durable queue retry remains the fallback. */ }
    };
    const hydrator = createCatalogueHydrator({
      onReady:signalReady,
      isKnownTitle: confirmKnownTitle,
      loadDetail, ledger: hydration, now,
      requestHydration: ({ anidbId }) => requestAniDbHydration({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, anidbId, fetchImpl,
      }),
    });
    const hydrateAndWake = async (input) => {
      const result = await metadata.run(() => hydrator.load(input));
      const denied=input.authorizeCommit?.();
      if(denied)return denied;
      if (result?.state === 'detail_ready' &&
          result.detail?.anidbId === input.anidbId) {
        signalReady(input.anidbId);
      }
      return result;
    };
    const heldRequestOptions = {
      titleRegistry, confirmKnownTitle, loadDetail: loadReleaseDetail, readEpisode: readCurrentEpisode,
      ledger: requests, now, today,
      projectEdition: (detail,{episodeIds}) => projectEpisodeEdition(detail,learnEpisodeEdition(detail),
        {selectedIds:episodeIds,request:true}),
      authorizeRequester: ({ requesterId }) => {
        const user = accounts.getActiveUser({ userId: requesterId });
        return { active: user !== null,
          adultAllowed: user?.adultAllowed === true };
      },
      recentlyAvailable: ({ anidbId, episodeId }) => {
        const target = { anidbId, episodeId, nowMs: now() };
        const review = resolveReview(target);
        if (review) return review.state==='unknown' ? 'identity_pending' : review.state==='available';
        return episodeDisplayAvailability({
          direct: directAvailability.getStatus(target).state,
          title: titleChecks?.getTargetStatus(target).state,
          file: fileProofs?.getCurrent(target),
        }).availability === 'available';
      },
    };
    const submitHeldRequest = createHeldRequestSubmitter(heldRequestOptions);
    const prepareRequest = createHeldRequestSubmitter({...heldRequestOptions,
      ledger: {...requests, submit: submission => ({state:'prepared',submission})}});
    let releasePreviews;
    const readSelectionRequest = id => releasePreviews?.readRequest(id) ?? requests.getRequest(id);
    const preparePreview = async input => {
      if(acquisitionAllowedAnidbIds && !acquisitionAllowedAnidbIds.includes(input.anidbId)) return {state:'held',reason:'title_not_in_cutover'};
      if(acquisitionOwnershipGate){
        let ownership;try{ownership=await acquisitionOwnershipGate.refresh();}catch{}
        if(ownership?.state!=='ready')return {state:'held',reason:'sonarr_ownership_unavailable'};
        const status=acquisitionOwnershipGate.status(input.anidbId);
        if(status!=='eligible')return {state:'held',reason:status==='owned'?'title_sonarr_owned':'sonarr_identity_unmapped'};
      }
      await plexObserver?.ensureScope();
      const prepared = await prepareRequest({...input,releaseMode:'manual'});
      return prepared.submission?.eligibleAfterMs > now()
        ? { state: 'held', reason: 'selected_extra_not_released' } : prepared;
    };
    const submitRequest = async (input) => {
      await plexObserver?.ensureScope();
      const result = await submitHeldRequest(input);
      if (result.created === true && Number.isSafeInteger(result.requestId) &&
          result.requestId > 0 && result.targetIds?.length > 0 && !(result.eligibleAfterMs > now())) {
        acquisitionRuntime?.wakeRequest(result.requestId);
      }
      // Pending-title intents resolve here too, outside the HTTP request route.
      autoTrackSavedAiringRequest({ result, requesterId: input.requesterId,
        anidbId: input.anidbId,
        readRequest: (requestId) => requests.getRequest(requestId), accounts });
      return result;
    };
    const pendingTitleWorker = createPendingTitleWorker({
      ledger: pendingTitles, submitRequest, now,
      authorize: ({ requesterId }) =>
        accounts.getActiveUser({ userId: requesterId }) !== null,
      restoreKnownTitle: ({ anidbId, title }) =>
        titleRegistry.observe({ state: 'results', total: 1,
          items: [{ anidbId, title }] }),
      prepareDetail: shokoHydration ? ({ anidbId }) =>
        hydrateAndWake({ anidbId }) : async () => {},
    });
    const releaseQueries = async ({ anidbId }) => {
        const status = await titleSource?.refresh();
        return status?.state === 'ready' || status?.state === 'stale'
          ? titleSource.releaseQueries(anidbId) : [];
      };
    releaseQueries.linkedNames = acquisitions.linkedNames;
    releaseQueries.aliases = id => titleSource?.aliases?.(id) ?? [];
    // A second request may evaluate while another searches. Keep one
    // listing operation at a time and retain the existing provider gap.
    const pacedListings=paceListingSearch(searchReleaseCandidates,now,undefined,candidateChecks?.listingCooldowns);
    const discoverCandidates = prowlarr ? createRequestCandidateDiscovery({
      // Retrieval uses only verified local relations. Never fetch an archive
      // or hydrate an absent title just to try an alternate search term.
      readRelatedTitles:Object.assign(({anidbId,signal})=>metadata.run(()=>readAniDbRelatedTitles({
        baseUrl:shokoBaseUrl,apiKey:shokoApiKey,anidbId,timeoutMs:4000,
        fetchImpl:(url,init)=>fetchImpl(url,{...init,signal})})),
        {broadcast:path=>readRelatedTitles.broadcast(path)}),
      readSubscription: id=>requests.getReleaseControl(id,now())?.preference,
      takeFeedCandidates: (id,accept)=>requests.takeFeedCandidates(id,now(),accept)
        .filter(c=>prowlarr.indexerIds.includes(c.indexerId))
        .map(c=>prowlarr.trustedIndexerIds?.includes(c.indexerId)?{...c,trusted:true}:c),
      now,
      recordDecision: candidateChecks?.recordDecision,
      readCandidateCheck: candidateChecks?.get,
      readRequest: readSelectionRequest,
      loadDetail: withSavedEpisodeEdition(loadCurrentDetail), readEpisode: readCurrentEpisode,
      releaseQueries,
      searchReleases: ({ query, manualWindow, watchMatch, watchOverflow, includeRemaining, remainingRound, targetEpisodeNumber, targetSeason, subscription, preferSeasonPack, packWindow, windowKey, limit = 25 }) => pacedListings({
        baseUrl: prowlarr.baseUrl, apiKey: prowlarr.apiKey,
        indexerIds: prowlarr.indexerIds,
        trustedIndexerIds: prowlarr.trustedIndexerIds ?? [],
        includeProxyUrl: true, query, manualWindow, watchMatch, watchOverflow, includeRemaining, remainingRound, targetEpisodeNumber, targetSeason, subscription, preferSeasonPack, packWindow, windowKey, limit, extended:limit>50, fetchImpl }),
    }) : undefined;
    releaseQueries.absoluteQuery=discoverCandidates?.absoluteQuery;
    // Preview, submission, and start must use identical relation evidence.
    // Shoko may not know an unowned season yet, while the AniDB archive does.
    const readArchiveRelations = createArchiveRelationReader({ titleSource,
      fetchImpl, readArchive: readArchiveRelatedTitles });
    const readIndirectInstallments = createIndirectInstallmentReader({ readArchive: readArchiveRelations, now });
    const readRelatedTitles = async ({ anidbId, includeIndirect = true }) => {
      const direct = await readRelatedEvidence({ anidbId,
        aliasesForId: (relatedId) => titleSource?.releaseQueries(relatedId) ?? [],
        readLocal: () => metadata.run(() => readAniDbRelatedTitles({
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey, anidbId, fetchImpl })),
        readArchive: () => readArchiveRelations({ anidbId }),
      });
      return includeIndirect ? readIndirectInstallments(direct) : direct;
    };
    // Only the checked broadcast ordering reader supplies these numeric paths.
    readRelatedTitles.broadcast=async path=>{
      const url=new URL('/api/v3/'+path,shokoBaseUrl);
      if(!/^\/api\/v3\/(?:Series\/AniDB\/\d+\/(?:Series|Episode)|TMDB\/Show\/\d+(?:\/Episode)?)$/.test(url.pathname))return;
      const result=await metadata.run(()=>readCatalogueJson(url,shokoApiKey,fetchImpl,4000));
      return result?.state==='busy'?result:result?.status===200?result.value:undefined;
    };
    const readStoryRelations = createStoryRelationReader({
      readLocal: ({ anidbId }) => metadata.run(() => readAniDbRelatedTitles({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, anidbId, fetchImpl, timeoutMs: 4_000,
      })),
      readArchive: readArchiveRelations,
      aliasesForId: id => titleSource?.releaseQueries(id) ?? [],
    });
    const recentlyAvailableExtra = target => plexObserver?.getScopeGeneration() != null &&
      heldRequestOptions.recentlyAvailable(target);
    const storyExtras = createStoryExtrasService({ requests, confirmKnownTitle, prepareRequest, now, today,
      allowedAnidbIds: acquisitionAllowedAnidbIds, ownershipGate: acquisitionOwnershipGate,
      getAcquisitionReady: () => Boolean(acquisitionRuntime),
      ensurePublicScope: () => plexObserver?.ensureScope(),
      recentlyAvailable: recentlyAvailableExtra,
      readExtras: createStoryExtrasReader({ today, recentlyAvailableIds: anidbId =>
        plexObserver?.getScopeGeneration() != null ? publicAvailableIdsForTitle(anidbId, now()) : new Set(),
        loadPage: loadFastDetail, readRelations: readStoryRelations }),
      wakeRequest: id => {
        try { acquisitionRuntime?.wakeRequest(id); }
        catch { /* The queued request remains durable. */ }
      },
      onNewParent: ({ requestId, ownerUserId, anidbId }) => autoTrackSavedAiringRequest({
        result: { created: true, requestId }, requesterId: ownerUserId, anidbId,
        readRequest: id => requests.getRequest(id), accounts }),
    });
    const verifyRegistryIdentity = acquisition?.shokoProviderId ? async (expected, timeoutMs = 5_000) =>
      evaluatePreview(await metadata.run(() => previewAniDbRelease({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, providerId: acquisition.shokoProviderId,
        ed2k: expected.ed2k, size: expected.size, fetchImpl, timeoutMs,
      })), expected) : undefined;
    const inspectCorrespondence = createAniDbCorrespondence({ fetchImpl, now,
      verifyContradiction: verifyRegistryIdentity,
      readPreviouslyVerified: async ({ anidbId, torrentHash, file, signal }) => {
        const prior = acquisitions.findPreviouslyVerifiedFile({ anidbId, torrentHash, file });
        if (!prior) return null;
        return readPreviouslyVerifiedFile({ prior, baseUrl: shokoBaseUrl,
          apiKey: shokoApiKey, shokoMount: plex?.shokoMount, fetchImpl, signal });
      },
    });
    const readRegisteredIdentity = acquisition?.shokoProviderId ? input =>
      inspectCorrespondence.readRegisteredIdentity({ ...input,
        report: outcome => {
          if (input.checkingPack && outcome === 'registry_target_mismatch') return;
          candidateChecks?.recordDecision({ requestId: input.requestId,
            stage: 'identity', candidate: { guid: input.file.name }, outcome,
            details: [input.anidbId, input.file.episodeIds[0], input.file.size] });
        },
        // Packed identity reads share the existing 30-second planning deadline.
        verify: expected => verifyRegistryIdentity(expected, input.checkingPack ? 12_000 : 5_000) }) : undefined;
    const readBonusOwnership=createBonusOwnershipReader({readEpisode:target=>metadata.run(()=>readShokoEpisodeFiles({baseUrl:shokoBaseUrl,apiKey:shokoApiKey,...target,purpose:'first_time',fetchImpl}))});
    const canAcquireRestrictedBonuses=request=>Number.isSafeInteger(request?.requesterId)&&accounts.getActiveUser({userId:request.requesterId})?.adultAllowed===true;
    const history=nativeSearchHistory({ledger:acquisitions,providerId:acquisition?.shokoProviderId,folderId:shokoImportFolderId,now,
      owns:input=>acquisitions.nativeSearchOwner(input),
      observe:fileId=>metadata.run(()=>readShokoOneFile({baseUrl:shokoBaseUrl,
        apiKey:shokoApiKey,fileId,fetchImpl,includePaths:true,timeoutMs:2500}))});
    const seasonEvidence = createSeasonReleaseReader({ baseUrl:shokoBaseUrl, apiKey:shokoApiKey,
      fetchImpl:(...args)=>metadata.run(()=>fetchImpl(...args)), readGroupRegistry, now });
    const previewCandidate = prowlarr ? async ({ requestId, candidate, refreshVerifiedHash, refreshPeerHash, titleContext, matchesTitleContext, isOwnedSingle, watchSingle, completedSingleOwner,
      offlineCache, includeFileListing = false, packExtras, coveredFolderEpisodeIds, verifiedAvailableEpisodeIds, registeredEpisodeIds, correctionHash, legacyAvailableEpisodeIds }) => {
      const request = readSelectionRequest(requestId);
      const selectedAnchor = request?.status === 'held' && !request.preview &&
        acquisitions.isSelectedPackAnchor?.(requestId);
      const scope = packExtras ?? (selectedAnchor ? [] : undefined);
      const reusable = !scope && !coveredFolderEpisodeIds?.length && !verifiedAvailableEpisodeIds?.length && !registeredEpisodeIds && request && !request.preview;
      const generation=request && candidateChecks.generation(request.anidbId);
      const saved = reusable && request.status === 'held' && offlineCache instanceof Map
        ? candidateChecks.get({ request, candidate, titleContext, refreshVerifiedHash }) : null;
      const watch=watchSingle && reusable && titleContext && matchesTitleContext ? watchSingle : undefined;
      let descriptor,titleHold;
      let titleGate=0,courStem=0,courStep=0,courTarget=0,courStop=0;
      const calls=[0,0];
      const startedAt=performance.now();
      const previewStats=measurePredictions(offlineCache);
      const counted=i=>(...args)=>{calls[i]++;return fetchImpl(...args);};
      const reportInspection = (result, cacheHit) => {
        if (!request || request.preview) return;
        try {
          candidateChecks.recordDecision({ requestId, stage: 'inspection', candidate, descriptor, titleHold,
            outcome: result.reason ?? result.state, details: [Number(cacheHit),
              result.episodeIds?.length ?? 0, result.bonusFiles?.length ?? 0,titleGate,courStem,courStep,courTarget,courStop,
              result.episodeIds?.length===1?result.episodeIds[0]:0,...calls,...previewStats.counts,
              ...(result.state==='preflight'?[...comparisonFields({candidate,preview:result},[]).slice(1),
                result.shokoPreview==='exact'?1:result.shokoPreview==='uncertain'?2:0,
                Math.round(performance.now()-startedAt)]:[])] });
        } catch { /* Diagnostics cannot change inspection. */ }
      };
      // An already inspected peer can compete again only after refreshing
      // its exact prior publication. Other cache hits retain normal handling.
      const retryPeer=refreshPeerHash && saved?.state==='preflight' &&
        saved.torrentHash===refreshPeerHash && saved.correspondence?.state==='previously_verified';
      if (saved && !retryPeer && (!includeFileListing || saved.state === 'preflight')) {
        if (saved.state === 'preflight') {
          const denied = await verifyReleaseDates({ anidbId: request.anidbId, episodeIds: saved.episodeIds });
          if (denied) return denied;
        }
        if(generation!==candidateChecks.generation(request.anidbId))return {state:"held",reason:"metadata_reader_busy",readerBusy:true};
        reportInspection(saved, true);
        return seasonEvidence(candidate,{ ...saved, cacheHit: true },offlineCache);
      }
      const providerScope = offlineCache ?? {};
      let conflict,numbering,stableTitles=true;
      const result = await previewRequestCandidate({ requestId, candidate, includeFileListing,
        onDescriptor:(...counts)=>{descriptor=counts;},
        // Never label a result with evidence from a different worker turn.
        onTitleInputs:(aliases,links,title)=>{
          if(matchesTitleContext && !matchesTitleContext(aliases,links,title))stableTitles=false;
        },
        onTitleHold:(...counts)=>{titleHold=counts;},
        skipDescriptor: (isOwnedSingle || watch) && !scope && !request.preview ? (prepared,stamp)=>{
          if(watch && (!stableTitles || !matchesTitleContext() ||
              generation!==candidateChecks.generation(request.anidbId)))return false;
          const key=watch ? JSON.stringify(['watch',watch.target,titleContext,stamp]) : stamp;
          if(prepared)numbering=key;
          const id=candidateChecks.singleTarget({request,candidate,prepared,numbering:key,watch});
          if(id!==undefined)return Boolean(watch) || isOwnedSingle(id);
          // A completed plan can only suppress work, never supply a preview.
          if(!completedSingleOwner || !reusable || includeFileListing ||
              !stableTitles || !matchesTitleContext?.() || generation!==candidateChecks.generation(request.anidbId) ||
              (prepared && candidate.infoHash && candidate.infoHash!==prepared.expected?.hash))return false;
          const hash=prepared?.expected?.hash ?? candidate.infoHash;
          const prior=acquisitions.completedNativeSingle(requestId,request.anidbId,hash,now());
          if(!prior || !request.episodeIds.includes(prior.episodeId) ||
              completedSingleOwner(prior.episodeId)!==prior.attemptId || !durableIds(request.anidbId).has(prior.episodeId))return false;
          if(candidate.infoHash)return candidateChecks.completedDescriptor({request,candidate,prepared,numbering:key,prior});
          return prepared?.files?.length===1 && prepared.files[0].name===prior.name && prepared.files[0].size===prior.size;
        } : undefined,
        onPreviewConflict: ids=>{conflict??=ids;},
        readCourHistory:(id,ids)=>acquisitions.courHistory(requestId,id,ids,[...plex.publicSections.episode],now()),
        onCourProgress: (step,id)=>{courStep=step;courTarget=id??0;},
        onTitleGate: (gate,stem,stop)=>{titleGate=gate;courStem=stem;courStop=stop;},
        offlineCache, inspectCorrespondence, refreshVerifiedHash:retryPeer?refreshPeerHash:refreshVerifiedHash, readRegisteredIdentity, coveredFolderEpisodeIds, verifiedAvailableEpisodeIds, registeredEpisodeIds, correctionHash,
        legacyAvailableEpisodeIds,
        legacyCopy: includeFileListing === true && false,
        ...(scope ? { packExtras: scope } : {}),
        readBonusOwnership: readBonusOwnership,
        allowRestrictedBonuses: canAcquireRestrictedBonuses(request),
        offlineLookup: ({ filename }, signal) => metadata.run(() => previewStats.run(filename,fetchImpl=>previewOfflineRelease({ signal, providerScope,
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey,
          filename, fetchImpl }),counted(1))),
        readVideoExtensions: () => metadata.run(() => readShokoVideoExtensions({
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey, fetchImpl:previewStats.extensions(counted(1)) })),
        readRequest: readSelectionRequest,
        loadDetail: loadReleaseDetail, readEpisode: readCurrentEpisode, today,
        readRelatedTitles, readStoryRelations,
        releaseQueries,
        prepare: (input) => releaseMetainfo.run(() => prepareStoppedCandidate({
          baseUrl: prowlarr.baseUrl, apiKey: prowlarr.apiKey,
          indexerIds: prowlarr.indexerIds, ...input, fetchImpl:counted(0),
        })),
      });
      if(conflict && result.reason==='shoko_preview_wrong_identity' && request && !request.preview){
        try { candidateChecks?.recordDecision({requestId,stage:'identity',candidate,
          outcome:'preview_coordinate_conflict',details:conflict}); } catch { /* Diagnostic only. */ }
      }
      if (stableTitles && reusable && !includeFileListing && (!matchesTitleContext || matchesTitleContext())) {
        candidateChecks.put({ request, candidate, titleContext, result, generation });
      }
      if((isOwnedSingle || watch && stableTitles && matchesTitleContext()) && !scope &&
          !request.preview && generation===candidateChecks.generation(request.anidbId))
        candidateChecks.rememberSingle({request,candidate,result,numbering,watch});
      reportInspection(result, false);
      return seasonEvidence(candidate,result,offlineCache);
    } : undefined;
    const historicalFor = target => ({ids:inventory.getObservedFileIds(target),mount:plex?.shokoMount});
    const cachedRequestCoverage = ({anidbId,episodeIds}) => {
      const checkedMs = now();
      const applicable=reviewed?.titles.get(anidbId);
      const cached = recentPublicCoverage({ episodeIds, includeIds: true,
        directIds: directAvailability.getRecentAvailableIds({anidbId,nowMs:checkedMs}),
        titleIds: titleChecks?.getRecentAvailableIds({anidbId,nowMs:checkedMs})??[],
        fileIds: fileProofs?.getRecentAvailableIds({anidbId})??[] });
      if(applicable){
        cached.availableEpisodeIds=cached.availableEpisodeIds.filter(id=>!applicable.has(id));
        cached.verifiedTargets=cached.availableEpisodeIds.length;
      }
      return cached;
    };
    const readRequestCoverage = async (request) => {
      if(!plexObserver||(await plexObserver.ensureScope()).state!=='ready') throw new Error('Public scope unverified');
      const { anidbId, episodeIds } = request;
      const applicable=reviewed?.titles.get(anidbId);
      const cached=cachedRequestCoverage(request);
      const coverage = await verifyCachedPositiveCoverage({ request, cached,
        ...acquisitionCoverage, now,
        readWitnessVersion:()=>directAvailability.getWitnessVersion(),
        ownedEpisodeIds:episodeIds.filter(episodeId=>!applicable?.has(episodeId)&&inventory.getObservedFileIds({anidbId,episodeId}).length>0),
        readShoko:target=>readShokoEpisodeFiles({baseUrl:shokoBaseUrl,apiKey:shokoApiKey,...target,purpose:'availability',fetchImpl,
          ...(request.kind==='series' && !applicable?.has(target.episodeId) ? {historical:historicalFor(target)} : {})}),
        readPublic:(target,shoko)=>plexObserver.observeTarget(target,shoko,{includeProof:true}) });
      if (!reviewed?.titles.has(anidbId)) return coverage;
      const available = new Set(coverage.availableEpisodeIds);
      const uncertain = new Set(coverage.uncertainEpisodeIds);
      for (const episodeId of episodeIds) {
        const review=resolveReview({anidbId,episodeId});
        if (!review) continue;
        available.delete(episodeId);
        if (review.state==='absent') {
          const target={anidbId,episodeId};
          const live=await metadata.run(()=>readAcquisitionEpisode(target,'first_time'));
          if(!['empty_episode','not_imported'].includes(live.state)||resolveReview(target)?.state!=='absent')
            uncertain.add(episodeId);
          continue;
        }
        if (review.state==='available') { available.add(episodeId); uncertain.delete(episodeId); }
        else throw new Error('Reviewed identity cannot currently be verified');
      }
      return {...coverage,availableEpisodeIds:episodeIds.filter(id=>available.has(id)),verifiedTargets:available.size,
        ...(coverage.pendingEpisodeIds ? {pendingEpisodeIds:coverage.pendingEpisodeIds.filter(id=> !available.has(id) && !reviewed.titles.get(anidbId).has(id))} : {}),
        uncertainEpisodeIds:[...uncertain]};
    };
    const releaseSelection=discoverCandidates&&previewCandidate?createReleaseSelection({
      legacyCopy: false,
      requests,priorMiss:history.missed,discoverCandidates,previewCandidate,readGroupRegistry,readPublicCoverage:readRequestCoverage,
      readRecoveryHints:cachedRequestCoverage,
      suggestSubscription:request=>acquisitions?.suggestedSubscription(request.id,episodeId=>{
        const target={anidbId:request.anidbId,episodeId,nowMs:now()};
        return (resolveReview(target)??fileProofs?.getCurrent(target))?.state==='available';
      }),
      readReselectionRequired:id=>acquisitions?.needsLegacyReleaseReselection(id)===true,
      loadDetail:loadReleaseDetail,verifyReleaseDates,
      wake:id=>acquisitionRuntime?.wakeRequest(id),now,today }):undefined;
    releasePreviews = releaseSelection ? createReleasePreviews({requests,prepare:preparePreview,now,
      selectionOptions:{priorMiss:history.missed,discoverCandidates,previewCandidate,readGroupRegistry,readPublicCoverage:readRequestCoverage,
        loadDetail:loadReleaseDetail,verifyReleaseDates},
      wake:id=>acquisitionRuntime?.wakeRequest(id),
      onCommitted: result=>autoTrackSavedAiringRequest({result,requesterId:result.requesterId,
        anidbId:result.anidbId,readRequest:id=>requests.getRequest(id),accounts})}) : undefined;
    const readAiringPage = async ({ anidbId, page }) => {
      if (page > 1) await sleep(250);
      return loadReleaseDetail({ anidbId, page });
    };
    // Background watches re-check 18+ access each time they add episodes.
    const watchAdultAllowed = ({ requesterId }) =>
      accounts.getActiveUser({ userId: requesterId })?.adultAllowed === true;
    wakeRelease = createReleaseWake({
      wakeRequest: (id) => acquisitionRuntime?.wakeRequest(id),
      pollWatch: (requestId, {releaseTitles = []}) => pollAiringWatches({ ledger: requests,
        requestId, expectedEpisodeNumbers:observedReleaseEpisodes(releaseTitles),
        hydrateMetadata:shokoHydration ? hydrateAndWake : null,
        adultAllowed: watchAdultAllowed,
        today: today(), nowMs: now(), loadPage: readAiringPage }),
    });
    const airingWorker = createAiringPageWorker({ ledger: requests,
      pollPage: ({ afterId, limit, retryDenied }) => pollAiringWatches({
        ledger: requests, afterId, limit, retryDenied, today: today(), nowMs: now(),
        recordDecision: candidateChecks?.recordDecision,
        adultAllowed: watchAdultAllowed,
        loadPage: readAiringPage,
      }),
    });
    const readImportActivity = shokoImportRoot !== null &&
      shokoImportFolderId !== null ? async (withFingerprint = false, target = null) => {
        const manual = () => readShokoImportActivity({
          baseUrl: shokoBaseUrl,
          apiKey: shokoApiKey, fetchImpl, importRoot: shokoImportRoot,
          managedFolderId: shokoImportFolderId, withFingerprint,
          settledManual: withFingerprint && (target?.episodeIds?.length === 1 || target?.emptyRecovery===true),
          ...(qbitSidecarObserver === null ? {} : {
            readSidecarTorrent: qbitSidecarObserver.readTorrent,
            qbitImportSavePath: qbitSidecarObserver.importSavePath }) });
        const automated = acquisitionImportParent === null ? null : () => readShokoImportActivity({
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey, fetchImpl,
          importRoot: acquisitionImportParent,
          managedFolderId: acquisitionImportFolderId, withFingerprint,
        });
        return observeImportPair(metadata, manual, automated, withFingerprint);
      } : null;
    // Set once acquisition workers open; an admin release needs qBittorrent.
    let releaseProviders = null;
    const publicAvailableIdsForTitle = (anidbId, checkedMs, results) =>
      plexObserver ? project(anidbId,new Set([
        ...directAvailability.getRecentAvailableIds({ anidbId, nowMs: checkedMs }),
        ...(titleChecks?.getRecentAvailableIds({ anidbId, nowMs: checkedMs }) ?? []),
        ...(fileProofs?.getRecentAvailableIds({ anidbId }) ?? []),
      ]), undefined, results) : new Set();
    const projectedLibraryIds = () => {
      const ids = new Set(fileProofs?.getCurrentTitleIds() ?? []);
      for(const id of reviewed?.titles.keys() ?? []) {
        if (durableIds(id).size) ids.add(id);
        else ids.delete(id);
      }
      return ids;
    };
    // Keep default id pagination indexed. Merge at most the bounded set of
    // reviewed titles, even if the only remaining witness is on another title.
    const libraryPage = ({afterAnidbId=0,limit=20}) => {
      if (!reviewed) return fileProofs.listCurrentTitles({afterAnidbId,limit});
      const rows = [], changed = reviewed.titles;
      let cursor=afterAnidbId;
      do {
        const page=fileProofs.listCurrentTitles({afterAnidbId:cursor,limit});
        rows.push(...page.items.filter(row=>!changed.has(row.anidbId)));
        cursor=page.nextAfterAnidbId;
      } while (cursor && rows.length<limit);
      const cutoff = rows[limit-1]?.anidbId ?? Infinity;
      let more = Boolean(cursor);
      if (!more && rows.length===limit && [...changed.keys()].some(id=>id>cutoff && durableIds(id).size)) more=true;
      for (const anidbId of changed.keys()) {
        if (anidbId<=afterAnidbId || anidbId>cutoff) continue;
        const ids=durableIds(anidbId);
        if (!ids.size) continue;
        const lastVerifiedMs=Math.max(...[...ids].map(episodeId=>{
          const target={anidbId,episodeId};
          return (resolveReview(target) ?? fileProofs.getCurrent(target)).verifiedAtMs ?? 0;
        }));
        rows.push({anidbId,verifiedEpisodeCount:ids.size,lastVerifiedMs});
      }
      const items=rows.sort((a,b)=>a.anidbId-b.anidbId).slice(0,limit);
      return {items,nextAfterAnidbId:more || rows.length>limit?items.at(-1).anidbId:null};
    };
    const projectedEvidence = () => {
      const evidence = fileProofs.browseEvidence();
      if (!reviewed) return evidence;
      const byId = new Map(evidence.map(row=>[row.anidbId,row]));
      for (const id of reviewed.titles.keys()) {
        const ids=durableIds(id);
        if (!ids.size) { byId.delete(id); continue; }
        const row = byId.get(id) ?? {anidbId:id,addedMs:null,
          lastVerifiedMs:Math.max(...[...ids].map(episodeId=>resolveReview({anidbId:id,episodeId})?.verifiedAtMs ?? 0))};
        byId.set(id,{...row,ids:JSON.stringify([...ids])});
      }
      return [...byId.values()].sort((a,b)=>a.anidbId-b.anidbId);
    };
    const linkedEpisodes = (id, results) => {
      if (!plexObserver?.playbackServer() || !fileProofs) return new Map();
      const entries=fileProofs.playableEntries(id, new Set([...plex.publicSections.episode, ...(plex.publicSections.movie ?? [])]));
      if (results) {
        for(const [episodeId,result] of results) {
          entries.delete(episodeId);
          if (result.destinations?.length) entries.set(episodeId,result.destinations.map(d=>[d.libraryId,...d.keys]));
        }
      } else project(id,new Set(),entries);
      return entries;
    };
    const watchingSchedules = createWatchingScheduleReader({
      cachedIndex: (anidbId) => libraryCardIndex(anidbId),
      readDetail: (input) => rawDetailReader.read(input), today, now,
      verifiedIds: (anidbId) => publicAvailableIdsForTitle(anidbId, now()),
    });
    const publicPresenceForTitle = (anidbId, checkedMs) => {
      const ids = publicAvailableIdsForTitle(anidbId, checkedMs);
      return { state: ids.size > 0 ? 'in_library' : 'unknown',
        verifiedEpisodeCount: ids.size,
        regularCoverage: ids.size?cachedRegularCoverage({index:libraryCardIndex(anidbId),verifiedIds:ids,asOf:today()}):undefined };
    };
    // Airing's "In library" preset must use the same current file evidence
    // as Negev's Library page. A short-lived title or direct check may inform
    // availability, but it does not place a title in the library catalogue.
    const rawLibraryCardIndex = anidbId => {
      const recent = rawDetailReader.cachedEpisodeIndex(anidbId, { includeSpecials: true });
      const saved = libraryEpisodeIndex?.get(anidbId);
      if (preferSavedLibraryRoster(saved,recent)) return saved;
      if (recent && recent.legacyRoster !== true) return recent;
      if (recent && saved?.kind === 'series' && saved.episodeCount === recent.regularIds.length &&
          Array.isArray(saved.regularIds) && saved.regularIds.length === recent.regularIds.length &&
          recent.regularIds.every((id, index) => id === saved.regularIds[index])) {
        return { ...recent, episodeCount: saved.episodeCount, legacyRoster: false };
      }
      return recent ?? saved;
    };
    const libraryCardIndex=(anidbId,readOnly=false)=>{
      const index=rawLibraryCardIndex(anidbId);
      if (!index) return index;
      const saved=episodeEditions?.get(anidbId);
      const projected=indexEpisodeEdition(index,saved);
      if(projected!==index || !index.numberedRoster || !episodeEditions || !plexObserver?.isScopeCurrent())return projected;
      // Cold Library reads have the validated catalogue coordinates, even before opening a title.
      const rows=index.regularEpisodes;
      if(!rows || rows.length!==index.numberedRoster.length ||
        rows.some((e,i)=>e.id!==index.numberedRoster[i][0]||e.number!==index.numberedRoster[i][2]))return projected;
      const episodes=rows.map((e,i)=>({...e,type:'Episode',title:index.numberedRoster[i][3]}));
      const detail={anidbId,kind:'series',format:'TV Special',episodeCount:index.episodeCount,episodes};
      return indexEpisodeEdition(index,readOnly ? deriveEpisodeEdition(detail,fileProofs.getEditionEvidence(anidbId))
        : learnEpisodeEdition(detail));
    };
    const refreshLibraryCards = libraryEpisodeIndex && fileProofs ? createLibraryEpisodeIndexRefresh({
      index: libraryEpisodeIndex, list: input => fileProofs.listCurrentTitles(input),
      read: async anidbId=>{
        const record=await rawDetailReader.readRecord(anidbId,{reportRejected:true});
        learnEpisodeEdition(record,anidbId);
        return record;
      },
    }) : null;
    const libraryPresenceForTitle = (anidbId) => {
      const ids=durableIds(anidbId);
      const count=ids.size;
      return { state: count > 0 ? 'in_library' : 'unknown',
        verifiedEpisodeCount: count,
        regularCoverage: cachedRegularCoverage({index:libraryCardIndex(anidbId),verifiedIds:ids,asOf:today()}) };
    };
    const cachedDisplayRelations = createCachedDisplayRelations({ now,
      read: ({ anidbId, onContinuation }) => readDisplayRelations({ onContinuation,
        readLocal: () => metadata.run(() => readAniDbRelatedTitles({
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey, anidbId, fetchImpl,
          timeoutMs: 4_000,
        })),
        readArchive: () => readArchiveRelatedTitles({ anidbId, fetchImpl: catalogueFetch,
          timeoutMs: 4_000,
          titleForId: (id) => titleSource?.getTitle(id) ?? null }),
      }),
    });
    acquisitions.operations.install();
    app = await buildUserApp({ operations:acquisitions.operations, accounts, sessionKey, publicOrigin,
      mediaReport:fileProofs?createMediaReconciliation({dbPath,now,today,projectedEvidence,libraryCardIndex:id=>libraryCardIndex(id,true),
        reviewTitles:reviewed?.titles,resolveReview,title:id=>titleSource?.getTitle(id)??titleRegistry.getTitle({anidbId:id}),
        warning:()=>!!reviewed?.warning,ready:()=>plexObserver?.isScopeCurrent()===true,lifetime:fileProofLifetimeMs}):null,
      localOrigin, secureCookies, plexWebUrl, logger,
      readImportActivity,
      getAcquisitionStatus: () => acquisitionRuntime && recent && recent.getBaselineState()!=='ready'
        ? {state:'setup_required'} : acquisitionRuntime?.getStatus() ?? {state:'disabled'},
      acquisitionAllowedAnidbIds,
      ownershipGate: acquisitionOwnershipGate,
      publicAvailabilityConfigured: Boolean(plexObserver),
      now, storyExtras, submitRequest: (input) => submitRequest(input),
      queuePendingTitle: async ({ requesterId, anidbId, requestKey,
        initialReason, expectedKind, releaseMode = 'auto', authorizeCommit }) => {
        if (!Number.isSafeInteger(requesterId) || requesterId < 1 ||
            !Number.isSafeInteger(anidbId) || anidbId < 1 ||
            typeof requestKey !== 'string') {
          return { state: 'held', reason: 'invalid_request' };
        }
        // The exact submitter already confirmed this ID before returning
        // detail_pending. Rechecking here would add another provider wait.
        const title = titleSource?.getTitle(anidbId) ??
          titleRegistry.getTitle({ anidbId });
        if (typeof title !== 'string' || !title.trim() ||
            title.trim() !== title || title.length > 300 ||
            /[\x00-\x1f\x7f]/.test(title)) {
          return { state: 'held', reason: 'title_unavailable' };
        }
        if (authorizeCommit) {
          const denied = authorizeCommit();
          if (denied) return denied;
        }
        return pendingTitles.enqueue({ requesterId, anidbId,
          title, requestKey, nowMs: now(), initialReason, expectedKind, releaseMode });
      },
      listPendingTitles: async (input) => {
        await titleSource?.refresh();
        const page = pendingTitles.listForUser(input);
        const items = await Promise.all(page.items.map(async (item) => ({ ...item,
          title: titleSource?.getTitle(item.anidbId) ?? item.title,
          englishTitle: await englishTitleFor(item.anidbId) })));
        return { ...page, items };
      },
      readPendingTitle: (id) => pendingTitles.get(id),
      readPendingTitleByKey: (input) => pendingTitles.getByKey(input),
      readActivePendingTitle: (input) => pendingTitles.getActiveForTitle(input),
      cancelPendingTitle: (input) => pendingTitles.cancel(input),
      cancelRequest: (input) => requests.cancelRequest(input),
      reviewHeldRequest: ({ requestId, action }) => {
        const queue = openAcquisitionRequestQueue(dbPath);
        try {
          const suspension = queue.getSuspension(requestId);
          const saved = requests.getRequest(requestId);
          if (suspension?.reason !== 'cutover_review' ||
              saved?.status !== 'held' || saved.canCancel !== true) {
            return { state: 'held', reason: 'not_reviewable' };
          }
          if (action === 'approve') return queue.resumeSuspended({ requestId });
          return requests.cancelRequest({ requesterId: saved.requesterId,
            requestId, nowMs: now() });
        } finally { queue.close(); }
      },
      readRequest: (id) => requests.getRequest(id),
      setMonitoring: input=>requests.setMonitoring({...input,today:today()}),
      findActiveWatch: (input) => requests.findActiveWatch(input),
      memberRequests: (requesterId,anidbId,episodes) => {
        const visible = new Set(episodes.filter(ep=>ep.availability!=='available').map(ep=>ep.id));
        return progress.episodeStates(requests.ownTargets(requesterId,anidbId)
          .filter(({episodeId})=>visible.has(episodeId)));
      },
      allManuallyPaused: id=>requests.allManuallyPaused(id),
      findOtherPausedWatch: input=>requests.findOtherPausedWatch(input),
      findOtherActiveWatch: (input) => requests.findOtherActiveWatch(input),
      listRequests: async (input) => {
        await plexObserver?.ensureScope();
        void titleSource?.refresh().catch(() => {});
        const target = input.requestId ? requests.getRequest(input.requestId) : null;
        const page = input.requestId ? { items: target &&
          (input.scope === 'all' || target.requesterId === input.requesterId) ? [target] : [], nextBeforeId: null }
          : requests.listRequests(input);
        const englishTitles = page.items.map((item) => cachedEnglishTitleFor(item.anidbId));
        const ownerNames = input.scope === 'all'
          ? new Map((accounts.listUsers({ adminUserId: input.requesterId }).items ?? [])
            .map((user) => [user.id, user.username]))
          : new Map([[input.requesterId,
            accounts.getActiveUser({ userId: input.requesterId })?.username]]);
        const checkedMs = now();
        const positivesByTitle = new Map();
        return { ...page, items: page.items.map((item, index) => {
          let coverage = null;
          if (plexObserver) {
            if (!positivesByTitle.has(item.anidbId)) {
              positivesByTitle.set(item.anidbId, {
                directIds: [], titleIds: [], entries: linkedEpisodes(item.anidbId),
                fileIds: [...publicAvailableIdsForTitle(item.anidbId, checkedMs)],
              });
            }
            coverage = recentPublicCoverage({ episodeIds: item.episodeIds, includeIds:true,
              ...positivesByTitle.get(item.anidbId) });
          }
          const releaseControl=requests.getReleaseControl(item.id,checkedMs);
          const availableEpisodeIds = coverage?.availableEpisodeIds ?? [];
          const requested = new Set(item.episodeIds);
          const roster = libraryCardIndex(item.anidbId)?.regularEpisodes ?? [];
          const labels = new Map(roster.filter(ep=>requested.has(ep.id) && Number.isSafeInteger(ep.number))
            .map(ep=>[ep.id,ep.number]));
          const displayEpisodeIds = [...requested].sort((a,b)=>
            (labels.get(a) ?? Infinity) - (labels.get(b) ?? Infinity));
          const entries = positivesByTitle.get(item.anidbId)?.entries;
          const directIds = displayEpisodeIds.filter(id=>entries?.has(id));
          const linkRevision = directIds.length ? createHash('sha256').update(JSON.stringify([
            plexObserver.playbackServer(), directIds.map(id=>[id,entries.get(id)])])).digest('hex') : null;
          const local = progress.read(item.id,{availableEpisodeIds});
          const scheduledToday = watchingSchedules.pendingToday(item, availableEpisodeIds);
          if(coverage){const {availableEpisodeIds,...publicCoverage}=coverage;coverage=publicCoverage;}
          const preparedMs = item.ownershipUncertain ? null : pendingTitles.getRequestCreatedMs({ requestId: item.id,
            requesterId: item.requesterId, anidbId: item.anidbId });
          const monitoring = item.monitorFuture && !item.watchClosed && item.status==='held'
            ? requests.monitoring(item.id) : undefined;
          const nextAir = monitoring?.paused ? null : watchingSchedules.read(item);
          const archived = input.scope==='all' && item.watchClosed && !item.canCancel &&
            !item.ownershipUncertain && !ownerNames.has(item.requesterId);
          return { ...item,
            // Presentation only: keep the acquisition ledger's creation clock.
            createdMs: preparedMs === null ? item.createdMs : Math.min(item.createdMs, preparedMs),
            title: titleSource?.getTitle(item.anidbId) ??
              titleRegistry.getTitle({ anidbId: item.anidbId }) ?? item.title,
            nextAir, scheduleState: monitoring?.paused ? undefined : watchingSchedules.status(item, nextAir),
            monitoring,
            playableIds:availableEpisodeIds, directIds, displayEpisodeIds, linkRevision,
            episodeNames:Object.fromEntries(roster.filter(ep=>requested.has(ep.id) &&
              typeof ep.title==='string' && ep.title.trim() && ep.title.length<=300 &&
              ep.title!==('Episode '+ep.number)).map(ep=>[ep.id,ep.title])),
            episodeLabels:Object.fromEntries([...labels].map(([id,number])=>[id,'Episode '+number])),
            ...(item.status==='held'&&availableEpisodeIds.length<item.episodeIds.length?{timing:progress.timing(item.id, availableEpisodeIds)}:{}),
            preferredWait:requests.getPreferredWait(item.id,checkedMs),
            releasePreference:item.status==='held'&&item.kind==='series'&&item.monitorFuture&&!item.watchClosed&&releaseControl.preference
              ?{group:releaseControl.preference.group,audio:releaseControl.preference.audio}:null,
            ...(archived ? {archived:true} : {}),
            releaseSelection: item.ownershipUncertain || archived ? null : (()=>{const c=releaseControl;
              if (needsFutureOnlyReconfirmation(c)) return { mode: c.mode, phase: c.phase, futureOnlyReconfirmation: true };
              return ['selecting','proposal','chosen'].includes(c.phase) ||
                (c.mode==='manual' || local.manualRecovery && !hasFutureOnlyConsent(c)) && c.phase==='consumed'
                ? {mode:c.mode,phase:c.phase,expiresMs:c.expiresMs??null,
                  ...(acquisitions.needsLegacyReleaseReselection(item.id)?{reselectionRequired:true}:{})}:null;})(),
            englishTitle: englishTitles[index],
            requesterName: archived ? 'a removed account' : item.ownershipUncertain ? 'Unknown (account needs review)' :
              ownerNames.get(item.requesterId) ?? `User #${item.requesterId}`,
            progress: { ...local,
              ...(coverage?.verifiedTargets > 0 ? { publicAvailability: 'verified_recently',
                publicVerifiedTargets: coverage.verifiedTargets } : {}),
              ...(scheduledToday ? { scheduledToday: {...scheduledToday, timeZone} } : {}) } };
        }) };
      },
      playbackEntries: async target=>{
        if(!fileProofs||(await plexObserver?.ensureScope())?.state!=='ready')return null;
        const server=plexObserver.playbackServer();
        if(!server)return null;
        const sections=new Set([...plex.publicSections.episode,...(plex.publicSections.movie??[])]);
        const review=resolveReview(target);
        if (review) return review.destinations?.length ? {server,entries:review.destinations.map(e=>e.keys),
          labels:review.labels, grouped:review.grouped, sourceTitles:review.sourceTitles} : null;
        const entries=fileProofs.destinations(target).filter(row=>sections.has(row.libraryId));
        return entries.length?{server,entries:entries.map(e=>e.keys)}:null;
      },
      searchTitles: async ({ query, page,libraryOnly,live }) => {
        const scope = await plexObserver?.ensureScope();
        if (live && scope?.state !== 'ready') return {state:'unavailable'};
        const withPublicPresence = (result) => {
          if (result?.state !== 'results' || !Array.isArray(result.items)) {
            return result;
          }
          const checkedMs = now();
          return { ...result, items: result.items.map((item) => {
            // 18+ is known once AniDB display data is cached (a detail view
            // reads it). Search itself stays free of extra outbound reads.
            const display = displayReader.peek({ anidbId: item.anidbId });
            const dumpEnglish = titleSource?.getEnglishTitle(item.anidbId);
            return { ...item,
              ...(typeof display?.restricted === 'boolean' && typeof item.adult !== 'boolean'
                ? { adult: display.restricted } : {}),
              englishTitle: dumpEnglish ?? (display?.state === 'display' ? display.englishTitle : null),
              englishTitleChecked: Boolean(dumpEnglish) || display?.state === 'display',
              chineseProduction: seasonalCatalogue.isChineseProduction(item.anidbId),
              libraryPresence:
              publicPresenceForTitle(item.anidbId, checkedMs),
              verifiedLibraryPresence: libraryPresenceForTitle(item.anidbId) };
          }) };
        };
        const sourceStatus = live && titleSource ? {state:'ready'} : await titleSource?.refresh();
        if (sourceStatus?.state === 'ready' || sourceStatus?.state === 'stale') {
          const result = titleSource.search({ query, page,...(libraryOnly?{allowedIds:projectedLibraryIds()}:{}) });
          return sourceStatus.state === 'stale'
            ? withPublicPresence({ ...result, catalogueSource: 'anidb_dump',
              catalogueStale: true,
              ...(sourceStatus.cacheWriteFailed ? { catalogueCacheWriteFailed: true } : {}) })
            : withPublicPresence({ ...result, catalogueSource: 'anidb_dump',
              ...(sourceStatus.cacheWriteFailed ? { catalogueCacheWriteFailed: true } : {}) });
        }
        if(libraryOnly)return {state:'unavailable'};
        // The fallback's approximate paging cannot prove an exact one-letter match.
        if (query.length === 1) return { state: 'results', total: 0, page, items: [],
          catalogueSource: 'shoko_cache', catalogueStale: true };
        const result = await metadata.run(() => searchAniDbTitles({
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey, query, page, fetchImpl,
        }));
        return withPublicPresence({ ...result, catalogueSource: 'shoko_cache' });
      },
      listLibraryTitles: plexObserver && fileProofs ?
        async ({ afterAnidbId, limit, sort='id', filter='all', live=false }) => {
          // Demand renewal keeps saved evidence usable without periodic workers.
          // Account/configuration reads do not wait for this public boundary.
          const scope = await plexObserver.ensureScope();
          if (live && scope.state !== 'ready') return {state:'unavailable'};
          // Title artwork and names are optional display data. A temporary
          // AniDB outage must not hide already verified public Plex files.
          if (!live) {
            await titleSource?.loadLocal();
            void titleSource?.refresh().catch(() => {});
          }
          const asOf=today();
          const page = sort==='id' && filter==='all' ? libraryPage({afterAnidbId,limit})
            : libraryBrowse({afterAnidbId,limit,sort,filter,evidence:projectedEvidence(),
              formats:seasonalCatalogue.libraryFormats(),
              title:id=>titleSource?.getTitle(id)??titleRegistry.getTitle({anidbId:id})??String(id),
              coverage:(id,verifiedIds)=>cachedRegularCoverage({index:libraryCardIndex(id),verifiedIds,asOf})});
          const englishTitles = page.items.map((item) => cachedEnglishTitleFor(item.anidbId));
          return { state: 'current_proofs',
            items: page.items.map((item, index) => ({ ...item,
              regularCoverage:item.regularCoverage ?? libraryPresenceForTitle(item.anidbId).regularCoverage,
              englishTitle: englishTitles[index],
              chineseProduction: seasonalCatalogue.isChineseProduction(item.anidbId),
              title: titleSource?.getTitle(item.anidbId) ??
                titleRegistry.getTitle({ anidbId: item.anidbId }) ??
                `Anime title unavailable (${item.anidbId})` })),
            nextAfterAnidbId: page.nextAfterAnidbId };
        } : undefined,
      listAiringSchedule: async ({ airingPreference,requesterId } = {}) => {
        await plexObserver?.ensureScope();
        const [schedule] = await Promise.all([
          weeklySchedule.read(), titleSource?.refresh(),
        ]);
        if (!Array.isArray(schedule.items)) return schedule;
        const tracked = new Set(airingPreference?.trackedAnidbIds ?? []);
        // Inspect only scheduled titles, once per ID, with the same trusted proof reader.
        const scheduled=requests.scheduledTargets(requesterId);
        const present = new Map();
        const episodeStatus=item=>{
          const roster=rawLibraryCardIndex(item.anidbId)?.regularEpisodes??[];
          const id=weeklyCoordinates(roster,new Set([Number(item.episodeNumber)])).values().next().value;
          if(!id)return {};
          return {requested:scheduled.has(item.anidbId+':'+id),
            playable:durableIds(item.anidbId).has(id)};
        };
        const items = schedule.items.filter(item => {
          if (airingPreference?.mode === 'custom') return tracked.has(item.anidbId);
          if (airingPreference?.mode !== 'library') return true;
          if (!present.has(item.anidbId)) present.set(item.anidbId, libraryPresenceForTitle(item.anidbId));
          return present.get(item.anidbId).state === 'in_library';
        }).map((item) => ({ ...item,...episodeStatus(item),
          englishTitle: titleSource?.getEnglishTitle(item.anidbId) ?? null,
          chineseProduction: seasonalCatalogue.isChineseProduction(item.anidbId),
          libraryPresence: present.get(item.anidbId) ?? libraryPresenceForTitle(item.anidbId) }));
        return { ...schedule, items };
      },
      listSeasonalTitles: async ({ airingPreference, ...input }) => {
        await plexObserver?.ensureScope();
        const checkedMs = now();
        const presence = airingPreference ? libraryPresenceForTitle
          : (anidbId) => publicPresenceForTitle(anidbId, checkedMs);
        let libraryTitles;
        const eligibleTitle = airingPreference?.mode === 'library' ? anidbId => {
          libraryTitles ??= projectedLibraryIds();
          return libraryTitles.has(anidbId);
        } : undefined;
        const eligibleIds = airingPreference?.mode === 'custom'
          ? new Set(airingPreference.trackedAnidbIds) : undefined;
        const [page] = await Promise.all([
          seasonalCatalogue.read({ ...input,
            ...(eligibleTitle ? { eligibleTitle } : {}),
            ...(eligibleIds ? { eligibleIds } : {}) }),
          titleSource?.refresh(),
        ]);
        if (!Array.isArray(page.items)) return page;
        return { ...page, items: page.items.map((item) => ({ ...item,
          englishTitle: item.englishTitle ??
            titleSource?.getEnglishTitle(item.anidbId) ?? null,
          libraryPresence: presence(item.anidbId) })) };
      },
      artworkPressure: () => ({ catalogue: cataloguePosters.pressure(), shoko: shokoPosters.pressure() }),
      readPoster: ({ uid }) => shokoPosters.read({ uid }),
      readCataloguePoster: ({ anidbId }) => cataloguePosters.read({ anidbId }),
      // Classification uses the validated raw record, not optional map facts.
      readTitleClassification: async input=>{
        const display=await displayReader.read(input);
        return typeof display?.restricted==='boolean'?display:loadFastDetail({...input,page:1});
      },
      readDisplayMetadata: async ({ anidbId }) => {
        await plexObserver?.ensureScope();
        const [display, facts] = await Promise.all([
          displayReader.read({ anidbId }), mapFacts.read({ anidbId }),
        ]);
        const merged = mergeDisplayFacts(display, facts);
        return merged?.state === 'display' ? { ...merged,
          englishTitle: merged.englishTitle ??
            titleSource?.getEnglishTitle(anidbId) ?? null,
          chineseProduction: seasonalCatalogue.isChineseProduction(anidbId),
          libraryPresence: publicPresenceForTitle(anidbId, now()),
          verifiedLibraryPresence: libraryPresenceForTitle(anidbId) } : merged;
      },
      loadRelatedTitles: async ({ anidbId }) => {
        await plexObserver?.ensureScope();
        const related = await cachedDisplayRelations({ anidbId });
        if (related?.state !== 'related_titles' || !Array.isArray(related.items)) {
          return related;
        }
        const checkedMs = now();
        return { ...related, items: related.items.map((item) => ({ ...item,
          chineseProduction: seasonalCatalogue.isChineseProduction(item.anidbId),
          libraryPresence: publicPresenceForTitle(item.anidbId, checkedMs) })) };
      },
      titleRegistry, confirmKnownTitle, loadDetail: async (input) => {
        let observedMs=now();
        let loaded = await loadFastDetail(input);
        let authoritativeRosterFallback=null;
        const savedRoster=libraryEpisodeIndex?.get(input.anidbId);
        const archiveRoster=loaded?.releaseDateSource!=='shoko' && loaded?.complete===true
          ? rawDetailReader.cachedEpisodeIndex(input.anidbId,{includeSpecials:true}) : null;
        if (preferSavedLibraryRoster(savedRoster,archiveRoster)) {
          observedMs=now();
          const current=await readCurrentCataloguePage(input).catch(()=>null);
          if (current?.state==='details') loaded=current;
          else authoritativeRosterFallback=savedRoster;
        }
        let detail = loaded?.state === 'details' ? { ...loaded,
          title: titleSource?.getTitle(loaded.anidbId) ?? loaded.title,
          englishTitle: titleSource?.getEnglishTitle(loaded.anidbId) ?? loaded.englishTitle ?? null } : loaded;
        if (detail?.state !== 'details' || !Array.isArray(detail.episodes) ||
            detail.episodes.length > 100) return detail;
        if (authoritativeRosterFallback) {
          detail={...detail,episodeCount:authoritativeRosterFallback.episodeCount};
        }
        try { libraryEpisodeIndex?.reuseCompleteDetail(detail,observedMs); }
        catch { /* An optional cache write cannot prevent opening the detail. */ }
        const sourceDetail=detail;
        let preferredEdition;
        if (episodeEditions && isEditionCandidate(detail)) {
          await plexObserver?.ensureScope();
          preferredEdition=learnEpisodeEdition(detail);
          detail=projectEpisodeEdition(detail,preferredEdition);
        }
        const originalTitle = titleSource?.getTitle(detail.anidbId) ?? null;
        const scheduleAsOf = today();
        let releaseState = requestReleaseState(detail, scheduleAsOf);
        let monitoringKnown = detail.complete === true || releaseState === 'upcoming';
        const scheduledEpisodes = detail.episodes.map(episode => {
          if (detail.kind === 'movie' && episode.type === 'Episode') {
            const check = checkDatedFilmRelease(detail, episode, scheduleAsOf);
            return {...episode, requestEligible:check?.state === 'authorized',
              ...(check?.state==='held' ? {releaseHold:check.reason} : {})};
          }
          if (episode.type === 'Special') return { ...episode,
            requestReleaseDate: storyExtraReleaseDate(detail, episode, scheduleAsOf) };
          if (detail.kind !== 'series' || episode.type !== 'Episode') return episode;
          const date = parsePartialDate(episode.airDate);
          // A partial page cannot rule out the complete-roster fallback for
          // an undated or imprecisely dated episode.
          if (!detail.complete && date?.first !== date?.last && !(date?.last > scheduleAsOf)) return episode;
          if (!detail.complete && episode.airDate == null) return episode;
          return { ...episode, requestEligible: regularEpisodeCanRelease(detail, episode, scheduleAsOf) };
        });
        const requestMode = () => ({ monitorFuture: detail.kind !== 'series' ? false :
          monitoringKnown ? ['airing', 'upcoming'].includes(releaseState) : null });
        // A confirmed future premiere has no public episode availability to
        // inspect. Keep the request/watch path, but skip Plex evidence work.
        if (releaseState === 'upcoming' || !plexObserver) {
          return { ...detail, originalTitle, releaseState, ...requestMode(), scheduleAsOf,
            episodes: scheduledEpisodes };
        }
        await plexObserver.ensureScope();
        const checkedMs = now();
        const memoryRoster = detail.kind === 'series'
          ? rawDetailReader.cachedEpisodeIndex(detail.anidbId, { includeSpecials: true }) : null;
        const index = detail.kind === 'series' ? rawLibraryCardIndex(detail.anidbId) : null;
        const cachedRoster = index && index.totalEntries === detail.total &&
          detail.episodes.every(episode => episode.type === 'Episode' ? index.regularIds.includes(episode.id)
            : episode.type !== 'Special' || index.specialEpisodes.some(item => item.id === episode.id));
        // A durable roster can describe coverage, but a correction on an unseen
        // page must never hide the season's request action.
        const cachedRegularEpisodes = cachedRoster ? index.regularEpisodes : null;
        const recentRegularEpisodes = cachedRoster && memoryRoster && index.episodeCount === detail.episodeCount &&
          detail.episodes.every(episode => episode.type !== 'Episode' || index.regularEpisodes.some(row =>
            row.id === episode.id && row.number === episode.number && row.airDate === episode.airDate))
          ? cachedRegularEpisodes : null;
        const proofBeforeRoster = publicAvailableIdsForTitle(detail.anidbId,
          checkedMs);
        // Only titles with current exact file proof need an immediate full
        // season count. Page reads use Shoko's metadata limiter and a short
        // deadline; uncertainty leaves the season count absent.
        const regularEpisodes = authoritativeRosterFallback?.regularEpisodes ?? recentRegularEpisodes ??
          (detail.kind === 'series' && input.page === 1 &&
            proofBeforeRoster.size > 0 ? await completeRegularRoster({ first: detail,
              includeEpisodes: true, requireDeclaredMatch: false,
              loadPage: async (page, remainingMs) => {
                const loadedPage = await metadata.run(() => loadAniDbDetail({ baseUrl: shokoBaseUrl,
                  apiKey: shokoApiKey, anidbId: detail.anidbId, page, fetchImpl,
                  timeoutMs: Math.min(600, Math.max(1, Math.floor(remainingMs / 2))) }));
                return loadedPage?.state === 'details' && loadedPage.title === loaded.title
                  ? { ...loadedPage, title: detail.title } : loadedPage;
              } }) :
          detail.kind === 'series' && detail.complete === true
            ? detail.episodes.filter((episode) => episode.type === 'Episode') : null);
        // A proof may expire or be withdrawn while metadata pages are read.
        const checkedAvailabilityMs = now();
        const reviews = new Map();
        const verifiedIds = publicAvailableIdsForTitle(detail.anidbId, checkedAvailabilityMs, reviews);
        const acquisitionProofs = new Map();
        const knownEpisodes = new Set([
          ...scheduledEpisodes.map(episode => episode.id),
          ...(regularEpisodes ?? cachedRegularEpisodes ?? []).map(episode => episode.id),
        ]);
        for (const episodeId of knownEpisodes) {
          if (verifiedIds.has(episodeId) || reviewed?.titles.get(detail.anidbId)?.has(episodeId)) continue;
          const proof = readAcquisitionDisplay({ anidbId: detail.anidbId, episodeId, kind: detail.kind }, checkedAvailabilityMs);
          if (!proof) continue;
          verifiedIds.add(episodeId);
          acquisitionProofs.set(episodeId, proof);
        }
        if (regularEpisodes) {
          releaseState = requestReleaseState({ ...detail, complete: true, episodes: regularEpisodes }, scheduleAsOf);
          monitoringKnown = true;
        }
        const regularIds = regularEpisodes?.map((episode) => episode.id) ?? null;
        const regularSeason = countVerifiedRegularEpisodes({ regularIds,
          verifiedIds });
        const regularSchedule = regularEpisodes === null ? null :
          regularEpisodeSchedule({ episodes: regularEpisodes, asOf: scheduleAsOf,
            verifiedIds });
        const regularEpisodeGaps = summarizeRegularEpisodeGaps(regularEpisodes, verifiedIds, scheduleAsOf);
        const savedRegularSeason = regularSeason === null && cachedRegularEpisodes
          ? countVerifiedRegularEpisodes({ regularIds: index.regularIds, verifiedIds }) : null;
        const savedRegularSchedule = savedRegularSeason
          ? regularEpisodeSchedule({ episodes: cachedRegularEpisodes, asOf: scheduleAsOf, verifiedIds }) : null;
        const specials = detail.nextPage === null && detail.complete === true
          ? detail.episodes.filter(episode => episode.type === 'Special')
          : cachedRoster ? index.specialEpisodes : null;
        const specialCoverage = specials?.length ? {
          total: specials.length, verified: specials.filter(episode => verifiedIds.has(episode.id)).length,
        } : null;
        const directory = input.page===1 && recentRegularEpisodes?.length>100 &&
          !authoritativeRosterFallback ? rawDetailReader.episodeDirectory(detail.anidbId) : null;
        const destinations = linkedEpisodes(detail.anidbId,reviews);
        const alternateEditions=describeNumberedEditions(sourceDetail,preferredEdition,verifiedIds);
        return { ...detail, originalTitle, releaseState, ...requestMode(),
          scheduleAsOf,
          ...(alternateEditions.length ? {alternateEditions} : {}),
          ...(regularSeason === null ? {} : { regularSeason }),
          ...(regularSchedule === null ? {} : { regularSchedule }),
          ...(directory?.length ? {episodeDirectory:directory} : {}),
          ...(regularEpisodeGaps === null ? {} : { regularEpisodeGaps }),
          ...(savedRegularSeason === null ? {} : { savedRegularSeason, savedRegularSchedule }),
          ...(specialCoverage === null ? {} : { specialCoverage }),
          libraryPresence: { state: verifiedIds.size > 0 ? 'in_library' : 'unknown',
            verifiedEpisodeCount: verifiedIds.size },
          episodes: scheduledEpisodes.map((episode) => {
          const target = { anidbId: detail.anidbId,
            episodeId: episode.id, nowMs: now() };
          if (reviews.has(episode.id)) {
            const result=reviews.get(episode.id);
            return {...episode,directLink:result.destinations?.length>0 && destinations.has(episode.id),
              ...(result.state==='available' && verifiedIds.has(episode.id)
                ? {availability:'available',availabilityNote:result.grouped?'grouped_stories':'reviewed_order'}
                : {availability:'unknown',...(result.state==='absent'?{}:{requestEligible:false,availabilityNote:'identity_pending'})})};
          }
          const directStatus = directAvailability.getStatus(target);
          const title = titleChecks?.getTargetStatus(target).state;
          const file = fileProofs?.getCurrent(target);
          return { ...episode, directLink: destinations.has(episode.id), ...episodeDisplayAvailability({
            direct: directStatus.state,
            directPresentation: directStatus.presentation,
            title, file: acquisitionProofs.get(episode.id) ?? file }) };
        }) };
      },
      readVisiblePresence(anidbId, view, weekly) {
        const durable = view === 'airing';
        const reviews=new Map();
        const ids = durable ? durableIds(anidbId)
          : publicAvailableIdsForTitle(anidbId, now(), reviews);
        const index = ids.size || view==='title' ? libraryCardIndex(anidbId) : null;
        const presence = {state: ids.size ? 'in_library' : 'unknown',
          verifiedEpisodeCount: ids.size,
          regularCoverage: index ? cachedRegularCoverage({index,verifiedIds:ids,asOf:today()}) : undefined};
        if (durable) {
          const roster = rawLibraryCardIndex(anidbId)?.regularEpisodes ?? [];
          presence.playableNumbers = [...weeklyCoordinates(roster,weekly)]
            .filter(([,id])=>ids.has(id)).map(([n])=>n).slice(0,1000);
        }
        if (view === 'title') presence.revision = presenceDigest([[...ids].sort((a,b)=>a-b),
          today(),index?.episodeCount,index?.regularEpisodes,index?.numberedRoster,
          ...[...reviews].map(([id,r])=>[id,r.state,r.destinations])]);
        return {anidbId,presence};
      },
      readCataloguePresence: anidbId => publicPresenceForTitle(anidbId, now()),
      findSubmission: requests.findSubmission,
      readRequestKind: async ({ anidbId }) => {
        const detail = await loadReleaseDetail({ anidbId, page: 1 });
        return detail?.state === 'details' ? detail.kind : null;
      },
      readCachedPublicTarget: target => {
        const result=resolveReview(target);
        if(result)return result;
        const file = fileProofs?.getCurrent(target);
        if (file?.state==='available') return file;
        return publicAvailableIdsForTitle(target.anidbId,now()).has(target.episodeId)
          ? {state:'available'} : readAcquisitionDisplay(target, now()) ?? {state:'unknown'};
      },
      listTitleChecks: titleChecks ? () => titleChecks.listWork(now()).map(item => ({
        ...item, title: titleSource?.getTitle(item.anidbId) ??
          titleRegistry.getTitle({ anidbId: item.anidbId }),
      })) : undefined,
      startTitleCheck: titleChecks ? ({ anidbId, force, authorizeCommit }) =>
        authorizeCommit?.() ?? titleChecks.start({ anidbId, force, nowMs: now() }) : undefined,
      getTitleCheck: titleChecks ? async ({ anidbId, authorizeCommit }) => {
        const before=authorizeCommit?.();
        if(before)return before;
        await plexObserver?.ensureScope();
        const after=authorizeCommit?.();
        if(after)return after;
        return titleChecks.getProgress({ anidbId, nowMs: now() });
      } : undefined,
      discoverCandidates, previewCandidate, releaseSelection, releasePreviews,
      // Admin action on one parked review item. Retry makes it due now for
      // its normal guarded worker. Release retires a never-started attempt
      // through the guarded prestart path (torrent removed without its
      // files, staging proven empty) so its episodes can be acquired again.
      deleteAccount: ({ adminUserId, userId }) => deleteAccountData(dbPath, { adminUserId, userId }),
      reviewOperationalItem: async ({ stage, attemptId, action, actorId, authorizeAction, confirmation }) => {
        if (stopping) return { state: 'held', reason: 'service_stopping' };
        const nowMs = now();
        if (stage === 'removal_hold' && action === 'retry') {
          if (!releaseProviders) return {state:'held',reason:'release_unavailable'};
          const p=releaseProviders;
          return track(reconcilePendingRemoval({ledger:acquisitions,attemptId,authorizeAction,
            baseUrl:p.qbBaseUrl,stagingRoot:p.stagingHostPath,
            verifyStagingRoot:p.verifyStagingRoot,sessionGate:p.sessionGate,now,fetchImpl}));
        }
        if (action === 'retry') {
          if (stage === 'start_hold') {
            return startReview.retryReview({ attemptId, actorId, nowMs });
          }
          return { state: 'held', reason: 'action_unavailable' };
        }
        if (action !== 'release' || stage !== 'start_hold') {
          return { state: 'held', reason: 'action_unavailable' };
        }
        if (!releaseProviders) return { state: 'held', reason: 'release_unavailable' };
        const attempt = acquisitions.getAttempt(attemptId);
        if (attempt?.status !== 'torrent_observed' || !attempt.torrentHash) {
          return { state: 'held', reason: 'not_in_review' };
        }
        const recorded = startReview.recordReleaseRequest({ attemptId, actorId, nowMs });
        if (recorded.state !== 'release_recorded') return recorded;
        const p = releaseProviders;
        return track(runPrestartMismatchRetirement({ ledger: acquisitions,
          attemptId, hash: attempt.torrentHash, baseUrl: p.qbBaseUrl, authorizeAction, fetchImpl,
          stagingRoot: p.stagingHostPath, saveRoot: p.qbitStagingRoot,
          verifyStagingRoot: p.verifyStagingRoot, sessionGate: p.sessionGate, now }));
      },
      listOperationalReview: async (input) => {
        await titleSource?.refresh();
        const page = listOperationalReview({
        acquisitions, startQueue: startReview, completionQueue: completionReview,
        ...input });
        return page.state !== 'review' ? page : { ...page, items: page.items.map(item => ({ ...item,
          title: titleSource?.getTitle(item.anidbId) ??
            titleRegistry.getTitle({ anidbId: item.anidbId }) ?? requests.getRequest(item.requestId)?.title ?? `Anime ${item.anidbId}`,
          englishTitle: titleSource?.getEnglishTitle(item.anidbId) ?? null })) };
      },
      probeRequestTargets: plexObserver ? ({ request, episodeIds }) =>
        probeTargetPresence({ anidbId: request.anidbId,
          kind: request.kind, episodeIds, now,
          readImportActivity: readImportActivity ?? (() => metadata.run(() =>
            readShokoImportActivity({ baseUrl: shokoBaseUrl,
              apiKey: shokoApiKey, fetchImpl,
              ...(shokoImportRoot === null ? {} :
                { importRoot: shokoImportRoot }) }))),
          readShokoEpisode: (target) => metadata.run(() =>
            readShokoEpisodeFiles({ baseUrl: shokoBaseUrl,
              apiKey: shokoApiKey, ...target, fetchImpl })),
          readPublicTarget: (target, observedShoko) =>
            observeCurrentPublic(target, observedShoko),
        }) : undefined,
      hydrateTitle: shokoHydration ? hydrateAndWake : undefined,
      observePublicTarget: (target, authorization) => plexObserver ?
        observeDisplayPublic(target, authorization) :
        { state: 'unknown', reason: 'observer_not_configured' },
    });
    const track = (task) => {
      observations.add(task);
      void task.then(() => observations.delete(task), () => observations.delete(task));
      return task;
    };
    const contextSent=new Map();
    const refreshShokoFile = (fileId, {includeMissing=false,includeObservation=false,provisionalTurn=false} = {}) => {
      if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
      if (!Number.isSafeInteger(fileId) || fileId < 1) {
        return Promise.resolve({ state: 'held', reason: 'invalid_file_id' });
      }
      return track((async () => {
        const pathTokens=eventConsumer?.snapshotPendingPathResolutions()??[];
        const startingRevision = inventory.getFile(fileId)?.observedMs;
        const startingGeneration = eventConsumer?.getState().generation;
        const result = await metadata.run(() => readShokoOneFile({
          baseUrl: shokoBaseUrl, apiKey: shokoApiKey, fileId, fetchImpl, includeMissing, includePaths: true,
          includeLinkEvidence: true,
        }));
        if (inventory.getFile(fileId)?.observedMs !== startingRevision ||
            ((includeMissing || startingRevision === undefined) &&
              eventConsumer?.getState().generation !== startingGeneration)) {
          return { state: 'held', reason: 'file_event_during_read' };
        }
        if(result?.state==='not_found')return{state:'missing_file',fileId,observedRevision:startingRevision??null,generation:startingGeneration};
        if (result?.state !== 'file') return { state: 'held', reason: 'file_unavailable' };
        const observedMs = Math.max(now(), (startingRevision ?? -1) + 1);
        const saved = inventory.recordFileObservation({ item: result.item, observedMs,
          explicitLinks: result.explicitLinks });
        if (saved.state !== 'recorded_file') return saved;
        // Capture the persisted normalization before yielding to any event.
        try{history.observed(result);}catch{history.clear();}
        const observed = inventory.getFile(fileId);
        const receipt = { ...saved, fileId, recognition: observed?.state,
          observedRevision: observed?.observedMs ?? null, generation: startingGeneration };
        const delivery = inventory.deliverPendingChanges({
          handle: (change) => enqueueChangedFile({ ...change, priority: 'event' }),
        });
        if (delivery.state === 'held') return delivery;
        for(const token of pathTokens)for(const path of result.observedPaths??[]) {
          eventConsumer.acknowledgeLinkedPathObservation({token,fileId,path,result:{...saved,recognition:inventory.getFile(fileId)?.state}});
        }
        if (provisionalTurn && acquisition?.shokoProviderId && observed?.state==='provisional') {
          await offerDeliveryContext({observed:result,ledger:acquisitions,observedMs,now,
            current:()=>!stopping && eventConsumer?.getState().generation===startingGeneration &&
              inventory.getFile(fileId)?.observedMs===observedMs,
            titleSource,folderId:shokoImportFolderId,baseUrl:shokoBaseUrl,apiKey:shokoApiKey,
            authorize:({animeId,requestId})=>{
              const request=requests.getRequest(requestId);
              return request?.status==='held' && !request.ownershipUncertain &&
                (!acquisitionAllowedAnidbIds || acquisitionAllowedAnidbIds.includes(animeId)) &&
                accounts.getActiveUser({userId:request.requesterId})?.id===request.requesterId;
            },
            admit:operation=>metadata.run(operation),fetchImpl,contextSent,
            reportContext:row=>candidateChecks?.recordDecision(row)});
        }
        return includeObservation ? receipt : saved;
      })());
    };
    const refreshRecognizedShokoFile = async (fileId, options) => {
      const token = eventConsumer?.snapshotPendingResolution(fileId);
      const recognized = await refreshShokoFile(fileId,{...options,includeObservation:true});
      if (token) eventConsumer.acknowledgeLinkedObservation({
        fileId, token, result: recognized });
      return recognized;
    };
    const recentWorker = recent ? createShokoRecentWorker({ ledger: recent, now,
      isRetirementCurrent:result=>{
        const revision=inventory.getFile(result.fileId)?.observedMs??null;
        return !stopping && revision===result.observedRevision && eventConsumer.getState().generation===result.generation;
      },
      readPage: (input) => metadata.run(() => readShokoRecentPage({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input, fetchImpl,
      })),
      readFileIdPage: (input) => metadata.run(() => readShokoFileIdPage({
        baseUrl: shokoBaseUrl, apiKey: shokoApiKey, ...input, fetchImpl,
      })),
      isKnownFileId: (fileId) => inventory.getFile(fileId)?.state === 'linked',
      refreshFile: fileId=>refreshRecognizedShokoFile(fileId,{includeMissing:true}),
    }) : null;
    eventConsumer = createShokoEventConsumer({
      ...([shokoImportFolderId, acquisitionImportFolderId].some(id => Number.isSafeInteger(id) && id > 0) ? {
        intakeFolderIds: [...new Set([shokoImportFolderId, acquisitionImportFolderId].filter(id => Number.isSafeInteger(id) && id > 0))],
      } : {}),
      refreshFile: async (fileId, superseded) => {
        // Retain the ID in the existing serial consumer while the current
        // metadata owner finishes. Re-enter ordinary admission once.
        const turn=metadata.currentTurn();
        if (turn) await turn;
        if (superseded()) return {state:'held',reason:'file_event_during_read'};
        return refreshRecognizedShokoFile(fileId);
      },
      onReconciliationNeeded: onShokoReconciliationNeeded,
      onFileEvent: (fileId) => {
        const before = inventory.getFile(fileId);
        const observedMs = now();
        const result = inventory.invalidateFileEvent({ fileId, observedMs });
        if (result.state !== 'invalidated') throw Error('File event invalidation failed');
        if (before?.pairs.length) enqueueChangedFile({ before, after: null,
          observedMs, priority: 'event' });
      },
      onDeleted: (fileId) => {
        const before = inventory.getFile(fileId);
        const observedMs = now();
        const result = inventory.invalidateFileEvent({ fileId, observedMs });
        if (result.state !== 'invalidated') throw Error('File deletion invalidation failed');
        if (before?.pairs.length) enqueueChangedFile({ before, after: null,
          observedMs, priority: 'event' });
        return result;
      } });
    const reconcileMissingDetectedPaths = async () => {
      const tokens=eventConsumer.snapshotPendingPathResolutions();
      if(!tokens.length||readShokoConnectionState()?.state!=='connected')return;
      const generation=eventConsumer.getState().generation;
      for(const [importRoot,managedFolderId] of [[shokoImportRoot,shokoImportFolderId],
          [acquisitionImportParent,acquisitionImportFolderId]]){
        if(importRoot===null||managedFolderId===null||!tokens.some(token=>token.key.startsWith(managedFolderId+':')))continue;
        const observation=await metadata.run(()=>readShokoImportActivity({baseUrl:shokoBaseUrl,
          apiKey:shokoApiKey,fetchImpl,importRoot,managedFolderId,withFingerprint:true,includeObservedPaths:true,now,
          maxBaselineEntries:importRoot===acquisitionImportParent?1000:256,
          ...(importRoot===shokoImportRoot&&qbitSidecarObserver!==null?{
            readSidecarTorrent:qbitSidecarObserver.readTorrent,qbitImportSavePath:qbitSidecarObserver.importSavePath}:{}),
        }));
        if(readShokoConnectionState()?.state==='connected')eventConsumer.acknowledgeMissingPathObservations({tokens,generation,managedFolderId,observation});
      }
    };
    const fullReconciliation = createShokoFullReconciliation({ ledger: inventory,
      consumer: eventConsumer, readConnectionState: readShokoConnectionState,
      tickPage: () => inventoryWorker.tick() });
    const readImportFeed = () => importFeedState({
      connection: readShokoConnectionState(),
      event: eventConsumer.getState(),
      arrival: eventConsumer.getArrivalState(),
    });
    const readAcquisitionEpisode = async (target,purpose,metadataCache) => {
      const review=resolveReview(target);
      const reviewedExclusions=review ? reviewed.exclusions?.(target) : undefined;
      if(review && !reviewedExclusions)return {state:'unavailable'};
      const result=await readShokoEpisodeFiles({baseUrl:shokoBaseUrl,apiKey:shokoApiKey,...target,
        purpose,fetchImpl,metadataCache,reviewedExclusions,
        ...(purpose==='replacement' && !review ? {historical:historicalFor(target)} : {})});
      if (review && JSON.stringify(reviewed.exclusions(target)) !== JSON.stringify(reviewedExclusions)) {
        return {state:'unavailable'};
      }
      return result;
    };
    const observeFirstTimeUncertain = (input, { requestId, safetyPhase } = {}) => {
      if (stopping) return Promise.resolve({ state: 'held',
        reason: 'service_stopping' });
      if (!plexObserver) {
        return Promise.resolve({ state: 'held',
          reason: 'first_time_observer_unconfigured' });
      }
      const publicLibraryIds = input?.kind === 'movie'
        ? [...plex.publicSections.episode, ...plex.publicSections.movie]
        : [...plex.publicSections.episode];
      return track((async () => {
        if((await plexObserver.ensureScope()).state!=='ready') return {state:'held',reason:'availability_unavailable'};
        const historical = input.kind === 'series' && input.episodeIds.some(episodeId =>
          !reviewed?.titles.get(input.anidbId)?.has(episodeId) &&
          inventory.getObservedFileIds({anidbId:input.anidbId,episodeId}).length > 0);
        if (historical || acquisitions.requiresPublishedReplacementProof({ requestId, episodeIds: input.episodeIds })) {
          const observed = await collectReplacementAbsence({ ...input, publicLibraryIds, now, readImportActivity,
            readEpisode: target => metadata.run(() => readAcquisitionEpisode(target,'replacement')),
            readPlex: (identity, options) => plexObserver.readReplacementRoster(identity,
              part => fileProofs?.nominateExactPartFiles(part) ?? [], options),
          });
          if (observed.state === 'held') {
            try { candidateChecks?.recordDecision({requestId,stage:'identity',outcome:observed.reason,
              details:[input.anidbId,input.episodeIds[0],safetyPhase,observed.safetyCause ?? 0]}); }
            catch { /* Diagnostic failures must never authorize a transfer. */ }
          }
          return observed;
        }
        // A zero-byte stopped predecessor has not consumed media. Keep the
        // original target checks and additionally fence any pending import.
        const stall=acquisitions.isStallScope(requestId,input.episodeIds);
        const inspect=async()=>{
          const metadataCache=new Map();
          const result=await metadata.run(()=>collectTargetScopedUncertain({...input,publicLibraryIds,now,
            readEpisode:target=>readAcquisitionEpisode(target,'first_time',metadataCache),
            probePublic:target=>plexObserver.probeFirstTimeSections(target)}));
          return result?.state==='busy'?{state:'held',reason:'metadata_reader_busy'}:result;
        };
        const observation=stall?await observeStallImport(input,readImportActivity,inspect):await inspect();
        if(observation?.state==='held' && ['metadata_reader_busy','import_activity_unverified'].includes(observation.reason))return observation;
        return refreshFirstTimeMetadata({ anidbId: input.anidbId,
          episodeIds: input.episodeIds, observation,
          pendingClaim: hydration.getActiveClaim(now()),
          hydrate: ({ anidbId, missingEpisodeId }) =>
            hydrateAndWake({ anidbId, missingEpisodeId }) });
      })());
    };
    return { app,
      // Used by the release dialog's selection service; exposed for tests.
      discoverCandidates, previewCandidate, readRequestCoverage,
      ensurePublicAvailabilityScope: () => plexObserver ? track(plexObserver.ensureScope()) : Promise.resolve({state:'ready'}),
      cachedReleaseAliases: (anidbId) =>
        titleSource?.releaseQueries(anidbId) ?? [],
      hasRecentArrival: () => now() < recentImportUntilMs,
      tickPendingTitle: () => stopping
        ? Promise.resolve({ state: 'held', reason: 'service_stopping' })
        : track(pendingTitleWorker.runOnce()),
      pollAiringNextPage: () => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        return track(airingWorker.runOnce());
      },
      tickShokoInventory: () => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        return track((async()=>{await reconcileMissingDetectedPaths();return fullReconciliation.tick();})());
      },
      getShokoInventoryMetadataDueMs: inventoryWorker.getMetadataDueMs,
      tickShokoInventoryMetadata: () => stopping ? Promise.resolve({ state: 'held', reason: 'service_stopping' }) :
        track(inventoryWorker.tickMetadata()),
      tickShokoProvisional: async () => {
        if (stopping) return { state: 'held', reason: 'service_stopping' };
        const observedMs = now();
        const beforeMs = observedMs - 5 * 60_000;
        if (!Number.isSafeInteger(beforeMs) || beforeMs < 0) {
          return { state: 'idle' };
        }
        const candidate = inventory.getOldestProvisionalFile({ beforeMs, nowMs:observedMs });
        if (!candidate) return { state: 'idle' };
        // One Shoko GET per paced tick. A failed read cannot pin later files.
        inventory.recordProvisionalRecheck({ fileId: candidate.fileId,
          attemptedMs: observedMs });
        return refreshShokoFile(candidate.fileId,{provisionalTurn:true});
      },
      tickShokoRecentScan: () => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        if (!recentWorker) return Promise.resolve({ state: 'held',
          reason: 'recent_observer_disabled' });
        const generation = eventConsumer.getState().generation;
        return track((async () => {
          await reconcileMissingDetectedPaths();
          const result = await recentWorker.scan();
          if (result.state === 'caught_up' &&
              recent.getCapacity().pending === 0) {
            eventConsumer.acknowledgeReconciliation(generation);
          }
          return result;
        })());
      },
      tickShokoRecentDrain: () => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        return recentWorker ? track(recentWorker.drainOne()) :
          Promise.resolve({ state: 'held', reason: 'recent_observer_disabled' });
      },
      tickDirectAvailability: () => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        if (!plexObserver) return Promise.resolve({ state: 'held',
          reason: 'observer_not_configured' });
        return track(directWorker.runOnce());
      },
      tickFileAvailability: () => {
        if (stopping) return Promise.resolve({ state: 'held',
          reason: 'service_stopping' });
        if (!plexObserver) return Promise.resolve({ state: 'held',
          reason: 'observer_not_configured' });
        return track(fileWorker.runOnce());
      },
      tickFileBackfill: () => {
        if (stopping) return Promise.resolve({ state: 'held',
          reason: 'service_stopping' });
        return backfillWorker ? track((async()=>{
          const result=await backfillWorker.runOnce();
          if(!stopping)await physicalTick();
          return result;
        })()) :
          Promise.resolve({ state: 'held', reason: 'file_backfill_disabled' });
      },
      tickLibraryCardIndex: () => {
        if (stopping || !refreshLibraryCards) return Promise.resolve({ state:'idle' });
        return track((async () => {
          if ((await plexObserver.ensureScope()).state !== 'ready') return { state:'idle' };
          return { state:'checked', attempted:await refreshLibraryCards() };
        })());
      },
      tickTitleCheck: () => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        return titleWorker ? track(titleWorker.runOnce()) :
          Promise.resolve({ state: 'held', reason: 'title_check_disabled' });
      },
      getDirectAvailabilityStatus: (target) => directAvailability.getStatus({
        ...target, nowMs: now() }),
      tickPublicPlexPage: (input) => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        if (!plexObserver) return Promise.resolve({ state: 'held',
          reason: 'observer_not_configured' });
        return track(metadata.run(() => plexObserver.tick(input)));
      },
      tickPublicPlexRecent: (input) => {
        if (stopping) return Promise.resolve({ state: 'held', reason: 'service_stopping' });
        if (!plexObserver) return Promise.resolve({ state: 'held',
          reason: 'observer_not_configured' });
        return track(metadata.run(() => plexObserver.scanRecent(input)));
      },
      observePublicTarget: (target) => {
        if (stopping) return Promise.resolve({ state: 'unknown',
          reason: 'service_stopping' });
        if (!plexObserver) return Promise.resolve({ state: 'unknown',
          reason: 'observer_not_configured' });
        return track(Promise.resolve(resolveReview(target)??observeCurrentPublic(target)));
      },
      refreshShokoFile,
      observeReleaseSearch:history.completed,
      acceptShokoEvent: (target, args) => {
        try{history.fileEvent(target,args?.[0]);}catch{history.clear();}
        return eventConsumer.accept(target, args);
      },
      flagShokoReconciliation: (reason) => {history.clear();return eventConsumer.flagReconciliation(reason);},
      getShokoEventState: () => eventConsumer.getState(),
      getShokoArrivalState: () => eventConsumer.getArrivalState(),
      getImportFeedState: readImportFeed,
      observeFirstTimeUncertain,
      openAcquisitionWorkers({ qbBaseUrl, sessionGate, stagingHostPath,
        qbitStagingRoot, inspectMounts,
        verifyStagingRoot, verifyShokoSource, realpathImpl,
        shokoProviderId, shokoSourcePath, allowedAnidbIds,
        ownershipGate } = {}) {
        if (stopping || acquisitionRuntime) throw new Error('Acquisition workers unavailable');
        if (!shokoImportRoot || stagingHostPath !== shokoImportRoot ||
            !qbitStagingRoot?.importPath || typeof verifyStagingRoot !== 'function') {
          throw new TypeError('Verified Shoko Import required');
        }
        if (!prowlarr || !plexObserver || !readImportActivity ||
            typeof verifyShokoSource !== 'function' ||
            !Array.isArray(plex?.sourcePolicy) ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
              .test(shokoProviderId)) {
          throw new TypeError('Acquisition provider evidence unconfigured');
        }
        if (typeof verifyStagingRoot === 'function') {
          releaseProviders = { qbBaseUrl, sessionGate, stagingHostPath,
            qbitStagingRoot, verifyStagingRoot };
        }
        monitored.qBittorrent=qbBaseUrl;
        acquisitions.operations.configure([stagingHostPath],true);
        acquisitionRuntime = openAcquisitionRuntime({ enabled: true,
          readinessGate:()=>recent && recent.getBaselineState()!=='ready'?{state:'held',reason:'recent_baseline_required'}:{state:'ready'},
          dbPath, requests, acquisitions,
          qbBaseUrl, sessionGate,
          stagingHostPath, qbitStagingRoot,
          inspectMounts, verifyStagingRoot, verifyShokoSource,
          realpathImpl, fetchImpl, now, today,
          allowedAnidbIds, ownershipGate, canAcquireRestrictedBonuses, authorizeRequest,
          inspectHydration:shokoHydration ? ()=>metadata.run(()=>hydrator.inspectActive()) : undefined,
          recheckRequestReleaseDate: async () => {
            const candidate = requests.claimReleaseDateRecheck(now());
            if (!candidate) return null;
            let evidence;
            try {
              evidence = await readRequestedReleaseDate({ ...candidate,
                loadPage: input => loadReleaseDetail({ ...input, editionEpisodeIds: candidate.episodeIds }),
                readEpisode: readCurrentEpisode, today: today(), nowMs: now() });
            } catch { return null; }
            return requests.saveReleaseDateRecheck(candidate, evidence) &&
              (evidence.eligibleAfterMs === null || evidence.eligibleAfterMs <= now()) ? candidate.requestId : null;
          },
          readSelectedBonusRelease: targets => readStoryExtraReleaseChecks({
            targets, loadPage: loadReleaseDetail, readEpisode: readCurrentEpisode, today: today() }),
          readRelatedTitles, readStoryRelations,
          shoko: { baseUrl: shokoBaseUrl, apiKey: shokoApiKey,
            providerId: shokoProviderId },
          publicSections: plex.publicSections, prowlarr,
          shokoMount: plex.shokoMount, shokoSourcePath,
          firstTimePolicy: 'single_uncertain_attempt',
          observePublicTarget: async (target) => {
            const result=resolveReview(target);
            if(!result)return observeCurrentPublic(target,undefined,true);
            // Never use a projected destination as evidence of a specific
            // newly published file. Exact publication still needs its own proof.
            if(!target.fileId)return result;
            if(!reviewed.independent?.(target,target.fileId,target.storageKey))return {state:'unknown'};
            const live=await readShokoEpisodeFiles({baseUrl:shokoBaseUrl,apiKey:shokoApiKey,...target,
              purpose:'availability',fetchImpl});
            if(live.state!=='ok'||!live.complete)return {state:'unknown'};
            const files=live.files.filter(f=>f.fileId===target.fileId&&f.anidbFileId&&
              f.episodeIds.length===1&&f.episodeIds[0]===target.episodeId);
            if(files.length!==1)return {state:'unknown'};
            return observeCurrentPublic(target,{...live,files},true);
          },
          readPublicCoverage: readRequestCoverage,
          priorMiss:history.missed,discoverCandidates, previewCandidate, releaseQueries, readRegisteredIdentity, inspectCorrespondence,
          recordDecision: candidateChecks?.recordDecision,
          selectAutoRelease: releaseSelection ? (id, revision) => releaseSelection.auto(id, revision) : undefined,
          hydrateMetadata: shokoHydration ? hydrateAndWake : null,
          loadDetail: async ({ anidbId, request }) => {
            const first = await loadReleaseDetail({ anidbId, page: 1, editionEpisodeIds:request?.episodeIds });
            if (request?.kind === 'series' && !request.monitorFuture && request.episodeIds.length === 1) {
              const exact = await readLargeExactEpisode({ anidbId, episodeId: request.episodeIds[0], first,
                readEpisode: readCurrentEpisode });
              if (exact) return exact;
            }
            return collectAniDbDetail({ anidbId, loadPage: async ({ page }) => {
              if (page === 1) return first;
              if (page > 1) await sleep(250);
              return loadReleaseDetail({ anidbId, page });
            } });
          },
          readEvidence: observeFirstTimeUncertain,
        });
        return acquisitionRuntime;
      },
      wakeReleaseRequest: (requestId, notification) => stopping ? Promise.resolve() : track(wakeRelease(requestId, notification)),
      getRecentScannerStatus:()=>({state:recent?.getBaselineState()??'disabled',pending:recent?.getCapacity().pending??0}),
      getObservedShokoFileIds: (input) => inventory.getObservedFileIds(input),
      close() {
        if (!stopPromise) {
          stopping = true;
          stopPromise = closeInOrder([
            ['release wakeups',()=>wakeRelease.close()],
            ['HTTP server',()=>app.close()],
            ['acquisition runtime',()=>acquisitionRuntime?.stop()],
            ['Shoko event consumer',()=>eventConsumer.close()],
            ['in-flight observations',()=>Promise.allSettled([...observations])],
            ['plexObserver',()=>plexObserver?.close()],
            ['scoreCache',()=>scoreCache?.close()],
            ['rankings',()=>rankings?.close()],
            ['seasonalSnapshot',()=>seasonalSnapshot?.close()],
            ['fileProofs',()=>fileProofs?.close()],
            ['episode editions',()=>episodeEditions?.close()],
            ['library episode index',()=>libraryEpisodeIndex?.close()],
            ['fileCursor',()=>fileCursor?.close()],
            ['directAvailability',()=>directAvailability?.close()],
            ['titleChecks',()=>titleChecks?.close()],
            ['recent',()=>recent?.close()],
            ['inventory',()=>inventory?.close()],
            ['hydration',()=>hydration?.close()],
            ['progress',()=>progress?.close()],
            ['completionReview',()=>completionReview?.close()],
            ['startReview',()=>startReview?.close()],
            ['candidateChecks',()=>candidateChecks?.close()],
            ['acquisitions',()=>acquisitions?.close()],
            ['pendingTitles',()=>pendingTitles?.close()],
            ['requests',()=>requests?.close()],
            ['accounts',()=>accounts?.close()],
          ]);
        }
        return stopPromise;
      } };
  } catch (error) {
    stopping=true;
    try { await closeInOrder([
      ['release wakeups',()=>wakeRelease?.close()],
      ['HTTP server',()=>app?.close()],
      ['acquisition runtime',()=>acquisitionRuntime?.stop()],
      ['Shoko event consumer',()=>eventConsumer?.close()],
      ['in-flight observations',()=>Promise.allSettled([...observations])],
      ['plexObserver',()=>plexObserver?.close()],
      ['fileProofs',()=>fileProofs?.close()],
      ['episode editions', () => episodeEditions?.close()],
            ['library episode index',()=>libraryEpisodeIndex?.close()],
      ['fileCursor',()=>fileCursor?.close()],
      ['scoreCache',()=>scoreCache?.close()],
      ['rankings',()=>rankings?.close()],
      ['seasonalSnapshot',()=>seasonalSnapshot?.close()],
      ['directAvailability',()=>directAvailability?.close()],
      ['titleChecks',()=>titleChecks?.close()],
      ['recent',()=>recent?.close()],
      ['inventory',()=>inventory?.close()],
      ['hydration',()=>hydration?.close()],
      ['progress',()=>progress?.close()],
      ['completionReview',()=>completionReview?.close()],
      ['startReview',()=>startReview?.close()],
      ['candidateChecks',()=>candidateChecks?.close()],
      ['acquisitions',()=>acquisitions?.close()],
      ['pendingTitles',()=>pendingTitles?.close()],
      ['requests',()=>requests?.close()],
      ['accounts',()=>accounts?.close()],
    ]); }
    catch (cleanup) { throw new AggregateError([error,...cleanup.errors],`User service startup failed: ${error?.message}; cleanup also failed`); }
    throw error;
  }
}
