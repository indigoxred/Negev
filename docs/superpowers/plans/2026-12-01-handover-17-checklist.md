# Final handover checklist

Owner authorized items 1–17. Tests, independent review, main integration, release and post-deployment verification are required before COMPLETE. Items 18+ from the review remain outside this implementation request.

Counts: {"TESTED":17}. Total 17.

1. **TESTED** — Authorize optional work before it starts. Restricted or revoked sessions currently trigger hydration/title-check work before receiving403/401; both features are enabled here. Recheck the device immediately before committing work. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

2. **TESTED** — Recover proven-unsent Auto reservations. Confirmed ordinary-season block after one pre-add503. Cover changed listing/torrent, newly public episodes, separate episode replacements, and A→B→A. Ambiguous dispatches must stay held. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

3. **TESTED** — Withdraw contradictory saved multipart proofs even when Shoko’s timestamp is unchanged. A verified coverage gap currently remains Available across restart until proof expiry. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

4. **TESTED** — Fence all component revisions before returning live multipart Available. Earlier-part invalidation during the final read can still produce one incorrect response; the durable writer already rejects it. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

5. **TESTED** — Validate fresh movie identity for multipart proofs. Current file metadata mapping to TMDB202 can still validate a card selected using stale TMDB101 metadata. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

6. **TESTED** — Make on-demand multipart verification work without a populated inventory. Supported inventory-off/partially populated setups incorrectly finish Unknown; current installed inventory/backfill are enabled. Reuse the corrected component-verification path. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

7. **TESTED** — Retry transient Plex failures in whole-title jobs. GUID or exact-card503 becomes a completed Unknown; recovering Plex does not resume that entry. Healthy empty results must still settle normally. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

8. **TESTED** — Preserve a valid Manual choice receipt across future-preference-only edits. Observed subsets can remain pinned after changing/clearing the future group, although the selected release did not change. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

9. **TESTED** — Fix disabled-account deletion with new acquisition journals. Choice/replacement receipts currently cause foreign-key failure and rollback; retain any history that deletion intentionally keeps. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

10. **TESTED** — Admin presence diagnostic: confirmed misleading public_plex_verified for an incomplete multipart episode. It does not start downloads. Include in the shared-proof correction if small; it is not a separate handover blocker. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

11. **TESTED** — Ignore obsolete failed Shoko rejoins. Confirmed second-disconnect case causes a five-minute recovery delay; no lost-media evidence. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

12. **TESTED** — Bound older optional-file retries while new extras keep arriving. Confirmed starvation concerns bonus files, not regular episodes. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

13. **TESTED** — Refresh Discover on a fresh navigation while preserving title-page Back restoration. The failed-shelf case is obsolete; stale ranked-list reuse still reproduces. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

14. **TESTED** — Apply an already-learned English title when English is enabled after classification. Confirmed visible-card bug; a new search works. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

15. **TESTED** — Keep a focused request’s explicit collapse through polling and Refresh. Confirmed; ordinary history retains the preference correctly. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

16. **TESTED** — Clarify expired whole-title-check counts. Live0 playable/1 earlier disagrees visually with the independently verified1/1 episode status. Label the check’s age/scope; no evidence this wording starts downloads. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.

17. **TESTED** — Legacy Manual subsets without receipts need explicit recovery/disposition if affected. Their conservative hold is intentional; only reconcile automatically when retained evidence proves the exact original choice. Frozen full suite: 4,902 passed, 0 failed, 50 platform/browser skips. Independent review passed; CI, deployment and post-deployment checks pending.
