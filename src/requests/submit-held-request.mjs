import { seasonRules } from '../acquisition/season-rules.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { planRequest } from './plan-request.mjs';
import { requestReleaseState } from './request-release-state.mjs';
import { regularEpisodeCanRelease } from './regular-episode-release.mjs';
import { checkDatedFilmRelease, planStoryExtraRelease, readLargeExactEpisode } from './story-extras.mjs';
export { requestReleaseState } from './request-release-state.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('requests/submit-held-request');

// Held-request orchestration. It never searches an indexer or dispatches
// qBittorrent. The authenticated caller supplies requesterId.
export function createHeldRequestSubmitter({ titleRegistry, confirmKnownTitle =
  (input) => titleRegistry?.isKnownTitle(input) ?? false,
  loadDetail, readEpisode, ledger, now, today, recentlyAvailable = () => false,
  authorizeRequester, projectEdition = detail => detail }) {
  if (typeof confirmKnownTitle !== 'function' ||
      typeof loadDetail !== 'function' || typeof ledger?.submit !== 'function' ||
      typeof ledger?.findSubmission !== 'function' ||
      typeof now !== 'function' || typeof today !== 'function' ||
      typeof recentlyAvailable !== 'function' ||
      typeof authorizeRequester !== 'function' || typeof projectEdition !== 'function') {
    throw new TypeError('Invalid held-request configuration');
  }
  return async ({ requesterId, anidbId, scope, episodeIds, requestKey, releaseMode = 'auto', authorizeCommit,
    allowManualWatchOnly = false, expectedKind }) => {
    if (authorizeCommit !== undefined && typeof authorizeCommit !== 'function') return held('invalid_request');
    if (!['auto','manual','auto_review'].includes(releaseMode)) return held('invalid_request');
    if (!Number.isSafeInteger(requesterId) || requesterId <= 0 ||
        !Number.isSafeInteger(anidbId) || anidbId <= 0 ||
        !['installment', 'episodes'].includes(scope) ||
        typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestKey) ||
        (scope === 'installment' && episodeIds !== undefined) ||
        (scope === 'episodes' && (!Array.isArray(episodeIds) || episodeIds.length === 0 ||
          episodeIds.length > 2_000 || episodeIds.some((id) => !Number.isSafeInteger(id) || id <= 0)))) {
      return held('invalid_request');
    }
    const commandKey = JSON.stringify([anidbId, scope,
      scope === 'episodes' ? [...new Set(episodeIds)].sort((a, b) => a - b) : null,
      ...(expectedKind==='series'?['series',releaseMode]:[])]);
    const previous = ledger.findSubmission({ requesterId, requestKey, commandKey });
    if (previous) return previous;
    if (!(await confirmKnownTitle({ anidbId }))) return held('unknown_title');
    if (scope === 'installment') {
      const activeWatchRequestId = ledger.findActiveWatch?.({ requesterId, anidbId });
      if (activeWatchRequestId) return { state: 'held', reason: 'already_monitored',
        requestId: activeWatchRequestId, created: false };
      // Disabled/deleted owners can be reported without a metadata read.
      // Enabled owners still need the fresh title classification below.
      if (ledger.findOtherPausedWatch?.({requesterId,anidbId})) return held('watch_paused_elsewhere');
    }
    let first, narrow, narrowDate;
    if (scope === 'episodes' && episodeIds.length === 1) {
      try { first = await loadDetail({ anidbId, page: 1 }); }
      catch { return held('detail_unavailable'); }
    }
    if (first?.kind === 'series' && first.total > 2_000 && first.complete === false) {
      let selection;
      try { selection = await readLargeExactEpisode({ anidbId, episodeId: episodeIds[0], first,
        readEpisode }); }
      catch { return held('detail_unavailable'); }
      if (!selection) return held('detail_unavailable');
      narrowDate = today();
      if (!regularEpisodeCanRelease(first, selection.episodes[0], narrowDate)) {
        return held('episode_not_aired');
      }
      narrow = { state: 'ready', anidbId, kind: 'series', monitorFuture: false,
        episodeIds: [...episodeIds] };
    }
    const collected = narrow ? first : await collectAniDbDetail({ anidbId,
      loadPage: input => input.page === 1 && first ? first : loadDetail(input) });
    const detail=narrow ? collected : projectEdition(collected,{scope,episodeIds});
    if (detail.state !== 'details') {
      if (expectedKind === 'series') return held('season_details_unavailable');
      return held(detail.state === 'detail_pending' ? 'detail_pending' : 'detail_unavailable');
    }
    if (expectedKind === 'series' && detail.kind !== 'series') return held('invalid_season_selection');
    if (typeof detail.restricted !== 'boolean') return held('restricted_or_unverified');
    let policy;
    try { policy = await authorizeRequester({ requesterId, anidbId,
      restricted: detail.restricted }); }
    catch (error) { return heldAfter(error, 'authorization_unavailable'); }
    if (policy?.active === false) return held('account_access_changed');
    if (policy?.active !== true) return held('authorization_unavailable');
    if (detail.restricted && policy.adultAllowed !== true) {
      return held('adult_access_disabled');
    }
    if (scope === 'installment') {
      if (ledger.findOtherPausedWatch?.({requesterId,anidbId,restricted:detail.restricted})) return held('watch_paused_elsewhere');
      if (ledger.findOtherActiveWatch?.({requesterId,anidbId})) return held('already_monitored_elsewhere');
    }
    const title = detail.title.trim();
    if (!title || title.length > 300 || /[\x00-\x1f\x7f]/.test(title)) {
      return held('detail_unavailable');
    }
    const currentDate = today();
    if (narrow && (currentDate !== narrowDate || !parsePartialDate(currentDate, true))) return held('detail_unavailable');
    const filmChecks = detail.kind === 'movie' ? detail.episodes.filter(episode =>
      episode.type === 'Episode' && (scope === 'installment' || episodeIds.includes(episode.id)))
      .map(episode => checkDatedFilmRelease(detail, episode, currentDate)) : [];
    const filmRelease = filmChecks.find(check => check?.state === 'held');
    if (filmRelease?.state === 'held') {
      return scope === 'installment' && filmRelease.reason === 'selected_extra_not_released'
        ? held('release_state_unknown') : filmRelease;
    }
    const releaseState = filmChecks.length && filmChecks.every(check => check?.state === 'authorized')
      ? 'completed' : requestReleaseState(detail, currentDate);
    if (!['airing', 'upcoming', 'completed'].includes(releaseState)) return held('release_state_unknown');
    const intent = narrow ?? planRequest({ detail, releaseState,
      scope, episodeIds, today: currentDate });
    if (intent.state !== 'ready') return intent;
    if (!narrow && detail.kind === 'series') {
      const selected = new Set(intent.episodeIds);
      if (detail.episodes.some(episode => episode.type === 'Episode' && selected.has(episode.id) &&
          !regularEpisodeCanRelease(detail, episode, currentDate))) return held('episode_not_aired');
    }
    const currentAvailability = await Promise.all(intent.episodeIds.map((episodeId) =>
      recentlyAvailable({ anidbId, episodeId })));
    if (currentAvailability.includes('identity_pending')) return held('availability_unverified');
    const missingIds = intent.episodeIds.filter((_, index) =>
      currentAvailability[index] !== true);
    if (!intent.monitorFuture && missingIds.length === 0) {
      return held('already_available');
    }
    let eligibleAfterMs = null;
    if (scope === 'episodes' && detail.kind === 'series') {
      const missing = new Set(missingIds);
      for (const episode of detail.episodes) {
        if (episode.type !== 'Special' || !missing.has(episode.id)) continue;
        const release = planStoryExtraRelease(detail, episode, currentDate);
        if (release.availability === 'pending_verification') return held('selected_extra_release_unknown');
        if (release.eligibleAfterMs !== null) {
          eligibleAfterMs = Math.max(eligibleAfterMs ?? 0, release.eligibleAfterMs);
        }
      }
    }
    const announcedEpisodeIds = intent.monitorFuture ? detail.episodes.filter(episode =>
      episode.type === 'Episode' && parsePartialDate(episode.airDate, true)?.first > currentDate)
      .map(episode => episode.id) : [];
    // Interactive authorization is synchronous here: no provider await may
    // separate the initiating-session check from the durable write.
    if (authorizeCommit) {
      const denied = authorizeCommit({ restricted: detail.restricted });
      if (denied) return denied;
    }
    if (intent.monitorFuture) {
      const completed = ledger.findCompletedWatch?.({ requesterId, anidbId,
        episodeIds: [...intent.episodeIds, ...announcedEpisodeIds] });
      if (completed) return completed;
    }
    if (releaseMode === 'manual' && missingIds.length === 0 &&
        (!allowManualWatchOnly || !intent.monitorFuture)) return held('release_selection_requires_targets');
    // Completed TV Auto has no interactive choice. Commit the ordinary
    // queue entry even if the browser closes before receiving this reply.
    const workerAuto = releaseMode === 'auto_review' && missingIds.length &&
      seasonRules({kind:detail.kind,episodeIds:missingIds},detail,releaseState,currentDate);
    return ledger.submit({ requesterId, requestKey, commandKey, releaseMode:workerAuto?'auto':releaseMode,
      reuseActiveEpisode: detail.kind === 'series' && !intent.monitorFuture,
      ...(eligibleAfterMs === null ? {} : { eligibleAfterMs }),
      intent: { ...intent,
        episodeIds: detail.kind === 'movie' && intent.episodeIds.length > 1 ? intent.episodeIds : missingIds,
        title, restricted: detail.restricted,
        ...(announcedEpisodeIds.length ? { announcedEpisodeIds } : {}) }, nowMs: now() });
  };
}
