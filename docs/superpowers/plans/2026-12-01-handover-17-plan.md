# Final handover corrections implementation plan

> Use superpowers:subagent-driven-development for independent domains and test-driven-development for each correction.

**Goal:** Complete, review, merge, deploy and live-test all 17 authorized corrections.

**Architecture:** Preserve current ledger/observer boundaries. Share canonical multipart verification; reconcile only demonstrably unsent reservations atomically. No unrelated UI changes or broad refactor.

**Tech Stack:** Node 24, SQLite, Fastify, browser modules, pnpm and immutable Docker releases.

**Spec:** [Owner-approved acceptance](2026-12-01-handover-17-spec.md).

## Global constraints

- Exact hash/files/episode scope, public ownership, Manual consent and current device permissions remain enforced.
- Unknown provider results never prove missing media. Uncertain external writes remain held and never replay.
- Legacy recovery requires retained exact evidence or an explicit operator disposition; never guess consent.
- Strict CSP, analytics-off, separate Discover/Airing and release-only default remain.
- Each domain gets targeted RED/GREEN tests and independent review; combined full suite, whole-branch review and exact-head CI pass before main merge. One reviewed integration release avoids repeated deployment downtime.
- Reuse existing dedicated checkout on a fix branch. Owner already authorized push, merge, release and deployment; no further confirmation is needed.

## Review focus

Authorization changes during async waits; same-timestamp metadata contradictions; late component invalidation; atomic replacement rollback/dispatch races; legacy consent ambiguity; pagination/focus and saved preferences.

## Tasks

### 1. Authorize optional work before it starts. Restricted or revoked sessions currently trigger hydration/title-check work before receiving403/401; both features are enabled here. Recheck the device immediately before committing work.

Files: src/web/user-app.mjs; src/catalogue/catalogue-hydrator.mjs; callback adapter in user-service.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 2. Recover proven-unsent Auto reservations. Confirmed ordinary-season block after one pre-add503. Cover changed listing/torrent, newly public episodes, separate episode replacements, and A→B→A. Ambiguous dispatches must stay held.

Files: src/acquisition/acquisition-ledger.mjs and submission/preflight processors.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 3. Withdraw contradictory saved multipart proofs even when Shoko’s timestamp is unchanged. A verified coverage gap currently remains Available across restart until proof expiry.

Files: src/availability/current-file-proof-read.mjs and inventory invalidation.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 4. Fence all component revisions before returning live multipart Available. Earlier-part invalidation during the final read can still produce one incorrect response; the durable writer already rejects it.

Files: src/availability/observe-file-candidate-target.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 5. Validate fresh movie identity for multipart proofs. Current file metadata mapping to TMDB202 can still validate a card selected using stale TMDB101 metadata.

Files: src/availability/observe-file-candidate-target.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 6. Make on-demand multipart verification work without a populated inventory. Supported inventory-off/partially populated setups incorrectly finish Unknown; current installed inventory/backfill are enabled. Reuse the corrected component-verification path.

Files: src/availability/observe-file-candidate-target.mjs; user-service.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 7. Retry transient Plex failures in whole-title jobs. GUID or exact-card503 becomes a completed Unknown; recovering Plex does not resume that entry. Healthy empty results must still settle normally.

Files: src/availability/plex-availability-service.mjs; title-check worker.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 8. Preserve a valid Manual choice receipt across future-preference-only edits. Observed subsets can remain pinned after changing/clearing the future group, although the selected release did not change.

Files: src/acquisition/acquisition-ledger.mjs; release-control.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 9. Fix disabled-account deletion with new acquisition journals. Choice/replacement receipts currently cause foreign-key failure and rollback; retain any history that deletion intentionally keeps.

Files: src/auth/delete-account.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 10. Admin presence diagnostic: confirmed misleading public_plex_verified for an incomplete multipart episode. It does not start downloads. Include in the shared-proof correction if small; it is not a separate handover blocker.

Files: src/web/user-service.mjs; shared multipart observer.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 11. Ignore obsolete failed Shoko rejoins. Confirmed second-disconnect case causes a five-minute recovery delay; no lost-media evidence.

Files: src/availability/shoko-signalr-feed.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 12. Bound older optional-file retries while new extras keep arriving. Confirmed starvation concerns bonus files, not regular episodes.

Files: src/acquisition/acquisition-pipeline.mjs; bonus-pack-ledger.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 13. Refresh Discover on a fresh navigation while preserving title-page Back restoration. The failed-shelf case is obsolete; stale ranked-list reuse still reproduces.

Files: src/web/public/app.js; browse-controller.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 14. Apply an already-learned English title when English is enabled after classification. Confirmed visible-card bug; a new search works.

Files: src/web/public/search-controller.mjs; view-helpers.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 15. Keep a focused request’s explicit collapse through polling and Refresh. Confirmed; ordinary history retains the preference correctly.

Files: src/web/public/request-controller.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 16. Clarify expired whole-title-check counts. Live0 playable/1 earlier disagrees visually with the independently verified1/1 episode status. Label the check’s age/scope; no evidence this wording starts downloads.

Files: src/web/public/detail-controller.mjs.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.

### 17. Legacy Manual subsets without receipts need explicit recovery/disposition if affected. Their conservative hold is intentional; only reconcile automatically when retained evidence proves the exact original choice.

Files: src/acquisition/acquisition-ledger.mjs; guarded legacy choice recovery.

- [x] Reproduce with a failing regression and working/safety controls.
- [x] Apply the smallest safe correction; run owning test suite.
- [x] Independently review and resolve findings.
- [ ] Include in integrated CI, deployment and post-deploy verification.
