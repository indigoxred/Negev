# Review follow-up checklist

Owner approved all20items in order. No safety checks may be weakened. Each batch requires regression tests, independent review and exact-headCI before merging. Final release/deployment/live verification is required before COMPLETE. Original archive98 remains deferred; rescan dispatch91 remains unverified unless a genuine qualifying event occurs.

[Implementation plan](2026-11-30-followup-implementation.md). Statuses are for this new20-item list, separate from the earlier103-item audit.

Counts: MERGED 6; TESTED 6; PENDING 8. Total20.

1\. **MERGED** — Recheck the device session before saving Airing tracking. PR581 merged after independent review and all three CI jobs passed; deployment remains pending.

2\. **MERGED** — Recheck permission before changing a saved release-group preference. PR581 merged after independent review and all three CI jobs passed; deployment remains pending.

3\. **MERGED** — Prevent stale multipart evidence from marking an episode complete. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

4\. **MERGED** — Stop a delayed Plex positive from reviving a newer removal. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

5\. **MERGED** — Let whole-title checks progress past missing or temporarily unavailable episodes. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

6\. **MERGED** — Keep valid title-check evidence when only the Plex scope lease expires. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

7\. **TESTED** — Recover failed result saves in the start, completion and publish queues. Live media-save recovery and provably unsent watch/Manual reservation restart controls pass; uncertain dispatch remains held.

8\. **TESTED** — Resume provably unsent reservations after restart. Live media-save recovery and provably unsent watch/Manual reservation restart controls pass; uncertain dispatch remains held.

9\. **TESTED** — Consume an observed Manual subset against its original saved choice. Exact full-choice receipt persists with reservation; subset completion consumes only matching original revision, hash and files. Real stage regression and controls pass.

10\. **TESTED** — Recover a provably unsent Auto reservation when the listing changes. Transport/metainfo Auto replacement, whole-file exclusion safety, and reconnect/rejoin readiness controls pass.

11\. **TESTED** — Skip a combined video only when all episodes in that file are safely excluded. Transport/metainfo Auto replacement, whole-file exclusion safety, and reconnect/rejoin readiness controls pass.

12\. **TESTED** — Report Shoko feed readiness correctly during disconnect and rejoin. Transport/metainfo Auto replacement, whole-file exclusion safety, and reconnect/rejoin readiness controls pass.

13\. **PENDING** — Prevent an older bonus retry from being starved by a moving due date.

14\. **PENDING** — Make Manual Pick’s pack badge agree with its receipt.

15\. **PENDING** — Restore the loaded Discover extent and originating card on Back.

16\. **PENDING** — Keep both default Discover sections on first-page Retry.

17\. **PENDING** — Keep focused-request expansion local to that view.

18\. **PENDING** — Use an already-returned English title on the first search result.

19\. **PENDING** — Explain an empty future-year Released titles filter.

20\. **PENDING** — Distinguish missing Git from missing historical objects and document prerequisites.
