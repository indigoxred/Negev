# Review follow-up checklist

Owner approved all20items in order. No safety checks may be weakened. Each batch requires regression tests, independent review and exact-headCI before merging. Final release/deployment/live verification is required before COMPLETE. Original archive98 remains deferred; rescan dispatch91 remains unverified unless a genuine qualifying event occurs.

[Implementation plan](2026-11-30-followup-implementation.md). Statuses are for this new20-item list, separate from the earlier103-item audit.

Counts: MERGED 2; TESTED 4; PENDING 14. Total20.

1\. **MERGED** — Recheck the device session before saving Airing tracking. PR581 merged after independent review and all three CI jobs passed; deployment remains pending.

2\. **MERGED** — Recheck permission before changing a saved release-group preference. PR581 merged after independent review and all three CI jobs passed; deployment remains pending.

3\. **TESTED** — Prevent stale multipart evidence from marking an episode complete. Multipart provenance and delayed positive-card regressions pass; awaiting batch review, CI and deployment.

4\. **TESTED** — Stop a delayed Plex positive from reviving a newer removal. Multipart provenance and delayed positive-card regressions pass; awaiting batch review, CI and deployment.

5\. **TESTED** — Let whole-title checks progress past missing or temporarily unavailable episodes. Healthy missing targets finish unknown; transient targets yield with durable retry; scope-expiry proof preservation passes.

6\. **TESTED** — Keep valid title-check evidence when only the Plex scope lease expires. Healthy missing targets finish unknown; transient targets yield with durable retry; scope-expiry proof preservation passes.

7\. **PENDING** — Recover failed result saves in the start, completion and publish queues.

8\. **PENDING** — Resume provably unsent reservations after restart.

9\. **PENDING** — Consume an observed Manual subset against its original saved choice.

10\. **PENDING** — Recover a provably unsent Auto reservation when the listing changes.

11\. **PENDING** — Skip a combined video only when all episodes in that file are safely excluded.

12\. **PENDING** — Report Shoko feed readiness correctly during disconnect and rejoin.

13\. **PENDING** — Prevent an older bonus retry from being starved by a moving due date.

14\. **PENDING** — Make Manual Pick’s pack badge agree with its receipt.

15\. **PENDING** — Restore the loaded Discover extent and originating card on Back.

16\. **PENDING** — Keep both default Discover sections on first-page Retry.

17\. **PENDING** — Keep focused-request expansion local to that view.

18\. **PENDING** — Use an already-returned English title on the first search result.

19\. **PENDING** — Explain an empty future-year Released titles filter.

20\. **PENDING** — Distinguish missing Git from missing historical objects and document prerequisites.
