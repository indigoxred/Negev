import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { hasStatedRegularEpisodes } from '../catalogue/stated-episode-count.mjs';
import { planRequest } from './plan-request.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('requests/submit-held-request');

// The title page and request submission must agree on whether a complete
// current installment can still be watched for future episodes.
export function requestReleaseState(detail, currentDate) {
  const release = inferReleaseState({ ...detail, today: currentDate });
  if (!['airing', 'upcoming', 'completed'].includes(release.state)) return release.state;
  return detail.kind === 'series' && release.state === 'completed' &&
    !hasStatedRegularEpisodes(detail)
    ? 'airing' : release.state;
}

// Held-request orchestration. It never searches an indexer or dispatches
// qBittorrent. The authenticated caller supplies requesterId.
export function createHeldRequestSubmitter({ titleRegistry, confirmKnownTitle =
  (input) => titleRegistry?.isKnownTitle(input) ?? false,
  loadDetail, ledger, now, today, recentlyAvailable = () => false,
  authorizeRequester }) {
  if (typeof confirmKnownTitle !== 'function' ||
      typeof loadDetail !== 'function' || typeof ledger?.submit !== 'function' ||
      typeof ledger?.findSubmission !== 'function' ||
      typeof now !== 'function' || typeof today !== 'function' ||
      typeof recentlyAvailable !== 'function' ||
      typeof authorizeRequester !== 'function') {
    throw new TypeError('Invalid held-request configuration');
  }
  return async ({ requesterId, anidbId, scope, episodeIds, requestKey, releaseMode = 'auto', authorizeCommit,
    allowAutomaticWatch = false }) => {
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
      scope === 'episodes' ? [...new Set(episodeIds)].sort((a, b) => a - b) : null]);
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
    const detail = await collectAniDbDetail({ anidbId, loadPage: loadDetail });
    if (detail.state !== 'details') {
      return held(detail.state === 'detail_pending' ? 'detail_pending' : 'detail_unavailable');
    }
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
    const releaseState = requestReleaseState(detail, currentDate);
    if (!['airing', 'upcoming', 'completed'].includes(releaseState)) return held('release_state_unknown');
    const intent = planRequest({ detail, releaseState,
      scope, episodeIds, today: currentDate });
    if (intent.state !== 'ready') return intent;
    const currentAvailability = await Promise.all(intent.episodeIds.map((episodeId) =>
      recentlyAvailable({ anidbId, episodeId })));
    const missingIds = intent.episodeIds.filter((_, index) =>
      currentAvailability[index] !== true);
    if (!intent.monitorFuture && missingIds.length === 0) {
      return held('already_available');
    }
    // Auto review selects a release only when there are current targets.
    // A watch without targets is already automatic; explicit Manual stays held.
    if (releaseMode === 'manual' && missingIds.length === 0) {
      if (!allowAutomaticWatch || !intent.monitorFuture) return held('release_selection_requires_targets');
      releaseMode = 'auto';
    }
    // Interactive authorization is synchronous here: no provider await may
    // separate the initiating-session check from the durable write.
    if (authorizeCommit) {
      const denied = authorizeCommit({ restricted: detail.restricted });
      if (denied) return denied;
    }
    return ledger.submit({ requesterId, requestKey, commandKey, releaseMode,
      intent: { ...intent, episodeIds: missingIds, title, restricted: detail.restricted }, nowMs: now() });
  };
}
