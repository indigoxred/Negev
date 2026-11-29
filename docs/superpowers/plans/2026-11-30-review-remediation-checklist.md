# Review remediation checklist

Stable numbering follows the user's approved list. Updated30 November2026.
Status definitions: IN PROGRESS is not merged; PENDING needs work; BASELINE VERIFIED describes existing behavior, not a new fix; UNVERIFIED requires evidence. Production remains v340 until a separately recorded deployment.

## Implementation, in completion order

3. FIXED / UNMERGED — Separate LAN/public session authority.
4. FIXED / UNMERGED — Final session authorization before ordinary request writes.
5. FIXED / UNMERGED — Final session authorization before pending-title writes.
6. PENDING — Withhold restricted/unverified release names.
7. PENDING — Withhold restricted inspection/excluded-bonus filenames.
8. PENDING — Redact resolvable hidden-history IDs/links; retain safe cancellation.
9. PENDING — Recover proven-unsent reserved packs after transient failure.
10. PENDING — Exclude active independent claims before retained-pack uncertainty.
11. PENDING — Restore historical durable subtitle exclusions.
12. PENDING — Exact incoming bonus proof despite unrelated offline siblings.
13. PENDING — Recover runtime queue after result-write failure.
14. PENDING — Qualify/correct qBittorrent auth recovery.
15. PENDING — Fence stale Plex invalidation by observed generation.
16. PENDING — Retain arrival retry until exact arriving file proved.
17. PENDING — Defer incomplete whole-title checks.
18. PENDING — Positive inventory progress under churn; strict omission preserved.
19. PENDING — Complete multipart proof in historical backfill.
20. PENDING — No write-lock acquisition in ordinary proof reads.
21. PENDING — Measured direct-availability queue plans/indexes.
22. PENDING — Bounded/cancellable SignalR joins and shutdown.
23. PENDING — Expired review open must not implicitly select again.
24. PENDING — Lost-ack recovery for live proposals.
25. PENDING — Review flags on resolved pending-title replay.
26. PENDING — Movie retries honour pending review when created=false.
27. PENDING — Provenance of English-title absence.
28. PENDING — Safe rollback/mixed-version startup recovery.
29. PENDING — Atomic acceptance manifest publication.
30. PENDING — Accurate request-lane activity/outcomes through settlement.
31. PENDING — Conditional bonus fairness when retry persistence fails.
32. PENDING — Consistent bounded aggregate indexer responses.
33. PENDING — Cold-ranking timestamp handling.
34. PENDING — Stable/rejected ranking continuation across revisions.
35. PENDING — Bounded classification concurrency/deadline.
36. PENDING — Cancel stale active reads without rate-budget reset.
37. PENDING — Guard Airing preference state before assignment.
38. PENDING — Final Library empty state after exhausted pages.
39. PENDING — Investigate15s first-load scroll delay with timing evidence.
40. PENDING — Phone episode-selector overflow.
41. PENDING — Real search-result navigation links.
42. PENDING — Focus heading/landmark on title entry.
43. PENDING — Restore originating-result focus on return.
44. PENDING — Correct Requests keyboard/control semantics.
45. PENDING — Catalogue-supported year choices.
46. PENDING — Upcoming labels/year/season on cards.
47. PENDING — Discover defaults; keep Airing separate.
48. PENDING — Expanded completed/cancelled history default.
49. PENDING — Remember history expansion choice.
50. PENDING — Analytics injection off; strict CSP retained.
51. PENDING — Avoid unnecessary off-page startup APIs.
52. PENDING — Remove duplicate auto-tracking writes, retaining all commit paths.
53. PENDING — Wrapped admin review separator.
54. PENDING — Remove unused requestFailureMessage import.
55. PENDING — Remove unused tracking constructor input.
56. PENDING — Consolidate overlapping CSS with responsive checks.
57. PENDING CONDITIONAL — Explicitly trusted ingress auth budgets; no blanket trust.
58. PENDING OPTIONAL — Accurate weekly scope; episode IDs if every episode promised.
59. PENDING OPTIONAL — Phone shortcut to weekly schedule inside Airing.
60. PENDING OPTIONAL — Measure targeted modulepreload hints.
61. PENDING OPTIONAL — Measure licensed WOFF2 alternatives.
62. PENDING OPTIONAL — Appropriately sized header icon; same artwork.
63. PENDING OPTIONAL — Large README-artwork startup cost.
64. PENDING OPTIONAL — Share compression across asset aliases.
65. PENDING OPTIONAL — Invitation-date readability/consistency.
66. PENDING OPTIONAL — Honest loaded-count wording.
67. PENDING OPTIONAL — Owner/member alignment without unsafe self-controls.
68. PENDING OPTIONAL — Availability copy preserving distinct evidence meanings.
69. PENDING OPTIONAL — Assess richer Library coverage without false completeness.

## Complete / baseline verified

1. MERGED / VERIFIED — Matched-route policy enforced; PR540 merge0735db868e545966217cb2755a90bb19eafda8a5. Exact-head CI46301713241 passed all three jobs, including Linux browser and historical acceptance.
2. MERGED / VERIFIED — Opaque public release identity; same PR540/CI. Private receipt/candidate identity preserved. Deployment remains separate.

70. BASELINE VERIFIED — Loaded history counts/pagination feedback.
71. BASELINE VERIFIED — Admin account rows fit phones.
72. BASELINE VERIFIED — Start/End date labels.
73. BASELINE VERIFIED — Anime name in title tab.
74. BASELINE VERIFIED — Invitation creator wording.
75. BASELINE VERIFIED — Binary file sizes/exact-byte tooltips.
76. BASELINE VERIFIED — v338 recent-baseline upgrade warning/commands.
77. BASELINE VERIFIED — Stable v340 assets match installation.
78. BASELINE VERIFIED — Session timeout/body-abort/retry behavior.
79. BASELINE VERIFIED — Local-only startup diagnostics.
80. BASELINE VERIFIED — Audit native suite4445 passed/17 skipped/0failed; refresh per batch.
81. BASELINE VERIFIED — User-approved registry audit0advisories/90production dependencies.
82. BASELINE VERIFIED — Ordinary-season and Airing acceptance positives.
83. BASELINE VERIFIED — Manual, quality, ownership and claim guards.
84. BASELINE VERIFIED — Physical hardlink/multipart safety; backfill19 separate.
85. BASELINE VERIFIED — Temporary listed404 recovery and wrong-root holds.
86. BASELINE VERIFIED — Fresh bonus sidecars/selecting-state lost-ack recovery.
87. BASELINE VERIFIED — Stable5000-ID lookup correctness/eight-read bound.
88. BASELINE VERIFIED — Historical retired file full-inventory rediscovery fixture.
89. BASELINE VERIFIED — Reconstructed/historical checks; counts overlap.
90. BASELINE VERIFIED — Reconstructed ZIP SHA256 unchanged.

## Unverified / evidence required

91. UNVERIFIED — Genuine installed rescan dispatch plus same-attempt/exact-file public proof; last13observed/linked,0dispatch.
92. UNVERIFIED — Which historical terminal bonus rows actually need repair; no blanket reset.
93. UNVERIFIED — Installed tracker credential exposure through provider GUIDs.
94. UNVERIFIED — Deployed ingress normalization of bypass representations.
95. UNVERIFIED — Installed/supported qBittorrent auth-code semantics.
96. UNVERIFIED — Cloudflare analytics setting/actor/enablement time.
97. UNVERIFIED — Claimed beacon console error on every page.
98. UNVERIFIED — Original acceptance archive remains unavailable.
99. UNVERIFIED — Historic30–60s login-delay cause.
100. UNVERIFIED — Separate historical subtitle export-failure variant.
101. UNVERIFIED FOR LATEST BATCH — Batch A Linux/browser CI46301713241 passed; later batches need their own exact-head browser CI.
102. UNVERIFIED — Actual installed download/import/exact-file playback workflow beyond controlled probes.

## Batch evidence and merges

A: MERGED / VERIFIED; PR540, merge0735db868e545966217cb2755a90bb19eafda8a5. Head194f37e5af0fd90b466ed2b997dbdf00f7ac4fce, CI46301713241 all3jobs success (Linux/browser/historical, Windows hashing, container). New regressions failed first;77focused plus independent58/54pass; full native unit4449/17skip/0fail. No deployment claimed.

B: FIXED / UNMERGED; base194f37e; branch fix/review-session-channels. Four intended RED failures;77focusedGREEN; full native unit4454passed/17skipped/0failed and wrapper exit0. Independent review47tests/no findings. Derived origin/channel keys reject legacy cookies; forced re-login documented. Merge after A and exact-head CI.

C1: FIXED / UNMERGED; base833d5cf; branch fix/review-request-commit-authorization; items4-5. Three RED persistence failures with signed-in controls;9device/globalrevocation controls pass and existing committed work preserved. Independent review no findings. Full native unit4463passed/17skipped/0failed, wrapper exit0; pending-title fixture explicitly validates private callback and original command fields. Await exact-head CI and B merge.
