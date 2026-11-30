import { isCompleteAniDbDetail } from './hydration-ledger.mjs';
import { collectAniDbDetail } from './collect-detail.mjs';

// Isolated coordinator. Every external operation is injected; constructing it
// does not connect to Shoko or start an HTTP listener.
export function createCatalogueHydrator({ isKnownTitle, loadDetail, ledger, requestHydration, now = Date.now }) {
  if (typeof isKnownTitle !== 'function' || typeof loadDetail !== 'function' ||
      typeof ledger?.reserve !== 'function' ||
      typeof ledger.getActiveClaim !== 'function' ||
      typeof ledger.finishFromDetail !== 'function' ||
      typeof ledger.finishLatestFromDetail !== 'function' ||
      typeof requestHydration !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid catalogue hydration configuration');
  }

  return {
    async load({ anidbId, missingEpisodeId, missingEpisodeNumber, authorizeCommit } = {}) {
      if (!Number.isSafeInteger(anidbId) || anidbId <= 0) {
        throw new TypeError('Invalid AniDB ID');
      }
      if (missingEpisodeId !== undefined &&
          (!Number.isSafeInteger(missingEpisodeId) || missingEpisodeId <= 0)) {
        throw new TypeError('Invalid missing AniDB episode ID');
      }
      if (missingEpisodeNumber !== undefined &&
          (!Number.isSafeInteger(missingEpisodeNumber) || missingEpisodeNumber < 1 || missingEpisodeNumber > 9999)) {
        throw new TypeError('Invalid missing episode number');
      }
      if (authorizeCommit !== undefined && typeof authorizeCommit !== 'function') {
        throw new TypeError('Invalid hydration authorization');
      }
      let denied = authorizeCommit?.();
      if (denied) return denied;
      let known;
      try { known = await isKnownTitle({ anidbId }); }
      catch { return { state: 'held', reason: 'title_lookup_unavailable' }; }
      denied = authorizeCommit?.();
      if (denied) return denied;
      if (known !== true) return { state: 'held', reason: known === false ? 'unknown_title' : 'title_lookup_unavailable' };

      let detail;
      try { detail = await collectAniDbDetail({ anidbId, loadPage: loadDetail }); }
      catch { return { state: 'held', reason: 'detail_unavailable' }; }
      denied = authorizeCommit?.();
      if (denied) return denied;
      if (detail.state === 'partial_detail') return { state: 'pending', reason: 'detail_pagination_required' };
      if (detail.state === 'invalid_detail_evidence') return { state: 'held', reason: 'invalid_detail_evidence' };
      if (detail?.state === 'details') {
        if (detail.anidbId !== anidbId) return { state: 'held', reason: 'invalid_detail_evidence' };
        if (detail.complete !== true) return { state: 'pending', reason: 'detail_pagination_required' };
        if (!isCompleteAniDbDetail(detail, anidbId, { allowEmptySeries: true })) return { state: 'held', reason: 'invalid_detail_evidence' };
        if (detail.total > 0 && (missingEpisodeId === undefined ||
            detail.episodes.some((episode) => episode.id === missingEpisodeId)) &&
            (missingEpisodeNumber === undefined || detail.episodes.some(episode =>
              episode.type === 'Episode' && Number(episode.number) === missingEpisodeNumber))) {
          const finished = ledger.finishLatestFromDetail(anidbId, detail, now());
          if (finished.state === 'held') return finished;
          return { state: 'detail_ready', detail, requestable: false };
        }
      }
      if (!['detail_pending', 'details'].includes(detail?.state) ||
          detail.anidbId !== anidbId) {
        return { state: 'held', reason: 'detail_unavailable' };
      }

      // A Shoko refresh can finish after the first browser request. Reading a
      // different title must not leave its ready claim occupying the sole
      // refresh slot until the lease expires.
      const active = ledger.getActiveClaim(now());
      if (active && active.anidbId !== anidbId) {
        let previous;
        try {
          previous = await collectAniDbDetail({ anidbId: active.anidbId,
            loadPage: loadDetail });
        } catch { /* Keep the claim until exact detail can be read. */ }
        denied = authorizeCommit?.();
        if (denied) return denied;
        if (isCompleteAniDbDetail(previous, active.anidbId)) {
          ledger.finishFromDetail(active.id, previous, now());
        }
      }
      denied = authorizeCommit?.();
      if (denied) return denied;
      const claim = ledger.reserve({ anidbId, titleKnown: true,
        detailState: 'detail_pending', nowMs: now() });
      if (claim.state !== 'reserved') return { state: 'pending', reason: claim.reason };
      let submitted;
      try { submitted = await requestHydration({ anidbId }); }
      catch { submitted = { state: 'unavailable' }; }
      if (submitted?.state === 'queued' || submitted?.state === 'refresh_accepted') {
        return { state: 'pending', reason: 'refresh_queued', claimId: claim.claimId };
      }
      return { state: 'held', reason: 'refresh_unavailable', claimId: claim.claimId };
    },
  };
}
