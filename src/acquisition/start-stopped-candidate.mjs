import { selectedReleasePolicy, streamedSubtitle, confirmsSubtitle, unnumberedRegistryShape, unnumberedRegistryTarget, registeredConjunction, conflictingSingleEpisode,contradictsCatalogueSeason} from './selected-file-evidence.mjs';
import { checkImportDestination } from './import-destination.mjs';
import { storageMatches } from './staging-save-path.mjs';
import { labelledClip } from './pack-bonus-name.mjs';
import {continuationHint,continuousHint,planContinuous} from './continuous-cour.mjs';
import {captionedInstallment} from './captioned-installment.mjs';
import {checkParkedChain} from './stall-observation.mjs';
import { hasBlockedReleaseGroup } from './blocked-release-group.mjs';
import { matchesTrustedReleaseTitle, matchesSeasonLabelledTitle, hasReleaseEditionConflict, shortWorkSeasonCoordinateFiles } from './plan-torrent-targets.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { posix } from 'node:path';
import { checkedPublicCoverage } from './checked-public-coverage.mjs';
import { selectMissingFiles } from './select-missing-files.mjs';
import { recoverTorrentSelection } from './recover-torrent-selection.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { checkAcquisitionAccess, recheckSelectedAcquisitionAccess } from './acquisition-access.mjs';
import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { refreshBonusOwnership } from './bonus-ownership.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readBoundedJson, cancelResponseBody } from '../http/bounded-response.mjs';
import { observeRetainedPack, parkOwnedRetainedPack, verifyRetainedPackPaths } from './retained-pack-observation.mjs';
import { observeStoppedManifest } from './observe-stopped-manifest.mjs';
import { evaluateStagingMountIsolation } from './staging-mount-isolation.mjs';
import { matchesStagingSavePath } from './staging-save-path.mjs';
import { confirmMissingTargets } from './confirm-missing-targets.mjs';
import { recheckRegisteredFile } from './registered-single-release.mjs';
import { confirmReplacementDownloader } from './confirm-replacement-downloader.mjs';
import { checkRelatedInstallment, checkSelectedBonusInstallment, requestedSpecialTargets, shortSpecialCoordinate } from './related-installment-guard.mjs';
import { createReadDeadline } from './read-deadline.mjs';
import { exceedsLegacySubtitleLimit } from './torrent-file-limits.mjs';
import { acceptsShokoVideo } from './shoko-video-extensions.mjs';
import { correctionSeasonQueries, trustedIdentityTitles, trustedReleaseQueries, datedSeasonPlanTitle, singleLetterTitle, trustedSingleLetterTitle } from './trusted-release-queries.mjs';
import { matchesSingleLetterFile, verifySingleLetterEpisode } from './single-letter-release.mjs';
import { qbittorrentSessionCookie, validQbittorrentSessionId } from
  './qbittorrent-session-cookie.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/start-stopped-candidate');

// A one-send start boundary. Completion and AniDB identity are separate later
// gates; a successful HTTP response alone is never evidence of either.
export async function startStoppedCandidate(options) {
  const {
  ledger, attemptId, expected, hostPath, inspectMounts, realpathImpl, authorizeRequest,
  verifyStagingRoot, saveRoot,
  baseUrl, sessionId, readRequest, readEvidence, readPublicCoverage, publicLibraryIds,
  readRelatedTitles, loadDetail, releaseQueries, readVideoExtensions, readBonusOwnership, offlineLookup, inspectCorrespondence, readRegisteredIdentity,
  retireSatisfiedPack, legacyCopy = false,
  now = Date.now, fetchImpl = fetch, renewQbittorrent, timeoutMs = 10_000,
} = options;
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid qBittorrent URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash ||
      !matchesStagingSavePath(expected, { saveRoot }) || expected.category !== 'negev' ||
      !validQbittorrentSessionId(sessionId) ||
      !Number.isSafeInteger(attemptId) || attemptId < 1 ||
      typeof now !== 'function' || typeof readRequest !== 'function' ||
      typeof readEvidence !== 'function' ||
      (readRelatedTitles !== undefined && typeof readRelatedTitles !== 'function') ||
      (loadDetail !== undefined && typeof loadDetail !== 'function') ||
      (releaseQueries !== undefined && typeof releaseQueries !== 'function') ||
      (readVideoExtensions !== undefined && typeof readVideoExtensions !== 'function') ||
      (offlineLookup !== undefined && typeof offlineLookup !== 'function') ||
      !Array.isArray(publicLibraryIds) || publicLibraryIds.length < 1 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      (typeof verifyStagingRoot !== 'function' &&
        (typeof inspectMounts !== 'function' || typeof realpathImpl !== 'function')) ||
      typeof fetchImpl !== 'function' || typeof ledger?.beginStart !== 'function' ||
      (renewQbittorrent !== undefined && typeof renewQbittorrent !== 'function') ||
      typeof ledger?.getAttempt !== 'function' ||
      typeof ledger?.getFilePlan !== 'function') {
    throw new TypeError('Invalid torrent start configuration');
  }
  const attempt = ledger.getAttempt(attemptId);
  if (attempt?.status !== 'torrent_observed' ||
      attempt.torrentHash !== expected.hash.toLowerCase()) return held('torrent_not_observed');
  if (attempt.evidencePolicy !== undefined &&
      attempt.evidencePolicy !== 'first_time_permissive') {
    return held('attempt_policy_invalid');
  }
  let request;
  try { request = await readRequest(attempt.requestId); }
  catch (error) { return heldAfter(error, 'request_unavailable'); }
  if (request?.id !== attempt.requestId ||
      request.anidbId !== attempt.anidbId || request.status !== 'held' ||
      !Array.isArray(request.episodeIds) ||
      attempt.episodeIds.some((id) => !request.episodeIds.includes(id))) {
    return held('request_missing');
  }
  const plannedFiles = ledger.getFilePlan(attemptId);
  if (!plannedFiles) return held('file_plan_missing');
  if (plannedFiles?.some(file => labelledClip(file?.name))) return held('unsafe_or_unselected_file');
  let requireFreshRegistration = !ledger.getStart?.(attemptId) && ledger.isNativeSuccessor?.(attemptId);
  if(requireFreshRegistration && (!readRelatedTitles || !loadDetail || !releaseQueries))return held('provider_unavailable');
  let singleLetterFile;
  let selection = ledger.getTorrentSelection?.(attemptId);
  let bonusSelectionChanged = false;
  if (selection && selection.torrentHash !== expected.hash.toLowerCase()) return held('torrent_conflict');
  if (plannedFiles.length > 50 || attempt.episodeIds.length > 50) {
    if (typeof loadDetail !== 'function') return held('detail_unavailable');
    const detail = await collectAniDbDetail({ anidbId: request.anidbId, loadPage: loadDetail });
    if (detail.state !== 'details' || detail.kind !== request.kind) return held('detail_unavailable');
    if (request.kind !== 'series' || inferReleaseState({ ...detail,
        today: new Date(now()).toISOString().slice(0,10) }).state !== 'completed') {
      return held('large_pack_requires_completed_series');
    }
    const regular = new Set(detail.episodes.filter(e => e.type === 'Episode').map(e => e.id));
    if (attempt.episodeIds.some(id => !regular.has(id))) return held('file_plan_mismatch');
  }
  let bonusFiles=ledger.getBonusPlan?.(attemptId)??[];
  let extensions;
  if (readVideoExtensions) {
    try { extensions = await readVideoExtensions(); }
    catch (error) { return heldAfter(error, 'shoko_settings_unavailable'); }
    if (extensions?.state !== 'extensions') return held('shoko_settings_unavailable');
    if (plannedFiles.some((file) => !acceptsShokoVideo(file.name, extensions))) {
      return held('shoko_video_format_unsupported');
    }
  }
  let checkRecoveredCoordinates, registeredConflict;
  const captionLabel=ledger.captionedRelease?.(attemptId);
  if(captionLabel && (!readRelatedTitles||!loadDetail||!selection||(!offlineLookup&&!releaseQueries?.aliases)))return held('provider_unavailable');
  if (!readRelatedTitles && !ledger.getStart?.(attemptId) && plannedFiles[0]?.registeredEd2k &&
      registeredConjunction(null,null,ledger.readAttemptReleaseTitle?.(attemptId),plannedFiles,[],true)===false)
    return held('related_title_unavailable');
  const firstStart = !ledger.getStart?.(attemptId);
  const releaseTitle = ledger.readAttemptReleaseTitle?.(attemptId);
  if(firstStart){
    const track=ledger.getTrackPolicy?.(attemptId);
    const policy=selectedReleasePolicy(request.kind,releaseTitle,plannedFiles,track?.english,track?.allowUhd);
    if(policy.state==='reject')return held(policy.reason);
  }
  const unnumbered=firstStart && plannedFiles[0]?.registeredEd2k && (!selection || selection.files.length===1) &&
    unnumberedRegistryShape(request,releaseTitle,plannedFiles);
  if(unnumbered && (!readRelatedTitles || !loadDetail))return held('provider_unavailable');
  const corroborate=firstStart && attempt.requireFilenameProof;
  if(corroborate && (!readRelatedTitles || !loadDetail || !releaseQueries || !offlineLookup))
    return held('provider_unavailable');
  if(corroborate && (!releaseTitle || plannedFiles.length!==1 || selection?.files.length!==1 ||
      attempt.episodeIds.length!==1 || plannedFiles[0].episodeIds?.[0]!==attempt.episodeIds[0]))
    return held('file_plan_mismatch');
  const anchor=firstStart && streamedSubtitle(releaseTitle,plannedFiles);
  if(anchor && selection && selection.files.length!==1)return held('file_plan_mismatch');
  if(anchor && (!readRelatedTitles || !loadDetail || !releaseQueries || !offlineLookup))return held('provider_unavailable');
  if (readRelatedTitles) {
    let related;
    try { related = await readRelatedTitles({ anidbId: request.anidbId }); }
    catch (error) { return heldAfter(error, 'related_title_unavailable'); }
    // Refresh the same-ID authority used at preflight; saved UI titles and
    // torrent filenames cannot manufacture trusted aliases at the start boundary.
    let requestedTitle=request.title,requestedAliases=[],detail;
    if(loadDetail){
      try{detail=await loadDetail({anidbId:request.anidbId,request});}
      catch (error) { return heldAfter(error, 'detail_unavailable'); }
      if(detail?.state!=='details'||detail.anidbId!==request.anidbId||
        detail.kind!==request.kind||typeof detail.title!=='string'||!detail.title.trim())return held('detail_unavailable');
      requestedTitle=detail.title;
    }
    if(releaseQueries){
      try{requestedAliases=await releaseQueries({anidbId:request.anidbId});}
      catch (error) { return heldAfter(error, 'related_title_unavailable'); }
      if(!Array.isArray(requestedAliases)||requestedAliases.some(title=>typeof title!=='string'))return held('related_title_unavailable');
    }
    // Recheck the same title evidence as submission on a native successor.
    // A retrieval alias can disappear without invalidating a canonical match.
    if(requireFreshRegistration && request.kind==='series' && request.episodeIds.length>1){
      const titles=trustedIdentityTitles(detail.title,requestedAliases);
      if(!matchesTrustedReleaseTitle(releaseTitle,...trustedReleaseQueries(detail.title,requestedAliases),
          ...correctionSeasonQueries(detail,requestedAliases,releaseQueries)) &&
         !matchesSeasonLabelledTitle(releaseTitle,...titles) &&
         !datedSeasonPlanTitle(request,detail,requestedAliases,releaseQueries,releaseTitle))
        return held('release_title_mismatch');
    }
    if(corroborate && (!detail.episodes?.some(e=>e.id===attempt.episodeIds[0] && e.type==='Episode' && !e.editionAlias) ||
        !matchesTrustedReleaseTitle(releaseTitle,...trustedIdentityTitles(detail.title,requestedAliases))))
      return held('release_title_mismatch');
    if(anchor && !confirmsSubtitle(anchor,request,detail,related,requestedAliases,plannedFiles,new Date(now()).toISOString().slice(0,10)))return held('release_title_mismatch');
    const registered = plannedFiles.length > 0 && plannedFiles.every(file => file.registeredEd2k);
    if (registered && unnumbered) {
      const target=unnumberedRegistryTarget(request, detail, related, releaseTitle, plannedFiles);
      if (!target || target!==attempt.episodeIds[0]) return held('file_plan_mismatch');
      // The member itself has no episode number. Its sole identity proof
      // must still be current before starting this stopped registration.
      requireFreshRegistration=true;
    }
    if (registered && firstStart && request.kind==='series' &&
        registeredConjunction(detail, related, releaseTitle, plannedFiles, requestedAliases)===false) return held('release_title_mismatch');
    if (registered && firstStart && request.kind==='series' &&
        registeredConjunction(detail, related, releaseTitle, plannedFiles, requestedAliases, true))
      requireFreshRegistration=true;
    if(captionLabel && firstStart){
      const hint=continuationHint(request,detail,requestedAliases,captionLabel) ?? continuousHint(request,detail,requestedAliases,captionLabel);
      const plan=hint ? await planContinuous({hint,request:{...request,episodeIds:attempt.episodeIds},detail,
        prepared:selection,related,readRelatedTitles,loadDetail,releaseQueries,offlineLookup,
        readCourHistory:(id,ids)=>ledger.courHistory?.(request.id,id,ids,publicLibraryIds,now())}) : await captionedInstallment({readRelatedTitles,loadDetail,today:new Date(now()).toISOString().slice(0,10),releaseQueries,aliases:requestedAliases,request:{...request,episodeIds:attempt.episodeIds},detail,
        releaseTitle:captionLabel,files:selection.files,related,offlineLookup});
      if(plan?.state==='held')return plan;
      if(!plan || plan.plannedFiles.length!==plannedFiles.length ||
        plannedFiles.some(file=>!plan.plannedFiles.some(f=>f.name===file.name && f.size===file.size &&
          file.episodeIds.length===1 && file.episodeIds[0]===f.episodeIds[0])))return held('related_installment_mismatch');
    }
    if (!registered && firstStart && detail?.episodes?.some(episode=>
      attempt.episodeIds.includes(episode.id) && episode.editionAlias===true)) return held('file_identity_unverified');
    if (detail && firstStart) {
      if (!captionLabel) {
        const conflicts = files => conflictingSingleEpisode(detail, releaseTitle, plannedFiles, files);
        if (registered) registeredConflict = conflicts;
        else if (!selection) checkRecoveredCoordinates = conflicts;
        else if (conflicts(selection.files)) return held('ambiguous_episode_numbering');
      }
      if (!captionLabel && contradictsCatalogueSeason(detail,requestedAliases,releaseQueries,releaseTitle,plannedFiles,undefined,undefined,related))
        return held('related_installment_mismatch');
      if (hasReleaseEditionConflict({ detail, releaseTitle, trustedTitles: requestedAliases, files: plannedFiles })) {
        return held('related_installment_mismatch');
      }
      const unverified = shortWorkSeasonCoordinateFiles(detail,
        plannedFiles.filter(file => !file.registeredEd2k), releaseTitle);
      if (anchor || corroborate || unverified.length) {
        if (!offlineLookup) return held('related_installment_mismatch');
        const deadline = createReadDeadline(Math.min(timeoutMs, 30_000));
        for (const file of anchor || corroborate ? plannedFiles : unverified) {
          if (file.episodeIds.length !== 1) return held('related_installment_mismatch');
          const filename = posix.basename(file.name);
          let preview;
          try { preview = await deadline.read(signal => offlineLookup({ filename }, signal)); }
          catch (error) { return heldAfter(error, 'provider_unavailable'); }
          if (deadline.expired) return held('metadata_reader_busy');
          const checked = evaluateOfflinePreview(preview, { filename,
            animeId: request.anidbId, episodeIds: file.episodeIds });
          if (checked.reason === 'provider_unavailable') return held('provider_unavailable');
          if (anchor && !corroborate && !unverified.length && checked.reason==='offline_lookup_inconclusive')continue;
          if (checked.state !== 'accepted') return held('related_installment_mismatch');
        }
      }
    }
    const short = singleLetterTitle(requestedTitle) ?? singleLetterTitle(request.title);
    if (short && request.kind === 'series' && !ledger.getStart?.(attemptId)) {
      const episode = detail?.episodes.find(row => attempt.episodeIds.length === 1 &&
        row.id === attempt.episodeIds[0] && row.type === 'Episode');
      const matches = episode && plannedFiles.length === 1 &&
        matchesSingleLetterFile(plannedFiles[0].name, short, episode.number);
      if (matches) singleLetterFile = plannedFiles[0];
      else if (trustedSingleLetterTitle(requestedTitle, requestedAliases)) return held('file_plan_mismatch');
    }
    const relationEvidence = { anidbId: request.anidbId,
      requestedTitle, requestedAliases, related, plannedFiles,
      fileNames: plannedFiles.map((file) => file.name) };
    const check = catalogue => checkRelatedInstallment({ ...relationEvidence,
      specialTargets: requestedSpecialTargets(catalogue, request.anidbId, attempt.episodeIds) });
    let checked = check(detail);
    if (checked.reason === 'related_installment_mismatch' && Number.isSafeInteger(detail?.nextPage) &&
        relationEvidence.fileNames.some(name => shortSpecialCoordinate(name))) {
      const complete = await collectAniDbDetail({ anidbId: request.anidbId,
        loadPage: input => input.page === 1 ? detail : loadDetail(input) });
      if (complete.state !== 'details') return held('detail_unavailable');
      checked = check(complete);
    }
    if (checked.state !== 'related_title_clear' &&
        !(checked.reason === 'related_installment_mismatch' &&
          registered)) return checked;
    const selected = new Set(ledger.getSelectedExtraTargets?.({ requestId: request.id, attemptId })
      ?.map(target => `${target.anidbId}:${target.episodeId}`));
    const selectedFiles = bonusFiles.filter(file => selected.has(`${file.anidbId}:${file.episodeIds[0]}`));
    if (selectedFiles.length) {
      if (!loadDetail) return held('detail_unavailable');
      const budget = createReadDeadline(Math.min(timeoutMs, 30_000));
      const own = new Map();
      for (const file of selectedFiles) {
        const { anidbId } = file;
        if (!own.has(anidbId)) {
          let catalogue, relations, aliases;
          try {
            catalogue = await collectAniDbDetail({ anidbId, loadPage: input => budget.read(() => loadDetail(input)) });
            relations = anidbId === request.anidbId ? related :
              await budget.read(() => readRelatedTitles({ anidbId, includeIndirect: false }));
            aliases = anidbId === request.anidbId ? requestedAliases : releaseQueries
              ? await budget.read(() => releaseQueries({ anidbId })) : [];
          } catch (error) { return heldAfter(error, 'related_title_unavailable'); }
          if (catalogue.state !== 'details') return held('detail_unavailable');
          own.set(anidbId, { detail: catalogue, related: relations, requestedAliases: aliases });
        }
        const check = checkSelectedBonusInstallment({ ...own.get(anidbId), file, parentRelated: related,
          parentTitle: requestedTitle, parentAliases: requestedAliases });
        if (check.state !== 'related_title_clear') return check;
      }
    }
  }
  if(bonusFiles.length){
    const supported=extensions?bonusFiles.filter(file=>acceptsShokoVideo(file.name,extensions)):bonusFiles;
    const refreshed=await refreshBonusOwnership({files:supported,readOwnership:readBonusOwnership,
      requireKnown:ledger.hasSharedPackBinding?.(attemptId)===true});
    if(refreshed.state==='held')return refreshed;
    const kept=new Set(refreshed.files.map(file=>file.name));
    const exclude=bonusFiles.filter(file=>!kept.has(file.name));
    if(exclude.length){
      if(typeof ledger.excludeUnstartedBonuses!=='function')return held('bonus_exclusion_unavailable');
      const saved=ledger.excludeUnstartedBonuses({attemptId,names:exclude.map(file=>file.name),nowMs:now()});
      if(saved.state!=='excluded')return saved;
      bonusSelectionChanged = true;
      selection = ledger.getTorrentSelection?.(attemptId);
    }
    bonusFiles=ledger.getBonusPlan(attemptId);
  }
  // Older workers could persist the bonus skip before losing their manifest
  // read. Replay that durable exclusion, including exclusive subtitles, even
  // though the skipped video no longer appears in the active bonus plan.
  const excludedBonuses = ledger.getExcludedBonusPlan?.(attemptId) ?? [];
  if (excludedBonuses.length) {
    const saved = ledger.excludeUnstartedBonuses({ attemptId,
      names: excludedBonuses.map(file => file.name), nowMs: now() });
    if (saved.state !== 'excluded') return saved;
    bonusSelectionChanged = true;
    selection = ledger.getTorrentSelection?.(attemptId);
  }
  const selectedFiles=[...plannedFiles,...bonusFiles];
  const plannedFileNames=selectedFiles.map(file=>file.name);
  if (plannedFileNames.some(hasBlockedReleaseGroup)) return held('blocked_release_group');
  let activeSessionId = sessionId;
  let activeFetch = fetchImpl;
  const renewSession = async () => {
    if (!renewQbittorrent) return held('provider_http_403');
    let renewed;
    try { renewed = await renewQbittorrent(activeSessionId); }
    catch (error) { return heldAfter(error, 'authentication_unavailable'); }
    if (renewed?.state !== 'authenticated') {
      return held(typeof renewed?.reason === 'string' ? renewed.reason :
        'authentication_unavailable');
    }
    if (!validQbittorrentSessionId(renewed.sessionId) ||
        typeof renewed.fetchImpl !== 'function') {
      return held('authentication_unavailable');
    }
    activeSessionId = renewed.sessionId;
    activeFetch = renewed.fetchImpl;
    return { state: 'authenticated' };
  };
  const retained=ledger.getRetainedPack?.(attemptId);
  if(retained && !selection) return held('retained_pack_unverified');
  const observe = retained ? input=>observeRetainedPack({...input,hostPath},retained) : observeStoppedManifest;
  const parkRetained = () => parkOwnedRetainedPack({ledger,attemptId,verifyStagingRoot,
    expected,expectedFiles:selection.files,baseUrl,sessionId:activeSessionId,fetchImpl:activeFetch,saveRoot,hostPath,now});
  let manifest = await observe({ baseUrl,
    sessionId: activeSessionId, expected, fetchImpl: activeFetch,
    timeoutMs, saveRoot, plannedFileNames, allowSelectedPassive:true,
    excludedFileNames: selection?.excludedFileNames, expectedFiles: selection?.files });
  if (manifest.reason === 'provider_http_403') {
    const renewed = await renewSession();
    if (renewed.state !== 'authenticated') return renewed;
    manifest = await observe({ baseUrl,
      sessionId: activeSessionId, expected, fetchImpl: activeFetch,
      timeoutMs, saveRoot, plannedFileNames, allowSelectedPassive:true,
      excludedFileNames: selection?.excludedFileNames, expectedFiles: selection?.files });
  }
  // Older observed torrents lack the descriptor journal. Only recover it when
  // every saved selected file is still present exactly; changed plans stay held.
  if (!selection && (manifest.state==='manifest_safe' ||
      bonusSelectionChanged && manifest.state==='manifest_needs_exclusions') &&
      (bonusSelectionChanged || manifest.videos.length!==selectedFiles.length)) {
    if (manifest.state==='manifest_safe' && selectedFiles.some(file=>!manifest.videos.some(item=>item.name===file.name && item.size===file.size))) return held('file_plan_mismatch');
    const recovered=await recoverTorrentSelection({acquisitions:ledger,attemptId,expected,
      plan:selectedFiles,qbittorrent:{baseUrl,sessionId:activeSessionId},fetchImpl:activeFetch});
    if (recovered.state!=='selection_recovered') return recovered;
    const saved=ledger.recordTorrentSelection({attemptId,hash:expected.hash,files:recovered.files,
      excludedFileNames:recovered.excludedFileNames,nowMs:now()});
    if (saved.state!=='selection_recorded') return saved;
    selection=ledger.getTorrentSelection(attemptId);
    manifest=await observe({baseUrl,sessionId:activeSessionId,expected,
      fetchImpl:activeFetch,timeoutMs,saveRoot,plannedFileNames,allowSelectedPassive:true,
      excludedFileNames:selection.excludedFileNames,expectedFiles:selection.files});
  }
  const stagingReady = async () => {
    try {
      if (verifyStagingRoot) return (await verifyStagingRoot())?.state==='verified_staging_root';
      const mounts=await inspectMounts();
      return evaluateStagingMountIsolation(mounts,{hostPath}).state==='isolated_mount' &&
        await realpathImpl(hostPath)===hostPath;
    } catch { return false; }
  };
  if(manifest.state==='manifest_needs_exclusions'){
    if (!await stagingReady()) return held('staging_root_unverified');
    const access = await checkAcquisitionAccess(authorizeRequest, { requestId: request.id, attemptId });
    if (access.state === 'held') return access;
    const body=new URLSearchParams({hash:expected.hash,id:manifest.passive.map(file=>String(file.index)).join('|'),priority:'0'});
    try{const receipt=await activeFetch(new URL('/api/v2/torrents/filePrio',base),{method:'POST',headers:{Cookie:qbittorrentSessionCookie(activeSessionId)},body,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});await cancelResponseBody(receipt);}catch{/* Exact re-observation decides whether exclusion succeeded. */}
    manifest=await observe({baseUrl,sessionId:activeSessionId,expected,fetchImpl:activeFetch,timeoutMs,saveRoot,plannedFileNames,
      excludedFileNames: selection?.excludedFileNames, expectedFiles: selection?.files});
    if (manifest.reason==='unexpected_selected_file' || manifest.state==='manifest_needs_exclusions') return held('passive_exclusion_unconfirmed');
  }
  if (manifest.state !== 'manifest_safe') return manifest;
  if (checkRecoveredCoordinates?.(selection?.files ?? manifest.videos)) return held('ambiguous_episode_numbering');
  if (legacyCopy && exceedsLegacySubtitleLimit(manifest.subtitles)) return held('legacy_batch_limit_exceeded');
  let manifestAtMs;
  try { manifestAtMs = now(); }
  catch (error) { return heldAfter(error, 'availability_evidence_stale'); }
  if (!Number.isSafeInteger(manifestAtMs) || manifestAtMs < 0) {
    return held('availability_evidence_stale');
  }
  const sorted = (files) => files.map((file) => [file.name, file.size])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  if (JSON.stringify(sorted(manifest.videos)) !== JSON.stringify(sorted(selectedFiles))) {
    return held('file_plan_mismatch');
  }
  let paths;
  try {
    const url = new URL('/api/v2/torrents/properties', base);
    url.searchParams.set('hash', expected.hash);
    const response = await activeFetch(url, { method: 'GET',
      headers: { Cookie: qbittorrentSessionCookie(activeSessionId),
        Accept: 'application/json' },
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) { await cancelResponseBody(response); return held(response.status===403?'provider_http_403':'provider_unavailable'); }
    paths = await readBoundedJson(response, 100_000);
  } catch (error) { return heldAfter(error, 'provider_unavailable'); }
  if (paths?.save_path !== expected.savePath ||
      typeof paths.download_path !== 'string') return held('storage_path_unverified');
  if (!storageMatches(expected, paths)) {
    return held('incomplete_path_outside_staging');
  }
  if (!ledger.getStart?.(attemptId)) {
    const scopedRequest={...request,episodeIds:attempt.episodeIds};
    const coverage=await checkedPublicCoverage(readPublicCoverage,scopedRequest,now);
    if (coverage.state==='held') return coverage;
    if(retained && coverage.availableEpisodeIds.length) return parkRetained();
    if (coverage.availableEpisodeIds.length) {
      if (retireSatisfiedPack && coverage.availableEpisodeIds.length === attempt.episodeIds.length &&
          (ledger.getSelectedExtraTargets?.({ requestId: request.id, attemptId }) ?? []).some(target =>
            bonusFiles.some(file => file.anidbId === target.anidbId && file.episodeIds.includes(target.episodeId)))) {
        const access = await checkAcquisitionAccess(authorizeRequest, { requestId: request.id, attemptId });
        if (access.state === 'held') return access;
        return retireSatisfiedPack({ availableEpisodeIds: coverage.availableEpisodeIds, checkedMs: coverage.checkedAtMs });
      }
      const remaining=selectMissingFiles(plannedFiles,attempt.episodeIds,coverage.availableEpisodeIds);
      if (remaining.state!=='missing_files') return remaining;
      if (typeof ledger.reviseUnstartedSelection!=='function') return held('selection_not_revisable');
      if (!selection) {
        const recovered=await recoverTorrentSelection({acquisitions:ledger,attemptId,expected,
          plan:selectedFiles,qbittorrent:{baseUrl,sessionId:activeSessionId},fetchImpl:activeFetch});
        if (recovered.state!=='selection_recovered') return recovered;
        const saved=ledger.recordTorrentSelection({attemptId,hash:expected.hash,files:recovered.files,
          excludedFileNames:recovered.excludedFileNames,nowMs:now()});
        if (saved.state!=='selection_recorded') return saved;
      }
      if (!await stagingReady()) return held('staging_root_unverified');
      // Re-observe after awaiting public proof and preserve the full descriptor.
      const journal=ledger.getTorrentSelection(attemptId);
      const current=await observe({baseUrl,sessionId:activeSessionId,expected,
        fetchImpl:activeFetch,timeoutMs,saveRoot,plannedFileNames,
        excludedFileNames:journal.excludedFileNames,expectedFiles:journal.files});
      if (current.state!=='manifest_safe' || JSON.stringify(current.videos)!==JSON.stringify(manifest.videos)) return held('manifest_changed_before_start');
      const fresh=await checkedPublicCoverage(readPublicCoverage,scopedRequest,now);
      if (fresh.state==='held') return fresh;
      if (JSON.stringify([...fresh.availableEpisodeIds].sort((a,b)=>a-b))!==
          JSON.stringify([...coverage.availableEpisodeIds].sort((a,b)=>a-b))) return held('availability_evidence_stale');
      const checkedMs=fresh.checkedAtMs;
      const access=await checkAcquisitionAccess(authorizeRequest,{requestId:request.id,attemptId});
      if (access.state==='held') return access;
      const saved=ledger.reviseUnstartedSelection({attemptId,hash:expected.hash,expectedPlan:plannedFiles,
        availableEpisodeIds:fresh.availableEpisodeIds,checkedMs,nowMs:now(),restricted:access.restricted});
      return saved.state==='selection_revised' ? held('file_selection_changed') : saved;
    }
  }
  const needsRegistration = !requireFreshRegistration && registeredConflict?.(selection?.files ?? manifest.videos);
  let lateConflict, latePin, revoked, registeredCurrent;
  if (inspectCorrespondence) {
    const identity = await inspectCorrespondence({ anidbId: request.anidbId,
      torrentHash: attempt.torrentHash, files: plannedFiles, checkRegistration: firstStart,
      selectedBonuses: bonusFiles,
      retainVeto: check => { lateConflict = check; },
      retainRevocation: check => { revoked = check; },
      retainPin: check => { latePin = check; } }).catch(() => null);
    if (identity?.state === 'contradicted') return held('file_wrong_identity');
    if (identity?.state === 'unavailable') return held('provider_unavailable');
    if (identity?.registrationCheck === 'changed') return held('file_wrong_identity');
    if (needsRegistration && identity?.registrationCheck !== 'same') return held('file_identity_unverified');
  }
  if(requireFreshRegistration || (needsRegistration && !inspectCorrespondence)){
    const heldIdentity=await recheckRegisteredFile(request,plannedFiles,readRegisteredIdentity,
      check => { registeredCurrent = check; });
    if(heldIdentity)return heldIdentity;
  }
  const checked = await confirmMissingTargets({ request,
    episodeIds: attempt.episodeIds, readEvidence, publicLibraryIds, safetyPhase:3,
    firstTimePolicy: attempt.evidencePolicy === 'first_time_permissive'
      ? 'single_uncertain_attempt' : 'strict', now });
  if(retained && checked.reason==='target_already_available') return parkRetained();
  if (checked.state !== 'missing_confirmed') return checked;
  if (checked.checkedAtMs < manifestAtMs) {
    return held('availability_evidence_stale');
  }
  let currentRequest;
  try { currentRequest = await readRequest(attempt.requestId); }
  catch (error) { return heldAfter(error, 'request_unavailable'); }
  if (currentRequest?.id !== request.id ||
      currentRequest.anidbId !== request.anidbId ||
      currentRequest.status !== 'held' ||
      !Array.isArray(currentRequest.episodeIds) ||
      attempt.episodeIds.some((id) => !currentRequest.episodeIds.includes(id))) {
    return held('request_missing');
  }
  const access = ledger.getStart?.(attemptId) ? { state: 'authorized' }
    : await checkAcquisitionAccess(authorizeRequest, { requestId: request.id, attemptId });
  if (access.state === 'held') return access;
  // The availability probe may take long enough for qBittorrent priorities or
  // paths to change. Recheck immediately before recording the one-send intent.
  let refreshedForFinal = false;
  if (renewQbittorrent && checked.checkedAtMs - manifestAtMs >= 60_000) {
    const renewed = await renewSession();
    if (renewed.state !== 'authenticated') return renewed;
    refreshedForFinal = true;
  }
  let finalManifest = await observe({ baseUrl,
    sessionId: activeSessionId, expected, fetchImpl: activeFetch,
    timeoutMs, saveRoot, plannedFileNames, excludedFileNames: selection?.excludedFileNames,
    expectedFiles: selection?.files });
  if (finalManifest.reason === 'provider_http_403') {
    if (refreshedForFinal) return finalManifest;
    const renewed = await renewSession();
    if (renewed.state !== 'authenticated') return renewed;
    finalManifest = await observe({ baseUrl,
      sessionId: activeSessionId, expected, fetchImpl: activeFetch,
      timeoutMs, saveRoot, plannedFileNames, excludedFileNames: selection?.excludedFileNames,
      expectedFiles: selection?.files });
  }
  if (finalManifest.reason === 'provider_http_403' ||
      finalManifest.reason === 'provider_unavailable') return finalManifest;
  if (finalManifest.state !== 'manifest_safe' ||
      JSON.stringify(finalManifest.videos) !== JSON.stringify(manifest.videos) ||
      JSON.stringify(finalManifest.subtitles) !== JSON.stringify(manifest.subtitles)) {
    return held('manifest_changed_before_start');
  }
  if (verifyStagingRoot) {
    try {
      if ((await verifyStagingRoot())?.state !== 'verified_staging_root') {
        return held('staging_root_unverified');
      }
    } catch (error) { return heldAfter(error, 'staging_root_unverified'); }
  } else {
    let mounts, realPath;
    try {
      mounts = await inspectMounts();
      realPath = await realpathImpl(hostPath);
    } catch (error) { return heldAfter(error, 'mount_evidence_unavailable'); }
    const finalIsolation = evaluateStagingMountIsolation(mounts, { hostPath });
    if (finalIsolation.state !== 'isolated_mount') return finalIsolation;
    if (realPath !== hostPath) return held('staging_path_not_canonical');
  }
  if (singleLetterFile && !ledger.getStart?.(attemptId)) {
    const unverified = await verifySingleLetterEpisode(offlineLookup, request.anidbId, singleLetterFile);
    if (unverified) return unverified;
  }
  const storage=await ledger.operations?.sample();
  const refreshedAccess = ledger.getStart?.(attemptId) ? null :
    await recheckSelectedAcquisitionAccess(authorizeRequest, ledger, { requestId: request.id, attemptId });
  if (refreshedAccess?.state === 'held') return refreshedAccess;
  const predecessors = ledger.getPublishedReplacementPredecessors?.(attemptId) ?? [];
  if (predecessors.length) {
    const downloader = await confirmReplacementDownloader({ hashes: predecessors, baseUrl, saveRoot,
      sessionId: activeSessionId, fetchImpl: activeFetch, timeoutMs });
    if (downloader) return downloader;
  }
  if(retained && !await verifyRetainedPackPaths(hostPath,expected.hash,retained)) return held('retained_pack_changed');
  const conflict=await checkParkedChain(ledger,attemptId,{baseUrl,saveRoot,sessionId:activeSessionId,fetchImpl:activeFetch});
  if(conflict)return conflict;
  if (expected.downloadPath === '') {
    const blocked = await checkImportDestination({expected,hostPath,files:selection?.files,base,
      headers:{Cookie:qbittorrentSessionCookie(activeSessionId)},fetchImpl:activeFetch,timeoutMs,
      own:ledger.nativeDelivery?.(attemptId),starting:true});
    if (blocked) return blocked;
  }
  let startMs;
  try { startMs = now(); }
  catch (error) { return heldAfter(error, 'availability_evidence_stale'); }
  if (!Number.isSafeInteger(startMs) || startMs < checked.checkedAtMs ||
      !Number.isSafeInteger(checked.observedAtMs) ||
      startMs - checked.observedAtMs > 30_000) {
    return held('availability_evidence_stale');
  }
  const manifestDigest = createHash('sha256').update(JSON.stringify({
    videos: manifest.videos, subtitles: manifest.subtitles,
    savePath: paths.save_path, downloadPath: paths.download_path,
  })).digest('hex');
  const sendToken = randomUUID();
  // Availability and access checks yielded to other registry readers.
  // Check their observations locally before the irreversible send intent.
  if (lateConflict?.()) return held('file_wrong_identity');
  const currentPin = latePin?.();
  if (currentPin === 'changed') return held('file_wrong_identity');
  if (revoked?.() || (needsRegistration && currentPin === 'unknown')) return held('file_identity_unverified');
  if (registeredCurrent && !registeredCurrent()) return held('provider_unavailable');
  const intent = ledger.beginStart({ storage, attemptId, hash: expected.hash,
    futureOnlyEvidence: refreshedAccess?.futureOnlyEvidence,
    restricted: refreshedAccess ? access.restricted || refreshedAccess.restricted : access.restricted,
    manifestDigest, nowMs: startMs, sendToken });
  if (intent.state === 'held' || !intent.sendNow) return intent;

  const body = new URLSearchParams({ hashes: expected.hash });
  let response;
  try {
    response = await activeFetch(new URL('/api/v2/torrents/start', base), {
      method: 'POST', headers: { Cookie: qbittorrentSessionCookie(activeSessionId) }, body,
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // A timeout/disconnect may follow acceptance. Its intent remains one-send.
    return {state:'start_unknown',sendNow:true};
  }
  await cancelResponseBody(response);
  if(response.status===403 && typeof ledger.rejectStart==='function') {
      // Only an explicit HTTP authentication rejection establishes non-acceptance.
      // Bind that receipt to this send, so a stale/concurrent worker cannot clear
      // a newer uncertain intent. Rejections remain durable across restarts.
      const rejected=ledger.rejectStart({attemptId,hash:expected.hash.toLowerCase(),manifestDigest,sendToken,nowMs:now()});
      if(rejected.state!=='start_rejected')return {state:'start_unknown',sendNow:true};
      if(options.retryRejectedStart===false)return held('provider_http_403');
      const renewed=await renewSession();
      if(renewed.state!=='authenticated')return renewed;
      return startStoppedCandidate({...options,sessionId:activeSessionId,fetchImpl:activeFetch,renewQbittorrent:undefined,retryRejectedStart:false});
    }
  return { state: 'start_unknown', sendNow: true };
}
