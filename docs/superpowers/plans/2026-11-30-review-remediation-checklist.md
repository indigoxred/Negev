# Review remediation checklist

Stable numbering follows the user's approved list. Updated30 November2026.
Status definitions: IN PROGRESS is not merged; PENDING needs work; BASELINE VERIFIED describes existing behavior, not a new fix; UNVERIFIED requires evidence. Production remains v340 until a separately recorded deployment.

## Implementation, in completion order

11. FIXED / UNMERGED — Restore historical durable subtitle exclusions.
12. FIXED / UNMERGED — Exact incoming bonus proof despite unrelated offline siblings.
13. FIXED / UNMERGED — Recover runtime queue after result-write failure.
14. FIXED / UNMERGED — Qualify/correct qBittorrent auth recovery.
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
3. MERGED / VERIFIED — Separate origin/channel keys; PR541 merge d609f501567da4fe7db994c9f561fe18ac4fef1b, head833d5cf, CI46302144625 all3jobs success. Old cookies rejected; forced re-login upon deployment documented.
4. MERGED / VERIFIED — Final ordinary-request session authorization; PR542 merge4ba9fbf74a8471318290afe120597665607bf6c0, head4f0a8c7, CI46302976754 all3jobs success. Existing committed work retained.
5. MERGED / VERIFIED — Final preparation authorization; same PR542/CI. Device and global revocation controls pass.

6. MERGED / VERIFIED — Restricted release/group metadata withheld; PR543 merge088d9800a97db385cdb0c969a266f9369d48368b, head2b7505a, CI46304851044 all3jobs success. Review group leak addressed with regression tests.
7. MERGED / VERIFIED — Unverified/rejected/bonus/sidecar filenames withheld; same PR543/CI. Saved group intent preserved; explicit replace/clear supported.
8. MERGED / VERIFIED — Hidden history retains opaque actions/counts, strips catalogue coordinates/links/artwork; same PR543/CI.

9. MERGED / VERIFIED — Exact unsent pack recovery; PR544 merge a9d5210c41b4aaa661bab237e8ee9c59f15c7947, head29b4bfb, CI46306001299 all3jobs success. Review fixes cover manual choice and advancing exact public proof.
10. MERGED / VERIFIED — Active independent exclusion before retained uncertainty; same PR544/CI. Combined files, retained uncertainty, claim races and ambiguous sends stay guarded.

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
101. UNVERIFIED FOR LATEST BATCH — A/B/C1/C2 exact-head Linux browser CI passed; D1 exact-head CI46306001299 passed; items11–14 still await their exact-head CI gates.
102. UNVERIFIED — Actual installed download/import/exact-file playback workflow beyond controlled probes.

## Batch evidence and merges

A: MERGED / VERIFIED; PR540, merge0735db868e545966217cb2755a90bb19eafda8a5. Head194f37e5af0fd90b466ed2b997dbdf00f7ac4fce, CI46301713241 all3jobs success (Linux/browser/historical, Windows hashing, container). New regressions failed first;77focused plus independent58/54pass; full native unit4449/17skip/0fail. No deployment claimed.

B: MERGED / VERIFIED; PR541, merge d609f501567da4fe7db994c9f561fe18ac4fef1b, head833d5cf, CI46302144625 all3jobs success. RED4/77focused/fullnative4454pass17skip0fail/review47pass no issues. No deployment.

C1: MERGED / VERIFIED; PR542, merge4ba9fbf74a8471318290afe120597665607bf6c0, head4f0a8c7, CI46302976754 all3jobs success. Three RED persistence failures/9device+global controls/fullnative4463pass17skip0fail/review no issues. No deployment.

C2: FIXED / UNMERGED; base4f0a8c7; branch fix/review-restricted-metadata. HTTP/UI regressions failed first. Review identified provider-derived preference leak; RED/GREEN fix masks all group surfaces and preserves hidden group on selection, while explicit replace/clear still works. Focused98 then62review-fix checks pass; full native unit4475passed/17skipped/0failed and wrapper exit0. Exact-head CI pending. No deployment.

D1 local evidence: 4486 unit tests passed,17 skipped,0failed; native wrapper exit0. Independent review found manual-choice recovery and advancing public proof gaps; both reproduced RED and fixed GREEN. 120 focused safety tests passed. No merge/deployment yet.

D2 local evidence: actual pinned v336/v338 interrupted bonus-skip upgrades failed RED, current-code control passed. Fixed tests verify actual published directory and retained main subtitle. Offline-sibling production adapter failed RED; bonus-only positive observation now preserves all exact-inode/public-proof guards. 82 focused and85 independent review tests passed; full native4498passed/17skipped/0failed, wrapperexit0. PR544 (items9–10) remains awaiting CI; D2 not merged/deployed.

D4 local evidence (item13): five real SQLite runtime failure cases plus live-search/shutdown controls;84focusedpass,41independentpass/no findings, full native4503passed/17skipped/0failed, wrapperexit0. Previous D2 batch pushed as PR545 ed53bc7 (items11–12); all unmerged batches still await exact-head CI in order.

D5 local evidence (item14): official qBittorrent release-5.2.0 source confirms401 invalid credentials; fixed permanent latch, retained403/legacy rejection holds. Controlled actual HTTP tests show one login across concurrent callers and no day-later automatic retry, operator restart recovers. 21focused,15independentpass/no findings; full native4506passed/17skipped/0failed, wrapperexit0. Installed proxy/code semantics95 remain unverified. Runtime item13 pushed as PR546 head845575b.
