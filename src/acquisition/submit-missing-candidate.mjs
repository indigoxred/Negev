import { advertisedSingle } from '../web/public/release-choice-fields.mjs';
import { correctionSeasonQueries } from './trusted-release-queries.mjs';
import { selectedReleasePolicy, streamedSubtitle, confirmsSubtitle, unnumberedRegistryTarget, registeredConjunction, conflictingSingleEpisode, selectedFileConflict } from './selected-file-evidence.mjs';
import { labelledClip } from './pack-bonus-name.mjs';
import {captionedInstallment,installmentHint} from './captioned-installment.mjs';
import {verifyParked,checkParkedChain} from './stall-observation.mjs';
import {continuationHint,continuousHint,planContinuous} from './continuous-cour.mjs';
import { matchesSharedChoice } from '../requests/request-group-ledger.mjs';
import { exclusiveSubtitleNames, selectedTorrentSubtitles } from './exclusive-subtitle-names.mjs';
import { transientInspectionFailure } from './quality-inspection-retry.mjs';
import { createReadDeadline } from './read-deadline.mjs';
import { MAX_ACQUISITION_VIDEOS, MAX_ACQUISITION_TARGETS, exceedsLegacyBatchLimit } from './torrent-file-limits.mjs';
import { verifyAbsoluteNumberingScope } from './absolute-numbering-scope.mjs';
import { prepareStoppedCandidate } from './prepare-stopped-candidate.mjs';
import { reserveMissingTargets } from './reserve-missing-targets.mjs';
import { confirmMissingTargets } from './confirm-missing-targets.mjs';
import { inspectRetainedPack, reconcileRetainedPack } from './retained-pack-observation.mjs';
import { checkAcquisitionAccess } from './acquisition-access.mjs';
import { confirmReplacementDownloader } from './confirm-replacement-downloader.mjs';
import { submitStoppedCandidate } from './submit-stopped-candidate.mjs';
import { isOptionalClip, torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { coversRegularSeason, hasExactRegularTarget, hasReleaseEditionConflict, matchesTrustedReleaseTitle, matchesSeasonLabelledTitle, planWithStandaloneSpecialPrediction, shortWorkSeasonCoordinateFiles } from './plan-torrent-targets.mjs';
import { hasSeasonPartitionCoordinates, mixedSeasonTitleHint, planSeasonPartition } from './season-partition.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { datedSeasonPlanTitle, packTitleConflict, retrievalSeason, searchSeason, courHints, trustedReleaseQueries, trustedIdentityTitles, trustedTargetedQueries, trustedPackQueries, seasonSearchHints, trustedResidualEpisodeQuery,
  trustedExtraRetrievalQueries } from './trusted-release-queries.mjs';
import { singleLetterReleaseTarget, planSingleLetterEpisode, verifySingleLetterEpisode } from './single-letter-release.mjs';
import { canVerifySharedListingAliases, checkRelatedInstallment, checkRelatedPackInstallment, hasSharedRelatedReleaseName, requestedSpecialTargets } from './related-installment-guard.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { basename } from 'node:path';
import { planPackBonuses } from './pack-bonus-plan.mjs';
import { planSharedRegisteredExtras } from './plan-shared-registered-extras.mjs';
import { refreshBonusOwnership } from './bonus-ownership.mjs';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { qbittorrentSessionCookie } from './qbittorrent-session-cookie.mjs';
import { canSearchRegisteredPack, canSearchRegisteredSingle, planRegisteredCandidate, validRegisteredEd2k, recheckRegisteredFile } from './registered-single-release.mjs';

function exactFilePlan(prepared, plannedFiles, episodeIds, allowOptionalClips, excludedVideoNames = []) {
  if (!Array.isArray(plannedFiles) || plannedFiles.length < 1 || plannedFiles.length > MAX_ACQUISITION_VIDEOS ||
      !Array.isArray(episodeIds) || episodeIds.length < 1 || episodeIds.length > MAX_ACQUISITION_TARGETS) return false;
  const plannedByName = new Map();
  const plannedTargets = new Set();
  for (const file of plannedFiles) {
    if (typeof file?.name !== 'string' || torrentFileKind(file.name) !== 'video' ||
        plannedByName.has(file.name.toLowerCase()) ||
        !Number.isSafeInteger(file.size) || file.size < 1 ||
        !Array.isArray(file.episodeIds) || file.episodeIds.length < 1) return false;
    plannedByName.set(file.name.toLowerCase(), file);
    for (const id of file.episodeIds) {
      if (!Number.isSafeInteger(id) || id < 1 || plannedTargets.has(id)) return false;
      plannedTargets.add(id);
    }
  }
  if (plannedTargets.size !== episodeIds.length ||
      episodeIds.some((id) => !plannedTargets.has(id))) return false;
  const videos = prepared.files.filter((file) =>
    torrentFileKind(file.name) === 'video' &&
    !excludedVideoNames.includes(file.name) &&
    !(allowOptionalClips && isOptionalClip(file.name) &&
      !plannedByName.has(file.name.toLowerCase())));
  if (videos.length !== plannedFiles.length || prepared.files.some((file) =>
    !['video', 'subtitle', 'passive'].includes(torrentFileKind(file.name)))) return false;
  return videos.every((file) => {
    const planned = plannedByName.get(file.name.toLowerCase());
    return planned?.name === file.name && planned.size === file.size;
  });
}

// Server-side controlled-acquisition boundary. The caller must have chosen
// the release and exact episode subset; a title match alone cannot do that.
// This prepares and submits only a stopped torrent. No bytes enter Shoko here.
export async function submitMissingCandidate({ request, recovery, candidate, minimumSeeders, requireCompleteSeason = false, detail, episodeIds,
  plannedFiles, activeEpisodeIds = [], expectedHash, correctionHash, searchQuery, releaseQueries = async () => [], unsentReplacements,
  readRelatedTitles, readStoryRelations, offlineLookup, loadDetail, readVideoExtensions, readBonusOwnership, readSharedBonusOwnership,
  readRegisteredIdentity, inspectCorrespondence,
  allowRestrictedBonuses = false, packGroup, requireSeasonPartition = false,
  readEvidence, readPublicCoverage, publicLibraryIds, ledger,
  renewQbittorrent, authorizeRequest,
  firstTimePolicy = 'strict', legacyCopy = false, now = Date.now, prowlarr, qbittorrent }) {
  let beforeReservation = true;
  const inspectionResult = result => {
    if (!beforeReservation || result?.state !== 'held') return result;
    if (transientInspectionFailure(result)) return { ...result, inspectionRetryable: true };
    if (['related_installment_mismatch', 'release_title_mismatch',
      'shoko_preview_wrong_identity', 'file_wrong_identity', 'invalid_metainfo', 'release_not_eligible',
      'ambiguous_or_unrequested_video'].includes(result.reason)) {
      return { ...result, inspectionRejected: true };
    }
    return result;
  };
  const held = reason => inspectionResult({ state: 'held', reason });
  if (!prowlarr || !qbittorrent || typeof now !== 'function' ||
      typeof releaseQueries !== 'function' ||
      (readRelatedTitles !== undefined && typeof readRelatedTitles !== 'function') ||
      (readStoryRelations !== undefined && typeof readStoryRelations !== 'function') ||
      (offlineLookup !== undefined && typeof offlineLookup !== 'function') ||
      (renewQbittorrent !== undefined && typeof renewQbittorrent !== 'function') ||
      !['strict', 'single_uncertain_attempt'].includes(firstTimePolicy) ||
      (expectedHash !== undefined &&
        (typeof expectedHash !== 'string' ||
        !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(expectedHash)))) {
    throw new TypeError('Invalid stopped acquisition configuration');
  }
  if (!(isCompleteAniDbDetail(detail, request?.anidbId) || hasExactRegularTarget(detail, request)) ||
      detail.kind !== request.kind) return held('detail_unavailable');
  if (typeof detail.restricted !== 'boolean') return held('restricted_or_unverified');
  if (plannedFiles?.some(file => labelledClip(file?.name))) return held('unsafe_or_unselected_file');
  // Direct callers snapshot before provider/absence awaits. Processor callers
  // supply their earlier observation, including an explicit empty snapshot:
  // a reservation created during preflight must still win its claim race.
  unsentReplacements??=ledger.inspectCandidateTargets?.({requestId:request.id,candidate,
    episodeIds:request.episodeIds})?.unsentReplacements??[];
  const catalogueIds = new Set(detail.episodes.map((episode) => episode.id));
  if (!Array.isArray(request.episodeIds) || request.episodeIds.length === 0 ||
      request.episodeIds.some((id) => !catalogueIds.has(id))) {
    return held('target_missing');
  }
  // Reconstruct a canonical query for legacy callers. Current preflights retain
  // their retrieval query, which must still be independently trusted below.
  const requiresRegistered = plannedFiles?.some(file => file.registeredEd2k !== undefined);
  if (detail.episodes.some(episode=>request.episodeIds.includes(episode.id) && episode.editionAlias===true) &&
      (!plannedFiles?.length || plannedFiles.some(file=>!validRegisteredEd2k(file.registeredEd2k)))) {
    return held('file_identity_unverified');
  }
  const regularPack = requiresRegistered && !canSearchRegisteredPack(request, detail);
  let aliases = [];
  let shortTarget;
  if (regularPack || searchQuery !== undefined || !trustedReleaseQueries(detail.title).length) {
    try { aliases = await releaseQueries({ anidbId: request.anidbId }); }
    catch { return held('trusted_query_unavailable'); }
    shortTarget = singleLetterReleaseTarget(detail, request, aliases, candidate?.title);
  }
  const alternate=correctionHash && correctionHash===expectedHash && requiresRegistered && episodeIds?.length===1
    ? correctionSeasonQueries(detail,aliases,releaseQueries) : [];
  let selectedQuery = shortTarget?.query ?? trustedReleaseQueries(detail.title)[0];
  if(candidate?.siblingEpisodeId && (!searchQuery || !expectedHash || !plannedFiles || !offlineLookup ||
      correctionHash || request.linkedExtraWork || request.preview || candidate.broadSourceQuery))
    return held('untrusted_release_query');
  if (searchQuery !== undefined) {
    if (typeof searchQuery !== 'string' || shortTarget && searchQuery !== shortTarget.query) {
      return held('untrusted_release_query');
    }
    // Shoko and the archive can capitalize the same AniDB title differently.
    // Keep the saved retrieval query verbatim for the exact candidate re-read.
    const queryKey = searchQuery.toLocaleLowerCase('en');
    const matchesQuery = query => query.toLocaleLowerCase('en') === queryKey;
    const trusted = [...trustedReleaseQueries(detail.title, aliases),...alternate];
    const targeted = Array.isArray(episodeIds) && episodeIds.some((id) => {
      const episode = detail.episodes.find((entry) => entry.id === id &&
        entry.type === 'Episode');
      return episode && (trustedTargetedQueries(detail.title, aliases, episode.number, searchSeason(detail,aliases,releaseQueries)).some(matchesQuery) ||
        trustedResidualEpisodeQuery(detail.title, aliases, episode.number)?.toLocaleLowerCase('en') === queryKey);
    });
    // Keep the actual retrieval term. Both its episode and the independent
    // file target must still belong to this open watch.
    const source=candidate?.siblingEpisodeId && request.kind==='series' && !recovery &&
      request.monitorFuture && !request.watchClosed && ['TV','TV Series','Web'].includes(detail.format) &&
      episodeIds?.length===1 && episodeIds[0]===candidate.siblingEpisodeId && request.episodeIds.includes(candidate.targetEpisodeId) &&
      candidate.targetedEpisode===false && candidate.sourceQuery===searchQuery &&
      detail.episodes.find(e=>e.type==='Episode' && e.id===candidate.targetEpisodeId);
    const target=source && detail.episodes.find(e=>e.type==='Episode' && e.id===candidate.siblingEpisodeId);
    const season=target && searchSeason(detail,aliases,releaseQueries);
    const hint=target && advertisedSingle(candidate.title);
    const sibling=target && target.id!==source.id && request.episodeIds.includes(target.id) &&
      !target.editionAlias && !source.editionAlias && hint && !hint.ambiguous && hint.episodeNumber===target.number &&
      hint.season===(season || retrievalSeason(detail.title,aliases) || 1) &&
      trustedTargetedQueries(detail.title,aliases,source.number,season).includes(searchQuery);
    if(candidate?.siblingEpisodeId && !sibling)return held('untrusted_release_query');
    if (!trusted.some(matchesQuery) && !targeted && !sibling &&
        searchQuery!==releaseQueries?.absoluteQuery?.(request,detail,aliases) &&
        ![...trustedPackQueries(detail.title, aliases, { saved: true }), ...seasonSearchHints(detail), ...courHints(detail.title,aliases),
          ...trustedExtraRetrievalQueries(detail, request, aliases)].some(matchesQuery)) {
      return held('untrusted_release_query');
    }
    selectedQuery = searchQuery;
  }
  if (!selectedQuery) return held('untrusted_release_query');
  const verifiedIdentity = [...trustedIdentityTitles(detail.title, aliases),...alternate]
    .find((query) => matchesTrustedReleaseTitle(candidate?.title, query));
  const matchedQuery = verifiedIdentity ??
    trustedReleaseQueries(detail.title, aliases)
      .find((query) => matchesTrustedReleaseTitle(candidate?.title, query)) ??
    trustedIdentityTitles(detail.title, aliases)
      .find((title) => matchesSeasonLabelledTitle(candidate?.title, title)) ?? shortTarget?.title;
  const continuous = !requiresRegistered && offlineLookup && candidate?.title &&
    (continuationHint(request,detail,aliases,candidate.title) ?? (!matchedQuery &&
    continuousHint(request,detail,aliases,candidate.title)));
  const partitionTitleHint = continuous?.title ?? (installmentHint(detail.title,candidate?.title) ? detail.title : null) ?? (!requiresRegistered && !matchedQuery && request.kind === 'series' && !request.monitorFuture && offlineLookup
    ? mixedSeasonTitleHint(candidate?.title, [detail.title, ...aliases]) : null);
  const identityQuery = matchedQuery ?? (!partitionTitleHint
    ? datedSeasonPlanTitle(request,detail,aliases,releaseQueries,candidate?.title) : undefined);
  if (!requiresRegistered && (!identityQuery && !partitionTitleHint || !verifiedIdentity && !offlineLookup)) {
    return held('release_title_mismatch');
  }
  if (typeof qbittorrent.verifyStagingRoot === 'function') {
    let staging;
    try { staging = await qbittorrent.verifyStagingRoot(); }
    catch { return held('staging_root_unverified'); }
    if (staging?.state !== 'verified_staging_root') {
      return held('staging_root_unverified');
    }
  }
  const prepared = await prepareStoppedCandidate({ ...prowlarr,
    query: selectedQuery, candidate, minimumSeeders, saveRoot: qbittorrent.saveRoot });
  if (prepared.state !== 'prepared_stopped') return inspectionResult(prepared);
  if (hasReleaseEditionConflict({ detail, releaseTitle: candidate.title, trustedTitles: aliases,
    files: [] })) {
    return held('related_installment_mismatch');
  }
  const torrentChanged = expectedHash !== undefined &&
    prepared.expected.hash.toLowerCase() !== expectedHash.toLowerCase();
  if ((requiresRegistered || requireSeasonPartition) && torrentChanged) {
    return held('preflight_torrent_changed');
  }
  if (episodeIds !== undefined && (!Array.isArray(episodeIds) || !episodeIds.length ||
      new Set(episodeIds).size !== episodeIds.length || episodeIds.some(id => !request.episodeIds.includes(id)))) {
    return held('file_plan_mismatch');
  }
  if (requiresRegistered && (!episodeIds?.length || plannedFiles.length !== episodeIds.length ||
      plannedFiles.some(file => !validRegisteredEd2k(file.registeredEd2k) || file.episodeIds?.length !== 1))) {
    return held('file_plan_mismatch');
  }
  const localRegular = request.kind==='series' && identityQuery && episodeIds?.length===1 &&
    detail.episodes.some(e=>e.id===episodeIds[0] && e.type==='Episode' && !e.editionAlias) &&
    prepared.files.filter(file=>torrentFileKind(file.name)==='video').length===1;
  if(candidate?.siblingEpisodeId && (!localRegular || !verifiedIdentity || prepared.files.length!==1 || requiresRegistered))
    return held('targeted_result_wrong_episode');
  const singleRegular = regularPack && localRegular;
  if (requiresRegistered && !singleRegular && !canSearchRegisteredSingle(request) &&
      prepared.files.filter(file => torrentFileKind(file.name) === 'video').length < 2) {
    return held('file_plan_mismatch');
  }
  let related;
  if (readRelatedTitles) {
    try { related = await readRelatedTitles({ anidbId: request.anidbId }); }
    catch { return held('related_title_unavailable'); }
  }
  if (regularPack) {
    const target=unnumberedRegistryTarget(request, detail, related, candidate.title, prepared.files);
    if (target!==undefined && target!==episodeIds[0]) return held('file_plan_mismatch');
    const evidence = { anidbId: request.anidbId, requestedTitle: detail.title,
      requestedAliases: aliases, related, releaseTitle: candidate.title,
      fileNames: (episodeIds.length === 1 ? plannedFiles : prepared.files.filter(file =>
        torrentFileKind(file.name) === 'video')).map(file => file.name) };
    const relation = checkRelatedInstallment(evidence);
    if (relation.reason === 'related_title_unavailable') return held(relation.reason);
    if (!canVerifySharedListingAliases(evidence) &&
        !((verifiedIdentity || singleRegular) && relation.state === 'related_title_clear')) {
      return held('related_installment_mismatch');
    }
  }
  let extensions;
  if(readVideoExtensions){try{extensions=await readVideoExtensions()}catch{/* Main extension checks remain at start. */}}
  if (packGroup?.shared && !packGroup.season && !requiresRegistered || requiresRegistered && packGroup?.extras?.length &&
      !packGroup.shared && !regularPack) return held('file_plan_mismatch');
  const captionPlan=!requiresRegistered && !shortTarget ? await captionedInstallment({readRelatedTitles,loadDetail,today:new Date(now()).toISOString().slice(0,10),releaseQueries,aliases,request:episodeIds ? {...request,episodeIds} : request,detail,
    releaseTitle:candidate.title,files:prepared.files,related,offlineLookup}) : null;
  if(captionPlan?.state==='held')return captionPlan;
  const mixedCoordinates = !requiresRegistered && hasSeasonPartitionCoordinates({ request, detail, files: prepared.files });
  const extraSelection = requiresRegistered ? undefined :
    (packGroup?.shared ? [] : packGroup?.extras) ?? (mixedCoordinates ? [] : undefined);
  const bonus = requiresRegistered || captionPlan ? { mainFiles: prepared.files, bonusFiles: [], skippedBonuses: [] }
    : await planPackBonuses({request,detail,files:prepared.files,related,offlineLookup,
    loadDetail,readStoryRelations,readRelatedTitles,releaseQueries,readOwnership:readBonusOwnership,allowRestricted:allowRestrictedBonuses,videoExtensions:extensions,
    requestedAliases:aliases,packExtras:extraSelection,omitUnselectedSeasonZero:mixedCoordinates});
  if (bonus.state === 'held') return inspectionResult(bonus);
  const mainPrepared={...prepared,files:bonus.mainFiles};
  // Re-derive the episode map from the fetched descriptor even when the
  // caller supplies a reviewed plan. Never trust submitted exclusions.
  const planInput = { request: episodeIds === undefined ? request : { ...request, episodeIds },
    detail, prepared: mainPrepared, releaseTitle: candidate.title, trustedTitle: identityQuery,
    allowTitleMetadataVariation: !verifiedIdentity, today: new Date(now()).toISOString().slice(0,10) };
  const seasonPartition = captionPlan ?? (!requiresRegistered && !shortTarget
    ? continuous ? await planContinuous({hint:continuous,
      readCourHistory:(id,ids)=>ledger.courHistory?.(request.id,id,ids,publicLibraryIds,now()),request:planInput.request,detail,prepared,related,
      readRelatedTitles,loadDetail,releaseQueries,offlineLookup}) :
      await planSeasonPartition({ input: planInput, allFiles: prepared.files, related, aliases, offlineLookup }) : null);
  if (seasonPartition?.state === 'held') return inspectionResult(seasonPartition);
  if ((requireSeasonPartition || partitionTitleHint) && !seasonPartition) return held('preflight_mapping_changed');
  const namedSingle = requiresRegistered && registeredConjunction(detail, related, candidate.title, plannedFiles, aliases, true);
  const mapped = requiresRegistered
    ? await planRegisteredCandidate({ request: { ...request, episodeIds }, detail, prepared, regularPack,
      readRegisteredIdentity: namedSingle && readRegisteredIdentity
        ? input => readRegisteredIdentity({...input,fresh:true}) : readRegisteredIdentity })
    : shortTarget ? planSingleLetterEpisode(shortTarget, prepared.files) :
    seasonPartition ?? await planWithStandaloneSpecialPrediction(planInput, offlineLookup);
  if (requiresRegistered && !mapped) return held('provider_unavailable');
  if (requiresRegistered && mapped.state === 'held') return inspectionResult(mapped);
  if (!requiresRegistered && !seasonPartition && !shortTarget &&
      packTitleConflict(detail,aliases,releaseQueries,candidate.title,mapped.plannedFiles,mainPrepared.files)) return held('release_title_mismatch');
  if (requireCompleteSeason && !coversRegularSeason(planInput, mapped,
      !seasonPartition && !requiresRegistered && !shortTarget)) return inspectionResult(held('preflight_mapping_changed'));
  if (requiresRegistered && hasReleaseEditionConflict({ detail, trustedTitles: aliases,
    files: mapped.plannedFiles })) return held('related_installment_mismatch');
  if(readRelatedTitles && !seasonPartition){
    const checked = await checkRelatedPackInstallment({ anidbId: request.anidbId,
      requestedTitle: detail.title, requestedAliases: aliases, related, releaseTitle: candidate.title,
      specialTargets: requestedSpecialTargets(detail, request.anidbId, request.episodeIds),
      fileNames: (requiresRegistered ? mapped.plannedFiles : mainPrepared.files.filter((file) =>
        torrentFileKind(file.name) === 'video')).map((file) => file.name) },
    { detail, requestedEpisodeIds: request.episodeIds, plan: mapped, offlineLookup });
    if (checked.state !== 'related_title_clear' &&
        !(requiresRegistered && checked.reason === 'related_installment_mismatch')) return inspectionResult(checked);
  }
  if (torrentChanged) return held('preflight_torrent_changed');
  const allowOptionalClips = !detail.episodes.some((episode) =>
    episode.type === 'Special' && request.episodeIds.includes(episode.id));
  if (mapped.state !== 'planned_targets') return episodeIds !== undefined && mapped.reason === 'no_requested_video' ? held('file_plan_mismatch') : mapped;
  if ((episodeIds !== undefined || plannedFiles !== undefined) &&
      !exactFilePlan(mainPrepared, plannedFiles, episodeIds, allowOptionalClips,
        mapped.excludedVideoNames)) return held('file_plan_mismatch');
  const selectedEpisodeIds = episodeIds ?? mapped.episodeIds;
  const anchor=!requiresRegistered && !seasonPartition && verifiedIdentity && prepared.files.length===1 &&
    streamedSubtitle(candidate.title,plannedFiles ?? mapped.plannedFiles);
  const streamed=anchor && confirmsSubtitle(anchor,request,detail,related,aliases,plannedFiles ?? mapped.plannedFiles,new Date(now()).toISOString().slice(0,10));
  if(streamed && torrentChanged)return held('preflight_torrent_changed');
  const conflict = selectedFileConflict({ streamed, registeredSingle:requiresRegistered && localRegular, detail, aliases, releaseQueries, candidate, related, rootName:prepared.rootName, files: plannedFiles ?? mapped.plannedFiles, partition: seasonPartition });
  if (conflict) return held(conflict);
  const selectedFiles = plannedFiles ?? mapped.plannedFiles;
  const policy=selectedReleasePolicy(request.kind,candidate.title,selectedFiles,candidate.selectionPolicy?.allowEnglishDub,candidate.selectionPolicy?.allowUhd);
  if(policy.state==='reject')return held(policy.reason);
  if (!requiresRegistered && !seasonPartition && conflictingSingleEpisode(detail, candidate.title, selectedFiles, prepared.files)) {
    return held('ambiguous_episode_numbering');
  }
  if (legacyCopy) {
    const retained = selectedFiles.map(file => file.name);
    const excluded = [
      ...(mapped.excludedVideoNames ?? []), ...bonus.skippedBonuses.map(file => file.name),
    ];
    const subtitles = selectedTorrentSubtitles(prepared.files,
      exclusiveSubtitleNames(prepared.files, excluded, retained));
    if (exceedsLegacyBatchLimit(selectedEpisodeIds, selectedFiles, subtitles)) {
      return held('legacy_batch_limit_exceeded');
    }
  }
  if (!exactFilePlan(mainPrepared, selectedFiles, selectedEpisodeIds,
    allowOptionalClips, mapped.excludedVideoNames)) return held('file_plan_mismatch');
  const mappedByName = new Map(mapped.plannedFiles.map(file => [file.name, file]));
  if (selectedFiles.some((file) => JSON.stringify([...file.episodeIds]
    .sort((a, b) => a - b)) !== JSON.stringify(mappedByName.get(file.name)?.episodeIds) ||
    file.registeredEd2k !== mappedByName.get(file.name)?.registeredEd2k)) {
    return held('file_plan_mismatch');
  }
  let sharedGroup, sharedPlan, sharedOwnership;
  if (!legacyCopy && expectedHash && typeof ledger.getSharedExtraPack === 'function' &&
      typeof readBonusOwnership === 'function' && (!packGroup || packGroup.packState === 'fallback')) {
    sharedGroup = ledger.getSharedExtraPack(request.id, now(), prepared.expected.hash.toLowerCase());
    sharedOwnership = readSharedBonusOwnership?.(sharedGroup?.extras) ?? readBonusOwnership;
    if (sharedGroup?.season && sharedGroup.extras.every(extra => extra.choice)) {
      const combined = await planPackBonuses({ request, detail, files: prepared.files, related, offlineLookup,
        loadDetail, readStoryRelations, readRelatedTitles, releaseQueries, readOwnership: sharedOwnership,
        allowRestricted: allowRestrictedBonuses, videoExtensions: extensions, requestedAliases: aliases,
        packExtras: sharedGroup.extras, omitUnselectedSeasonZero: mixedCoordinates }).catch(() => null);
      if (combined && combined.state !== 'held') {
        const files = combined.bonusFiles.flatMap(file => {
          const choice = sharedGroup.extras.find(extra => extra.anidbId === file.anidbId &&
            file.episodeIds.length === 1 && file.episodeIds[0] === extra.episodeId)?.choice;
          if (!choice) return [];
          const pinned = choice.file.registeredEd2k;
          const exact = pinned && !file.registeredEd2k ? { ...file, registeredEd2k: pinned } : file;
          return matchesSharedChoice(choice, exact) ? [exact] : [];
        });
        if (files.length) sharedPlan = { files, excludedVideoNames: [
          ...(mapped.excludedVideoNames ?? []), ...combined.skippedBonuses.map(file => file.name),
          ...combined.bonusFiles.map(file => file.name),
        ] };
      }
    } else if (sharedGroup && requiresRegistered && selectedFiles.length === 1) {
      sharedPlan = await planSharedRegisteredExtras({ group: sharedGroup, request, detail, prepared,
        primary: selectedFiles[0], related, aliases, extensions, offlineLookup, readRegisteredIdentity })
        .catch(() => held('provider_unavailable'));
      if (sharedPlan?.state === 'held') return held(sharedPlan.reason);
    }
  }
  if (!requiresRegistered && inspectCorrespondence) {
    const identity = await inspectCorrespondence({ anidbId: request.anidbId,
      torrentHash: prepared.expected.hash.toLowerCase(), files: selectedFiles }).catch(() => null);
    if (identity?.state === 'contradicted') return inspectionResult(held('file_wrong_identity'));
    if (identity?.state === 'unavailable') return held('provider_unavailable');
  }
  const absolute = mapped.numberingEvidence === 'complete_absolute_sequence';
  const scope = absolute ? await verifyAbsoluteNumberingScope({ anidbId:request.anidbId,
    offset:mapped.absoluteOffset, related, readRelatedTitles, loadDetail }) : null;
  const verifySelectedIdentity = !requiresRegistered && shortTarget ? () =>
    verifySingleLetterEpisode(offlineLookup, request.anidbId, selectedFiles[0]) : undefined;
  const sharedExtraName = (request.linkedExtraWork || ['OVA', 'OAD', 'ONA', 'Special', 'TV Special'].includes(detail.format)) &&
    hasSharedRelatedReleaseName(detail.title, aliases, related, candidate.title);
  const seasonalProofFiles = requiresRegistered || seasonPartition ? [] :
    shortWorkSeasonCoordinateFiles(detail, selectedFiles, candidate.title);
  const allFilenameProof = !!candidate?.siblingEpisodeId || sharedExtraName || !verifiedIdentity || absolute && scope.state !== 'scope_confirmed';
  if (verifySelectedIdentity) {
    const unverified = await verifySelectedIdentity();
    if (unverified) return inspectionResult(unverified);
  } else if (!requiresRegistered && !seasonPartition &&
      (allFilenameProof || streamed || seasonalProofFiles.length)) {
    if (typeof offlineLookup !== 'function') {
      return held(absolute && scope.reason === 'provider_unavailable' ? 'provider_unavailable' :
        absolute ? 'absolute_numbering_unverified' :
          seasonalProofFiles.length ? 'related_installment_mismatch' : 'release_title_mismatch');
    }
    const proofFiles = allFilenameProof || streamed ? selectedFiles : seasonalProofFiles;
    const budget = createReadDeadline();
    for (const file of proofFiles) {
      if (file.episodeIds.length !== 1) return held('release_title_mismatch');
      const filename = basename(file.name);
      let preview;
      try { preview = await budget.read(signal => offlineLookup({ filename }, signal)); }
      catch { return held('provider_unavailable'); }
      if (budget?.expired) return held('metadata_reader_busy');
      const evaluated = evaluateOfflinePreview(preview, { animeId: request.anidbId,
        episodeIds: file.episodeIds, filename });
      if(evaluated.reason==='provider_unavailable')return held('provider_unavailable');
      if (streamed && !allFilenameProof && !seasonalProofFiles.length && evaluated.reason==='offline_lookup_inconclusive')continue;
      if (evaluated.state !== 'accepted') {
        if (absolute && scope.reason === 'provider_unavailable' &&
            evaluated.state !== 'rejected') return held('provider_unavailable');
        return held(absolute ? 'absolute_numbering_unverified' :
          seasonalProofFiles.length ? 'related_installment_mismatch' : 'release_title_mismatch');
      }
    }
  }
  // An old Arr or manual torrent may own this exact hash. Check before a
  // durable target reservation so the request can inspect another candidate
  // instead of holding its episode for a collision it cannot resolve.
  const beforeReserve = expectedHash === undefined ? undefined : async () => {
    const desiredHash = prepared.expected.hash.toLowerCase();
    const predecessors = ledger.listCompletedClaimHashes?.({
      requestId: request.id, episodeIds: selectedEpisodeIds,
    }) ?? [];
    const retainedPredecessor = !legacyCopy && !packGroup && !sharedPlan && !bonus.bonusFiles.length &&
      request.kind==='series' && !predecessors.length ?
      ledger.inspectRetainedPack?.({requestId:request.id,candidate,torrentHash:desiredHash,
        episodeIds:selectedEpisodeIds,plannedFiles:selectedFiles,nowMs:now()}) : null;
    if(retainedPredecessor?.state==='retained_pack_already_reserved') {
      return {state:'ready',retainedTorrent:{evidence:retainedPredecessor.evidence,observedAtMs:now()}};
    }
    let registeredCurrent;
    if(predecessors.some(hash=>ledger.isNativePredecessor?.(hash))){
      const heldIdentity=await recheckRegisteredFile(request,selectedFiles,readRegisteredIdentity,
        check=>{registeredCurrent=check;});
      if(heldIdentity)return heldIdentity;
    }
    const queried = [...new Set([desiredHash, ...predecessors])];
    let sid = qbittorrent.sessionId;
    let fetchImpl = qbittorrent.fetchImpl;
    let response;
    const observeHashes = async (hashes) => {
      const url = new URL('/api/v2/torrents/info', qbittorrent.baseUrl);
      url.searchParams.set('hashes', hashes.join('|'));
      return fetchImpl(url, { method: 'GET', redirect: 'manual',
        headers: { Cookie: qbittorrentSessionCookie(sid),
          Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    };
    let observedAtMs;
    try {
      for (let offset = 0; offset < queried.length; offset += 16) {
        const hashes = queried.slice(offset, offset + 16);
        response = await observeHashes(hashes);
        if (response.status === 403 && renewQbittorrent) {
          await cancelResponseBody(response);
          const renewed = await renewQbittorrent(sid);
          if (renewed?.state !== 'authenticated' ||
              typeof renewed.sessionId !== 'string' ||
              typeof renewed.fetchImpl !== 'function') {
            return held('authentication_unavailable');
          }
          sid = renewed.sessionId;
          fetchImpl = renewed.fetchImpl;
          response = await observeHashes(hashes);
        }
        if (response.status !== 200) await cancelResponseBody(response);
        if (response.status === 403) return held('provider_http_403');
        if (response.status !== 200) return held('provider_unavailable');
        const existing = await readBoundedJson(response, 100_000);
        if (!Array.isArray(existing) || existing.some(item =>
          typeof item?.hash !== 'string' || !hashes.includes(item.hash.toLowerCase()))) {
          return held('provider_unavailable');
        }
        const [transfer, duplicate] = existing.filter(item => item.hash.toLowerCase() === desiredHash);
        if (transfer) {
          const compatible = !duplicate && transfer.category === 'negev' &&
            transfer.save_path === prepared.expected.savePath && transfer.auto_tmm === false &&
            transfer.force_start === false && (retainedPredecessor || ledger.canQueueExcludedTransfer?.({
              requestId: request.id, torrentHash: desiredHash, episodeIds: selectedEpisodeIds, plannedFiles:selectedFiles,
            }));
          if(compatible && retainedPredecessor && ['stoppedUP','pausedUP'].includes(transfer.state)) {
            const observed=await inspectRetainedPack({predecessor:retainedPredecessor,
              plannedFiles:selectedFiles,expectedFiles:prepared.files,expected:prepared.expected,
              baseUrl:qbittorrent.baseUrl,sessionId:sid,fetchImpl,
              saveRoot:qbittorrent.saveRoot,hostPath:qbittorrent.hostPath});
            if(observed.state==='retained_pack_observed'){
              return {state:'ready',retainedTorrent:{evidence:observed.evidence,observedAtMs:now()}};
            }
          }
          return held(compatible ? 'compatible_transfer_pending' : 'candidate_hash_in_use');
        }
        if (existing.length) return held('target_busy');
        observedAtMs ??= now();
      }
    } catch { return held('provider_unavailable'); }
    if (sharedPlan) {
      const fresh = await refreshBonusOwnership({ files: sharedPlan.files, readOwnership: sharedOwnership,
        requireKnown: true });
      if (fresh.state === 'held') return fresh;
      sharedPlan = fresh.files.length ? { files: fresh.files, excludedVideoNames: [...sharedPlan.excludedVideoNames,
        ...fresh.skipped.map(file => file.name)] } : null;
    }
    return { state: 'ready', absentTorrentHash: desiredHash, absentPredecessorHashes: predecessors, observedAtMs,
      ...(registeredCurrent ? {registeredCurrent} : {}) };
  };
  if(recovery && (legacyCopy || packGroup || sharedPlan || recovery.hash===prepared.expected.hash ||
    recovery.requestId!==request.id || selectedEpisodeIds.length!==recovery.episodeIds.length ||
    selectedEpisodeIds.some(id=>!recovery.episodeIds.includes(id))))return held('target_busy');
  let parkCause=40;
  const park=!recovery ? undefined : async alternative=>{
    if(await checkParkedChain(ledger,recovery.attemptId,qbittorrent))return null;
    return await verifyParked(recovery,qbittorrent,ledger,true,now,alternative,n=>{parkCause=n;})?recovery:null;
  };
  // Once reservation begins, held outcomes cannot release a quality fallback.
  beforeReservation = false;
  const reserved = await reserveMissingTargets({ request, candidate, episodeIds: selectedEpisodeIds, activeEpisodeIds,
    preparedHash:prepared.expected.hash,plannedFiles:selectedFiles,unsentReplacements,claimPreparedTorrent:true,
    readEvidence, readPublicCoverage, publicLibraryIds, ledger, firstTimePolicy, now, park, beforeReserve, authorizeRequest });
  if(reserved.reason==='stall_predecessor_changed')return {...reserved,safetyPhase:1,safetyCause:parkCause};
  if (!['reserved', 'existing'].includes(reserved.state)) return reserved.reason === 'import_activity_unverified'
    ? {...reserved, safetyPhase: 1} : reserved;
  // Once the stopped torrent is recorded, start/completion workers own it.
  // Replaying its manifest here cannot make progress after it has downloaded,
  // and must not pin an Airing request ahead of its other episodes.
  if (reserved.state === 'existing' && reserved.status === 'torrent_observed') {
    return held('target_busy');
  }
  // The final first-time evidence read can itself wait two minutes. Renew
  // only after it finishes, just before qBittorrent preflight and dispatch.
  let activeQbittorrent = qbittorrent;
  if (renewQbittorrent) {
    let fresh;
    try { fresh = await renewQbittorrent(qbittorrent.sessionId); }
    catch { return held('authentication_unavailable'); }
    if (fresh?.state !== 'authenticated' ||
        typeof fresh.sessionId !== 'string' ||
        typeof fresh.fetchImpl !== 'function') {
      return held(typeof fresh?.reason === 'string' &&
        /^[a-z][a-z0-9_]{0,79}$/.test(fresh.reason) ?
        fresh.reason : 'authentication_unavailable');
    }
    activeQbittorrent = { ...qbittorrent, sessionId: fresh.sessionId,
      fetchImpl: fresh.fetchImpl };
  }
  const nowMs = now();
  const bound = ledger.bindPreparedTorrent({ attemptId: reserved.attemptId,
    candidate, hash: prepared.expected.hash, nowMs });
  if (bound.state === 'held') return bound;
  const plan = ledger.recordFilePlan({ attemptId: reserved.attemptId,
    hash: prepared.expected.hash, plannedFiles: selectedFiles, nowMs });
  if (plan.state !== 'planned') return plan;
  if((continuous || mapped.catalogueCaption) && !ledger.rememberCaptionedRelease(reserved.attemptId,candidate.title))
    return held('related_installment_mismatch');
  const retained = ledger.getRetainedPack?.(reserved.attemptId);
  if(retained){
    const excluded=retained.after.filter((row,i)=>row[4]===0 &&
      ['video','subtitle'].includes(torrentFileKind(retained.before[i][1]))).map(row=>row[1]);
    const saved=ledger.recordTorrentSelection({attemptId:reserved.attemptId,hash:prepared.expected.hash,
      files:prepared.files,excludedFileNames:excluded,nowMs:now()});
    if(saved.state!=='selection_recorded') return saved;
    const storage=await ledger.operations?.sample();
    const access=await checkAcquisitionAccess(authorizeRequest,{attemptId:reserved.attemptId});
    if(access.state==='held') return access;
    const identity=await verifySelectedIdentity?.();
    if(identity) return identity;
    const intent=ledger.beginDispatch({storage,attemptId:reserved.attemptId,nowMs:now(),restricted:access.restricted,
      futureOnlyEvidence:access.futureOnlyEvidence});
    if(intent.state!=='dispatch_unknown') return intent;
    return reconcileRetainedPack({...activeQbittorrent,ledger,attemptId:reserved.attemptId,
      authorizeRequest,expected:prepared.expected,expectedFiles:prepared.files,now});
  }
  const predecessors = ledger.getPublishedReplacementPredecessors?.(reserved.attemptId) ?? [];
  const parkedChain=ledger.parkedPredecessors?.(reserved.attemptId)??[];
  const verifyReplacement = predecessors.length || reserved.historical || parkedChain.length ? async () => {
    let registeredCurrent;
    if(ledger.isNativeSuccessor?.(reserved.attemptId)){
      const heldIdentity=await recheckRegisteredFile(request,selectedFiles,readRegisteredIdentity,
        check=>{registeredCurrent=check;});
      if(heldIdentity)return heldIdentity;
    }
    const checked = await confirmMissingTargets({ request, episodeIds: selectedEpisodeIds,
      readEvidence, publicLibraryIds, now, safetyPhase:2,
      ...(parkedChain.length && ledger.getAttempt(reserved.attemptId)?.evidencePolicy==="first_time_permissive" ? {firstTimePolicy} : {}) });
    if (checked.state !== 'missing_confirmed') return checked.reason === 'import_activity_unverified'
      ? {...checked, safetyPhase: 2} : checked;
    if(parkedChain.length){
      const conflict=await checkParkedChain(ledger,reserved.attemptId,activeQbittorrent);
      if(conflict)return conflict;
    }
    return await confirmReplacementDownloader({ ...activeQbittorrent,
      hashes: [...predecessors, prepared.expected.hash] }) ?? (registeredCurrent ? {...checked,registeredCurrent} : checked);
  } : undefined;
  let selectedBonuses = ledger.getRecordedBonusPlan?.(reserved.attemptId);
  if (extraSelection && !packGroup?.shared && selectedBonuses?.files?.length) {
    const permitted = new Set(extraSelection.map(extra => `${extra.anidbId}:${extra.episodeId}`));
    if (selectedBonuses.files.some(file => file.episodeIds.length !== 1 ||
        !permitted.has(`${file.anidbId}:${file.episodeIds[0]}`))) return held('bonus_plan_mismatch');
  }
  if (sharedPlan && !selectedBonuses && typeof ledger.recordTorrentSelection === 'function') {
    const extras = sharedGroup.extras.filter(extra => sharedPlan.files.some(file => file.episodeIds[0] === extra.episodeId));
    const selected = ledger.recordTorrentSelection({ attemptId: reserved.attemptId,
      hash: prepared.expected.hash, files: prepared.files, nowMs: now(),
      groupPack: { requestId: request.id, groupId: sharedGroup.groupId, shared: true, bonusFiles: sharedPlan.files,
        requiredExtras: extras, expectedKeys: extras.map(extra => extra.key),
        excludableVideoNames: sharedPlan.excludedVideoNames } });
    if (selected.state === 'selection_recorded') {
      return submitStoppedCandidate({ ...activeQbittorrent, ledger, authorizeRequest, verifySelectedIdentity, verifyReplacement,
        attemptId: reserved.attemptId, candidate, prepared, nowMs: now(), now,
        plannedFileNames: [...selectedFiles, ...selected.bonusFiles].map(file => file.name),
        excludedFileNames: selected.excludedFileNames });
    }
    if (!['selected_extra_group_changed', 'release_preflight_unavailable'].includes(selected.reason)) return selected;
  }
  if (!selectedBonuses && typeof ledger.recordBonusPlan === 'function') {
    const fresh=await refreshBonusOwnership({files:bonus.bonusFiles,readOwnership:readBonusOwnership});
    selectedBonuses=ledger.recordBonusPlan({attemptId:reserved.attemptId,hash:prepared.expected.hash,files:fresh.files,nowMs:now()});
  }
  if(selectedBonuses?.state==='held')return selectedBonuses;
  let bonusFiles=selectedBonuses?.files??[];
  const selectedAnchor = ledger.isSelectedPackAnchor?.(request.id) === true;
  if (selectedAnchor && selectedBonuses) {
    bonusFiles = ledger.getBonusPlan(reserved.attemptId);
    if (packGroup?.packState === 'bound' && ledger.getAttempt(reserved.attemptId)?.status === 'reserved') {
      const fresh = await refreshBonusOwnership({ files: bonusFiles, readOwnership: readBonusOwnership,
        requireKnown: packGroup.shared === true });
      if (fresh.state === 'held') return fresh;
      if (fresh.skipped.length) {
        const excluded = ledger.excludeUnstartedBonuses({ attemptId: reserved.attemptId,
          names: fresh.skipped.map(file => file.name), nowMs: now(), requireReserved: true });
        if (excluded.state !== 'excluded') return excluded;
        bonusFiles = fresh.files;
      }
    }
  }
  const retainedVideos=[...selectedFiles,...bonusFiles].map(file=>file.name);
  const retainedNames=new Set(retainedVideos);
  const excludedVideos=[...new Set([...(mapped.excludedVideoNames??[]),
    ...(selectedAnchor ? ledger.getExcludedBonusPlan(reserved.attemptId).map(file => file.name) : []),
    ...bonus.skippedBonuses.map(file=>file.name),
    ...bonus.bonusFiles.filter(file=>!retainedNames.has(file.name)).map(file=>file.name)])]
    .filter(name => !retainedNames.has(name));
  const excludedSubtitles=exclusiveSubtitleNames(prepared.files,excludedVideos,retainedVideos);
  return submitStoppedCandidate({ ...activeQbittorrent, ledger, authorizeRequest, verifySelectedIdentity, verifyReplacement,
    attemptId: reserved.attemptId, candidate, prepared, nowMs:now(), now,
    plannedFileNames: [...selectedFiles,...bonusFiles].map((file) => file.name),
    excludedFileNames: [...excludedVideos,...excludedSubtitles] });
}
