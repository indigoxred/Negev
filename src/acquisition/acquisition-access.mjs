import { checkDirectStoryRelease } from '../requests/story-extras.mjs';

const held = reason => ({ state: 'held', reason });

export async function checkAcquisitionAccess(authorizeRequest, input) {
  if (authorizeRequest === undefined) return { state: 'authorized' };
  try {
    const result = await authorizeRequest(input);
    if (result?.state === 'authorized' && typeof result.restricted === 'boolean') return result;
    return result?.state === 'held' && typeof result.reason === 'string'
      ? result : held('restricted_or_unverified');
  } catch { return held('restricted_or_unverified'); }
}

// Selected episodes, extras and film editions require a fresh release-date check
// after provider I/O at the journal boundary.
export async function recheckSelectedAcquisitionAccess(authorizeRequest, ledger, input) {
  if (!authorizeRequest || (!ledger.getSelectedExtraTargets && !authorizeRequest.needsDirectStoryCheck)) return null;
  try {
    const requestId = input.requestId ?? ledger.getAttempt(input.attemptId)?.requestId;
    if (!requestId) return held('request_missing');
    if (!ledger.getSelectedExtraTargets?.({ ...input, requestId })?.length &&
        !authorizeRequest.needsDirectStoryCheck?.(requestId)) return null;
    return checkAcquisitionAccess(authorizeRequest, { ...input, requestId });
  } catch { return held('restricted_or_unverified'); }
}

// No classification memo: every new reservation/add/start checks the current
// catalogue and then the current owner. Existing send intents reconcile through
// their normal journal paths without invoking this new-send authorization.
export function createAcquisitionAccess({ readRequest, readAttempt, readUser, loadDetail,
  readEpisode, readBonuses, checkSelectedExtras = () => null, today }) {
  if ([readRequest, readAttempt, readUser, loadDetail, readBonuses, checkSelectedExtras]
    .some(value => typeof value !== 'function'))
    throw new TypeError('Acquisition access readers required');
  const needsDirectStoryCheck = request => typeof today === 'function' && request?.episodeIds?.length > 0 &&
    ['movie', 'series'].includes(request.kind);
  const authorize = async ({ requestId, attemptId, episodeIds } = {}) => {
    try {
      const attempt = attemptId === undefined ? null : readAttempt(attemptId);
      const request = readRequest(requestId ?? attempt?.requestId);
      if (!request || request.status !== 'held' || (attempt && attempt.requestId !== request.id)) return held('request_missing');
      if (request.ownershipUncertain) return held('account_access_changed');
      const owner = () => readUser(request.requesterId);
      if (owner()?.id !== request.requesterId) return held('account_access_changed');
      const ids = new Set([request.anidbId]);
      if (attemptId !== undefined) for (const bonus of readBonuses(attemptId) ?? []) ids.add(bonus.anidbId);
      let restricted = false;
      for (const anidbId of ids) {
        if (!Number.isSafeInteger(anidbId) || anidbId < 1) return held('restricted_or_unverified');
        const selected=anidbId===request.anidbId ? attempt?.episodeIds ?? episodeIds ?? request.episodeIds : undefined;
        const detail = await loadDetail({ anidbId, page: 1, ...(selected ? {editionEpisodeIds:selected} : {}) });
        if (detail?.state === 'busy') return held('metadata_reader_busy');
        if (detail?.state !== 'details' || detail.anidbId !== anidbId || typeof detail.restricted !== 'boolean')
          return held('restricted_or_unverified');
        restricted ||= detail.restricted;
        if (anidbId === request.anidbId && needsDirectStoryCheck(request)) {
          const release = await checkDirectStoryRelease({ detail, episodeIds: selected, loadPage: loadDetail, readEpisode, today: today() });
          if (release?.state === 'held') return release;
        }
      }
      const selectedExtras = await checkSelectedExtras({ requestId: request.id, attemptId, episodeIds: attempt?.episodeIds ?? episodeIds });
      if (selectedExtras?.state === 'held') return selectedExtras;
      restricted ||= selectedExtras?.restricted === true;
      const current = owner(), latestRequest = readRequest(request.id);
      if (current?.id !== request.requesterId || latestRequest?.requesterId !== request.requesterId)
        return held('account_access_changed');
      if (latestRequest.status !== 'held') return held('request_missing');
      if (restricted && current.adultAllowed !== true) return held('adult_access_disabled');
      return { state: 'authorized', restricted };
    } catch { return held('restricted_or_unverified'); }
  };
  authorize.needsDirectStoryCheck = id => needsDirectStoryCheck(readRequest(id));
  return authorize;
}
