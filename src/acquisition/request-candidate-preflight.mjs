import { correctionSeasonQueries } from './trusted-release-queries.mjs';
import { selectedReleasePolicy, streamedSubtitle, confirmsSubtitle, unnumberedRegistryTarget, registeredConjunction, conflictingSingleEpisode, hasSeriesBasenames, selectedFileConflict } from './selected-file-evidence.mjs';
import { labelledClip } from './pack-bonus-name.mjs';
import {captionedInstallment,installmentHint} from './captioned-installment.mjs';
import {absoluteFolderLabel,continuationHint,continuousHint,planContinuous} from './continuous-cour.mjs';
import { exclusiveSubtitleNames, selectedTorrentSubtitles } from './exclusive-subtitle-names.mjs';
import { createReadDeadline } from './read-deadline.mjs';
import { MAX_TORRENT_FILES, exceedsLegacyBatchLimit } from './torrent-file-limits.mjs';
import { verifyAbsoluteNumberingScope } from './absolute-numbering-scope.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { checkDirectStoryRelease, readLargeExactEpisode } from '../requests/story-extras.mjs';
import { prepareStoppedCandidate } from './prepare-stopped-candidate.mjs';
import { episodeNumbers, coversRegularSeason, hasReleaseEditionConflict, matchesTrustedReleaseTitle, matchesSeasonLabelledTitle, planWithStandaloneSpecialPrediction, shortWorkSeasonCoordinateFiles } from './plan-torrent-targets.mjs';
import { hasSeasonPartitionCoordinates, mixedSeasonTitleHint, planSeasonPartition } from './season-partition.mjs';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { datedSeasonPlanTitle, packTitleConflict, searchSeason, courHints, trustedReleaseQueries, trustedIdentityTitles, trustedTargetedQueries, trustedPackQueries, seasonSearchHints, trustedResidualEpisodeQuery,
  trustedExtraRetrievalQueries } from './trusted-release-queries.mjs';
import { singleLetterReleaseTarget, planSingleLetterEpisode } from './single-letter-release.mjs';
import { MAX_RELEASE_GUID_LENGTH } from './release-candidate-limits.mjs';
import { canVerifySharedListingAliases, checkRelatedInstallment, checkRelatedPackInstallment, hasSharedRelatedReleaseName, requestedSpecialTargets } from './related-installment-guard.mjs';
import { acceptsShokoVideo } from './shoko-video-extensions.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { basename } from 'node:path';
import { planPackBonuses, selectedPackCoverage } from './pack-bonus-plan.mjs';
import { selectMissingFiles } from './select-missing-files.mjs';
import { canSearchRegisteredPack, canSearchRegisteredSingle, planRegisteredCandidate } from './registered-single-release.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/request-candidate-preflight');
const validId = (value) => Number.isSafeInteger(value) && value > 0;

// Read-only review of one saved request and one exact Prowlarr candidate.
// This never sends the prepared FormData to qBittorrent and does not claim
// that the future downloaded bytes are registered with AniDB.
export async function previewRequestCandidate({ requestId, candidate, readCourHistory, onTitleGate, onCourProgress, onPreviewConflict,
  readRequest, loadDetail, readEpisode, releaseQueries = async () => [], includeFileListing = false,
  today,
  readRelatedTitles, readStoryRelations,
  readVideoExtensions, onDescriptor, onTitleHold, onTitleInputs, skipDescriptor, offlineLookup, offlineCache, inspectCorrespondence, refreshVerifiedHash, readRegisteredIdentity,
  coveredFolderEpisodeIds = [], verifiedAvailableEpisodeIds = [], registeredEpisodeIds, correctionHash, legacyAvailableEpisodeIds = [],
  readBonusOwnership, allowRestrictedBonuses = false, packExtras, legacyCopy = false,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxFilenamePreviewMs = 30_000, prepare = prepareStoppedCandidate } = {}) {
  let inspectedFiles;
  const held = reason => ({state:'held',reason,...(inspectedFiles?{inspectedFiles}:{})});
  const busy = () => ({ ...held('metadata_reader_busy'), readerBusy:true });
  if (!Number.isSafeInteger(maxFilenamePreviewMs) || maxFilenamePreviewMs < 1 || maxFilenamePreviewMs > 30_000) return held('invalid_preflight');
  if (typeof includeFileListing !== 'boolean') return held('invalid_preflight');
  if (!validId(requestId) || typeof readRequest !== 'function' ||
      typeof loadDetail !== 'function' || typeof prepare !== 'function' ||
      (today !== undefined && typeof today !== 'function') ||
      typeof releaseQueries !== 'function' || typeof pause !== 'function' ||
      (readRelatedTitles !== undefined && typeof readRelatedTitles !== 'function') ||
      (readStoryRelations !== undefined && typeof readStoryRelations !== 'function') ||
      (readVideoExtensions !== undefined && typeof readVideoExtensions !== 'function') ||
      (offlineLookup !== undefined && typeof offlineLookup !== 'function') ||
      (inspectCorrespondence !== undefined && typeof inspectCorrespondence !== 'function') ||
      (offlineCache !== undefined && !(offlineCache instanceof Map)) ||
      typeof candidate?.guid !== 'string' || !candidate.guid ||
      candidate.guid.length > MAX_RELEASE_GUID_LENGTH || !validId(candidate.indexerId) ||
      typeof candidate.title !== 'string' || !candidate.title.trim() ||
      candidate.title.length > 500 || !Number.isSafeInteger(candidate.size) ||
      candidate.size < 1) return held('invalid_preflight');
  let request;
  try { request = await readRequest(requestId); }
  catch (error) { return heldAfter(error, 'request_unavailable'); }
  if (request?.id !== requestId || request.status !== 'held' ||
      !validId(request.anidbId) || !['series', 'movie'].includes(request.kind) ||
      !Array.isArray(request.episodeIds) || request.episodeIds.length < 1 ||
      request.episodeIds.some((id) => !validId(id))) return held('request_missing');
  let detail, precheckedEpisodes = [];
  try {
    const { anidbId } = request;
    const narrow = !request.monitorFuture && request.kind === 'series' && request.episodeIds.length === 1;
    const first = today || narrow
      ? await loadDetail({ anidbId, page: 1, editionEpisodeIds:request.episodeIds }) : null;
    if (today && first?.state === 'details') {
      precheckedEpisodes = request.episodeIds.includes(candidate.targetEpisodeId)
        ? [candidate.targetEpisodeId] : request.episodeIds;
      const denied = await checkDirectStoryRelease({ detail: first, episodeIds: precheckedEpisodes,
        loadPage: loadDetail, readEpisode, today: today() });
      if (denied) return denied;
    }
    const exact = await readLargeExactEpisode({ anidbId, episodeId: request.episodeIds[0],
      first, readEpisode });
    detail = exact ?? await collectAniDbDetail({ anidbId,
      loadPage: input => input.page === 1 && first ? first : loadDetail({...input,editionEpisodeIds:request.episodeIds}) });
  }
  catch (error) { return heldAfter(error, 'detail_unavailable'); }
  if (detail.state === 'busy') return busy();
  if (detail.state !== 'details' || detail.kind !== request.kind ||
      typeof detail.restricted !== 'boolean') {
    return held('detail_unavailable');
  }
  const knownTargets = new Set(detail.episodes.map((episode) => episode.id));
  if (request.episodeIds.some((id) => !knownTargets.has(id))) {
    return held('target_missing');
  }
  let aliases;
  try { aliases = await releaseQueries({ anidbId: request.anidbId }); }
  catch { /* The canonical title can still be used. */ }
  const alternate=correctionHash && registeredEpisodeIds?.length===1
    ? correctionSeasonQueries(detail,aliases,releaseQueries) : [];
  const shortTarget = singleLetterReleaseTarget(detail, request, aliases, candidate.title);
  aliases ??= [];
  onTitleInputs?.(aliases,undefined,detail.title);
  const queries = [...trustedReleaseQueries(detail.title, aliases),...alternate];
  const packQueries = [releaseQueries?.absoluteQuery?.(request,detail,aliases),...trustedPackQueries(detail.title, aliases, { saved: true }), ...seasonSearchHints(detail), ...courHints(detail.title,aliases),
    ...trustedExtraRetrievalQueries(detail, request, aliases)];
  const verifiedIdentity = [...trustedIdentityTitles(detail.title, aliases),...alternate].find((query) =>
    matchesTrustedReleaseTitle(candidate.title, query));
  const matchedQuery = verifiedIdentity ?? queries.find((query) =>
    matchesTrustedReleaseTitle(candidate.title, query)) ?? queries.find(query =>
      matchesSeasonLabelledTitle(candidate.title, query)) ?? shortTarget?.title;
  const explicitEdition=detail.episodes.some(episode=>request.episodeIds.includes(episode.id) && episode.editionAlias===true);
  const exactEpisodeIds=registeredEpisodeIds ?? (explicitEdition ? request.episodeIds : undefined);
  const requireRegistered = exactEpisodeIds?.length > 0;
  const courTrace={stop:1}; // not eligible for continuous numbering
  const continuous = !requireRegistered && offlineLookup && candidate?.title &&
    (continuationHint(request,detail,aliases,candidate.title) ?? (!matchedQuery &&
    continuousHint(request,detail,aliases,candidate.title,courTrace)));
  const partitionTitleHint = continuous?.title ?? (installmentHint(detail.title,candidate?.title) ? detail.title : null) ?? (!matchedQuery && !requireRegistered && request.kind === 'series' && !request.monitorFuture && offlineLookup
    ? mixedSeasonTitleHint(candidate.title, [detail.title, ...aliases]) : null);
  const firstQuery = matchedQuery ?? (!partitionTitleHint
    ? datedSeasonPlanTitle(request,detail,aliases,releaseQueries,candidate.title) : undefined);
  const matchRegistered = !packExtras?.length && typeof readRegisteredIdentity === 'function' &&
    canSearchRegisteredPack(request, detail);
  const canProbeRegularPack = request.kind === 'series' && !request.monitorFuture && request.episodeIds.length > 1 &&
    request.episodeIds.length <= 30 && typeof readRegisteredIdentity === 'function';
  // Diagnostic only. Distinguish exact, alias, partition and unmatched probes.
  try { onTitleGate?.(continuous ? 5 : verifiedIdentity ? 1 : firstQuery ? 2 : partitionTitleHint ? 3 : 4,
    trustedIdentityTitles(detail.title,aliases).findIndex(t=>{
      const stem=t.replace(/\s+\((?:19|20)\d{2} [1-4](?: Cour|クール)\)$/iu,'');
      return stem!==t&&matchesTrustedReleaseTitle(candidate.title,stem);
    })+1,courTrace.stop); } catch {}
  if ((!firstQuery && !partitionTitleHint || !verifiedIdentity && !offlineLookup) && !includeFileListing && !matchRegistered &&
      !canProbeRegularPack) return held('release_title_mismatch');
  let sourceQuery = shortTarget?.query ?? matchedQuery ?? queries[0];
  if (!sourceQuery) return held('query_too_long');
  if (candidate.sourceQuery !== undefined) {
    if (typeof candidate.sourceQuery !== 'string' ||
        /[\x00-\x1f\x7f]/.test(candidate.sourceQuery)) {
      return held('untrusted_release_query');
    }
    if (candidate.targetEpisodeId !== undefined) {
      const target = detail.episodes.find((episode) =>
        episode.id === candidate.targetEpisodeId && episode.type === 'Episode');
      if (!target || !request.episodeIds.includes(target.id) ||
          ![...trustedTargetedQueries(detail.title, aliases, target.number, searchSeason(detail,aliases,releaseQueries)),
            trustedResidualEpisodeQuery(detail.title, aliases, target.number)].includes(candidate.sourceQuery)) {
        return held('untrusted_release_query');
      }
    } else if (!queries.includes(candidate.sourceQuery) &&
        !packQueries.includes(candidate.sourceQuery)) {
      return held('untrusted_release_query');
    }
    if (shortTarget && candidate.sourceQuery !== shortTarget.query) return held('untrusted_release_query');
    sourceQuery = candidate.sourceQuery;
  }
  const hasBroadMatch = candidate.broadSourceQuery !== undefined;
  if (hasBroadMatch && (!queries.includes(candidate.broadSourceQuery) &&
      !packQueries.includes(candidate.broadSourceQuery))) {
    return held('untrusted_release_query');
  }
  // Use the broad query for both inspection and final submission. The exact
  // file may legitimately satisfy only the Special subset of a mixed request.
  if (hasBroadMatch) sourceQuery = candidate.broadSourceQuery;
  const progress=(step,id)=>{try{onCourProgress?.(step,id);}catch{/* Diagnostic only. */}};
  if(continuous)progress(1);
  const numbering=skipDescriptor && JSON.stringify([detail.title,detail.format,detail.episodeCount,aliases,
    detail.episodes.map(e=>[e.id,e.type,e.number,e.title,e.airDate])]);
  if(skipDescriptor && candidate.infoHash && skipDescriptor(null,numbering))return held('single_already_owned');
  let prepared;
  let searchQuery = sourceQuery;
  try { prepared = await prepare({ query: sourceQuery, candidate }); }
  catch (error) { return heldAfter(error, 'torrent_preflight_unavailable'); }
  if (prepared?.state === 'held' && prepared.reason === 'candidate_changed') {
    for (const query of [...new Set([...queries,
      ...trustedExtraRetrievalQueries(detail, request, aliases)])].filter(value => value !== sourceQuery)) {
      try { await pause(1_000); }
      catch (error) { return heldAfter(error, 'torrent_preflight_unavailable'); }
      try { prepared = await prepare({ query, candidate }); }
      catch (error) { return heldAfter(error, 'torrent_preflight_unavailable'); }
      if (prepared?.state === 'prepared_stopped') {
        searchQuery = query;
        break;
      }
      if (prepared?.reason !== 'candidate_changed') break;
    }
  }
  if (prepared?.state !== 'prepared_stopped') {
    if (prepared?.state === 'busy') return busy();
    return held(prepared?.reason ?? 'torrent_preflight_unavailable');
  }
  // Only this digest can be submitted for an authorized correction. Reject
  // unrelated opaque descriptors before any registration or prediction.
  if(correctionHash !== undefined && prepared.expected?.hash?.toLowerCase()!==correctionHash)
    return held('preflight_torrent_changed');
  // Diagnostics only. Parsed regular coordinates describe labels, never coverage.
  // 1 title gate, 2 planner, 3 pack label, 4 source, 5 year, 6 member stem,
  // 7 required exact prediction. Zero counts with >50 videos mean unsampled.
  const titleHold=(phase,result=held('release_title_mismatch'),prediction)=>{
    if(onTitleHold && result.reason==='release_title_mismatch')try{
      const videos=prepared.files.filter(f=>torrentFileKind(f.name)==='video');
      const numbers=[];
      let named=0;
      if(videos.length<=50)for(const file of videos){
        const parsed=episodeNumbers(basename(file.name));
        if(parsed?.type==='Episode'&&parsed.numbers.length===1)numbers.push(parsed.numbers[0]);
        if(queries.some(identityTitle=>hasSeriesBasenames({identityTitle,files:[file]})))named++;
      }
      onTitleHold(phase,numbers.length,new Set(numbers).size,numbers.length?Math.min(...numbers):0,
        numbers.length?Math.max(...numbers):0,named,prediction==='exact'?1:prediction==='uncertain'?2:0);
    }catch{ /* Optional evidence cannot affect the decision. */ }
    return result;
  };
  if(onDescriptor)try{
    const videos=prepared.files.filter(file=>torrentFileKind(file.name)==='video');
    const single=videos.length===1;
    const parsed=single?episodeNumbers(basename(videos[0].name)):null;
    // Optional seventh field for a sole video lacking a regular scalar.
    // Parser categories only. A checksum-shaped suffix cannot prove identity.
    let shape;
    if(single){
      if(!parsed) shape=3; // conflicting or unsupported syntax
      else if(parsed.type==='Special') shape=2;
      else if(parsed.type==='Unnumbered') shape=/^\d{1,4}\s+\[[a-f0-9]{8}\]\.\w+$/i.test(basename(videos[0].name))?4:1;
      else if(parsed.numbers.length>1) shape=5;
    }
    onDescriptor(prepared.files.length,videos.length,
      prepared.files.filter(file=>torrentFileKind(file.name)==='subtitle').length,prepared.totalBytes,
      parsed?.type==='Episode'&&parsed.numbers.length===1?parsed.numbers[0]:0,
      Number(single&&queries.some(identityTitle=>hasSeriesBasenames({identityTitle,files:videos}))),
      ...(shape?[shape]:[]));
  }catch{ /* Optional counts cannot affect eligibility. */ }
  if(skipDescriptor && prepared.files?.length===1){
    if(skipDescriptor(prepared,numbering))return held('single_already_owned');
  }
  if(continuous)progress(2);
  if (hasReleaseEditionConflict({ detail, releaseTitle: candidate.title, trustedTitles: aliases,
    files: [] })) {
    return held('related_installment_mismatch');
  }
  if (includeFileListing && Array.isArray(prepared.files) && prepared.files.length <= MAX_TORRENT_FILES) {
    inspectedFiles = prepared.files.map(file => ({name:file.name,size:file.size,type:torrentFileKind(file.name)}));
  }
  if ((!firstQuery && !partitionTitleHint || !verifiedIdentity && !offlineLookup) && !matchRegistered && !canProbeRegularPack) {
    return titleHold(1);
  }
  let extensions;
  if (readVideoExtensions) {
    try { extensions = await readVideoExtensions(); } catch (error) { return heldAfter(error, 'shoko_settings_unavailable'); }
    if (extensions?.state === 'busy') return busy();
    if (extensions?.state !== 'extensions') return held('shoko_settings_unavailable');
  }
  let related;
  if (readRelatedTitles) {
    try { related = await readRelatedTitles({ anidbId: request.anidbId }); }
    catch (error) { return heldAfter(error, 'related_title_unavailable'); }
    if (related?.state === 'busy') return busy();
    onTitleInputs?.(aliases,related);
  }
  const shortExtra = request.linkedExtraWork || ['OVA', 'OAD', 'ONA', 'Special', 'TV Special'].includes(detail.format);
  const sharedExtraName = shortExtra && hasSharedRelatedReleaseName(detail.title, aliases, related, candidate.title);
  // Scope the selected dates to uncovered regulars only on a broad arc
  // pack. The planner still validates every sibling, path and roster row.
  const range=coveredFolderEpisodeIds.length && absoluteFolderLabel.exec(candidate.title);
  const captionRequest=range && !request.monitorFuture && ['TV','TV Series'].includes(detail.format) &&
    Number.isSafeInteger(detail.episodeCount) && +range[4]-range[3]+1>detail.episodeCount &&
    request.episodeIds.every(id=>detail.episodes.some(e=>e.type==='Episode' && e.id===id))
    ? {...request,episodeIds:request.episodeIds.filter(id=>!coveredFolderEpisodeIds.includes(id))}
    : request;
  const captionPlan=!requireRegistered && !shortTarget ? await captionedInstallment({readRelatedTitles,loadDetail,today:today?.(),releaseQueries,aliases,maxElapsedMs:maxFilenamePreviewMs,request:captionRequest,detail,
    releaseTitle:candidate.title,files:prepared.files,related,offlineLookup,offlineCache:offlineCache??=new Map()}) : null;
  if(captionPlan?.state==='held')return titleHold(2,captionPlan);
  const mixedCoordinates = hasSeasonPartitionCoordinates({ request, detail, files: prepared.files });
  let bonus = captionPlan ? {mainFiles:prepared.files,bonusFiles:[],skippedBonuses:[]} : await planPackBonuses({ request, detail, files: prepared.files, related,
    offlineLookup, loadDetail, readStoryRelations, readRelatedTitles, releaseQueries, readOwnership: readBonusOwnership,
    allowRestricted: allowRestrictedBonuses, videoExtensions: extensions, requestedAliases: aliases,
    packExtras: packExtras ?? (mixedCoordinates ? [] : undefined), omitUnselectedSeasonZero: mixedCoordinates });
  const mainPrepared = { ...prepared, files: bonus.mainFiles ?? [] };
  if (offlineLookup) offlineCache ??= new Map();
  const planInput = { request, detail, prepared: mainPrepared,
    releaseTitle: candidate.title, trustedTitle: firstQuery,
    allowTitleMetadataVariation: !verifiedIdentity };
  const seasonPartition = captionPlan ?? (bonus.state !== 'held' && !shortTarget && !requireRegistered
    ? continuous ? await planContinuous({hint:continuous,readCourHistory,progress, request,detail,prepared,related,
      readRelatedTitles,loadDetail,releaseQueries,offlineLookup,offlineCache,maxElapsedMs:maxFilenamePreviewMs}) : await planSeasonPartition({ input: planInput, allFiles: prepared.files, related, aliases,
      offlineLookup, offlineCache, maxElapsedMs: maxFilenamePreviewMs }) : null);
  const partitionHold = seasonPartition?.state === 'held'
    ? { ...seasonPartition, ...(inspectedFiles ? { inspectedFiles } : {}) } : null;
  const plannedPartition = seasonPartition?.state === 'planned_targets' ? seasonPartition : null;
  if (partitionTitleHint && !seasonPartition) return titleHold(2);
  if (partitionHold && ((!matchRegistered && !canProbeRegularPack) ||
      !['provider_unavailable', 'metadata_reader_busy', 'offline_lookup_inconclusive',
        'related_installment_mismatch'].includes(partitionHold.reason))) return titleHold(2,partitionHold);
  let plan = bonus.state === 'held' ? bonus : shortTarget ? planSingleLetterEpisode(shortTarget, prepared.files) :
    plannedPartition ?? await planWithStandaloneSpecialPrediction(planInput, offlineLookup, offlineCache);
  let relatedResult;
  let regularPack = false;
  if (readRelatedTitles && !plannedPartition && bonus.state !== 'held' &&
      mainPrepared.files.some(file => torrentFileKind(file.name) === 'video')) {
    const relationEvidence = { anidbId: request.anidbId,
      requestedTitle: detail.title, requestedAliases: aliases, related, releaseTitle: candidate.title,
      specialTargets: requestedSpecialTargets(detail, request.anidbId, request.episodeIds),
      fileNames: mainPrepared.files.filter((file) =>
        torrentFileKind(file.name) === 'video').map((file) => file.name) };
    relatedResult = await checkRelatedPackInstallment(relationEvidence,
    { detail, requestedEpisodeIds: request.episodeIds, plan, offlineLookup,
      offlineCache, maxElapsedMs: maxFilenamePreviewMs });
    regularPack = canProbeRegularPack && !canSearchRegisteredPack(request, detail) &&
      bonus.mainFiles.length === prepared.files.length &&
      (relatedResult.reason === 'related_installment_mismatch' && canVerifySharedListingAliases(relationEvidence) ||
        requireRegistered && verifiedIdentity && checkRelatedInstallment(relationEvidence).state === 'related_title_clear');
  }
  const packOwned = request.packOwnedEpisodeIds ?? [];
  const registeredScope = { ...request, episodeIds: request.episodeIds.filter(id =>
    !packOwned.includes(id) && !verifiedAvailableEpisodeIds.includes(id) &&
    (!exactEpisodeIds || exactEpisodeIds.includes(id))) };
  // A complete season request must not lose an independently provable
  // single merely because another regular episode remains outstanding.
  const unnumbered = canProbeRegularPack && !regularPack && !matchRegistered &&
    !packExtras?.length && !partitionHold && !partitionTitleHint && !shortTarget &&
    !plannedPartition && !bonus.bonusFiles?.length && !bonus.skippedBonuses?.length &&
    plan.reason==='ambiguous_or_unrequested_video' && verifiedIdentity &&
    relatedResult?.state==='related_title_clear' &&
    unnumberedRegistryTarget(request, detail, related, candidate.title, prepared.files);
  const probeId=unnumbered && registeredScope.episodeIds.includes(unnumbered) &&
    (candidate.targetEpisodeId===undefined || candidate.targetEpisodeId===unnumbered) ? unnumbered : undefined;
  if(probeId) regularPack=true;
  const namedSingle = canProbeRegularPack && !regularPack && !matchRegistered && verifiedIdentity &&
    !packExtras?.length && !partitionHold && !partitionTitleHint && !plannedPartition &&
    !bonus.bonusFiles?.length && !bonus.skippedBonuses?.length &&
    relatedResult?.state==='related_title_clear' && plan.state==='planned_targets' &&
    plan.episodeIds.length===1 && prepared.files.length===1 &&
    registeredConjunction(detail,related,candidate.title,plan.plannedFiles,aliases,true);
  if(namedSingle && (!registeredScope.episodeIds.includes(plan.episodeIds[0]) ||
      candidate.targetEpisodeId!==undefined && candidate.targetEpisodeId!==plan.episodeIds[0]))
    return held('file_plan_mismatch');
  const regularResidual = canProbeRegularPack && !canSearchRegisteredPack(request, detail) &&
    (!unnumbered || probeId!==undefined) &&
    verifiedIdentity && related?.state === 'related_titles' && registeredScope.episodeIds.length === 1 &&
    detail.episodes.some(episode => episode.id === registeredScope.episodeIds[0] && episode.type === 'Episode') &&
    (requireRegistered || plan.state !== 'planned_targets' ||
      !plan.episodeIds.includes(registeredScope.episodeIds[0]));
  regularPack ||= Boolean(regularResidual);
  const singleRegular = firstQuery && !packExtras?.length && !plannedPartition &&
    request.kind==='series' && plan.state==='planned_targets' && plan.episodeIds.length===1 &&
    registeredScope.episodeIds.includes(plan.episodeIds[0]) && plan.plannedFiles.length===1 &&
    prepared.files.filter(file=>torrentFileKind(file.name)==='video').length===1 &&
    detail.episodes.some(e=>e.id===plan.episodeIds[0] && e.type==='Episode' && !e.editionAlias) &&
    (!relatedResult || relatedResult.state==='related_title_clear') && typeof readRegisteredIdentity==='function';
  if (singleRegular && (namedSingle || requireRegistered && exactEpisodeIds.length===1)) regularPack=true;
  const canUseRegisteredPlan = regularPack || matchRegistered && (canSearchRegisteredSingle(request) ||
    prepared.files.filter(file => torrentFileKind(file.name) === 'video').length > 1);
  const registration = canUseRegisteredPlan && registeredScope.episodeIds.length && !bonus.bonusFiles?.length &&
    (requireRegistered || namedSingle || regularResidual || plan.state !== 'planned_targets' || !verifiedIdentity || sharedExtraName ||
      shortWorkSeasonCoordinateFiles(detail, plan.plannedFiles ?? [], candidate.title).length > 0 ||
      relatedResult && relatedResult.state !== 'related_title_clear')
    ? await planRegisteredCandidate({ request: registeredScope, detail, prepared, readRegisteredIdentity,
      targetEpisodeId: namedSingle ? plan.episodeIds[0] : probeId ?? (hasBroadMatch ? undefined : candidate.targetEpisodeId), regularPack }) : null;
  const registrationUnavailable = registration?.state === 'held' && registration.reason === 'provider_unavailable';
  if (registration?.state === 'held' && (!registrationUnavailable || requireRegistered || namedSingle ||
      regularResidual || plan.state !== 'planned_targets' ||
      relatedResult && relatedResult.state !== 'related_title_clear')) {
    return held(registration.reason);
  }
  // A registry outage can defer a registry-backed mapping. A viable ordinary
  // plan still gets its own independent title and episode checks below.
  let registered = registrationUnavailable ? null : registration;
  if (partitionHold && !registered) return titleHold(2,partitionHold);
  if (requireRegistered && !registered) {
    return held(!canUseRegisteredPlan && relatedResult?.reason ? relatedResult.reason : 'provider_unavailable');
  }
  if (registered) {
    const target=unnumberedRegistryTarget(request, detail, related, candidate.title, prepared.files);
    if (target!==undefined && target!==registered.episodeIds[0]) return held('file_plan_mismatch');
    if (hasReleaseEditionConflict({ detail, trustedTitles: aliases, files: registered.plannedFiles })) {
      return { ...held('related_installment_mismatch'), ...(inspectedFiles ? { inspectedFiles } : {}) };
    }
    const registeredEvidence = { anidbId: request.anidbId,
      requestedTitle: detail.title, requestedAliases: aliases, related, releaseTitle: candidate.title,
      fileNames: registered.plannedFiles.map(file => file.name) };
    const registeredRelation = readRelatedTitles && checkRelatedInstallment(registeredEvidence);
    if (registeredRelation?.reason === 'related_title_unavailable') {
      return held('related_title_unavailable');
    }
    if (regularResidual && registeredRelation.state !== 'related_title_clear' &&
        !canVerifySharedListingAliases(registeredEvidence)) return held('related_installment_mismatch');
    plan = registered;
    bonus = { mainFiles: prepared.files, bonusFiles: [], skippedBonuses: [] };
  }
  else if (relatedResult && relatedResult.state !== 'related_title_clear') return {...relatedResult,...(inspectedFiles?{inspectedFiles}:{})};
  if (plan.state !== 'planned_targets') {
    if (plan.reason === 'video_budget_exceeded' && !mainPrepared.files.some(file => torrentFileKind(file.name) === 'video')) {
      return held('no_requested_video');
    }
    return titleHold(2,{...plan,...(inspectedFiles?{inspectedFiles}:{})});
  }
  const policy=selectedReleasePolicy(request.kind,candidate.title,plan.plannedFiles??[],candidate.selectionPolicy?.allowEnglishDub,candidate.selectionPolicy?.allowUhd);
  if(policy.state==='reject')return held(policy.reason);
  if (plan.plannedFiles?.some(file => labelledClip(file?.name))) return held('unsafe_or_unselected_file');
  if (!registered && !plannedPartition && !shortTarget &&
      packTitleConflict(detail,aliases,releaseQueries,candidate.title,plan.plannedFiles,mainPrepared.files)) return titleHold(3);
  const completeSeason = coversRegularSeason(planInput, plan, !plannedPartition && !registered && !shortTarget);
  const partitioned = plan.episodeIds.some(id => packOwned.includes(id));
  if (partitioned) {
    const remainder = selectMissingFiles(plan.plannedFiles, plan.episodeIds, packOwned);
    if (remainder.state !== 'missing_files') return held('target_already_owned');
    plan = { ...plan, episodeIds: remainder.episodeIds, plannedFiles: remainder.files,
      excludedVideoNames: [...(plan.excludedVideoNames ?? []), ...remainder.excludedFiles.map(file => file.name)] };
  }
  const anchor=!registered && !plannedPartition && verifiedIdentity && prepared.files.length===1 &&
    streamedSubtitle(candidate.title,plan.plannedFiles);
  const streamed=anchor && confirmsSubtitle(anchor,request,detail,related,aliases,plan.plannedFiles,today?.() ?? new Date().toISOString().slice(0,10));
  if (streamed && !offlineLookup)return held('provider_unavailable');
  let memberConflict=6;
  const checkMember = () => selectedFileConflict({ streamed, registeredSingle:Boolean(registered && singleRegular), onTitleConflict:code=>{memberConflict=code;}, detail, aliases, releaseQueries, candidate, related, rootName:prepared.rootName, files: plan.plannedFiles, partition: plannedPartition });
  let conflict = checkMember();
  if (conflict && plan.plannedFiles.length>1) return titleHold(memberConflict,held(conflict));
  plan.excludedSubtitleNames=exclusiveSubtitleNames(prepared.files,
    [...(plan.excludedVideoNames??[]),...bonus.skippedBonuses.map(file=>file.name)],
    [...plan.plannedFiles,...bonus.bonusFiles].map(file=>file.name));
  const subtitles = selectedTorrentSubtitles(prepared.files, plan.excludedSubtitleNames);
  if (legacyCopy) {
    // Keep the exact full descriptor mapping in the preview. Count only
    // separate files that the worker would actually download with this proof.
    const available = new Set(legacyAvailableEpisodeIds);
    const excluded = plan.plannedFiles.filter(file => file.episodeIds.every(id => available.has(id)));
    const retained = plan.plannedFiles.filter(file => !excluded.includes(file));
    const selectedSubtitles = selectedTorrentSubtitles(subtitles, exclusiveSubtitleNames(subtitles,
      excluded.map(file => file.name), retained.map(file => file.name)));
    const retainedIds = retained.flatMap(file => file.episodeIds);
    if (retained.length && exceedsLegacyBatchLimit(retainedIds, retained, selectedSubtitles)) {
      return held('legacy_batch_limit_exceeded');
    }
  }
  const sibling=candidate.siblingEpisodeId && request.monitorFuture && !request.watchClosed &&
    !request.preview && !hasBroadMatch && candidate.targetedEpisode===false &&
    candidate.targetEpisodeId!==candidate.siblingEpisodeId && request.episodeIds.includes(candidate.siblingEpisodeId) &&
    plan.episodeIds.length===1 && plan.episodeIds[0]===candidate.siblingEpisodeId && plan.plannedFiles.length===1;
  if (candidate.targetEpisodeId !== undefined && !hasBroadMatch &&
      !plan.episodeIds.includes(candidate.targetEpisodeId) && !sibling) {
    return held('targeted_result_wrong_episode');
  }
  // A broad release can add targets beyond the listing's episode hint.
  // Validate every such target before returning an eligible receipt.
  if (today) {
    const additional = plan.episodeIds.filter(id => !precheckedEpisodes.includes(id));
    if (additional.length) {
      const denied = await checkDirectStoryRelease({ detail, episodeIds: additional,
        loadPage: loadDetail, readEpisode, today: today() });
      if (denied) return held(denied.reason);
    }
  }
  if (readVideoExtensions) {
    if (plan.plannedFiles.some((file) =>
      !acceptsShokoVideo(file.name, extensions))) {
      return held('shoko_video_format_unsupported');
    }
  }
  const seasonalProofNeeded = new Set(shortWorkSeasonCoordinateFiles(detail, plan.plannedFiles, candidate.title).map(file => file.name));
  let shokoPreview, shokoPreviewConflict, filenameBudgetExpired = false, filenameProviderUnavailable = false;
  if (offlineLookup && !registered) {
    const verdicts = [], predictionOffsets = [];
    const budget = createReadDeadline(maxFilenamePreviewMs);
    for (const file of plan.plannedFiles) {
      const filename = basename(file.name);
      if (!Array.isArray(file.episodeIds) || file.episodeIds.length !== 1 ||
          filename.length > 255) {
        verdicts.push('uncertain');
        continue;
      }
      let result = offlineCache?.get(filename);
      if (!result && !filenameProviderUnavailable) {
        try { result = await budget.read(signal => offlineLookup({ filename }, signal)); }
        catch { result = { status: 0 }; }
        if (result?.state !== 'busy') offlineCache?.set(filename, result);
      }
      if (result?.state === 'busy') { offlineCache?.delete(filename); return busy(); }
      const verdict = evaluateOfflinePreview(result, {
        animeId: request.anidbId, episodeIds: file.episodeIds, filename });
      if(streamed && verdict.state!=='accepted' && verdict.reason!=='offline_lookup_inconclusive')
        return held(verdict.state==='rejected'?'shoko_preview_wrong_identity':'provider_unavailable');
      if(verdict.reason==='provider_unavailable')filenameProviderUnavailable=true;
      if (verdict.reason === 'invalid_offline_evidence' && shortExtra) {
        return held('provider_unavailable');
      }
      if (verdict.state === 'rejected') {
        const ref=result.release.CrossReferences[0];
        try {
          onPreviewConflict?.([request.anidbId,file.episodeIds[0],ref.AnidbAnimeID,ref.AnidbEpisodeID]);
        } catch { /* Diagnostics must never change eligibility. */ }
        // A filename guess is weaker than an independently verified release.
        // Bind the full digest through submission, Start and handoff.
        if (singleRegular && !registration && !hasReleaseEditionConflict({
          detail, trustedTitles: aliases, files: [file], releaseTitle:candidate.title })) {
          const exact=await planRegisteredCandidate({request:registeredScope,detail,prepared,
            targetEpisodeId:file.episodeIds[0],regularPack:true,readRegisteredIdentity});
          if(exact?.state==='held')return held(exact.reason);
          if(exact?.state==='planned_targets'){
            registered=exact;
            plan.plannedFiles=exact.plannedFiles;
            if (conflict) conflict=checkMember();
            verdicts.push('conflicting_prediction');
            break;
          }
        }
        // Offline Importer can subtract a prequel's Specials maximum from
        // absolute regular numbering. Its filename-only guess is not file
        // identity. Only an independently complete absolute pack can expose
        // this as uncertain; different anime and invalid evidence still fail.
        const predictedId=result.release?.CrossReferences?.[0]?.AnidbEpisodeID;
        const predicted=detail.episodes.find(e=>e.id===predictedId&&e.type==='Episode');
        const expected=detail.episodes.find(e=>e.id===file.episodeIds[0]&&e.type==='Episode');
        const selfCheck=predicted?evaluateOfflinePreview(result,{
          animeId:request.anidbId,episodeIds:[predicted.id],filename}):null;
        if(plan.numberingEvidence!=='complete_absolute_sequence'||!verifiedIdentity||
            !expected||selfCheck?.state!=='accepted'||predicted.number>=expected.number) {
          return held('shoko_preview_wrong_identity');
        }
        predictionOffsets.push(predicted.number-expected.number);
        verdicts.push('conflicting');
      } else {
        if (verdict.state === 'accepted') {
          predictionOffsets.push(0);
          seasonalProofNeeded.delete(file.name);
        }
        verdicts.push(verdict.state==='accepted'?'exact':'uncertain');
      }
    }
    filenameBudgetExpired = budget?.expired === true;
    if(verdicts.includes('conflicting')) {
      // Contradictory predictions are a real conflict. Too few predictions
      // during an outage are incomplete evidence, not a permanent rejection.
      if(new Set(predictionOffsets).size!==1) return held('shoko_preview_wrong_identity');
      if(predictionOffsets.length<2) return held(filenameBudgetExpired ? 'metadata_reader_busy' :
        filenameProviderUnavailable ? 'provider_unavailable' : 'shoko_preview_wrong_identity');
      shokoPreviewConflict='absolute_number_offset';
    }
    shokoPreview = verdicts.every((value) => value === 'exact')
      ? 'exact' : 'uncertain';
  }
  if (!registered && seasonalProofNeeded.size) {
    return held(filenameBudgetExpired ? 'metadata_reader_busy' :
      filenameProviderUnavailable || registrationUnavailable ? 'provider_unavailable' : 'related_installment_mismatch');
  }
  if (sharedExtraName && !registered && shokoPreview !== 'exact') {
    return titleHold(7,held(filenameProviderUnavailable || registrationUnavailable ? 'provider_unavailable' : 'release_title_mismatch'),shokoPreview);
  }
  if (plan.numberingEvidence === 'complete_absolute_sequence' && shokoPreview !== 'exact') {
    const scope = await verifyAbsoluteNumberingScope({ anidbId:request.anidbId,
      offset:plan.absoluteOffset, related, readRelatedTitles, loadDetail });
    if (scope.state !== 'scope_confirmed') {
      // A temporary filename-provider failure is not evidence that this
      // otherwise complete sequence is wrong. Reuse the bounded quality
      // retry; independently verified offsets still pass immediately.
      return held(filenameBudgetExpired ? 'metadata_reader_busy' :
        filenameProviderUnavailable || scope.reason === 'provider_unavailable' ? 'provider_unavailable' : 'absolute_numbering_unverified');
    }
  }
  if (conflict) return titleHold(memberConflict,held(conflict),shokoPreview);
  if (!registered && !plannedPartition && conflictingSingleEpisode(detail, candidate.title, plan.plannedFiles, prepared.files)) {
    return held('ambiguous_episode_numbering');
  }
  if (!registered && !verifiedIdentity && shokoPreview !== 'exact' && !plannedPartition?.catalogueCaption) {
    return titleHold(7,held(filenameBudgetExpired ? 'metadata_reader_busy' :
      filenameProviderUnavailable || registrationUnavailable ? 'provider_unavailable' : 'release_title_mismatch'),shokoPreview);
  }
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(prepared.expected?.hash) ||
      !Number.isSafeInteger(prepared.totalBytes) || prepared.totalBytes < 1 ||
      !['v1', 'v2', 'hybrid'].includes(prepared.version)) {
    return held('invalid_metainfo');
  }
  // Missing optional corroboration cannot extend a different episode's
  // query. It is not a durable identity conflict or a new search mandate.
  if(candidate.siblingEpisodeId && shokoPreview!=='exact')
    return held(filenameBudgetExpired?'metadata_reader_busy':filenameProviderUnavailable?'provider_unavailable':'offline_lookup_inconclusive');
  if(candidate.siblingEpisodeId && (!sibling || prepared.files.length!==1 || registered ||
      !verifiedIdentity || candidate.sourceQuery!==searchQuery))
    return held('targeted_result_wrong_episode');
  let correspondence;
  if (inspectCorrespondence) {
    try {
      correspondence = await inspectCorrespondence({ anidbId: request.anidbId,
        ...(refreshVerifiedHash===prepared.expected.hash.toLowerCase()?{freshPrior:true}:{}),
        torrentHash: prepared.expected.hash.toLowerCase(), files: plan.plannedFiles,
        filenamePrediction: shokoPreview === 'exact' });
    } catch { /* Enrichment is optional; a provider failure is not a rejection. */ }
    if (correspondence?.state === 'contradicted') return held('file_wrong_identity');
    if (correspondence?.state === 'unavailable') return held('provider_unavailable');
    correspondence ??= { state: 'unknown', files: plan.plannedFiles.map((file) =>
      ({ name: file.name, size: file.size, state: 'unknown' })) };
  }
  return { state: 'preflight', requestId, anidbId: request.anidbId,
    // Hydration can replace the canonical display title before submission.
    // Retain the independently checked identity and exact retrieval query.
    searchQuery, ...(registered || continuous && plannedPartition ? {} : { identityTitle: firstQuery ?? partitionTitleHint }),
    ...(plannedPartition?.catalogueCaption ? {catalogueCaption:true} : {}),
    torrentHash: prepared.expected.hash.toLowerCase(),
    ...(shokoPreview ? { shokoPreview } : {}),
    ...(shokoPreviewConflict ? { shokoPreviewConflict } : {}),
    ...(correspondence ? { correspondence } : {}),
    version: prepared.version, totalBytes: prepared.totalBytes,
    episodeIds: plan.episodeIds, files: plan.plannedFiles,
    ...(completeSeason?{completeSeason:true}:{}),
    ...(plannedPartition ? { seasonPartition: true } : {}),
    ...(request.linkedExtraWork ? { packOwnedEpisodeIds: packOwned } : {}),
    ...(regularPack && registered || partitioned || plan.numberingEvidence !== undefined ? {
      mappingFiles: (registered ? prepared.files : mainPrepared.files).filter(file => torrentFileKind(file.name) === 'video')
        .map(file => ({ name: file.name, size: file.size })),
    } : {}),
    ...(bonus.bonusFiles.length || bonus.skippedBonuses.length ?
      { bonusFiles: bonus.bonusFiles, skippedBonuses: bonus.skippedBonuses } : {}),
    ...(packExtras ? { extraCoverage: selectedPackCoverage(packExtras, bonus.bonusFiles) } : {}),
    subtitles: subtitles.map(({ name, size }) => ({ name, size })),
    filesToExclude: prepared.files.filter((file) =>
      torrentFileKind(file.name) === 'passive' ||
      plan.excludedVideoNames?.includes(file.name) ||
      plan.excludedSubtitleNames?.includes(file.name) ||
      bonus.skippedBonuses.some(b=>b.name===file.name)).map((file) => ({
      name: file.name, size: file.size })),
    registeredInAniDb: false, downloadStarted: false };
}
