# Final handover batch verification

Verified 1 December 2026 (Sydney). This record covers the 17 corrections in [the checklist](2026-12-01-handover-17-checklist.md).

[PR #586](https://github.com/indigoxred/Negev/pull/586) merged into main at `61c182e93580164e8d7aa6474dbc77823b3274d7`. The official [v0.0.347 release](https://github.com/indigoxred/Negev/releases/tag/v0.0.347) is deployed.

## Tests and review

- Frozen Windows suite: **4,902 passed, 0 failed, 50 platform/browser skips**.
- [Exact-head Linux CI](https://github.com/indigoxred/Negev/actions/runs/46533110212): **4,952 passed, 0 failed, 0 skipped**, including all six fresh-navigation cases and both 54-card Back paths. Windows hashing and Docker checks passed too.
- Clean-source acceptance: **61 grouped reconstruction checks, plus 11 separate historical API upgrade checks, passed**. These are equivalent reconstructions, not the deferred original acceptance archive.
- Independent domain and whole-branch reviews passed. The final review reproduced and cleared additional route-boundary cases: nullable/same-tick file mutations, transient-result masking, local-range invalidation, explicit navigation and the real legacy recovery dialog/API path.
- [Merged-main CI](https://github.com/indigoxred/Negev/actions/runs/46534824722), [release-tag CI](https://github.com/indigoxred/Negev/actions/runs/46534859388) and [official publisher](https://github.com/indigoxred/Negev/actions/runs/46534859474) passed. The tag's first attempt reported "Browser debugging port unavailable" for its second viewport; the unchanged failed-job retry passed. No assertion, timeout or safety gate was weakened.

## Deployment and checks after deployment

- Official image digest: `sha256:cb43afeeff2005da09df416d0d73a316304fd0a2df073c5fbe817d93f1121d19`.
- Image and running container: **348 Git blob hashes matched**, package `0.0.347`, no extra source files.
- Isolated installed-data rehearsal: expected rows in **108 existing tables matched**; the check allowed normal expired candidate-memo cleanup. The metadata-signature table brought the total to 109. Integrity and foreign-key checks passed; a second open was idempotent. Networking was disabled and media mounts were read-only.
- Guarded native update preserved **16 mounts, environment, host settings, five credential files and 29 unrelated containers**.
- **267 owning regression tests passed after deployment**, with zero failures or skips, using the official image in a separate container. It had no production data, credentials or networking. Coverage includes real HTTP/SQLite authorization and release-choice chains, reservation safety, multipart races/cache upgrades, workers and UI controllers.
- Public HTTPS: all **46 versioned text assets** matched the running source. Revision: `7ed7c7ba6eaf7e1375cf2d0c1f04fc60b066f19dee8304ccc334f016cc4fb932`. Eight unauthenticated/path controls passed. CSP remained strict and analytics markup was absent. NAS-origin samples were 73 ms for HTML and 25 ms for the anonymous session response.
- Built-in browser, signed in: Back restored **54 cards**, the originating card's focus and zero duplicates. Explicit Discover navigation refreshed to the first page. A focused request stayed collapsed through Refresh; its previous expanded preference was restored afterward. The live old whole-title summary correctly identified its own verified count and expired result. Console warnings/errors: **none**.
- Final preservation check after browser testing: **six users, 74 requests and all 16 protected record sets intact**; five credential files unchanged; database integrity `ok`; zero foreign-key errors, restarts or error log lines.

Uncertain sends and unproven legacy consent remain held. Ordinary chosen receipts stay read-only. This batch does not turn reconstructed acceptance or already-linked arrivals into evidence for separately scoped historical-archive or automatic-rescan claims.
