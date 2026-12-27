// Shared with query-plan qualification so it measures the actual worker SQL.
export const directAvailabilityQueries = Object.freeze({
  due: `SELECT anidb_id AS anidbId,episode_id AS episodeId,
    observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority FROM direct_availability_targets
    WHERE due_ms<=? ORDER BY due_ms,priority DESC,anidb_id,episode_id LIMIT 1`,
  unprovedDue: `SELECT anidb_id AS anidbId,episode_id AS episodeId,
    observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority FROM direct_availability_targets
    WHERE state<>'available' AND due_ms<=?
    ORDER BY due_ms,priority DESC,anidb_id,episode_id LIMIT 1`,
  pendingDue: `SELECT anidb_id AS anidbId,episode_id AS episodeId,
    observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority FROM direct_availability_targets
    WHERE state='pending' AND priority=0 AND due_ms<=?
    ORDER BY due_ms,anidb_id,episode_id LIMIT 1`,
  newestPriority: `SELECT anidb_id AS anidbId,episode_id AS episodeId,
    observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority FROM direct_availability_targets
    WHERE state IN ('pending','unknown') AND priority=1 AND interactive_until_ms=0 AND due_ms<=?
    ORDER BY observed_ms DESC,anidb_id,episode_id LIMIT 1`,
  oldestPriority: `SELECT anidb_id AS anidbId,episode_id AS episodeId,
    observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority FROM direct_availability_targets
    WHERE state IN ('pending','unknown') AND priority=1 AND interactive_until_ms=0 AND due_ms<=?
    AND version>1 AND event_observed_ms IS NOT NULL AND state='pending' ORDER BY observed_ms ASC,anidb_id DESC,episode_id DESC LIMIT 1`,
  interactiveDue: `SELECT anidb_id AS anidbId,episode_id AS episodeId,
    observed_ms AS observedMs,event_observed_ms AS eventObservedMs,version,priority FROM direct_availability_targets
    WHERE due_ms<=? AND interactive_until_ms>0 AND interactive_until_ms>?
    ORDER BY due_ms,anidb_id,episode_id LIMIT 1`,
});
