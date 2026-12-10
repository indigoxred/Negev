const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validReason = (value) => typeof value === 'string' &&
  /^[a-z][a-z0-9_]{0,79}$/.test(value);
const held = () => ({ state: 'held', reason: 'review_evidence_unavailable' });

// Admin read only. The returned rows deliberately omit hashes, paths and
// indexer details; neither a review row nor its absence changes a job state.
export function listOperationalReview({ acquisitions, publishQueue, startQueue,
  completionQueue, shokoRescans = null,
  afterAttemptId = 0, limit = 20 } = {}) {
  if (typeof acquisitions?.listRejectedNeedsReview !== 'function' ||
      typeof acquisitions.getAttempt !== 'function' ||
      typeof publishQueue?.listReviewNeeded !== 'function' ||
      typeof startQueue?.listReviewNeeded !== 'function' ||
      typeof completionQueue?.listReviewNeeded !== 'function' ||
      (shokoRescans && typeof shokoRescans.listReviewNeeded !== 'function') ||
      !Number.isSafeInteger(afterAttemptId) || afterAttemptId < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw new TypeError('Invalid operational review');
  }
  let rejected, publish, starts, completions, rescans, removals;
  try {
    removals = acquisitions.listPendingRemovalReview?.({afterAttemptId,limit:limit+1}) ?? [];
    rejected = acquisitions.listRejectedNeedsReview({ afterAttemptId,
      limit: limit + 1 });
    publish = publishQueue.listReviewNeeded({ afterAttemptId,
      limit: limit + 1 });
    starts = startQueue.listReviewNeeded({ afterAttemptId,
      limit: limit + 1 });
    completions = completionQueue.listReviewNeeded({ afterAttemptId,
      limit: limit + 1 });
    rescans = shokoRescans?.listReviewNeeded({ afterAttemptId,
      limit: limit + 1 }) ?? [];
  } catch { return held(); }
  const ordered = (rows) => Array.isArray(rows) && rows.length <= limit + 1 &&
    rows.every((row, index) => validId(row?.attemptId) &&
      row.attemptId > (index === 0 ? afterAttemptId : rows[index - 1].attemptId));
  if (!ordered(rejected) || !ordered(publish) || !ordered(starts) ||
      !ordered(completions) || !ordered(rescans) || !ordered(removals)) return held();
  const removalIds = new Set(removals.map(row=>row.attemptId));
  const candidates = [
    ...removals.map(row=>({...row,stage:'removal_hold'})),
    ...rejected.map((row) => ({ ...row, stage: 'release_rejected' })),
    ...publish.map((row) => ({ ...row, stage: 'import_hold' })),
    ...starts.map((row) => ({ ...row, stage: 'start_hold' })),
    ...completions.map((row) => ({ ...row,
      stage: 'completion_interrupted' })),
    ...rescans.map((row) => ({ ...row, stage: 'shoko_rescan_hold' })),
  ].filter(row=>row.stage==='removal_hold' || !removalIds.has(row.attemptId)).sort((a, b) => a.attemptId - b.attemptId);
  if (new Set(candidates.map((row) => row.attemptId)).size !== candidates.length) {
    return held();
  }
  const items = [];
  for (const row of candidates.slice(0, limit)) {
    let requestId = row.requestId;
    let anidbId = row.anidbId;
    const observedMs = row.stage === 'release_rejected' ||
      row.stage === 'completion_interrupted' ||
      row.stage === 'shoko_rescan_hold' || row.stage === 'removal_hold'
      ? row.observedMs : row.checkedMs;
    if (row.stage === 'import_hold' || row.stage === 'start_hold' ||
        row.stage === 'completion_interrupted') {
      let attempt;
      try { attempt = acquisitions.getAttempt(row.attemptId); }
      catch { return held(); }
      if (attempt?.id !== row.attemptId) return held();
      requestId = attempt.requestId;
      anidbId = attempt.anidbId;
    }
    if (!validId(requestId) || !validId(anidbId) ||
        !validReason(row.reason) || !Number.isSafeInteger(observedMs) ||
        observedMs < 0) return held();
    const reason = row.stage === 'import_hold' && row.reason === 'extra_identity_unavailable' &&
      row.detailReason === 'registry_no_matching_digest' ? row.detailReason : row.reason;
    items.push({ attemptId: row.attemptId, requestId, anidbId,
      stage: row.stage, reason, observedMs });
  }
  return { state: 'review', items,
    nextAfterAttemptId: candidates.length > limit ? items.at(-1).attemptId : null };
}
