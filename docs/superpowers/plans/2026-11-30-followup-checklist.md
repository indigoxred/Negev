# Review follow-up checklist

Owner approved all 20 items in order. No safety checks may be weakened. Each batch requires regression tests, independent review and exact-head CI before merging. Final release/deployment/live verification is required before COMPLETE. Original archive 98 remains deferred; rescan dispatch 91 remains unverified unless a genuine qualifying event occurs.

[Implementation plan](2026-11-30-followup-implementation.md). Statuses are for this new 20-item list, separate from the earlier 103-item audit.

[Release and verification](../../releases/v0.0.345-verification.md). All items were regression-tested and independently reviewed; the exact released image was deployed and checked live. Artificial race/crash cases use controlled tests.

Counts: COMPLETE 20. Total 20.

1. **COMPLETE** — Recheck the device session before saving Airing tracking.

2. **COMPLETE** — Recheck permission before changing a saved release-group preference.

3. **COMPLETE** — Prevent stale multipart evidence from marking an episode complete.

4. **COMPLETE** — Stop a delayed Plex positive from reviving a newer removal.

5. **COMPLETE** — Let whole-title checks progress past missing or temporarily unavailable episodes.

6. **COMPLETE** — Keep valid title-check evidence when only the Plex scope lease expires.

7. **COMPLETE** — Recover failed result saves in the start, completion and publish queues.

8. **COMPLETE** — Resume provably unsent reservations after restart.

9. **COMPLETE** — Consume an observed Manual subset against its original saved choice.

10. **COMPLETE** — Recover a provably unsent Auto reservation when the listing changes.

11. **COMPLETE** — Skip a combined video only when all episodes in that file are safely excluded.

12. **COMPLETE** — Report Shoko feed readiness correctly during disconnect and rejoin.

13. **COMPLETE** — Prevent an older bonus retry from being starved by a moving due date.

14. **COMPLETE** — Make Manual Pick’s pack badge agree with its receipt.

15. **COMPLETE** — Restore the loaded Discover extent and originating card on Back.

16. **COMPLETE** — Keep the default Discover view on first-page Retry. The owner correction in v0.0.346 removes the unapproved seasonal shelf; ranked-list Retry and stale-session guards still pass.

17. **COMPLETE** — Keep focused-request expansion local to that view.

18. **COMPLETE** — Use an already-returned English title on the first search result.

19. **COMPLETE** — Explain an empty future-year Released titles filter.

20. **COMPLETE** — Distinguish missing Git from missing historical objects and document prerequisites.
