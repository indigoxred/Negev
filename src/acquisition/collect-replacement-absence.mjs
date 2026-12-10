const held = reason => ({ state: 'held', reason });

// Both providers and the import staging fence are observed anew. An older
// library reconciliation or a positive-only cache cannot authorize a send.
export async function collectReplacementAbsence({ anidbId, episodeIds, kind,
  publicLibraryIds, readEpisode, readPlex, readImportActivity, now = Date.now }) {
  if (kind !== 'series' || episodeIds.length !== 1 || !readImportActivity) {
    return held('replacement_scope_unverified');
  }
  const scope = { anidbId, episodeIds };
  const startedMs = now();
  const before = await readImportActivity(true, scope);
  if (before.state !== 'quiet_observed' || !before.fingerprint) return held('import_activity_unverified');
  const target = { anidbId, episodeId: episodeIds[0] };
  const identity = await readEpisode(target);
  if (identity.state === 'busy') return held('metadata_reader_busy');
  if (identity.state !== 'replacement_identity' || identity.anidbId !== anidbId ||
      identity.episodeId !== target.episodeId) return held('target_not_proven_missing');
  const importFingerprint = JSON.stringify([before.fingerprint, before.unrelatedPendingKeys]);
  const first = await readPlex(identity, { sweep: 1, importFingerprint });
  if (first.state === 'continuing') return held('replacement_scope_check_pending');
  if (first.state === 'available') return held('target_already_available');
  if (first.state !== 'absent' || !first.fingerprint) return held('replacement_scope_unverified');
  const second = await readPlex(identity, { sweep: 2, importFingerprint, expectedCohort: first.cohort });
  if (second.state === 'continuing') return held('replacement_scope_check_pending');
  if (second.state === 'available') return held('target_already_available');
  if (second.state !== 'absent' || second.fingerprint !== first.fingerprint) {
    return held('replacement_scope_unverified');
  }
  const current = await readEpisode(target);
  if (current.state === 'busy') return held('metadata_reader_busy');
  if (JSON.stringify(current) !== JSON.stringify(identity)) return held('target_not_proven_missing');
  const after = await readImportActivity(true, scope);
  const observedAtMs = now();
  if (after.state !== 'quiet_observed' || after.fingerprint !== before.fingerprint ||
      JSON.stringify(after.unrelatedPendingKeys) !== JSON.stringify(before.unrelatedPendingKeys)) {
    return held('import_activity_unverified');
  }
  if (!Number.isSafeInteger(startedMs) || observedAtMs < startedMs ||
      observedAtMs - startedMs > 25_000) return held('availability_evidence_stale');
  return { ...scope, observedAtMs,
    shoko: { state: 'ok', complete: true, files: [] },
    plex: { state: 'ok', complete: true, sourceVerified: true, parts: [], libraryIds: publicLibraryIds },
    importFence: { ...scope, state: 'settled', beforeObservedAtMs: startedMs, afterObservedAtMs: observedAtMs } };
}
