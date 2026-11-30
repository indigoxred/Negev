# Review follow-up implementation plan

> Use superpowers:executing-plans, test-driven-development and requesting-code-review.

**Goal:** Complete the owner-approved 20-item follow-up in numerical order, then deploy and verify live.

**Architecture:** Keep existing boundaries; repair commit-time authorization, evidence provenance and durable queue recovery, then bounded browser defects. No broad refactor or changed download policy.

**Tech stack:** Node24, native SQLite, Fastify, browser ES modules, pnpm, versioned Docker deployment.

**Spec:** Owner-approved checklist copied below; the acceptance text is binding.

## Global constraints

- Preserve exact hash/files/episode/manual revision consent; ambiguous external writes remain held.
- Unknown metadata or provider failures never prove absence or playable completion.
- Current session/permissions govern final writes; strict CSP, analytics-off and disabled proxy trust stay.
- No manufactured media arrivals, claim resets or weakened credentials/403 latches.
- Original archive98 stays deferred; automatic rescan91 cannot be claimed from a direct link.
- Work inline in existing dedicated checkout on fix branches. Owner already authorized push/merge/release/deploy.

## Ordered batches

1. Items1–2 authorization.
2. Items3–6 availability.
3. Items7–12 acquisition and feed readiness.
4. Items13–20 bounded follow-up and releasev0.0.345.

Each batch: regressions fail for the expected reason; minimal implementation; targeted tests then full native suite; fresh-context independent branch review; resolve important findings; pushPR; exact-headCI including browser/Windows/container checks passes before merge. Later work may proceed after the earlier numbered implementation is tested while CI runs; merging remains ordered. Final official publisher, isolated installed-data rehearsal, source identity and guarded deployment must pass before live verification.

## Review focus

Session invalidation during awaits; stale metadata arriving before a snapshot; result saves failing after external work; crash-restart with uncertain adds; route/session cancellation and loaded browser extent. Add positive and adversarial controls in their owning tasks.

## Tasks

### 1. Recheck the device session before saving Airing tracking.

Files: src/web/user-app.mjs; test/airing-preference-concurrency.test.mjs.

Acceptance: A single-device logout during title lookup currently prevents the reply but not the saved change. Test logout during the wait; neither data nor success may commit.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 2. Recheck permission before changing a saved release-group preference.

Files: src/web/user-app.mjs; src/acquisition/release-selection.mjs; test/user-release-selection.test.mjs.

Acceptance: A downgrade during Manual preflight can still change the hidden future preference on an all-ages title. Preserve the original group; restricted-title rejection already works.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 3. Prevent stale multipart evidence from marking an episode complete.

Files: src/availability/observe-file-candidate-target.mjs; shoko-episode-files.mjs; file-backfill-worker.mjs; test/multipart-backfill.test.mjs.

Acceptance: Old sibling coverage can be stamped with a newer generation and survive restart. Validate every part’s actual metadata provenance; API, catalogue and Library must all reject the gap.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 4. Stop a delayed Plex positive from reviving a newer removal.

Files: src/availability/plex-availability-service.mjs; plex-card-index.mjs; test/plex-availability-service.test.mjs.

Acceptance: The GUID/includeProof path timestamps an old response when it finishes. A newer removal must win, while the valid-positive and delayed-404 controls continue passing.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 5. Let whole-title checks progress past missing or temporarily unavailable episodes.

Files: src/availability/observe-indexed-target.mjs; title-check-worker.mjs; title-check-ledger.mjs; related tests.

Acceptance: Healthy empty files/not-imported/empty candidate results currently retry the first target forever. Settle healthy uncertainty without claiming absence; retry transient failures without starving later targets.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 6. Keep valid title-check evidence when only the Plex scope lease expires.

Files: src/availability/plex-availability-service.mjs; title-check-worker.mjs; related tests.

Acceptance: A lease crossing during a read can erase a positive and finish the job as unknown. Renew or defer without treating expiry as removal; real scope changes must still invalidate evidence.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 7. Recover failed result saves in the start, completion and publish queues.

Files: src/acquisition/acquisition-pipeline.mjs; media queues and tests.

Acceptance: These three lanes can stay unfinished until restart. Reconcile only idle claims, preserve ambiguous external outcomes, and retain a later batch failure even when an earlier item succeeded.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 8. Resume provably unsent reservations after restart.

Files: src/acquisition/acquisition-request-queue.mjs; acquisition-ledger.mjs; request processor and tests.

Acceptance: One shared recovery gap affects an Airing watch and an exact Manual subset. Test the reserved episode and later aired targets; retain review holds whenever an add might have reached qBittorrent.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 9. Consume an observed Manual subset against its original saved choice.

Files: src/acquisition/acquisition-ledger.mjs; acquisition-request-processor.mjs; tests.

Acceptance: A crash before choice consumption can leave the larger choice pinned and suppress searches for a sibling that later becomes missing. Preserve exact revision, hash, files and target ownership.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 10. Recover a provably unsent Auto reservation when the listing changes.

Files: src/acquisition/acquisition-ledger.mjs; submit-stopped-candidate.mjs; request processor and tests.

Acceptance: The real ledger blocks a replacement GUID even with the same supplied hash. Before changing policy, add the full transport/metainfo reproduction for original GUID, re-GUID same bytes, and a different eligible Auto release. Preserve exact Manual choice and uncertain-add holds.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 11. Skip a combined video only when all episodes in that file are safely excluded.

Files: src/acquisition/select-missing-files.mjs; plan-torrent-targets.mjs; acquisition-request-processor.mjs; tests.

Acceptance: Owned E1-E2 in one file currently block independent missing E3-E6. Test both-public and active-plus-public cases; keep rejecting a physical file that truly straddles wanted and excluded episodes.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 12. Report Shoko feed readiness correctly during disconnect and rejoin.

Files: src/availability/shoko-signalr-feed.mjs; shoko-feed-supervisor.mjs; tests.

Acceptance: The supervisor reports connected before the subscription is restored. Gap debt is already flagged; readiness must also stay false until rejoin succeeds. No live lost-event claim is made.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 13. Prevent an older bonus retry from being starved by a moving due date.

Files: src/acquisition/acquisition-pipeline.mjs; bonus-pack-ledger.mjs; tests.

Acceptance: Confirmed scheduler/cursor behavior with a faithful moving-due queue fixture. Test real ledger integration before the fix; optional bonuses do not justify blocking the main download fixes.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 14. Make Manual Pick’s pack badge agree with its receipt.

Files: src/web/restricted-release-view.mjs; src/web/public/release-row.mjs; tests.

Acceptance: Compute the pack-wide registration tier before hiding filenames. Mixed verified/unknown and all-likely packs disagree today; no incorrect download was observed.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 15. Restore the loaded Discover extent and originating card on Back.

Files: src/web/public/app.js; browse-controller.mjs; route-focus.mjs; tests.

Acceptance: Live pointer reproduction: 54 cards, open card45, return settles at36 with the card absent and BODY focused. Add a stable fallback if the card disappears legitimately. Our scroll value was not the reviewer’s reported zero.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 16. Keep both default Discover sections on first-page Retry.

Files: src/web/public/browse-controller.mjs; tests.

Acceptance: The real Retry handler changes to an explicit-filter route and loses featured mode. Confirmed without a production outage. Preserve the current default and route/session guards.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 17. Keep focused-request expansion local to that view.

Files: src/web/public/request-controller.mjs; tests.

Acceptance: Show all requests inherits temporary open=true even though the saved choice is closed. Restore the saved choice on leaving focus; normal append and persistent preferences must still work.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 18. Use an already-returned English title on the first search result.

Files: src/web/public/search-controller.mjs; tests.

Acceptance: Classification supplies the translation, but an existing original title prevents merging/rerendering it. Confirmed with a one-read control; no extra provider fetch is needed.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 19. Explain an empty future-year Released titles filter.

Files: src/web/public/browse-controller.mjs; tests.

Acceptance: The generic empty-state hint suggests missing catalogue data even when announcements were intentionally excluded. A short message/link is enough; keep Released titles as the default. The particular named 2029 example was not independently checked.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

### 20. Distinguish missing Git from missing historical objects and document prerequisites.

Files: tools/historical-code.mjs; docs/how-it-works.md; tests.

Acceptance: historical-code.mjs maps executable-not-found to a tag error. Mention Git and fetched pinned tags in development instructions; never skip the historical safety checks to make a shallow environment pass.

- [x] Add real-module regression(s) with positive/safety controls.
- [x] Observe expected RED.
- [x] Implement minimal fix and observe GREEN.
- [x] Run relevant existing checks; record in ledger/checklist.
- [x] Include in the ordered batch review and merge gate.

