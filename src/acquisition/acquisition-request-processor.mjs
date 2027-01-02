import { MAX_LISTING_RETRY_MS } from './release-candidate-limits.mjs';
import {candidateTitleContext} from './candidate-check-cache.mjs';
import {absoluteFolderLabel,verifiedRangeLabel,continuationTitle} from './continuous-cour.mjs';
import {installmentHint} from './captioned-installment.mjs';
import { openQualityInspectionRetry, transientInspectionFailure } from './quality-inspection-retry.mjs';
import { MAX_ACQUISITION_TARGETS, MAX_ACQUISITION_VIDEOS, MAX_TORRENT_FILES, exceedsLegacyBatchLimit } from './torrent-file-limits.mjs';
import { exclusiveSubtitleNames, selectedTorrentSubtitles } from './exclusive-subtitle-names.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { hasExactRegularTarget, matchesTrustedReleaseTitle, matchesSeasonLabelledTitle, planWithStandaloneSpecialPrediction } from './plan-torrent-targets.mjs';
import { createHash } from 'node:crypto';
import { assessListing, assessRelease, listingIdentityOrder, compareReleases, compareReleaseSuitability, compareReleaseRecognitionTier, hasSeasonPackHint,
  hasSingleEpisodeHint } from './release-preference.mjs';
import { MAX_RELEASE_GUID_LENGTH } from './release-candidate-limits.mjs';
import { canVerifySharedListingAliases, checkRelatedInstallment, requestedSpecialTargets, shortSpecialCoordinate } from './related-installment-guard.mjs';
import { chooseInspectedPack, residualPackChoice, recognitionOpportunity, preferRecognition, compareFilenameContext, packGrade, comparisonFields, comparePacks, cleanPackSample, fullRegistration, correspondenceLevel, recognitionRank, strongerPartialMatch, publicRelease } from './release-selection.mjs';
import { sameReleaseFiles, hasFutureOnlyConsent, futureOnlyExcludedTargets } from './release-control.mjs';
import { sameFallback, matchesSubscription, matchesPreferredGroup } from './preferred-release.mjs';
import { matchesReleaseFilters } from '../web/public/release-choice-fields.mjs';
import { selectMissingFiles } from './select-missing-files.mjs';
import { singleLetterEpisodeNumber, matchesSingleLetterFile, singleLetterReleaseTarget,
  planSingleLetterEpisode } from './single-letter-release.mjs';
import { singleLetterTitle } from './trusted-release-queries.mjs';
import { canSearchRegisteredPack, canSearchRegisteredSingle, planRegisteredCandidate, validRegisteredEd2k } from './registered-single-release.mjs';
import { canInspectMixedSeasonListing } from './season-partition.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/acquisition-request-processor');
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validReason = (value) => typeof value === 'string' &&
  /^[a-z][a-z0-9_]{0,79}$/.test(value);

// One request, at most a few read-only candidate inspections, and at most one
// stopped submission. The submit callback must be the guarded coordinator;
// this processor cannot authorize absence or start the resulting torrent.
export function createAcquisitionRequestProcessor({ readRequest, priorMiss,
  discoverCandidates, previewCandidate, loadDetail, submitCandidate, offlineLookup, readRegisteredIdentity,
  recordDecision,
  readPublicCoverage, stallChoiceCurrent, discoveryScope, offerStallChoice, inspectCandidateTargets, previousPackHash, readRecoveredTargets,
  readRelatedTitles, releaseQueries = async () => [],
  readReleaseControl, rememberSubscription, selectAutoRelease, consumeReleaseChoice, readChosenAttempt, retryOverBudgetAuto,
  checkPreferredRelease, getPreferredFallback, getPreferredWait, closePreferredWaits,
  readBoundRequestGroupPack, isSelectedPackAnchor, settleAvailableRequestGroupPack,
  recoverUnlistedRequestGroupPack, releaseUnlistedRequestReservations,
  preferRegisteredCorrespondence = false,
  preferShokoPreview = false, requireReleasePolicy = false,
  qualityInspectionRetry = openQualityInspectionRetry(),
  adaptive = false, maxPreflights = 3, legacyCopy = false, now = Date.now,
  today = () => new Date(now()).toISOString().slice(0, 10) } = {}) {
  if ([readRequest, discoverCandidates, previewCandidate, loadDetail,
    submitCandidate].some((fn) => typeof fn !== 'function') ||
      (offlineLookup !== undefined && typeof offlineLookup !== 'function') ||
      (readPublicCoverage !== undefined && typeof readPublicCoverage !== 'function') ||
      (inspectCandidateTargets !== undefined &&
        typeof inspectCandidateTargets !== 'function') ||
      (readRecoveredTargets !== undefined &&
        typeof readRecoveredTargets !== 'function') ||
      (readRelatedTitles !== undefined &&
        typeof readRelatedTitles !== 'function') ||
      [readReleaseControl,selectAutoRelease,consumeReleaseChoice,readChosenAttempt,checkPreferredRelease,getPreferredFallback,getPreferredWait,closePreferredWaits,
        readBoundRequestGroupPack,isSelectedPackAnchor,settleAvailableRequestGroupPack,
        recoverUnlistedRequestGroupPack,releaseUnlistedRequestReservations].some(fn=>fn!==undefined&&typeof fn!=='function') ||
      typeof preferRegisteredCorrespondence!=='boolean' ||
      typeof preferShokoPreview !== 'boolean' ||
      typeof releaseQueries !== 'function' ||
      typeof requireReleasePolicy !== 'boolean' || typeof legacyCopy !== 'boolean' ||
      typeof now !== 'function' || typeof today !== 'function' ||
      !Number.isSafeInteger(maxPreflights) || maxPreflights < 1 ||
      maxPreflights > 5) throw new TypeError('Invalid acquisition processor');
  return async ({ requestId, afterGapSearch=false, pass = 1, candidateOffset = 0, candidateRound = null, candidateWindow = null, idleWindow,
    candidateFingerprint = null, scanStartedMs = null } = {}) => {
    function trace(stage, candidate, outcome, details) {
      try { recordDecision?.({ requestId, stage, candidate, outcome, details }); }
      catch { /* Diagnostics cannot change the request outcome. */ }
    }
    const strongerRequiredTier=(a,b)=>preferRegisteredCorrespondence
      ? compareReleaseRecognitionTier(a,b)<0
      : compareReleaseSuitability(a,b)<0;
    if (!validId(requestId) || !validId(pass) ||
        (scanStartedMs !== null &&
          (!Number.isSafeInteger(scanStartedMs) || scanStartedMs < 0)) ||
        !Number.isSafeInteger(candidateOffset) ||
        candidateOffset < 0 || candidateOffset > 50) return held('invalid_request');
    let request;
    try { request = await readRequest(requestId); }
    catch (error) { return heldAfter(error, 'request_unavailable'); }
    if (request?.id !== requestId || request.status !== 'held' ||
        !validId(request.anidbId) ||
        !['series', 'movie'].includes(request.kind) ||
        !Array.isArray(request.episodeIds) || request.episodeIds.length < 1 ||
        request.episodeIds.length > 2_000 ||
        request.episodeIds.some((id) => !validId(id)) ||
        new Set(request.episodeIds).size !== request.episodeIds.length) {
      return held('request_unavailable');
    }
    let control = readReleaseControl?.(requestId,now());
    if (control?.mode === 'auto' && control.phase === 'selecting' && selectAutoRelease) {
      let decision;
      try { decision = await selectAutoRelease(requestId, control.revision); }
      catch (error) { return heldAfter(error, 'metadata_reader_busy'); }
      if (decision?.state !== 'updated') return held(decision?.reason==='release_search_expired'
        ? 'release_search_expired' : 'metadata_reader_busy');
      request = await readRequest(requestId);
      if (request?.status !== 'held') return held('request_unavailable');
      control = readReleaseControl(requestId, now());
    }
    const selectionPending = ['selecting', 'proposal'].includes(control?.phase);
    let anchorWithoutExtras;
    try {
      if (isSelectedPackAnchor?.(requestId)) anchorWithoutExtras = { packState: 'fallback', extras: [] };
    } catch (error) { return heldAfter(error, 'request_unavailable'); }
    if (selectionPending && !anchorWithoutExtras) return held('release_selection_pending');
    let pinned=control?.phase==='chosen'?control.selection:null;
    let legacyChoiceDisposition;
    if(pinned&&readChosenAttempt) {
      const owned=await readChosenAttempt({requestId,candidate:pinned.candidate,
        episodeIds:pinned.preview.episodeIds,files:pinned.preview.files,
        torrentHash:pinned.preview.torrentHash,revision:control.revision});
      if(owned?.reason==='legacy_release_choice_reselection_required')legacyChoiceDisposition=owned;
      if(owned?.torrentHash===pinned.preview.torrentHash&&
          sameReleaseFiles(owned.files,pinned.preview.files)) {
        if(consumeReleaseChoice?.(requestId,control.revision)===false)return held('release_choice_changed');pinned=null;
      }
    }
    if(pinned) {
      if(pinned.preview.episodeIds.some(id=>!request.episodeIds.includes(id))) return held('release_choice_changed');
      candidateOffset=0;candidateFingerprint=null;
    }
    let recoveredTargets = new Set();
    if (readRecoveredTargets) {
      let ids;
      try { ids = await readRecoveredTargets(requestId); }
      catch (error) { return heldAfter(error, 'recovery_unavailable'); }
      if (!Array.isArray(ids) || ids.some((id) => !validId(id))) {
        return held('recovery_unavailable');
      }
      recoveredTargets = new Set(ids);
    }
    let exactAvailable = new Set();
    let uncertainOwned = new Set();
    let pendingCoverage = new Set();
    if (readPublicCoverage) {
      let coverage;
      const checkedMs = now();
      try { coverage = await readPublicCoverage(request); }
      catch (error) { return heldAfter(error, 'availability_unverified'); }
      if (!Number.isSafeInteger(coverage?.verifiedTargets) ||
          coverage.verifiedTargets < 0 ||
          coverage.verifiedTargets > request.episodeIds.length ||
          coverage.targetCount !== request.episodeIds.length) {
        return held('availability_unverified');
      }
      if (coverage.availableEpisodeIds !== undefined) {
        const ids = coverage.availableEpisodeIds;
        if (!Array.isArray(ids) || ids.length !== coverage.verifiedTargets ||
            new Set(ids).size !== ids.length ||
            ids.some((id) => !request.episodeIds.includes(id))) {
          return held('availability_unverified');
        }
        exactAvailable = new Set(ids);
      }
      if (coverage.uncertainEpisodeIds !== undefined) {
        const ids = coverage.uncertainEpisodeIds;
        if (!Array.isArray(ids) || new Set(ids).size !== ids.length ||
            ids.some((id) => !request.episodeIds.includes(id) || exactAvailable.has(id))) {
          return held('availability_unverified');
        }
        uncertainOwned = new Set(ids);
      }
      if (coverage.pendingEpisodeIds !== undefined) {
        const ids=coverage.pendingEpisodeIds;
        if (!Array.isArray(ids) || new Set(ids).size!==ids.length ||
          ids.some(id=>!uncertainOwned.has(id))) return held('availability_unverified');
        pendingCoverage=new Set(ids);
      }
      if (coverage.verifiedTargets === request.episodeIds.length) {
        if(request.monitorFuture && !request.watchClosed && !request.linkedExtraWork &&
            control?.mode==='auto' && control.phase==='consumed' && control.preference===undefined &&
            exactAvailable.size && exactAvailable.size===request.episodeIds.length) {
          try { rememberSubscription?.(requestId,control.revision,exactAvailable); }
          catch(error) { return heldAfter(error,'metadata_reader_busy'); }
        }
        let settled;
        if (anchorWithoutExtras && exactAvailable.size === request.episodeIds.length) {
          try { settled = settleAvailableRequestGroupPack?.({ requestId, availableEpisodeIds: [...exactAvailable], checkedMs, nowMs: now() }); }
          catch (error) { return heldAfter(error, 'request_unavailable'); }
        }
        if (selectionPending && !settled) return held('release_selection_pending');
        if(pinned) consumeReleaseChoice?.(requestId,control.revision);
        return { ...held('request_fully_available'), nextCandidateOffset: 0 };
      }
    }
    if (selectionPending) return held('release_selection_pending');
    const savedRequest = request;
    // A chosen release can be satisfied independently of the full request.
    // Resume discovery for uncovered targets only if the request is Auto.
    if(pinned) {
      if(pinned.preview.episodeIds.every(id=>exactAvailable.has(id))) {
        if(consumeReleaseChoice?.(requestId,control.revision)===false)return held('release_choice_changed');
        pinned=null;
      } else {
        if(legacyChoiceDisposition)return legacyChoiceDisposition;
        request={...request,episodeIds:[...pinned.preview.episodeIds]};
      }
    }
    if (control?.mode === 'manual' && !pinned) return held('release_selection_pending');
    const previewScope = request.episodeIds;
    let excluded = new Set();
    if (hasFutureOnlyConsent(control)) {
      if (!control.futureOnlyOptedInOn) return held('release_selection_pending');
      let detail;
      try { detail = await loadDetail({ anidbId: request.anidbId }); }
      catch (error) { return heldAfter(error, 'detail_unavailable'); }
      if (detail?.state === 'busy') return held('metadata_reader_busy');
      if (!isCompleteAniDbDetail(detail, request.anidbId)) return held('detail_unavailable');
      excluded = new Set(futureOnlyExcludedTargets(control, detail, request.episodeIds, today()));
    }
    if (excluded.size) {
      request = { ...request, episodeIds: request.episodeIds.filter(id => !excluded.has(id)) };
      if (!request.episodeIds.length) return held('release_selection_pending');
    }
    let found, expiredFallback, catalogueTitle=request.title;
    const packOwned = new Set(request.packOwnedEpisodeIds ?? []);
    let missingIds = request.episodeIds.filter((id) =>
      !exactAvailable.has(id) && !uncertainOwned.has(id) && !packOwned.has(id));
    if (missingIds.length === 0) return held(pendingCoverage.size || packOwned.size
      ? 'availability_check_pending' : 'availability_unverified');
    // Never classify ownership as availability. Keep checking the actual
    // catalogue before this shortcut on every scheduled pass.
    const scope=discoveryScope?.(requestId,missingIds,now());
    if(control?.stalledAttempt && (!scope?.recovery || scope.recovery.attemptId!==control.stalledAttempt ||
        scope.recovery.first_ms!==control.stalledSince)){
      if(stallChoiceCurrent?.(control.stalledAttempt,control.stalledSince)===false && !scope?.recovery){
        consumeReleaseChoice?.(requestId,control.revision);
        return held('transfer_in_progress');
      }
      if(scope?.recovery){consumeReleaseChoice?.(requestId,control.revision);return held('release_choice_changed');}
      return held('transfer_in_progress');
    }
    const unclaimed=scope ? missingIds.filter(id=>!scope.owned.includes(id) &&
      !scope.recovery?.episodeIds.includes(id)) : missingIds;
    const recovery=scope?.recovery && (control?.stalledAttempt || !pinned && (!unclaimed.length || pass%2===0)) ? scope.recovery:null;
    if(recovery && pinned && control?.stalledAttempt!==recovery.attemptId)return held('release_choice_changed');
    if(recovery && !pinned && (recovery.state==='manual' || recovery.automaticSpent)){
      if(recovery.state==='manual'||offerStallChoice?.(recovery,now()))return held('stalled_alternatives_exhausted');
      return held('transfer_in_progress');
    }
    missingIds=recovery ? recovery.episodeIds : unclaimed;
    if(!missingIds.length)return held(scope?.allCompleted?'awaiting_availability_evidence':'transfer_in_progress');
    const correction=!recovery && !pinned && missingIds.length===1 && scope?.correction?.episodeId===missingIds[0]
      ? scope.correction : null;
    // Idle queue wraps can advance pass by an exact multiple of the gap count.
    // Keep one targeted query stable through a sweep, then rotate on exhaustion.
    const targetRound = !request.monitorFuture && !pinned && !recovery &&
      Number.isSafeInteger(candidateRound) && candidateRound >= 0 ? candidateRound : pass - 1;
    const searchTargetEpisodeId = request.kind === 'series' && missingIds.length > 0 ?
      missingIds[targetRound % missingIds.length] : null;
    const searchStartedMs = now();
    const pinnedAuto=pinned && requireReleasePolicy && control.mode==='auto';
    const pendingWatch=adaptive && requireReleasePolicy && !pinned && !recovery &&
      request.monitorFuture && candidateOffset>0 && typeof candidateFingerprint==='string' &&
      candidateFingerprint.length<=3400 && candidateFingerprint.split('|')[1]?.split(',')[0];
    try { found = pinned && !pinnedAuto ? {state:'candidates',requestId,anidbId:request.anidbId,
      items:[{...pinned.candidate,evidence:'unverified'}]} : await discoverCandidates({ requestId, searchTargetEpisodeId,
      ...(request.monitorFuture && !anchorWithoutExtras && !pinned && !recovery && !correction &&
        !control?.preference && requireReleasePolicy && !candidateOffset && candidateWindow ? {idleWindow}:{}),
      ...(candidateWindow && candidateOffset>0 && request.monitorFuture && !pinned && !recovery &&
         !correction && !control?.preference && adaptive && requireReleasePolicy &&
         typeof candidateFingerprint==='string' && candidateFingerprint.length<=3400 ?
        {watchProgress:new Set(candidateFingerprint.split(':')[1]?.split('|')[0].split(','))}:{}),
      ...(pendingWatch && /^[a-f0-9]{64}$/.test(pendingWatch)?{pendingWatch}:{}),
      ...(pinnedAuto && !recovery?{recheckAuto:true}:{}),
      ...(adaptive && !pinned && !request.monitorFuture && !recovery ? {sweepTargets:missingIds,...(afterGapSearch?{afterGapSearch:true}:{})}:{}),
      ...(recovery && !pinned ? {recoveryAttempt:recovery.attemptId} : {}),
      ...(correction ? {correction} : {}),
      ...(!pinned && request.monitorFuture && exactAvailable.size ? {coveredEpisodeIds:[...exactAvailable]} : {}),
      ...(request.monitorFuture && candidateRound>0 ? {candidateRound} : {}),
      ...(!pinned && !recovery && Array.isArray(candidateWindow) ? {candidateWindow} : {}),
      ...(missingIds.length === 1 && exactAvailable.size > 0 && exactAvailable.size === request.episodeIds.length - 1 &&
        request.episodeIds.length <= 30 && !request.monitorFuture ? { refineResidual: true } : {}),
      ...(missingIds.length > 1 && missingIds.length <= 10 ?
        { searchTargetEpisodeIds: missingIds } : {}) }, title=>{
        catalogueTitle=title;
      }); }
    catch (error) { found = heldAfter(error, 'release_search_unavailable'); }
    if(!pinned&&control?.preference&&!control.preference.strict&&getPreferredFallback) {
      expiredFallback=getPreferredFallback(requestId,missingIds,now());
      if(found?.seasonPolicy)expiredFallback=null;
      if(expiredFallback && requireReleasePolicy){
        const same=c=>c.indexerId===expiredFallback.candidate.indexerId && c.guid===expiredFallback.candidate.guid;
        // A pending preferred page must not hide a stronger, now due
        // fallback. Only the live prefix can restore it after a restart.
        if(found?.preferredPrefix?.some(same))found={...found,items:found.preferredPrefix,remainingWindow:null};
        const live=found?.items?.find(same);
        expiredFallback=live && assessRelease(live).eligible ? {...expiredFallback,candidate:live}:null;
      }
      if(expiredFallback){
        const items=found?.state==='candidates'&&Array.isArray(found.items)?found.items:[];
        found={...found,state:'candidates',requestId,anidbId:request.anidbId,releaseState:'airing',
          items:[expiredFallback.candidate,...items.filter(c=>c.guid!==expiredFallback.candidate.guid||c.indexerId!==expiredFallback.candidate.indexerId)].slice(0,50)};
        // The first expired pass must start afresh. Subsequent pages of
        // that same pass must still advance to a fallback below the first five.
        if(!request.monitorFuture || missingIds.length!==1){
          candidateOffset=0;candidateFingerprint=null;
        }
      }
    }
    // Run both hints through the normal listing guards, but exclude the
    // follower from ordering until the primary has been inspected.
    const pair=found?.watchPair;
    const follow=pair && request.monitorFuture && !pinned && !recovery && !correction && !control?.preference &&
      !found.searchIncomplete && Array.isArray(found.items) && found.items.length<50 &&
      found.items.includes(pair.primary) && missingIds.length===1 &&
      discoveryScope && requireReleasePolicy && (found.focusedWatchTarget??found.broadWatchTarget??pair.probe)===missingIds[0] ? pair.follower:null;
    const mirrors=follow && pair.mirror ? [pair,...(found.additionalMirrors??[])]:[];
    const mirrorKeys=new Map(mirrors.map(m=>[m.follower,m.key]));
    if(mirrors.length)found={...found,items:[...found.items,...mirrorKeys.keys()]};
    else if(follow)found={...found,items:[...found.items,follow],watchAlternate:follow,watchAlternateKey:pair.key};
    const incomplete = () => ({...held('release_search_incomplete'),
      ...(Number.isSafeInteger(found?.retryAtMs) && found.retryAtMs>now()
        ? {retryAtMs:Math.min(found.retryAtMs,now()+MAX_LISTING_RETRY_MS)} : {})});
    if (found?.state !== 'candidates') {
      if(found?.reason==='release_search_incomplete')return incomplete();
      if(found?.reason==='release_search_unavailable'&&Number.isSafeInteger(found.retryAtMs)&&
          found.retryAtMs>now()+300_000)return {...held(found.reason),retryAtMs:Math.min(found.retryAtMs,now()+MAX_LISTING_RETRY_MS)};
      return held(validReason(found?.reason) ? found.reason :
        'release_search_unavailable');
    }
    if (found.requestId !== requestId || found.anidbId !== request.anidbId ||
        !Array.isArray(found.items) || found.items.length > 50 ||
        (found.releaseState !== undefined &&
          !['completed', 'airing', 'upcoming'].includes(found.releaseState)) ||
        found.items.some((candidate) => !validId(candidate?.indexerId) ||
          typeof candidate.guid !== 'string' || !candidate.guid ||
          candidate.guid.length > MAX_RELEASE_GUID_LENGTH ||
          candidate.evidence !== 'unverified' ||
          (candidate.targetedEpisode !== undefined &&
            typeof candidate.targetedEpisode !== 'boolean'))) {
      return held('release_search_unavailable');
    }
    if(pinnedAuto){
      const live=found.items.find(c=>c.indexerId===pinned.candidate.indexerId&&c.guid===pinned.candidate.guid);
      if(found.seasonPolicy || !live || !assessRelease(live).eligible){
        if(found.searchIncomplete)return incomplete();
        consumeReleaseChoice?.(requestId,control.revision);
        return held('release_choice_changed');
      }
      found={...found,items:[live]};
    }
    let inspectedFeed=false;
    function exhausted(reason) {
      if(found.searchIncomplete)return incomplete();
      if(inspectedFeed && reason==='no_safe_release')return incomplete();
      if(found.remainingWindow)return {...held('candidate_window_exhausted'),remainingWindow:found.remainingWindow,
        ...(reason==='no_safe_release' && !pinned && !control?.preference && !correction && !recovery &&
          !anchorWithoutExtras && requireReleasePolicy && !found.remainingTruncated && ((found.items.length===50 &&
          found.remainingWindow.length===candidateWindow?.length-50) || (found.exactFinal &&
          found.remainingWindow.length===3 && (found.items.length===49 || found.items.length===50))) && idleWindow?.() &&
          Number.isSafeInteger(found.freshWindowMs)?{freshWindowMs:found.freshWindowMs,finalPair:found.exactFinal}:{})};
      if(found.preferredPrefix && !expiredFallback && reason==='no_safe_release'){
        const wait=getPreferredWait?.(requestId,now());
        if(wait?.episodeId===missingIds[0] && wait.deadlineMs>now())
          return {...held('preferred_group_wait'),retryAtMs:wait.deadlineMs};
      }
      if(found.nextWatchSegment && reason==='no_safe_release')return {...held(reason),nextWatchSegment:true};
      if(recovery?.probing)return held('transfer_in_progress');
      if(recovery && !pinned && found.searchIncomplete!==true &&
        (recovery.state==='manual'||offerStallChoice?.(recovery,now())))return held('stalled_alternatives_exhausted');
      if(found.skippedWindows && reason==='no_safe_release')
        return {...held(reason),skippedWindows:found.skippedWindows};
      return held(reason);
    }
    function recoverUnlistedPack() {
      if (!anchorWithoutExtras || pinned || expiredFallback || found.searchIncomplete === true) return null;
      try {
        recoverUnlistedRequestGroupPack?.({ requestId, candidates: found.items, nowMs: now(), fallback: true });
        return null;
      } catch (error) { return heldAfter(error, 'request_unavailable'); }
    }
    if (found.items.length === 0) {
      // A withdrawn continuation is not evidence of an empty provider search.
      if(found.drainedWatchWindow)return {...exhausted('no_safe_release'),nextCandidateOffset:0};
      if (anchorWithoutExtras && found.searchIncomplete === true) return incomplete();
      if (!anchorWithoutExtras && !pinned && !expiredFallback && found.searchIncomplete !== true &&
          Number.isSafeInteger(found.emptyQuerySinceMs) && found.emptyQuerySinceMs >= 0) {
        // A completed series search includes the broad title and season-pack
        // queries. An Airing search with over ten targets checks one exact
        // episode this turn and only that target may use the empty result.
        const searchedEpisodeIds = request.kind === 'movie' ||
          found.releaseState === 'completed' || missingIds.length <= 10
          ? missingIds : [searchTargetEpisodeId];
        try { releaseUnlistedRequestReservations?.({ requestId, searchedEpisodeIds, searchStartedMs,
          emptyQuerySinceMs: found.emptyQuerySinceMs, nowMs: now() }); }
        catch (error) { return heldAfter(error, 'request_unavailable'); }
      }
      return recoverUnlistedPack() ?? { ...exhausted('no_release_candidates'), nextCandidateOffset: 0 };
    }
    const preferSeasonPack = requireReleasePolicy && request.kind === 'series' && found.standaloneEpisodesOnly !== true &&
      (missingIds.length > 1 || !!found.seasonPolicy) && found.releaseState === 'completed';
    // Keep discovery intact for reservation reconciliation, even if every
    // single on this page has already been verified.
    let inspectable = found.deferredSingles && !anchorWithoutExtras
      ? found.items.filter(item=>!found.deferredSingles.has(item)) : found.items;
    // Filter only the inspection set. Never treat a different hash as
    // evidence of an empty search or release another reservation.
    if(correction)inspectable=inspectable.filter(item=>!item.infoHash ||
      String(item.infoHash).toLowerCase()===correction.hash);
    if (!inspectable.length) return { ...exhausted('no_safe_release'), nextCandidateOffset:0 };
    const rangeChecks=new Set();
    let titleContext, matchesTitleContext;
    let safeTitles = inspectable;
    if (readRelatedTitles) {
      let related;
      try { related = await readRelatedTitles({ anidbId: request.anidbId }); }
      catch (error) { return heldAfter(error, 'related_title_unavailable'); }
      let requestedAliases = [];
      try {
        requestedAliases = await releaseQueries({ anidbId: request.anidbId });
        titleContext=candidateTitleContext(request.anidbId,requestedAliases,related,releaseQueries,catalogueTitle);
      } catch { /* Canonical checks remain conservative if aliases are unavailable. */ }
      matchesTitleContext=(aliases=requestedAliases,links=related,title=catalogueTitle)=>
        title===catalogueTitle && titleContext===
        candidateTitleContext(request.anidbId,aliases,links,releaseQueries,catalogueTitle);
      safeTitles = [];
      let specialTargets;
      let specialDetailUnavailable = false;
      let shortPackDetail;
      for (const item of inspectable) {
        // Reject a known different installment before spending a metainfo
        // read or a place in the bounded three-candidate preview. File names
        // are checked again after metainfo is fetched for surviving titles.
        const titleEvidence = { anidbId: request.anidbId,
          requestedTitle: request.title, requestedAliases, related, releaseTitle: item.title };
        let checked = checkRelatedInstallment(titleEvidence);
        if(checked.reason==='related_installment_mismatch' && !pinned && !recovery &&
           !request.monitorFuture && request.kind==='series' && related?.indirectInstallments?.length &&
           verifiedRangeLabel(request.title,item.title,found.broadcastRange)){
          const stem=found.broadcastRange.term.replace(/ \d+$/,'');
          const indirectInstallments=related.indirectInstallments.filter(r=>
            !found.broadcastRange.priorIds?.includes(r.anidbId) || r.title.replace(/[.'’\x60]+$/u,'')!==stem);
          const other=checkRelatedInstallment({...titleEvidence,related:{...related,indirectInstallments}});
          if(other.state==='related_title_clear'){
            rangeChecks.add(item.title);
            checked=other;
          }
        }
        if (checked.reason === 'related_installment_mismatch' && request.kind === 'series' &&
            shortSpecialCoordinate(item.title, { releaseTitle: true })) {
          if (specialTargets === undefined) {
            let catalogue;
            try { catalogue = await loadDetail({ anidbId: request.anidbId }); }
            catch { /* Defer this ambiguous title and keep inspecting others. */ }
            specialDetailUnavailable = !isCompleteAniDbDetail(catalogue, request.anidbId) ||
              catalogue.kind !== request.kind;
            specialTargets = requestedSpecialTargets(catalogue, request.anidbId, request.episodeIds);
          }
          checked = checkRelatedInstallment({ ...titleEvidence, specialTargets });
        }
        if (checked.reason === 'related_title_unavailable') {
          trace('title', item, checked.reason);
          return checked;
        }
        const labelSuggestsShortPack = checked.reason === 'related_installment_mismatch' &&
          request.kind === 'series' && !request.monitorFuture && request.episodeIds.length <= 50 &&
          /\b(?:OVA|OAD|ONA)s?\b/i.test(item.title) && typeof readRegisteredIdentity === 'function';
        if (labelSuggestsShortPack && shortPackDetail === undefined) {
          shortPackDetail = await Promise.resolve().then(() => loadDetail({ anidbId: request.anidbId })).catch(() => null);
          shortPackDetail ??= null;
        }
        if (checked.state === 'related_title_clear' ||
            checked.reason==='related_installment_mismatch' && request.kind==='series' &&
              typeof offlineLookup==='function' && related?.items?.filter(r=>r.relation?.toLowerCase()==='prequel').length===1 &&
              continuationTitle(request.title,requestedAliases,item.title) ||
            checked.reason === 'related_installment_mismatch' && request.kind === 'series' && !request.monitorFuture &&
              typeof offlineLookup === 'function' && (canInspectMixedSeasonListing(titleEvidence) || installmentHint(titleEvidence.requestedTitle,item.title)) ||
            checked.reason === 'related_installment_mismatch' &&
            (canSearchRegisteredSingle(request) || labelSuggestsShortPack &&
              shortPackDetail?.anidbId === request.anidbId && canSearchRegisteredPack(request, shortPackDetail) ||
              request.kind === 'series' && !request.monitorFuture &&
              request.episodeIds.length <= 30 && canVerifySharedListingAliases(titleEvidence)) &&
            typeof readRegisteredIdentity === 'function') safeTitles.push(item);
        else trace('title', item, checked.reason);
      }
      if (safeTitles.length === 0 && specialDetailUnavailable) return held('detail_unavailable');
    }
    if (!pinned && control?.preference?.strict && safeTitles.length) {
      safeTitles=safeTitles.filter(item=>matchesSubscription(item,control.preference));
      if(!safeTitles.length)return {...held('preferred_group_wait'),retryAtMs:now()+3600000};
    }
    if (requireReleasePolicy) {
      if(!pinned&&control?.preference){
        const audio=control.preference.audio==='japanese'?'japanese_dual':control.preference.audio;
        safeTitles=safeTitles.filter(item=>matchesReleaseFilters(item,{quality:'all',audio})).map(item=>{
          const {selectionPolicy,...automatic}=item;
          return audio==='english'?{...automatic,selectionPolicy:{allowEnglishDub:true}}:automatic;
        });
      }
      safeTitles = safeTitles.filter(item => {
        const {state,assessment} = assessListing(item,{manual:!!pinned && control.mode==='manual'});
        if (state==='reject') trace('policy', item, assessment.reason, [assessment.seeders]);
        return state==='inspect';
      });
    }
    const followerEligible=follow && safeTitles.includes(follow);
    const eligibleMirrors=mirrors.filter(m=>safeTitles.includes(m.follower));
    if(follow)safeTitles=safeTitles.filter(item=>item!==follow && !mirrorKeys.has(item));
    if (safeTitles.length === 0) {
      if (anchorWithoutExtras && found.searchIncomplete === true) return incomplete();
      return recoverUnlistedPack() ?? { ...exhausted('no_safe_release'), nextCandidateOffset: 0 };
    }
    const recoveryHold = recoverUnlistedPack();
    if (recoveryHold) return recoveryHold;
    const boundChoices = new Map();
    if (readBoundRequestGroupPack) {
      try {
        for (const candidate of safeTitles) {
          const group = readBoundRequestGroupPack(requestId, candidate);
          if (group) boundChoices.set(candidate, group);
        }
      } catch (error) { return heldAfter(error, 'request_unavailable'); }
      if (boundChoices.size) {
        // A whole selected plan is already durable. Resume that exact hash
        // before considering another otherwise eligible regular release.
        safeTitles = safeTitles.filter(candidate => boundChoices.has(candidate));
        candidateOffset = 0;
        candidateFingerprint = null;
      }
    }
    // Only break listing ties at the Auto sort boundaries. Keep genuine
    // equality inside the evidence comparisons and never reorder a choice.
    const stableAuto=!pinned && !recovery && !correction && !recoveredTargets.size && !boundChoices.size && !control?.preference;
    const listingOrder=(a,b)=>{
      const rank=compareReleases(a,b,{preferSeasonPack});
      if(rank || !stableAuto)return rank;
      return listingIdentityOrder(a,b);
    };
    // Prefer a release with reported peers before a zero-seeder result.
    // Among those, inspect exact-episode hits before broad title hits.
    // Metainfo, ownership and exact file checks still decide safety.
    const candidates = [...new Map(safeTitles.map((item) =>
      [`${item.indexerId}:${item.guid}`, item])).values()].sort((a, b) => {
      if(!!a.siblingEpisodeId!==!!b.siblingEpisodeId)return a.siblingEpisodeId?1:-1;
      if(requireReleasePolicy){
        if(!pinned&&control?.preference&&found.releaseState==='airing'&&
          // The same peer floor applies before a wait exists and when it expires.
          (control.preference.strict || compareReleaseRecognitionTier(a,b)===0) &&
          assessRelease(a).healthyPeers===assessRelease(b).healthyPeers&&
          publicRelease(a).resolution===publicRelease(b).resolution&&
          a.targetedEpisode===b.targetedEpisode){
          const preferred=Number(matchesPreferredGroup(b,control.preference.group))-Number(matchesPreferredGroup(a,control.preference.group));
          if(preferred)return preferred;
        }
        return listingOrder(a,b);
      }
      const peers = (item) => Number.isSafeInteger(item.seeders) &&
        item.seeders >= 0 ? item.seeders : -1;
      if ((peers(a) > 0) !== (peers(b) > 0)) {
        return Number(peers(b) > 0) - Number(peers(a) > 0);
      }
      if (a.targetedEpisode !== b.targetedEpisode) {
        return Number(b.targetedEpisode === true) -
          Number(a.targetedEpisode === true);
      }
      return peers(b) - peers(a);
    });
    const probes=pair?.probe ? [pair,...(found.additionalMirrors??[])] : [];
    const probeByPrimary=new Map(probes.map(m=>[m.primary,m]));
    const candidateId = (item) => probeByPrimary.get(item)?.primaryKey ?? (
      item===found.recovered?.item ? found.recovered.current :
      mirrorKeys.has(item) ? mirrorKeys.get(item) : item===found.watchAlternate && found.watchAlternateKey ?
      found.watchAlternateKey : createHash('sha256').update(
      JSON.stringify([item.indexerId, item.guid])).digest('hex'));
    const currentById = new Map(candidates.map((item) =>
      [candidateId(item), item]));
    // Only a changed target set restarts a sweep. Indexers can add/drop
    // releases between pages; keep the still-present unvisited releases in
    // order and append newcomers so churn cannot starve an older candidate.
    // A rotated episode search may promote an unvisited release. Promote it
    // within the unvisited suffix without repeating already inspected items.
    // Older policies may have consumed a strong release during transient
    // provider or absolute-numbering evidence failure. Revisit it once without
    // resetting persisted scan elapsed time or quality retry deadlines.
    const sweepTargets = [...request.episodeIds].sort((a, b) => a - b);
    if(found.seasonPolicy)sweepTargets.push(found.seasonPolicy.older?'old-pack-v1':'pack-v1');
    if (request.linkedExtraWork) sweepTargets.push([...packOwned].sort((a, b) => a - b));
    // Only current, exact public proof may narrow the absolute-folder preview.
    // Distinct covered sets must not inherit each other's inspection cursor.
    const coveredFolderEpisodeIds = !pinned && !recovery && request.kind==='series' &&
      !request.monitorFuture && !request.linkedExtraWork && exactAvailable.size &&
      !uncertainOwned.size && missingIds.length+exactAvailable.size===request.episodeIds.length &&
      found.items.some(item=>absoluteFolderLabel.test(item.title))
      ? [...exactAvailable].sort((a,b)=>a-b) : null;
    if(correction)sweepTargets.push(['correction',correction.episodeId,correction.hash]);
    if(expiredFallback && request.monitorFuture && missingIds.length===1)
      sweepTargets.push(['expired',missingIds[0],candidateId(expiredFallback.candidate)]);
    if(coveredFolderEpisodeIds)sweepTargets.push(['folder',...coveredFolderEpisodeIds]);
    const packFingerprint = createHash('sha256').update(JSON.stringify(
      [preferSeasonPack ? 'quality-policy-season-pack-v7' :
        requireReleasePolicy ? 'quality-policy-v9' :
        readRelatedTitles ? 'targeted-related-peers-v3' : 'targeted-peers-v2',
        ...sweepTargets]))
      .digest('hex');
    const fallbackFingerprint = preferSeasonPack ? createHash('sha256')
      .update(JSON.stringify(['quality-policy-episode-fallback-v7',
        ...sweepTargets, ...(adaptive && missingIds.length < request.episodeIds.length ? [[...missingIds].sort((a,b)=>a-b)] : [])]))
      .digest('hex') : null;
    const uncertainPackFingerprint = preferSeasonPack && preferShokoPreview ?
      createHash('sha256').update(JSON.stringify(
        ['quality-policy-uncertain-pack-v7',
          ...sweepTargets]))
        .digest('hex') : null;
    const saved = typeof candidateFingerprint === 'string' &&
      candidateFingerprint.length <= 3_400 ? candidateFingerprint.split(':') : [];
    // A metadata hold happens before reservation. Resume the same finalist
    // first only while the requested scope, competing offers and phase still
    // agree. A cursor never supplies an episode map or download authority.
    const retainFinalist=adaptive && requireReleasePolicy && !pinned && !request.monitorFuture &&
      !control?.preference && !recovery && !boundChoices.size && !found.searchIncomplete;
    const resumeKey=(phase,id)=>{
      // Preserve relative peer order (including ties), eligibility tier and
      // retrieval rank. A one-peer fluctuation alone cannot change a decision.
      const peers=[...new Set(candidates.map(c=>c.seeders))].sort((a,b)=>b-a);
      return createHash('sha256').update(JSON.stringify([
        'metadata-v2',requestId,request.anidbId,phase,id,missingIds.slice().sort((a,b)=>a-b),
        [...currentById].map(([key,c])=>[key,c.title,c.size,assessRelease(c).supplyTier,
          peers.indexOf(c.seeders),c.targetedEpisode,c.targetEpisodeId,...(c.infoHash?[c.infoHash]:[])])
      ])).digest('hex');
    };
    let recheck;
    if(retainFinalist&&saved.length===2&&currentById.has(saved[1])){
      const phase=[packFingerprint,uncertainPackFingerprint,fallbackFingerprint]
        .find(p=>p&&resumeKey(p,saved[1])===saved[0]);
      if(phase){
        recheck=saved[1];
        saved[0]=phase;
        saved[1]=[...currentById.keys()].join(',')+'|';
        candidateOffset=0;
      }
    }
    const knownPhase = (saved.length === 2 || saved.length === 3) &&
      (saved[0] === packFingerprint || saved[0] === fallbackFingerprint ||
        saved[0] === uncertainPackFingerprint);
    const savedGroups = knownPhase ?
      saved[1].split('|') : [];
    const originalOrder = savedGroups.length >= 1 && savedGroups.length <= 2 ?
      savedGroups[0].split(',').filter(Boolean) : [];
    const appendedOrder = savedGroups.length === 2 ?
      savedGroups[1].split(',').filter(Boolean) : [];
    // A spent primary can record its own mismatch in place, without a
    // 51st cursor entry. Restore it only for the unchanged current pair.
    const disputed=new Map();
    const overflow=stableAuto && adaptive && requireReleasePolicy && discoveryScope &&
      !preferSeasonPack && request.monitorFuture && missingIds.length===1 && !found.searchIncomplete &&
      (found.focusedWatchTarget??found.broadWatchTarget??found.mirrorTarget)===missingIds[0] && found.overflowMirrors;
    if(overflow && saved[0]===packFingerprint)for(const [primary,key] of overflow){
      const index=originalOrder.indexOf(key);
      if(index>=0 && index<candidateOffset && candidateOffset<originalOrder.length){
        const id=candidateId(primary);
        originalOrder[index]=id;
        disputed.set(id,key);
      }
    }
    const savedOrder = [...originalOrder, ...appendedOrder];
    const validSavedOrder = savedOrder.length > 0 &&
      new Set(savedOrder).size === savedOrder.length &&
      savedOrder.every((id) => /^[0-9a-f]{64}$/.test(id));
    // Renew the pack pass when fresh non-single listings appear during fallback.
    const newPack=found.seasonPolicy && candidates.some(item=>!hasSingleEpisodeHint(item) &&
      !savedOrder.includes(candidateId(item)));
    // When every retained candidate advertises one episode, both pack
    // passes would skip every entry. Enter the same guarded fallback now.
    const singlesOnly=adaptive && preferSeasonPack && candidates.length>0 &&
      candidates.every(hasSingleEpisodeHint);
    if(singlesOnly)trace('policy',null,'only_single_hints',[candidates.length]);
    const fallbackPhase = singlesOnly || preferSeasonPack && !newPack &&
      saved[0] === fallbackFingerprint &&
      validSavedOrder;
    const uncertainPackPhase = !singlesOnly && preferSeasonPack && preferShokoPreview &&
      saved[0] === uncertainPackFingerprint &&
      validSavedOrder;
    const fingerprint = fallbackPhase ? fallbackFingerprint :
      uncertainPackPhase ? uncertainPackFingerprint : packFingerprint;
    const sameTarget = validSavedOrder &&
      (saved[0] === packFingerprint || fallbackPhase || uncertainPackPhase);
    // A completed phase stores the new fingerprint with the old sweep length.
    // Start that phase at its first candidate, including listings that survived
    // an indexer refresh between phases. Only an interior offset resumes work.
    const resumedOffset = sameTarget && candidateOffset < savedOrder.length ? candidateOffset : 0;
    const consumed = sameTarget ? savedOrder.slice(0, resumedOffset)
      .filter((id) => currentById.has(id)) : [];
    const remaining = sameTarget ? savedOrder.slice(resumedOffset)
      .filter((id) => currentById.has(id)) : [];
    const previous = new Set(savedOrder);
    const newcomers = sameTarget ? [...currentById.keys()]
      .filter((id) => !previous.has(id)) : [];
    const originalIds = new Set(originalOrder);
    const priorityRemaining = requireReleasePolicy ?
      [...remaining, ...newcomers].sort((left, right) =>
        listingOrder(currentById.get(left), currentById.get(right))) : [
      ...remaining.filter((id) => originalIds.has(id) &&
        currentById.get(id).targetedEpisode === true),
      ...remaining.filter((id) => originalIds.has(id) &&
        currentById.get(id).targetedEpisode !== true),
      ...remaining.filter((id) => !originalIds.has(id)),
    ];
    // New discoveries join after the saved sweep. A fresh targeted result on
    // every pass must not starve older unvisited candidates indefinitely.
    const savedSweep = sameTarget ? [...consumed, ...priorityRemaining,
      ...(requireReleasePolicy ? [] : newcomers)] :
      [...currentById.keys()];
    // The completed-season scan has already inspected every candidate.
    // On its fallback pass, lead with non-pack releases instead of spending
    // another bounded page on the same failed pack hints.
    // A verified partial volume belongs in fallback alongside singles.
    // Only prioritize its next inspection. Never reuse the mapping itself.
    const partial = 8, predicted = 9;
    const grades=new Map();
    if(sameTarget && saved[2]?.length===savedOrder.length)
      savedOrder.forEach((id,i)=>grades.set(id,Number(saved[2][i])||0));
    const order = savedSweep.slice();
    let alternate=stableAuto && request.monitorFuture && requireReleasePolicy && !preferSeasonPack &&
      found.watchAlternate && currentById.get(candidateId(found.watchAlternate))===found.watchAlternate
      ? found.watchAlternate : null;
    const competing=item=>assessRelease(item).resolution>=assessRelease(alternate).resolution &&
      compareReleaseSuitability(item,alternate)<=0;
    // A weak alternate deferred at the inspection limit stays behind the
    // remaining peers. The saved ID carries no grade or file authority.
    const deferred=alternate && sameTarget && appendedOrder.length>0 &&
      appendedOrder[0]===candidateId(alternate) && remaining.includes(appendedOrder[0]);
    if(deferred){
      const id=appendedOrder[0];
      order.splice(order.indexOf(id),1);
      const at=order.findIndex((key,i)=>i>=consumed.length && !competing(currentById.get(key)));
      order.splice(at<0?order.length:at,0,id);
    }
    if(fallbackPhase){
      const tier=id=>grades.get(id)===partial ? 0 : hasSeasonPackHint(currentById.get(id)) ? 2 : 1;
      const pending=order.slice(consumed.length).sort((a,b)=>{
        const left=tier(a), right=tier(b);
        if(Math.max(left,right)===2)return left-right;
        return compareReleaseSuitability(currentById.get(a),currentById.get(b)) || left-right;
      });
      order.splice(consumed.length,pending.length,...pending);
    }
    if(fallbackPhase && found.laterSingles?.length && !pinned && !recovery && !boundChoices.size){
      const later=new Set(found.laterSingles.map(candidateId));
      const pending=order.slice(consumed.length);
      pending.sort((a,b)=>Number(later.has(a))-Number(later.has(b)));
      order.splice(consumed.length,pending.length,...pending);
    }
    // One bounded grade per inspected listing survives paging. It can
    // prioritize a recheck, never authorize one or replace current evidence.
    const sampleSweep=requireReleasePolicy && preferRegisteredCorrespondence &&
      preferSeasonPack && !fallbackPhase && !pinned && !recovery && !boundChoices.size && !control?.preference;
    let challenger;
    if(sampleSweep && uncertainPackPhase && grades.size){
      const hint=id=>({candidate:currentById.get(id),grade:grades.get(id)===predicted?2:grades.get(id)||2});
      const pending=order.slice(consumed.length).sort((a,b)=>{
        const left=hint(a), right=hint(b);
        const delta=assessRelease(right.candidate).resolution-assessRelease(left.candidate).resolution;
        return delta || Number(!grades.get(a))-Number(!grades.get(b)) || comparePacks(left,right);
      });
      // Revalidate both the original leader and a comparable challenger.
      // These grades confer no authority if either inspection has changed.
      const first=pending[0];
      if(!recheck && [2,predicted].includes(grades.get(first))){
        const possible=registered=>pending.slice(1).find(id=>
          (registered?[6,7].includes(grades.get(id)):grades.get(id)===predicted) &&
          recognitionOpportunity(currentById.get(first),currentById.get(id),registered));
        challenger=possible(true)??(grades.get(first)===2?possible(false):undefined);
        if(challenger)pending.splice(1,0,...pending.splice(pending.indexOf(challenger),1));
      }
      order.splice(consumed.length,pending.length,...pending);
    }
    // For this one correction only, try its advertised hash before opaque
    // candidates. A hint never replaces descriptor or registration checks.
    if(correction){
      const pending=order.slice(consumed.length);
      const advertised=id=>String(currentById.get(id).infoHash).toLowerCase()===correction.hash;
      pending.sort((a,b)=>Number(advertised(b))-Number(advertised(a)));
      order.splice(consumed.length,pending.length,...pending);
    }
    if(recheck&&order.includes(recheck))order.unshift(...order.splice(order.indexOf(recheck),1));
    // Only the bounded inspection slot survives a restart. Discovery
    // reconstructed both sources and the follower passed listing checks.
    const lastResorts=new Set(probeByPrimary.keys());
    if(found.recovered?.probe)lastResorts.add(found.recovered.item);
    for(const lastResort of lastResorts)if(currentById.has(candidateId(lastResort))){
      const at=order.indexOf(candidateId(lastResort));
      if(at>=consumed.length)order.push(...order.splice(at,1));
    }
    const ordered = order.map((id) => currentById.get(id));
    const pendingMirrors=stableAuto && !preferSeasonPack ? eligibleMirrors : [];
    const ordinaryEnd=order.length;
    // Append only behind ordinary work. Keep the first pair ahead of later
    // pairs even if supply caused its primary to be inspected second.
    function appendMirror(m){
      const at=ordinaryEnd+pendingMirrors.slice(0,pendingMirrors.indexOf(m))
        .filter(prior=>currentById.has(prior.key)).length;
      currentById.set(m.key,m.follower);
      ordered.splice(at,0,m.follower);
      order.splice(at,0,m.key);
    }
    if(sameTarget && resumedOffset)for(const m of pendingMirrors){
      if(savedOrder.slice(resumedOffset).includes(m.key) && consumed.includes(candidateId(m.primary)))
        appendMirror(m);
    }
    const watchTarget=found.focusedWatchTarget ?? found.broadWatchTarget;
    // A policy newcomer can be promoted ahead of an old low-quality fallback.
    // Save the actual inspected order or the offset would point at a different
    // candidate on the next pass.
    const primaryIds = sameTarget && !requireReleasePolicy ?
      order.filter((id) => originalIds.has(id)) : order;
    const tailIds = sameTarget && !requireReleasePolicy ?
      order.filter((id) => !originalIds.has(id)) : [];

    const seen = new Set();
    const offlineCache = new Map();
    let selected;
    let ranked;
    const finalists=[], inspected=[];
    const inspectedHashes=new Set();
    const offerLabel=c=>c.title.normalize('NFC').toLowerCase().replace(/^\s*\[[^\]]+\]\s*/,'')
      .replace(/\s*\[[a-f0-9]{8}\]\s*$/,'').trim();
    const comparableHash=c=>typeof c.infoHash==='string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(c.infoHash);

    let uncertainSelection;
    let groupWait, refreshedFallback;
    const waitPeers=[];
    const deferredEpisodes=new Set();
    const deferredCandidates=[];
    const start = consumed.length < ordered.length ? consumed.length : 0;
    let nextIndex = start;
    let historyHash, latestRecord, earlierRecord, previousPeer;
    const readHistory=(preceding=false)=>{
      try { return previousPackHash?.({requestId,anidbId:request.anidbId,episodeIds:missingIds,preceding,snapshot:true}); }
      catch { return null; }
    };
    let freshReads = 0, coveredOffers = 0, coveredSingle = false, cappedAt = 0;
    function accountCovered(candidate,preview) {
      coveredOffers++;
      coveredSingle ||= preview.episodeIds.length===1 && hasSingleEpisodeHint(candidate);
    }
    const turnStarted = now();
    let transientFailure = false, fallbackRetry;
    let exceedsLegacyLimit = false;
    for (let index = start; index < ordered.length; index++) {
      // A registered preview of the sole authorized hash already passed
      // the normal claim checks. Opaque mirrors cannot add another plan.
      if(correction && !control?.preference && !ordered[index].infoHash){
        const leader=ranked ?? ((!preferSeasonPack || fallbackPhase) ? uncertainSelection : null);
        if(leader && !leader.missed && !leader.packGroup &&
            leader.candidate.infoHash===correction.hash && leader.preview.torrentHash===correction.hash)break;
      }
      // A later mirror is a fallback only. Do not let it displace a
      // selection the ordinary window or the original pair already earned.
      if(lastResorts.has(ordered[index]) && (ranked || uncertainSelection))break;
      if(lastResorts.has(ordered[index]) && (transientFailure ||
          !stableAuto || preferSeasonPack || found.searchIncomplete || !requireReleasePolicy ||
          missingIds.length!==1 || (pair?.probe ? !pendingMirrors.includes(probeByPrimary.get(ordered[index])) :
          found.recovered.probe!==missingIds[0]))){
        nextIndex=index+1;
        continue;
      }
      if((ranked || uncertainSelection) && mirrorKeys.has(ordered[index]) && ordered[index]!==follow)break;
      if (freshReads >= maxPreflights) { cappedAt=index; break; }
      if (adaptive && freshReads>0 && now()-turnStarted >= 8_000 && !ranked && !uncertainSelection) break;
      // Once a real preview corroborates a listing hash, try a different
      // advertised hash within the same label, quality and supply tier.
      // Raw bytes and peers still count in the final comparison.
      // Never drop a listing, inherit a plan or disturb a saved choice.
      const head=ordered[index];
      if(inspectedHashes.has(head.infoHash)){
        for(let j=index+1;j<ordered.length;j++){
          const other=ordered[j];
          if(lastResorts.has(other) || !comparableHash(other) || grades.get(order[index])!==grades.get(order[j]) ||
              head.targetEpisodeId!==other.targetEpisodeId ||
              Boolean(found.laterSingles?.includes(head))!==Boolean(found.laterSingles?.includes(other)) ||
              hasSingleEpisodeHint(head)!==hasSingleEpisodeHint(other) ||
              hasSeasonPackHint(head)!==hasSeasonPackHint(other) ||
              offerLabel(head)!==offerLabel(other) ||
              compareReleaseRecognitionTier(head,other)!==0 ||
              compareReleases(head,{...other,seeders:head.seeders,size:head.size},{preferSeasonPack})!==0)break;
          if(inspectedHashes.has(other.infoHash))continue;
          for(const sequence of [ordered,order])sequence.splice(index,0,...sequence.splice(j,1));
          break;
        }
      }
      const candidate = ordered[index];
      // A completed sweep already inspected the remaining packs. Once
      // both leading options revalidate, avoid fresh weaker-source previews.
      if (finalists.length>=2 && !ranked?.missed && grades.get(order[index])===2 &&
          assessRelease(candidate).quality<assessRelease(ranked.candidate).quality) break;
      // A full likely pack normally ends the comparison at the resolution
      // boundary. Only a matching local publication justifies inspecting
      // the remaining peers in this small, complete Auto window.
      if (ranked && order[index]!==challenger && assessRelease(ranked.candidate).resolution !== assessRelease(candidate).resolution) {
        if (!historyHash && index===1 && stableAuto && sampleSweep && !uncertainPackPhase &&
            !request.monitorFuture && !start && !recheck && !found.searchIncomplete &&
            !found.remainingWindow && !candidateWindow?.length && !transientFailure &&
            ordered.length<=Math.min(3,maxPreflights) && ranked.rank===2 &&
            ranked.preview.completeSeason && fullRegistration(ranked.preview) &&
            !ranked.preview.unsentReplacements?.length && !ranked.preview.activeEpisodeIds?.length &&
            request.episodeIds.length===missingIds.length && ranked.preview.episodeIds.length===missingIds.length &&
            ranked.preview.episodeIds.every(id=>missingIds.includes(id)) &&
            assessRelease(ranked.candidate).resolution===1080 && assessRelease(candidate).resolution===1440) {
          latestRecord=readHistory();
          historyHash=latestRecord?.hash;
          if(historyHash) earlierRecord=readHistory(true);
        }
        if (!historyHash) break;
      }
      if (historyHash) {
        const leader=assessRelease(ranked.candidate), peer=assessRelease(candidate);
        if (!hasSeasonPackHint(candidate) || !peer.eligible || ![1080,1440].includes(peer.resolution) ||
            peer.supplyTier<leader.supplyTier || candidate.targetEpisodeId!==undefined ||
            (candidate.infoHash && candidate.infoHash.toLowerCase()!==historyHash)) continue;
      }
      nextIndex = index + 1;
      if (preferSeasonPack && !fallbackPhase &&
          hasSingleEpisodeHint(candidate)) continue;
      // A fuzzy hit spends no inspection unless both regular episodes
      // remain missing and discovery independently matched the sibling.
      const sibling=candidate.siblingEpisodeId && !pinned && !control?.preference &&
        !recovery && !correction && missingIds.includes(candidate.siblingEpisodeId) &&
        missingIds.includes(candidate.targetEpisodeId);
      if (candidate.targetEpisodeId !== undefined &&
          candidate.targetedEpisode === false && !sibling &&
          hasSingleEpisodeHint(candidate) && !(canSearchRegisteredSingle(request) && typeof readRegisteredIdentity === 'function')) continue;
      const key = `${candidate.indexerId}:${candidate.guid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let preview;
      const candidateGroup = boundChoices.get(candidate) ?? anchorWithoutExtras;
      try {
        if(found.claimFeedCandidate){
          if(!found.claimFeedCandidate(candidate))return held('release_preflight_unavailable');
          inspectedFeed=true;
        }
        preview = await previewCandidate({ requestId, candidate, offlineCache,
          ...(historyHash ? {refreshVerifiedHash:historyHash,refreshPeerHash:earlierRecord?.hash} : {}),
          ...(correction?{registeredEpisodeIds:[correction.episodeId],correctionHash:correction.hash}:{}), ...(titleContext?{titleContext,matchesTitleContext}:{}),
          // A watch hint can only avoid repeating a previously inspected
          // covered single on the next focused pass. Never bypass a new target.
          ...(scope && request.monitorFuture && !request.watchClosed && !request.linkedExtraWork &&
            watchTarget && missingIds.length===1 && missingIds[0]===watchTarget &&
            Number.isSafeInteger(candidateRound) && candidateRound>=0 && titleContext &&
            !pinned && !recovery && !candidateGroup && !expiredFallback && !correction &&
            !candidate.targetedEpisode && !control?.preference ? {
            watchSingle:{round:candidateRound,target:watchTarget,writeOnly:found.broadWatchTarget!==undefined,
              owner:id=>exactAvailable.has(id) && !missingIds.includes(id)
                ? discoveryScope(requestId,[id],now(),true).completedOwner : undefined}
          } : {}),
          // A caption can lack a single-episode hint. The exact descriptor,
          // not the search phase, determines whether a single memo applies.
          ...(scope && (missingIds.length<request.episodeIds.length || fallbackPhase && hasSingleEpisodeHint(candidate)) &&
             !pinned && !recovery && !candidateGroup && !expiredFallback &&
             (!request.monitorFuture || request.watchClosed===true) && !request.linkedExtraWork ? {
            isOwnedSingle:id=>!missingIds.includes(id) && discoveryScope(requestId,[id],now()).owned.includes(id),
            ...(!request.monitorFuture && !correction && !candidate.targetedEpisode && !control?.preference && titleContext && exactAvailable.size ? {
              completedSingleOwner:id=>exactAvailable.has(id) && !missingIds.includes(id)
                ? discoveryScope(requestId,[id],now(),true).completedOwner : undefined
            } : {})
          } : {}),
          ...(pinned && pinned.preview.files?.length && pinned.preview.files.every(file => validRegisteredEd2k(file.registeredEd2k))
            ? { registeredEpisodeIds: pinned.preview.episodeIds } : {}),
          ...(!pinned && exactAvailable.size && (request.linkedExtraWork ||
            !request.monitorFuture && request.episodeIds.length <= 30 &&
              request.episodeIds.length - exactAvailable.size === 1)
            ? { verifiedAvailableEpisodeIds: [...exactAvailable] } : {}),
          ...(coveredFolderEpisodeIds && !candidateGroup && absoluteFolderLabel.test(candidate.title)
            ? {coveredFolderEpisodeIds} : {}),
          ...(candidateGroup && !candidateGroup.shared ? { packExtras: candidateGroup.extras } : {}) });
      }
      catch { freshReads++; transientFailure = true;
        if(requireReleasePolicy&&!pinned)qualityInspectionRetry.fail(request,candidate,now());
        continue; }
      if(expiredFallback&&candidate.guid===expiredFallback.candidate.guid&&candidate.indexerId===expiredFallback.candidate.indexerId&& (preview?.state!=='preflight'||preview.torrentHash!==expiredFallback.preview.torrentHash||
          !sameReleaseFiles(preview.files,expiredFallback.preview.files))){
        if(preview?.state==='preflight'||['release_title_mismatch','shoko_preview_wrong_identity','invalid_metainfo'].includes(preview?.reason))
          closePreferredWaits?.(requestId,expiredFallback.preview.episodeIds,now());
        return held('release_preflight_unavailable');
      }
      // A parent may release an excluded episode after the exact residual
      // was reserved. Recheck the descriptor but retain only the saved files.
      if (pinned?.preview.packOwnedEpisodeIds?.length && preview?.state === 'preflight') {
        const added = preview.episodeIds.filter(id => !pinned.preview.episodeIds.includes(id));
        if (added.length && added.every(id => pinned.preview.packOwnedEpisodeIds.includes(id))) {
          const remainder = selectMissingFiles(preview.files, preview.episodeIds, added);
          if (remainder.state === 'missing_files') {
            preview = { ...preview, episodeIds: remainder.episodeIds, files: remainder.files,
              mappingFiles: preview.mappingFiles ?? preview.files };
          }
        }
      }
      if(pinned && (preview?.state!=='preflight' ||
        preview.torrentHash!==pinned.preview.torrentHash ||
        !sameReleaseFiles(preview.files,pinned.preview.files) ||
        JSON.stringify(preview.episodeIds)!==JSON.stringify(pinned.preview.episodeIds))) {
        return held(preview?.state==='held'?preview.reason:'release_choice_changed');
      }
      // Contention belongs to this turn, not the release. Preserve the durable
      // cursor and retry after the reader backoff without penalising candidates.
      if (adaptive && preview?.readerBusy === true && preview.state === 'held' && preview.reason === 'metadata_reader_busy')
        return held('metadata_reader_busy');
      if (preview?.cacheHit !== true) freshReads++;
      if(preview?.state==='held' && preview.reason==='preflight_torrent_changed' && !preview.cacheHit){
        const mirror=pendingMirrors.find(m=>m.primary===candidate);
        if(mirror)appendMirror(mirror);
        if(overflow && overflow.has(candidate))disputed.set(candidateId(candidate),overflow.get(candidate));
      }
      // Mirrors in a broad continuation shared a single slot on the strength
      // of their identical listing. Its own descriptor must corroborate that
      // hash before the normal submit and first-Start checks may use it.
      const probe=pair?.probe && (probeByPrimary.has(candidate) || mirrorKeys.has(candidate)) ? pair.probe :
        found.recovered?.item===candidate && found.recovered.probe;
      if(probe &&
          preview?.state==='preflight' && (preview.version!=='v1' || preview.torrentHash!==candidate.infoHash ||
          preview.shokoPreview!=='exact' || preview.shokoPreviewConflict || preview.files?.length!==1 ||
          preview.episodeIds?.length!==1 || preview.episodeIds[0]!==probe))continue;
      const mirrorHash=found.watchMirrors?.get(candidate.indexerId+':'+candidate.guid);
      if(mirrorHash && preview?.state==='preflight' && preview.torrentHash?.toLowerCase()!==mirrorHash)continue;
      if (transientInspectionFailure(preview)) {
        if(requireReleasePolicy&&!pinned){
          const retry=qualityInspectionRetry.fail(request,candidate,now());
          if(retry && sibling && preview?.reason==='provider_unavailable')fallbackRetry=retry;
        }
        if(!candidate.siblingEpisodeId || qualityInspectionRetry.pending(request,now(),candidate))
          transientFailure = true;
      } else if(requireReleasePolicy&&!pinned&&preview?.state==='held'&&['related_installment_mismatch','release_title_mismatch','shoko_preview_wrong_identity','file_wrong_identity','invalid_metainfo','release_not_eligible','ambiguous_or_unrequested_video'].includes(preview.reason))qualityInspectionRetry.resolve(request,candidate);
      if(correction && preview?.state==='preflight' &&
          (preview.torrentHash!==correction.hash || preview.episodeIds?.length!==1 ||
           preview.episodeIds[0]!==correction.episodeId || preview.files?.length!==1 ||
           !validRegisteredEd2k(preview.files[0]?.registeredEd2k)))continue;
      const short = preview?.shokoPreview === 'exact' ? singleLetterTitle(preview.identityTitle) : null;
      const shortNumber = short ? singleLetterEpisodeNumber(candidate.title, short) : null;
      const verifiedShort = shortNumber !== null && preview?.files?.length === 1 &&
        matchesSingleLetterFile(preview.files[0].name, short, shortNumber);
      if(rangeChecks.has(candidate.title) && preview?.state==='preflight' &&
         (!preview.catalogueCaption || !preview.completeSeason || !Array.isArray(preview.mappingFiles))){
        trace('title',candidate,'related_installment_mismatch');
        continue;
      }
      if (preview?.state !== 'preflight' ||
          preview.requestId !== requestId ||
          preview.anidbId !== request.anidbId ||
          typeof preview.torrentHash !== 'string' ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(preview.torrentHash) ||
          (preview.searchQuery !== undefined &&
            (typeof preview.searchQuery !== 'string' ||
              preview.searchQuery.length < 2 || preview.searchQuery.length > 120 ||
              /[\x00-\x1f\x7f]/.test(preview.searchQuery))) ||
          (preview.identityTitle !== undefined &&
            (typeof preview.identityTitle !== 'string' ||
              preview.identityTitle.length > 120 ||
              /[\x00-\x1f\x7f]/.test(preview.identityTitle) ||
              !(verifiedShort || matchesTrustedReleaseTitle(candidate.title, preview.identityTitle) ||
                preview.shokoPreview === 'exact' && matchesSeasonLabelledTitle(candidate.title, preview.identityTitle)))) ||
          !Array.isArray(preview.episodeIds) ||
          preview.episodeIds.length < 1 || preview.episodeIds.length > MAX_ACQUISITION_TARGETS ||
          new Set(preview.episodeIds).size !== preview.episodeIds.length ||
          preview.episodeIds.some((id) => !previewScope.includes(id)) ||
          !Array.isArray(preview.files) || preview.files.length < 1 ||
          preview.files.length > MAX_ACQUISITION_VIDEOS ||
          (preview.mappingFiles !== undefined && (!Array.isArray(preview.mappingFiles) ||
            preview.mappingFiles.length < 1 || preview.mappingFiles.length > MAX_TORRENT_FILES))) {
        if(requireReleasePolicy&&!pinned&&preview?.state==='preflight'){qualityInspectionRetry.fail(request,candidate,now());transientFailure=true;}
        continue;
      }
      if (historyHash && (preview.cacheHit || !preview.torrentHash ||
          !preview.completeSeason || !fullRegistration(preview) || recognitionRank(preview)!==3 ||
          preview.episodeIds.length!==missingIds.length || !preview.episodeIds.every(id=>missingIds.includes(id)) ||
          preview.seasonPartition || preview.bonusFiles?.length || preview.shokoPreviewConflict)) continue;
      const earlier = historyHash && preview.torrentHash!==historyHash;
      if (earlier && (!inspectCandidateTargets || preview.torrentHash!==earlierRecord?.hash || readHistory(true)?.stamp!==earlierRecord.stamp)) continue;
      const untrimmed = preview;
      const originalFiles = preview.files;
      // A preview can include old episodes to establish file numbering.
      // Outside the saved consent, only entirely separate files can be omitted.
      if (preview.episodeIds.some(id => excluded.has(id))) {
        const remaining = selectMissingFiles(preview.files, preview.episodeIds, [...excluded]);
        if (remaining.state !== 'missing_files') continue;
        const names = new Set(remaining.files.map(file => file.name));
        preview = { ...preview, episodeIds: remaining.episodeIds, files: remaining.files,
          mappingFiles: preview.mappingFiles ?? preview.files.map(file => ({ name: file.name, size: file.size })),
          ...(preview.correspondence?.files ? { correspondence: { ...preview.correspondence,
            files: preview.correspondence.files.filter(file => names.has(file.name)) } } : {}) };
      }
      // A valid preview, including a cached positive, is not final recovery.
      // Keep failed inspection hints until submission or confirmed rejection.
      // Current exact public proof makes this release unnecessary. Inspect
      // another candidate in the same bounded run so older episodes are not
      // delayed by a separate queue retry for each new-episode release.
      if (preview.episodeIds.every((id) => exactAvailable.has(id))) {
        accountCovered(candidate,preview);
        // This is current evidence of a different, owned episode, never a
        // negative about this release or a positive about the next one.
        if(followerEligible && !pair.mirror && candidate===pair.primary && stableAuto && !preview.cacheHit &&
          preview===untrimmed && preview.episodeIds.length===1 && preview.files.length===1 &&
          preview.totalBytes===preview.files[0]?.size && !preview.subtitles?.length &&
          !preview.filesToExclude?.length && !preview.bonusFiles?.length && !preview.seasonPartition &&
          preview.files[0]?.episodeIds?.length===1 && preview.files[0].episodeIds[0]===preview.episodeIds[0] &&
          preview.shokoPreview==='exact' && !preview.shokoPreviewConflict && freshReads<maxPreflights &&
          (!candidate.infoHash || candidate.infoHash===preview.torrentHash?.toLowerCase()) &&
          (!follow.infoHash || follow.infoHash!==preview.torrentHash?.toLowerCase()) &&
          discoveryScope(requestId,preview.episodeIds,now(),true)?.completedOwner){
          const id=candidateId(follow);
          alternate=follow;
          currentById.set(id,follow);
          ordered.splice(index+1,0,follow);
          order.splice(index+1,0,id);
        }
        continue;
      }
      let activeEpisodeIds = [];
      let resumingReservation = false;
      if (inspectCandidateTargets) {
        let claim;
        if(recovery && (preview.torrentHash===recovery.hash ||
          !recovery.episodeIds.every(id=>preview.episodeIds.includes(id))))continue;
        try { claim = await inspectCandidateTargets({ requestId, candidate,
          ...(recovery?{recovery,nowMs:now()}:{}),
          episodeIds: preview.episodeIds }); }
        catch (error) { return heldAfter(error, 'claim_probe_unavailable'); }
        if (historyHash && (claim?.state!=='eligible' || claim.unsentReplacements?.length)) continue;
        preview={...preview,unsentReplacements:claim?.unsentReplacements??[]};
        if (claim?.state === 'skip_active') {
          // A released candidate or an earlier subset of this torrent can
          // also be skipped. Neither proves the whole offer is accounted for.
          if (preview.episodeIds.every(id=>exactAvailable.has(id) || scope?.owned.includes(id))) accountCovered(candidate,preview);
          continue;
        }
        if (claim?.state === 'partially_active' || claim?.state === 'reserved_subset') {
          const reserved = claim.state === 'reserved_subset';
          if (reserved && (!Array.isArray(claim.episodeIds) || !claim.episodeIds.length ||
              new Set(claim.episodeIds).size !== claim.episodeIds.length ||
              claim.episodeIds.some(id => !validId(id) || !preview.episodeIds.includes(id)))) {
            return held('claim_probe_unavailable');
          }
          const ids = reserved ? preview.episodeIds.filter(id => !claim.episodeIds.includes(id)) : claim.activeEpisodeIds;
          if (!Array.isArray(ids) || ids.length < 1 || ids.length >= preview.episodeIds.length ||
              new Set(ids).size !== ids.length || ids.some(id => !validId(id) || !preview.episodeIds.includes(id))) {
            return held('claim_probe_unavailable');
          }
          // Reuse only the physical partition rule. An active download is NOT
          // public ownership and must never enter exactAvailable or the saved
          // request scope. Final reservation still checks every retained claim.
          const remaining = selectMissingFiles(preview.files, preview.episodeIds,
            [...new Set([...ids,...exactAvailable])]);
          if (remaining.state !== 'missing_files') continue;
          activeEpisodeIds = reserved ? [] : ids;
          resumingReservation = reserved;
          const names = new Set(remaining.files.map(file => file.name));
          preview = { ...preview, episodeIds: remaining.episodeIds, files: remaining.files, activeEpisodeIds,
            mappingFiles: preview.mappingFiles ?? preview.files.map(file => ({ name: file.name, size: file.size })),
            ...(preview.correspondence?.files ? { correspondence: { ...preview.correspondence,
              files: preview.correspondence.files.filter(file => names.has(file.name)) } } : {}) };
        } else if (claim?.state !== 'eligible') return held('claim_probe_unavailable');
      }
      if (preview.episodeIds.some(id => exactAvailable.has(id))) {
        const remaining = selectMissingFiles(preview.files, preview.episodeIds, [...exactAvailable]);
        if (remaining.state !== 'missing_files') {
          if (pinned) return remaining;
          continue;
        }
        const names = new Set(remaining.files.map(file => file.name));
        preview = { ...preview, episodeIds: remaining.episodeIds, files: remaining.files,
          mappingFiles: preview.mappingFiles ?? preview.files.map(file => ({ name: file.name, size: file.size })),
          ...(preview.correspondence?.files ? { correspondence: { ...preview.correspondence,
            files: preview.correspondence.files.filter(file => names.has(file.name)) } } : {}) };
      }
      // Uncertainty on a physically excluded active target cannot veto the
      // independent retained files. Uncertainty on any retained target still
      // blocks acquisition; exclusions never become public ownership proof.
      if (preview.episodeIds.some((id) => uncertainOwned.has(id))) continue;
      if(recovery && (preview.episodeIds.length!==recovery.episodeIds.length ||
        preview.episodeIds.some(id=>!recovery.episodeIds.includes(id))))continue;
      if (legacyCopy) {
        const retained = new Set(preview.files.map(file => file.name));
        const excluded = originalFiles.filter(file => !retained.has(file.name)).map(file => file.name);
        const subtitles = Array.isArray(preview.subtitles) ? preview.subtitles : [];
        const activeSubtitles = selectedTorrentSubtitles(subtitles,
          exclusiveSubtitleNames(subtitles, excluded, [...retained]));
        if (exceedsLegacyBatchLimit(preview.episodeIds, preview.files, activeSubtitles)) {
          if (pinned) {
            if (control.mode === 'auto' &&
                retryOverBudgetAuto?.(requestId, control.revision, now())?.state === 'updated') {
              return held('release_preflight_unavailable');
            }
            return held('legacy_batch_limit_exceeded');
          }
          exceedsLegacyLimit = true;
          continue;
        }
      }
      if(found.seasonPolicy && !pinned && !preview.completeSeason){
        if(preferSeasonPack && !fallbackPhase && !resumingReservation){
          if(sampleSweep && uncertainPackPhase && preview.shokoPreview==='exact' &&
              preview.episodeIds.length>1 && preview.episodeIds.every(id=>missingIds.includes(id)) &&
              !found.searchIncomplete && (!found.seasonPolicy.older || candidate.seeders>=5) &&
              !(await priorMiss?.(preview)))grades.set(candidateId(candidate),partial);
          continue;
        }
        if(found.searchIncomplete || (found.seasonPolicy.older && candidate.seeders<5)){
          trace('policy',candidate,found.searchIncomplete?'release_search_incomplete':'insufficient_seeders',[candidate.seeders]);
          continue;
        }
      }
      if (preview.episodeIds.some((id) => recoveredTargets.has(id)) &&
          preview.shokoPreview !== 'exact') continue;
      if (preferSeasonPack && !fallbackPhase && !resumingReservation &&
          missingIds.some((id) => !activeEpisodeIds.includes(id) && !preview.episodeIds.includes(id))) {
        continue;
      }
      if(!pinned&&control?.preference&&checkPreferredRelease){
        const durableAlternative=getPreferredFallback?.(requestId,preview.episodeIds,now(),true);
        if(!start && ordered.length<=maxPreflights && requireReleasePolicy && preferRegisteredCorrespondence &&
            !control.preference.strict && !recovery && !resumingReservation && !candidateGroup &&
            !boundChoices.size && !expiredFallback && !found.searchIncomplete && found.releaseState==='airing' &&
            preview.episodeIds.length===1)
          waitPeers.push({candidate,preview,index,prior:durableAlternative});
        if(durableAlternative&&assessRelease(durableAlternative.candidate).eligible&&strongerRequiredTier(durableAlternative.candidate,candidate)&&
            !sameFallback(durableAlternative,candidate,preview)){
          const waiting=checkPreferredRelease({requestId,...durableAlternative,releaseState:found.releaseState,nowMs:now()});
          if(waiting?.reason==='preferred_group_wait'){
            groupWait={...waiting,retryAtMs:Math.min(groupWait?.retryAtMs??Infinity,waiting.retryAtMs)};
            for(const id of durableAlternative.preview.episodeIds)deferredEpisodes.add(id);
            continue;
          }
        }
        // Waiting for a preferred group cannot authorize a lower-quality or
        // unhealthy release for the same episode. Independent episodes still
        // proceed through the bounded loop.
        if(deferredCandidates.some(prior=>prior.episodeIds.some(id=>preview.episodeIds.includes(id))&&
            strongerRequiredTier(prior.candidate,candidate)))continue;
        const waiting=checkPreferredRelease({requestId,candidate,preview,
          releaseState:found.releaseState,nowMs:now()});
        if(waiting?.state==='held'){
          if(waiting.reason!=='preferred_group_wait')return waiting;
          if(waiting.updatedSupply)refreshedFallback={candidate,preview};
          groupWait={...waiting,retryAtMs:Math.min(groupWait?.retryAtMs??Infinity,waiting.retryAtMs)};
          for(const id of preview.episodeIds)deferredEpisodes.add(id);
          deferredCandidates.push({candidate,episodeIds:preview.episodeIds});
          continue;
        }
      }
      if (!pinned && !control?.preference && !candidateGroup && !recovery && !resumingReservation) {
        if (!earlier) inspected.push({candidate,preview,index,untrimmed});
        if(requireReleasePolicy && preferRegisteredCorrespondence && !boundChoices.size && comparableHash(candidate) &&
            candidate.infoHash===preview.torrentHash?.toLowerCase())inspectedHashes.add(candidate.infoHash);
      }
      if (!pinned && preferShokoPreview && !uncertainPackPhase &&
          !(control?.preference&&found.releaseState==='airing'&&matchesPreferredGroup(candidate,control.preference.group))&&
          (preferRegisteredCorrespondence ? correspondenceLevel(preview)==='unknown' : preview.shokoPreview !== 'exact')) {
        const missed=await priorMiss?.(preview);
        if(inspected.at(-1)?.candidate===candidate)inspected.at(-1).missed=missed;
        if(sampleSweep && !resumingReservation && !candidateGroup && preview.completeSeason)
          grades.set(candidateId(candidate),preview.shokoPreview==='exact' && !preview.shokoPreviewConflict &&
            packGrade(preview,missed)===2?predicted:packGrade(preview,missed));
        const comparable=uncertainSelection && assessRelease(candidate).resolution===assessRelease(uncertainSelection.candidate).resolution &&
          preview.episodeIds.length===uncertainSelection.preview.episodeIds.length &&
          preview.episodeIds.every(id=>uncertainSelection.preview.episodeIds.includes(id));
        if (comparable && missed && !uncertainSelection.missed)continue;
        if (!uncertainSelection || (comparable && uncertainSelection.missed && !missed) ||
            (comparable && preferRegisteredCorrespondence && compareFilenameContext({candidate,preview,missed},uncertainSelection)<0) || compareReleases(candidate,
          uncertainSelection.candidate, { preferSeasonPack }) < 0) {
          uncertainSelection = { candidate, preview, index, packGroup: candidateGroup, missed };
        }
        continue;
      }
      if(sampleSweep && !uncertainPackPhase && preview.completeSeason && fullRegistration(preview))
        grades.set(candidateId(candidate),packGrade(preview));
      // Recheck the leading pack as well when the lower-resolution offer
      // was found on a later page. The saved grade cannot establish quality.
      if(sampleSweep && !uncertainPackPhase && fullRegistration(preview) &&
         consumed.some(id=>[2,predicted].includes(grades.get(id)) &&
           assessRelease(currentById.get(id)).resolution>assessRelease(candidate).resolution))continue;
      if (uncertainSelection && requireReleasePolicy &&
          !uncertainPackPhase) {
        if (strongerRequiredTier(uncertainSelection.candidate, candidate) &&
            !(preferRegisteredCorrespondence && fullRegistration(preview) &&
              assessRelease(uncertainSelection.candidate).resolution===assessRelease(candidate).resolution &&
              uncertainSelection.preview.episodeIds.length===preview.episodeIds.length &&
              preview.episodeIds.every(id=>uncertainSelection.preview.episodeIds.includes(id)))) {
          selected = uncertainSelection;
          nextIndex = uncertainSelection.index + 1;
          break;
        }
      }
      // Earlier preview pages may contain a stronger pack whose Shoko match
      // was uncertain. Do not let an exact but weaker pack win solely because
      // the stronger preview fell on the previous worker turn. The next
      // bounded uncertain-pack phase revisits those candidates and validates
      // them again before any submission.
      if (preferSeasonPack && preferShokoPreview && !uncertainPackPhase &&
          (preferRegisteredCorrespondence ? correspondenceLevel(preview)!=='unknown' : preview.shokoPreview === 'exact') && consumed.some((id) => {
            const prior = currentById.get(id);
            if (!prior) return false;
            return strongerRequiredTier(prior, candidate) && !(preferRegisteredCorrespondence &&
              fullRegistration(preview) && assessRelease(prior).resolution===assessRelease(candidate).resolution &&
              preview.episodeIds.length===missingIds.length && preview.episodeIds.every(id=>missingIds.includes(id)));
          })) continue;
      if (preferRegisteredCorrespondence && preferShokoPreview && !pinned &&
          !control?.preference && !candidateGroup && !recovery && !resumingReservation) {
        const rank = recognitionRank(preview);
        const missed=uncertainPackPhase && rank<2 && await priorMiss?.(preview);
        if(inspected.at(-1)?.candidate===candidate)inspected.at(-1).missed=missed;
        if (sampleSweep && uncertainPackPhase && preview.completeSeason && (!ranked ||
            ranked.preview.completeSeason && ranked.preview.episodeIds.length===preview.episodeIds.length &&
            preview.episodeIds.every(id=>ranked.preview.episodeIds.includes(id)))) {
          const entry={candidate,preview,index,rank,missed};
          finalists.push(entry);
          if(!ranked || comparePacks(entry,ranked)<0) ranked=entry;
          continue;
        }
        if (ranked) {
          if (ranked.preview.episodeIds.length !== preview.episodeIds.length ||
              !preview.episodeIds.every(id=>ranked.preview.episodeIds.includes(id))) break;
          if (rank<2 && ranked.rank<2 && Boolean(missed)!==Boolean(ranked.missed)){
            if(!missed)ranked={candidate,preview,index,rank,missed};
            continue;
          }
          if (ranked.rank===0 && !missed && cleanPackSample(preview)){
            ranked={candidate,preview,index,rank,missed};
            continue;
          }
          if (!fullRegistration(preview) && (compareReleaseRecognitionTier(ranked.candidate,candidate)<0 ||
              (rank===1 && !strongerPartialMatch({candidate,preview},ranked)))) continue;
          if(rank===0 && ranked.rank===0 && compareFilenameContext({candidate,preview,missed},ranked)<0){
            ranked={candidate,preview,index,rank,missed};
            continue;
          }
          if (rank < ranked.rank || (rank === ranked.rank &&
              (rank !== 1 || !strongerPartialMatch({candidate, preview}, ranked)))) continue;
        }
        if (rank === 2 || (uncertainPackPhase && rank < 3)) {
          ranked = { candidate, preview, index, rank, missed };
          continue;
        }
      }
      // Preserve a verified latest winner and the original inspection window.
      // Only fall back to an independently verified predecessor over a likely leader.
      if (earlier) {
        previousPeer ??= { candidate, preview, index };
        continue;
      }
      selected = { candidate, preview, packGroup: candidateGroup };
      break;
    }
    // Keep a previously missed pack as a fallback while another page can
    // still offer the same resolution. Revalidate the fallback on resume
    // within the normal budget and advance past the other inspected rows.
    if(!selected && ranked?.missed && uncertainPackPhase && requireReleasePolicy &&
       nextIndex-start>1 && nextIndex<ordered.length &&
       assessRelease(ordered[nextIndex]).resolution===assessRelease(ranked.candidate).resolution){
      const resume=order.slice();
      resume.splice(nextIndex-1,0,...resume.splice(ranked.index,1));
      return {...held('season_pack_search_pending'),nextCandidateOffset:nextIndex-1,
        nextCandidateFingerprint:fingerprint+':'+resume.join(',')+'|'};
    }
    const split=deferred ? order.indexOf(appendedOrder[0]) : -1;
    const recorded=disputed.size ? primaryIds.map(id=>disputed.get(id)??id) : primaryIds;
    const sweep=split>=0 ?
      order.slice(0,split).join(',')+'|'+order.slice(split).join(',') : recorded.join(',')+'|'+tailIds.join(',')+
      (grades.size?':'+primaryIds.map(id=>grades.get(id)??0).join(''):'');
    const cursor=fingerprint+':'+sweep;
    const completeInspection=!start && !transientFailure && !found.searchIncomplete && !found.remainingWindow &&
      !candidateWindow?.length && !recheck && finalists.length===ordered.length;
    if (!selected && previousPeer && !transientFailure && nextIndex===ordered.length) selected=previousPeer;
    if (!selected && ranked) {
      selected = completeInspection && finalists.length>1 && finalists.includes(ranked)
        ? chooseInspectedPack(finalists,ranked) : ranked;
      nextIndex = selected.index + 1;
    }
    if (!selected && uncertainSelection && (!preferSeasonPack || fallbackPhase)) {
      selected = uncertainSelection;
      nextIndex = uncertainSelection.index + 1;
    }
    // A preferred single can be inspected before the saved fallback loses
    // supply. Reconsider only a fully inspected set for that same episode.
    if(!selected && groupWait && refreshedFallback && !transientFailure &&
        waitPeers.length===ordered.length && waitPeers.length>1){
      const {candidate,preview}=refreshedFallback;
      const choice=waitPeers.find(peer=>matchesPreferredGroup(peer.candidate,control.preference.group));
      if(choice?.prior && sameFallback(choice.prior,candidate,preview) &&
         waitPeers.every(peer=>peer.preview.episodeIds[0]===preview.episodeIds[0] &&
           !strongerRequiredTier(peer.candidate,choice.candidate)) &&
         checkPreferredRelease({requestId,candidate:choice.candidate,preview:choice.preview,
            releaseState:found.releaseState,nowMs:now()})?.state==='ready'){
        selected=choice;
        nextIndex=choice.index+1;
      }
    }
    // A pending fallback keeps its original deadline. Check a matching
    // overflow page first only when the ordinary continuation fits.
    if(!selected && groupWait && found.remainingWindow && !transientFailure &&
        !found.searchIncomplete && nextIndex>=ordered.length && control?.preference &&
        !control.preference.strict && groupWait.retryAtMs>=now()+60_000)
      return {...exhausted('no_safe_release'),nextCandidateOffset:0};
    if(!selected&&groupWait)return {...groupWait,
      retryAtMs:transientFailure||nextIndex<ordered.length||missingIds.some(id=>!deferredEpisodes.has(id))?
        Math.min(groupWait.retryAtMs,now()+60_000):groupWait.retryAtMs,
      nextCandidateOffset:nextIndex<ordered.length?nextIndex:0,nextCandidateFingerprint:cursor};
    // A finished pack sweep must reach its next normal phase once the
    // bounded provider retry is spent; otherwise its failed pack is a permanent hold.
    const packRetrySpent = preferSeasonPack && !fallbackPhase &&
      nextIndex >= ordered.length && !qualityInspectionRetry.pending(request,now());
    if (!selected && transientFailure && !packRetrySpent) return { ...held('release_preflight_unavailable'),
      ...(fallbackRetry>now()+60000 && nextIndex>=ordered.length && !found.remainingWindow ? {retryAtMs:fallbackRetry}:{}),
      // Durable failure hints protect a later downgrade. Finish this bounded
      // sweep before retrying its prefix, so healthy later releases get a turn.
      nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
      nextCandidateFingerprint: cursor };
    if (!selected && preferSeasonPack && !fallbackPhase) {
      const exhausted = nextIndex >= ordered.length;
      const nextPhaseFingerprint = uncertainPackPhase || !preferShokoPreview ?
        fallbackFingerprint : uncertainPackFingerprint;
      const nextPhaseCursor=nextPhaseFingerprint+':'+sweep;
      return { ...held(exhausted ? uncertainPackPhase ?
        'season_pack_uncertain_complete' : 'season_pack_scan_complete' :
        'season_pack_search_pending'),
        nextCandidateOffset: nextIndex,
        nextCandidateFingerprint: exhausted ? nextPhaseCursor : cursor };
    }
    if (!selected) {
      if(disputed.size && nextIndex>=ordered.length && !transientFailure && !exceedsLegacyLimit){
        const window=found.remainingWindow??[found.mirrorWindowKey];
        const tail=window.includes(found.mirrorScope)?[]:[found.mirrorScope];
        const pending=[...disputed.values()].filter(id=>!window.includes(id));
        if(pending.length && window.length+tail.length+pending.length<=801)
          return {...held('candidate_window_exhausted'),remainingWindow:[...window,...tail,...pending],nextCandidateOffset:0};
      }
      return { ...(nextIndex>=ordered.length&&!transientFailure?exhausted:held)(exceedsLegacyLimit ? 'legacy_batch_limit_exceeded' : 'no_safe_release'),
        nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor };
    }
    if(requireReleasePolicy && preferRegisteredCorrespondence && preferShokoPreview &&
       !pinned && !control?.preference && !boundChoices.size && !recovery &&
       inspected.some(i=>i.candidate===selected.candidate) && !expiredFallback && !selected.packGroup && !found.searchIncomplete){
      // Beyond the original two- and three-choice cases, account for every
      // slot in this turn. Only positive coverage or active ownership can
      // explain a skipped offer. Never extend the scan to fill the set.
      const originalWindow = ordered.length<=4 && (inspected.length===2 ||
        inspected.length===3 && !start && !recheck && inspected.at(-1).index===ordered.length-1);
      const accountedWindow = !start && !recheck && inspected.length>=3 && ordered.length<=5 &&
        inspected.length+coveredOffers===ordered.length;
      // Cached predictions can fill the existing page without more reads.
      // Account for every slot. At the fresh limit, a single unseen tail
      // contributes neither evidence nor coverage to the five-way comparison.
      const fullPrefix = maxPreflights===5 && freshReads===maxPreflights &&
        ordered.length===maxPreflights+1 && inspected.length===maxPreflights &&
        inspected.every((entry,i)=>entry.index===i);
      const predictedWindow = !start && !recheck && inspected.length>=5 && ordered.length<=50 &&
        (inspected.length+coveredOffers===ordered.length || fullPrefix) &&
        inspected.every(({preview})=>preview.shokoPreview==='exact');
      // Cached packs can precede five fresh singles. Compare only the
      // visited prefix when each slot is either eligible or proved covered.
      // A skipped, failed or unvisited listing contributes no evidence.
      const visited=inspected.length+coveredOffers;
      const mixedWindow = !start && !recheck && ordered.length<=50 && maxPreflights===5 &&
        inspected.length>=2 && (visited===ordered.length || visited===cappedAt) &&
        (coveredSingle || inspected.some(({candidate,preview})=>
          preview.episodeIds.length===1 && !preview.activeEpisodeIds?.length && hasSingleEpisodeHint(candidate))) &&
        inspected.every(({preview})=>preview.shokoPreview==='exact');
      const preferred=preferRecognition(selected,inspected);
      if(preferred!==selected){
        selected={...preferred,comparisonReason:fullRegistration(preferred.preview)?'file evidence':'filename context'};
        nextIndex=preferred.index+1;
      }else if(stableAuto && preferSeasonPack && fallbackPhase && !transientFailure && !groupWait &&
          !request.monitorFuture && found.releaseState==='completed' && !found.remainingWindow &&
          !candidateWindow?.length && (originalWindow || accountedWindow || predictedWindow || mixedWindow)){
        const accounted = mixedWindow || (!start && !recheck && visited===ordered.length);
        const choice=residualPackChoice(selected,inspected,missingIds,accounted);
        if(choice!==selected){selected=choice;nextIndex=choice.index+1;}
      }
    }
    if(alternate && selected.candidate===alternate && !deferred && inspected.some(i=>i.candidate===alternate) &&
       !fullRegistration(selected.preview) && cappedAt>start+1 &&
       ordered.slice(cappedAt).some(competing)){
      const id=candidateId(alternate);
      return {...held('no_safe_release'),nextCandidateOffset:cappedAt-1,
        nextCandidateFingerprint:fingerprint+':'+order.filter(key=>key!==id).join(',')+'|'+id};
    }
    if(recovery?.probing)return held('transfer_in_progress');
    if(recovery && !pinned && found.searchIncomplete)return incomplete();
    // A failed alias/indexer query is not evidence that only a lower-quality
    // fallback exists. Retry the complete bounded search before downgrading.
    const exactExpiredFallback=expiredFallback&&
      selected.candidate.guid===expiredFallback.candidate.guid&&
      selected.candidate.indexerId===expiredFallback.candidate.indexerId&&
      selected.preview.torrentHash===expiredFallback.preview.torrentHash&&
      sameReleaseFiles(selected.preview.files,expiredFallback.preview.files);
    if (found.searchIncomplete === true && !exactExpiredFallback &&
        (publicRelease(selected.candidate).resolution??0) < 1080) {
      return { ...incomplete(), nextCandidateOffset: 0 };
    }
    if(requireReleasePolicy&&!pinned&&!boundChoices.size&&qualityInspectionRetry.protects(request,selected.candidate,selected.preview.episodeIds,now())) {
      return {...held('release_preflight_unavailable'),nextCandidateOffset:0,nextCandidateFingerprint:cursor};
    }
    let detail;
    try { detail = await loadDetail({ anidbId: request.anidbId, request }); }
    catch (error) { return heldAfter(error, 'detail_unavailable'); }
    if (detail?.state === 'busy') return held('metadata_reader_busy');
    if (!(isCompleteAniDbDetail(detail, request.anidbId) || hasExactRegularTarget(detail, request)) ||
        detail.kind !== request.kind || typeof detail.restricted !== 'boolean') {
      return held('detail_unavailable');
    }
    const currentIds = new Set(detail.episodes.map((episode) => episode.id));
    if (request.episodeIds.some((id) => !currentIds.has(id))) {
      return held('target_missing');
    }
    const selectedRequest = { ...request, episodeIds: selected.preview.episodeIds };
    let shortTarget;
    if (singleLetterTitle(selected.preview.identityTitle)) {
      let aliases;
      try { aliases = await releaseQueries({ anidbId: request.anidbId }); }
      catch (error) { return heldAfter(error, 'trusted_query_unavailable'); }
      shortTarget = singleLetterReleaseTarget(detail, selectedRequest, aliases, selected.candidate.title);
    }
    const registered = selected.preview.files.some(file => validRegisteredEd2k(file.registeredEd2k));
    const usesSavedSeasonScope = registered && selected.preview.episodeIds.length === 1 &&
      !canSearchRegisteredPack(savedRequest, detail) && detail.episodes.some(episode =>
        episode.id === selected.preview.episodeIds[0] && episode.type === 'Episode');
    const dispatchRequest = usesSavedSeasonScope ? savedRequest : request;
    const regularPack = registered && !canSearchRegisteredPack(dispatchRequest, detail);
    // A partition requires the original descriptor and fresh independent
    // installment evidence. The submission boundary re-derives it from both.
    const recheckAtSubmission = !registered && selected.preview.seasonPartition === true &&
      (selected.preview.shokoPreview === 'exact' || selected.preview.catalogueCaption === true) &&
      Array.isArray(selected.preview.mappingFiles);
    const freshPlan = recheckAtSubmission ? null : registered ? await planRegisteredCandidate({ request: selectedRequest, detail,
      prepared: { state: 'prepared_stopped', files: selected.preview.mappingFiles ?? selected.preview.files }, readRegisteredIdentity,
      regularPack })
      : shortTarget ? planSingleLetterEpisode(shortTarget, selected.preview.files) :
      await planWithStandaloneSpecialPrediction({ request: selectedRequest, detail,
      // An inferred sequence needs the full pack even when only a few files
      // were selected. Final submission re-reads the actual metainfo.
      prepared: { state: 'prepared_stopped',
        files: selected.preview.mappingFiles ?? selected.preview.files },
      releaseTitle: selected.candidate.title,
      trustedTitle: selected.preview.identityTitle ?? detail.title,
      allowTitleMetadataVariation: selected.preview.shokoPreview === 'exact' }, offlineLookup);
    if (registered && !freshPlan) return held('provider_unavailable');
    if (freshPlan?.reason === 'provider_unavailable') return freshPlan;
    if (!recheckAtSubmission && (freshPlan?.state !== 'planned_targets' ||
        JSON.stringify(freshPlan.episodeIds) !==
          JSON.stringify(selected.preview.episodeIds) ||
        JSON.stringify(freshPlan.plannedFiles) !==
          JSON.stringify(selected.preview.files))) {
      return { ...held('preflight_mapping_changed'), ...(!pinned ? {
        nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor,
      } : {}) };
    }
    let outcome;
    if (historyHash && selected.candidate!==ranked?.candidate && (readHistory()?.stamp!==latestRecord.stamp ||
        (selected===previousPeer && readHistory(true)?.stamp!==earlierRecord.stamp)))
      return held('preflight_mapping_changed');
    const finalist=found.refreshFinalist?{...selected.candidate}:selected.candidate;
    if(found.refreshFinalist){delete finalist.proxyUrl;delete finalist.proxyDescriptor}
    try { outcome = await submitCandidate({
      request: dispatchRequest,
      ...(recovery?{recovery}:{}),
      candidate: finalist, detail, ...(correction?{correctionHash:correction.hash}:{}),
      ...(found.seasonPolicy && !pinned && selected.preview.completeSeason ? {requireCompleteSeason:true} : {}),
      ...(requireReleasePolicy?{minimumSeeders:pinned && control.mode==='manual'?1:
        found.seasonPolicy?.older && !selected.preview.completeSeason?5:3}:{}),
      episodeIds: [...selected.preview.episodeIds],
      plannedFiles: selected.preview.files,
      ...(recheckAtSubmission ? { requireSeasonPartition: true } : {}),
      unsentReplacements:selected.preview.unsentReplacements??[],
      ...(selected.packGroup ? { packGroup: selected.packGroup } : {}),
      ...(selected.preview.activeEpisodeIds?.length ? { activeEpisodeIds: selected.preview.activeEpisodeIds } : {}),
      expectedHash: selected.preview.torrentHash.toLowerCase(),
      ...(selected.preview.searchQuery === undefined ? {} :
        { searchQuery: selected.preview.searchQuery }) }); }
    catch (error) { outcome = heldAfter(error, 'submit_unavailable'); }
    if(found.refreshFinalist && ['candidate_changed','release_not_eligible','untrusted_proxy'].includes(outcome?.reason))
      discoverCandidates.forgetSweep?.(requestId);
    trace('submit', selected.candidate, outcome?.reason ?? outcome?.state ?? 'submit_unavailable',
      [selected.preview.episodeIds.length, outcome?.attemptId ?? null,
       outcome?.safetyPhase ?? null, outcome?.safetyCause ?? null, selected.preview.episodeIds[0],
       ...(finalists.includes(selected)?comparisonFields(selected,finalists,true,recheck===candidateId(selected.candidate),completeInspection):
          inspected.some(i=>i.candidate===selected.candidate)?comparisonFields(selected,inspected,false,recheck===candidateId(selected.candidate)):[])]);
    // Keep the same alternative eligible after a temporary import fence.
    // An unsuccessful safety observation is not candidate rejection.
    if(recovery && outcome?.reason==='import_activity_unverified')return held('stall_import_unverified');
    if (outcome?.reason === 'submit_unavailable' && outcome.state === 'held') return outcome;
    if (outcome?.state === 'stopped_observed' && validId(outcome.attemptId)) {
      if(requireReleasePolicy&&!pinned)qualityInspectionRetry.resolve(request,selected.candidate);
      closePreferredWaits?.(requestId,selected.preview.episodeIds,now());
      if(pinned) consumeReleaseChoice?.(requestId,control.revision);
      // The attempt now owns its exact target. Keep the request's search
      // position moving so a Shoko hold for this episode cannot starve later
      // episodes. The ledger still prevents a second claim for that target.
      return { state: 'stopped_observed', attemptId: outcome.attemptId,
        nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor };
    }
    if (requireReleasePolicy && !pinned && outcome?.state === 'held' &&
        outcome.inspectionRetryable === true && transientInspectionFailure(outcome)) {
      const retry=qualityInspectionRetry.fail(request,selected.candidate,now());
      if(selected.candidate.siblingEpisodeId && !transientFailure && nextIndex>=ordered.length &&
          !qualityInspectionRetry.pending(request,now(),selected.candidate))
        return {...exhausted('no_safe_release'),nextCandidateOffset:0};
      return { ...held('release_preflight_unavailable'),
        ...(selected.candidate.siblingEpisodeId && outcome.reason==='provider_unavailable' && retry>now()+60000 && nextIndex>=ordered.length &&
            !found.remainingWindow ? {retryAtMs:retry}:{}),
        nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor };
    }
    if (requireReleasePolicy && !pinned && outcome?.state === 'held' &&
        outcome.inspectionRejected === true) {
      qualityInspectionRetry.resolve(request,selected.candidate);
      // A final negative for the last fallback completes this page. Do not
      // send its already inspected leaders back through the same sweep.
      if(selected.candidate.siblingEpisodeId && !transientFailure && nextIndex>=ordered.length &&
          !control?.preference && !recovery && !correction && finalists.length<=1)
        return {...exhausted('no_safe_release'),nextCandidateOffset:0};
      return { ...held('release_preflight_unavailable'),
        nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor };
    }
    if(retainFinalist && outcome?.state==='held' && outcome.reason==='shoko_metadata_missing'){
      const id=candidateId(selected.candidate);
      return {...held(outcome.reason),nextCandidateOffset:0,
        nextCandidateFingerprint:resumeKey(fingerprint,id)+':'+id};
    }
    // A replacement-only import fence is independent of first-time targets.
    // Yield one listing per paced claim. Never release a reservation, replay an
    // unknown send, consume a Manual choice or dispatch on the basis of a cursor.
    if (!pinned && outcome?.state === 'held' &&
        ['import_activity_unverified','replacement_scope_check_pending',
          'replacement_scope_unverified'].includes(outcome.reason)) {
      return { ...held(outcome.reason), nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor };
    }
    // This result is issued before any reservation or torrent dispatch. A
    // later candidate may cover another requested episode that is still
    // missing. An exhausted uncertain attempt also advances: the ledger
    // blocks another uncertain claim for its episode, while a disjoint later
    // episode can still be acquired. Provider-wide uncertainty retries here.
    if (outcome?.state === 'held' &&
        (outcome.reason === 'target_already_available' ||
          (outcome.reason === 'target_not_proven_unimported' &&
            selected.preview.episodeIds.includes(outcome.episodeId)) ||
          outcome.reason === 'candidate_rejected' ||
          outcome.reason === 'candidate_retired' ||
          outcome.reason === 'candidate_released' ||
          outcome.reason === 'candidate_hash_in_use' ||
          outcome.reason === 'compatible_transfer_pending' ||
          outcome.reason === 'torrent_claimed' || outcome.reason === 'candidate_claimed' ||
          outcome.reason === 'target_busy' ||
          outcome.reason === 'uncertain_attempt_exhausted' ||
          outcome.reason === 'target_not_proven_missing' &&
          selected.preview.episodeIds.includes(outcome.episodeId))) {
      const reason = ['torrent_claimed', 'candidate_claimed'].includes(outcome.reason) && pinned
        ? 'candidate_hash_in_use' : outcome.reason;
      return { ...held(reason),
        nextCandidateOffset: nextIndex < ordered.length ? nextIndex : 0,
        nextCandidateFingerprint: cursor };
    }
    if (!pinned && outcome?.state === 'held' && outcome.reason === 'torrent_changed' &&
        validId(outcome.reconcileAttemptId)) return { ...held(outcome.reason), reconcileAttemptId: outcome.reconcileAttemptId };
    return held(validReason(outcome?.reason) ? outcome.reason :
      'submit_unavailable');
  };
}
