# Review follow-up checklist

Owner approved all20items in order. No safety checks may be weakened. Each batch requires regression tests, independent review and exact-headCI before merging. Final release/deployment/live verification is required before COMPLETE. Original archive98 remains deferred; rescan dispatch91 remains unverified unless a genuine qualifying event occurs.

[Implementation plan](2026-11-30-followup-implementation.md). Statuses are for this new20-item list, separate from the earlier103-item audit.

Counts: MERGED 12; TESTED 8. Total20.

1\. **MERGED** — Recheck the device session before saving Airing tracking. PR581 merged after independent review and all three CI jobs passed; deployment remains pending.

2\. **MERGED** — Recheck permission before changing a saved release-group preference. PR581 merged after independent review and all three CI jobs passed; deployment remains pending.

3\. **MERGED** — Prevent stale multipart evidence from marking an episode complete. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

4\. **MERGED** — Stop a delayed Plex positive from reviving a newer removal. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

5\. **MERGED** — Let whole-title checks progress past missing or temporarily unavailable episodes. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

6\. **MERGED** — Keep valid title-check evidence when only the Plex scope lease expires. PR582 merged after independent review, full unit suite and all three CI jobs passed; deployment pending.

7\. **MERGED** — Recover failed result saves in the start, completion and publish queues. PR583 merged after independent review, full unit suite and all three exact-head CI jobs passed; deployment pending.

8\. **MERGED** — Resume provably unsent reservations after restart. PR583 merged after independent review, full unit suite and all three exact-head CI jobs passed; deployment pending.

9\. **MERGED** — Consume an observed Manual subset against its original saved choice. PR583 merged after independent review, full unit suite and all three exact-head CI jobs passed; deployment pending.

10\. **MERGED** — Recover a provably unsent Auto reservation when the listing changes. PR583 merged after independent review, full unit suite and all three exact-head CI jobs passed; deployment pending.

11\. **MERGED** — Skip a combined video only when all episodes in that file are safely excluded. PR583 merged after independent review, full unit suite and all three exact-head CI jobs passed; deployment pending.

12\. **MERGED** — Report Shoko feed readiness correctly during disconnect and rejoin. PR583 merged after independent review, full unit suite and all three exact-head CI jobs passed; deployment pending.

13\. **TESTED** — Prevent an older bonus retry from being starved by a moving due date. Real bonus SQL fairness survives moving due times; full-pack badge matches unredacted receipt without revealing hidden filenames.

14\. **TESTED** — Make Manual Pick’s pack badge agree with its receipt. Real bonus SQL fairness survives moving due times; full-pack badge matches unredacted receipt without revealing hidden filenames.

15\. **TESTED** — Restore the loaded Discover extent and originating card on Back. Loaded Discover window and focus persist on Back; guarded Retry keeps both shelves; focused history expansion stays local while real preferences persist. New browser regression awaits CI.

16\. **TESTED** — Keep both default Discover sections on first-page Retry. Loaded Discover window and focus persist on Back; guarded Retry keeps both shelves; focused history expansion stays local while real preferences persist. New browser regression awaits CI.

17\. **TESTED** — Keep focused-request expansion local to that view. Loaded Discover window and focus persist on Back; guarded Retry keeps both shelves; focused history expansion stays local while real preferences persist. New browser regression awaits CI.

18\. **TESTED** — Use an already-returned English title on the first search result. Already-returned English metadata updates one read safely; Released filter empty state links to announcements; missing Git and missing tags have distinct tested diagnostics.

19\. **TESTED** — Explain an empty future-year Released titles filter. Already-returned English metadata updates one read safely; Released filter empty state links to announcements; missing Git and missing tags have distinct tested diagnostics.

20\. **TESTED** — Distinguish missing Git from missing historical objects and document prerequisites. Already-returned English metadata updates one read safely; Released filter empty state links to announcements; missing Git and missing tags have distinct tested diagnostics.
