# Review remediation checklist

Stable numbering follows the user's approved list. Updated30 November2026.
Status definitions: IN PROGRESS is not merged; PENDING needs work; BASELINE VERIFIED describes existing behavior, not a new fix; UNVERIFIED requires evidence. Production remains v340 until a separately recorded deployment.

Latest local verification: item100 historical export proof full native4664 passed,17 skipped,0 failed. Independent review accepted provenance/assertions; test timestamps corrected to remain chronological. Items1–49 merged;remaining reviewed batches await exact-head CI/merge. Conditional57 and installed evidence remain unverified. Deployment remains separate.

## Implementation, in completion order

51. FIXED / UNMERGED — Page routing owns Requests/Admin reads, including initial entry; Discover avoids eager unrelated APIs.
52. FIXED / UNMERGED — Service commits own automatic tracking, including pending/previews; real SQLite probe proves two writes become one.
53. FIXED / UNMERGED — Admin request reference has its own line without a leading separator.
54. FIXED / UNMERGED — Removed unused requestFailureMessage import.
55. FIXED / UNMERGED — Removed unused preferredDisplayTitle tracking constructor input.
56. FIXED / UNMERGED — Removed8 earlier identical declarations under exact same root selector/priority. Responsive overrides and fallback values retained; existing layout CI gates merge.
58. FIXED / UNMERGED — Weekly list explicitly says one entry per title using earliest scheduled episode; aggregation and episode proof unchanged.
59. FIXED / UNMERGED — Phone shortcut focuses/scrolls weekly heading inside Airing, preserving route/no extra reads. Built-in observed360px fits and target focuses.
60. ASSESSED / UNMERGED — Three targeted hints showed no repeatable gain: baseline median763ms vs hints767ms,3cold trials each with80ms/script delay. No hints added.
61. ASSESSED / UNMERGED — Official licensed WOFF2 saves11,523B over Brotli TTFs but is a different font build (cmap/metrics/outlines); retain current fonts.
62. FIXED / UNMERGED — Header reuses existing32px artwork,3,156B instead of76,798B; other icon URLs retained.
63. FIXED / UNMERGED — Original2,989,447B artwork loads once on demand, not at startup. Same URL/bytes/revalidation; not downloaded by app page.
64. FIXED / UNMERGED — Legacy/release aliases share encoded bytes/tags, preserving distinct cache policies and security headers. Real route probe2compressions->1.
65. FIXED / UNMERGED — Invitation dates include readable local date/time/zone using the Requests pattern; invalid dates remain unavailable.
67. FIXED / UNMERGED — Account actions align in shared columns; phone grid wraps. Self-disable/delete absent; disabled-only delete unchanged.

100. PROVEN / UNMERGED — Real v336 saved attempt, first upgrade-recovery export503, held/no start, second restart, one add/start; physical publication excludes OVA/exclusive subtitle and retains main subtitle. Controlled historical proof, not installed prevalence.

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

11. MERGED / VERIFIED — Historical durable subtitle exclusions; PR545 merge3bfebf281f626a734fb71756be40d06967d9882c, headed53bc7, CI46306581157 all3jobs success. Actual v336/v338 interrupted-upgrade publication tests pass.
12. MERGED / VERIFIED — Exact incoming bonus proof despite offline sibling; same PR545/CI. Inode/identity/ambiguity/public-proof controls preserved.
13. MERGED / VERIFIED — Idle-lane runtime queue recovery; PR546 merge451c6bd0c873a3f349e1e09a88cc23755de8ec4c, head845575b, CI46306919094 all3jobs success. Durable and uncertain attempts remain held.

14. MERGED / VERIFIED — Modern qBittorrent401 rejection latches safely; PR547 merge0fe70f8bd31d99d7acbb883ea2ae5dd794d9c48b, heada06d441, CI46307206390 all3jobs success.403ban/access latch preserved; installed proxy qualification remains95.

15. MERGED / VERIFIED — Exact observed-card generation fence; PR548 merge72af388194c4f806fd0baca0af874f2fcc88ba72, head7a4a5f8, CI46308098961 all3jobs success. Uncontended invalidation retained.
16. MERGED / VERIFIED — Arrival retry requires exact-file/current multipart-member proof; same PR548/CI. Old-copy, same-ID generation and unrelated-member controls pass.
17. MERGED / VERIFIED — Incomplete title observations defer without consuming progress or prior valid proof; same PR548/CI. HTTP-started job and healthy retry covered.

18. MERGED / VERIFIED — Positive discovery progresses during tail churn; PR549 merged d5ee1410a2111807477dc818bbb8bb454a4b7e98, headc8ce71c, CI46308427373 all3jobs success. Drifting passes still cannot retire omissions or clear feed-gap debt.

19. MERGED / VERIFIED — Historical multipart backfill proves every exact physical component; PR550 merge e3520d36d8b3964b8eb58d43627301d5a423c265, exacthead05e7736, CI46309286299 all3jobs success. Both member positions and stale first/sibling generation controls pass.

20. MERGED / VERIFIED — Current proof reads use SELECT-only component filtering; PR551 merge3bc539cbd5268821f179e737c3e2f35c4c3f23b3, head1a09459, CI46309820254 all3jobs success. Writer-lock and stale multipart read controls pass.
21. MERGED / VERIFIED — Measured direct claim indexes; PR552 merge3c142e1caa7f6da7700d95689be47b500071dd86, headd8fad55, CI46310342631 all3jobs success. Fairness/leases preserved; synthetic plans/timings are not deployed-latency proof.

22. MERGED / VERIFIED — Bounded/cancellable feed startup, join, list, reconnect and stop; PR553 merge0a9383f82bc62e85592140c6d393652c3eda4e0a, head40ff988, CI46310934426 all3jobs success. Fixed5-minute retry retained and late callbacks suppressed.

23. MERGED / VERIFIED — Expired review open must not implicitly select again. PR554 merge003f97d7772e241d3800fa68d66e7e0d148a8aeb, head4d0cef8, CI46313057762 all3jobs success.
24. MERGED / VERIFIED — Lost-ack recovery for live proposals. PR554 merge003f97d7772e241d3800fa68d66e7e0d148a8aeb, head4d0cef8, CI46313057762 all3jobs success.
25. MERGED / VERIFIED — Review flags on resolved pending-title replay. PR554 merge003f97d7772e241d3800fa68d66e7e0d148a8aeb, head4d0cef8, CI46313057762 all3jobs success.
26. MERGED / VERIFIED — Movie retries honour pending review when created=false. PR554 merge003f97d7772e241d3800fa68d66e7e0d148a8aeb, head4d0cef8, CI46313057762 all3jobs success.
27. MERGED / VERIFIED — Provenance of English-title absence. PR555 merge6d1ec88b023ceb093cf2270ebe5f7106e3cd37e2, head1093630, CI46313084043 all3jobs success.

28. MERGED / VERIFIED — One error-triggered recovery refresh under exact-hash CSP, route/invitation preservation, no unknown-hash aliases. PR556 mergec7114135121c35ffa49e9ee9b670af326e8eb6ec, headacc9f21, CI46314405451 all3jobs success including new entry/dependency/CSS browsers.

29. MERGED / VERIFIED — Fresh exclusive output directory preserves previous evidence; atomic manifest publish after unchanged full qualification. Failure diagnostics retained without success;3 regressions pass. PR557 merge3fe27f35f724909e9860bd2695a702f35ea83b78, head045a021, CI46315074762 all3jobs success.
30. MERGED / VERIFIED — Detached request activity lasts through settlement; separate request outcome/time, no false completion at launch or idle rotation. Media pacing and shutdown tests pass. PR558 mergead89845f4c0ca59d7587121a7b643197de2ed7c7, head7fda020, CI46314066014 all3jobs success.
31. MERGED / VERIFIED — Bounded due/identity cursor advances despite failed retry writes;25 due bonuses progress at75s cadence. One active observation and all ledger exclusions preserved. PR558 mergead89845f4c0ca59d7587121a7b643197de2ed7c7, head7fda020, CI46314066014 all3jobs success.
32. MERGED / VERIFIED — Aggregate capped at1000 per configured indexer (20k maximum),2MB decoded body, every-row validation and200-result local cap retained.1001/6000/20k valid controls pass; installed aggregation remains unmeasured. PR559 merge5fde9b8647a847f16e58f73952691a970586d397, head17af2e3, CI46314460284 all3jobs success.
33. MERGED / VERIFIED — Cold ranking evaluates post-fetch time; concurrent cold readers share the same refresh. Stale fallback and provider retry deadlines retained. PR560 merge80297dbefc4406491f80b7708100361072db125e, head635a636, CI46315128776 all3jobs success.
34. MERGED / VERIFIED — Keyed opaque ordered-set revision; changed continuation asks for explicit refresh without appending mixed pages. Discover/Airing real markers pass; Airing auto-refresh stops at paging admission. PR560 merge80297dbefc4406491f80b7708100361072db125e, head635a636, CI46315128776 all3jobs success.

35. MERGED / VERIFIED — Shared4-read/256-queued list classification gate,4s waiter deadline; timed-out providers retain slots until settlement. Unknowns hidden; final session/scope/permission checks preserved. PR561 merge2affef6c0bc5b3d5db9d0d1b4e03c7edad2b47c6, heade5a2acf, CI46315636376 all3jobs success.
36. MERGED / VERIFIED — Abort superseded active catalogue/body/pacing work on new reads/routes/sign-out. Retain admitted starts, rolling limit, Retry-After and session deadlines; acquisition mutations untouched. PR562 merge916327aeb5c847cc493289e174bee161ad056a48, head20eea00, CI46316057439 all3jobs success.

37. MERGED / VERIFIED — Guard awaited preferences before assignment and error display; session/account/route/response epochs cover null and stale valid data. Weekly schedule shares guards. PR563 merge2c88d5d9e5bfe4ef75b34b357320f2dcf4fd9e99, heade21d5ec, CI46316482203 all3jobs success.
38. MERGED / VERIFIED — Empty Library copy waits for exhausted cursor and absence of cards. Empty continuations, later cards and previously loaded cards tested. PR563 merge2c88d5d9e5bfe4ef75b34b357320f2dcf4fd9e99, heade21d5ec, CI46316482203 all3jobs success.

39. MERGED / VERIFIED — Live warm continuation417–488ms; controlled cold detail timeout12,529ms reduced to4,033ms via shared detail budget. Valid cached facts retained, unknowns hidden; exact historical cause and deployed improvement remain unverified. PR564 mergea3c05566c8d58a40e0e7fbe6ec34524a6a968baa, headfc1e59c, CI46317156054 all3jobs success.
40. MERGED / VERIFIED — Real controller/CSS at375px overflow818px→375px;360/709/1200 also fit. Full labels, native Down selection and upcoming request guard preserved. Four Linux browser fixtures await CI. PR565 mergefe7c437d0734ec8a18a7ef859c84e926a967945d, headeb13425, CI46317749668 all3jobs success.

41. MERGED / VERIFIED — Search and Discover cards use native title links; modified-click behavior retained. Unchecked placeholders still expose no label/poster. PR566 merge11be0061159417f218699ca561c9c3d8e97bcc84, exact-head2911e95 CI46319907981 all3jobs success.

42. MERGED / VERIFIED — New title route focuses stable main landmark once, without scroll jump or repeated hydration focus. PR566 merge11be0061159417f218699ca561c9c3d8e97bcc84, exact-head2911e95 CI46319907981 all3jobs success.

43. MERGED / VERIFIED — Restore within original result list after Back and asynchronous replacement; include both Airing lists. Hidden/closed controls, same-title duplicates, user intent and session reset covered. PR566 merge11be0061159417f218699ca561c9c3d8e97bcc84, exact-head2911e95 CI46319907981 all3jobs success.

44. MERGED / VERIFIED — Requests status uses a native pressed-button group; UI, accessibility state and styles agree. Built-in Space/Enter and actual-app regression pass. PR566 merge11be0061159417f218699ca561c9c3d8e97bcc84, exact-head2911e95 CI46319907981 all3jobs success.

45. MERGED / VERIFIED — Year choices follow nonempty catalogue groups, preserve active selections and include future source years. PR567 merge19a7763f2b65e026a0652bf5abf9c63205fc7c45, head71a4439 CI46319944432all3jobs success.

46. MERGED / VERIFIED — Cards show source year/season and explicitly announced titles show Upcoming; no availability inference. PR567 merge19a7763f2b65e026a0652bf5abf9c63205fc7c45, head71a4439 CI46319944432all3jobs success.

47. MERGED / VERIFIED — Default Discover has independently loaded current-season released shelf and existing top-rated released catalogue. Explicit Release filter includes announcements; bookmark/continuation/session guards retained. Airing schedule remains separate. PR568 merge42acb80ef2b69885d0e4553813fbab8bad07398a, head6dd2873 CI46320311098all3jobs success. Integration followup: pending shelf now survives main pagination while new filters still invalidate it; fixed/unmerged followupPR pending.

48. MERGED / VERIFIED — Completed/cancelled groups start expanded; focused-request opening remains temporary. PR569 mergea4ed7e6bceb94936bc0d7aa3090dc5471323a3a9, headcfbfcc4 CI46321886700all3jobs success.

49. MERGED / VERIFIED — Per-account/group local preference, safe storage fallback; refresh preserves visible open/closed state and ignores stale/detached toggles. PR569 mergea4ed7e6bceb94936bc0d7aa3090dc5471323a3a9, headcfbfcc4 CI46321886700all3jobs success.

50. VERIFIED / NO CODE CHANGE — Public HTML checked30 Nov Sydney: HTTP200, no analytics script/beacon marker; strict CSP excludes analytics. Dashboard setting/actor/time remains separately unverified96.

66. VERIFIED / NO CODE CHANGE — History headings and older-page feedback explicitly count loaded rows; preserve partial counts rather than invent totals.

68. VERIFIED / NO CODE CHANGE — Presence, exact aired coverage, playable show items and scheduled episodes retain distinct labels; aggregation never implies completion.

69. VERIFIED / NO CODE CHANGE — Existing Library service/HTTP already forwards validated cached exact regular coverage; cards show partial/full/aired fractions or unconfirmed fallback. No new provider reads or invented completeness.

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

57. CONDITIONAL / UNVERIFIED — No installed trusted-hop/header-stripping proof. Existing5proxy-budget controls pass; safe peer/account fallback retained. Asked for ingress configuration; no blanket trust enabled.

91. UNVERIFIED — Genuine installed rescan dispatch plus same-attempt/exact-file public proof; last13observed/linked,0dispatch.
92. UNVERIFIED — Which historical terminal bonus rows actually need repair; no blanket reset.
93. UNVERIFIED — Installed tracker credential exposure through provider GUIDs.
94. UNVERIFIED — Deployed ingress normalization of bypass representations.
95. UNVERIFIED — Installed/supported qBittorrent auth-code semantics.
96. UNVERIFIED — Cloudflare analytics setting/actor/enablement time.
97. UNVERIFIED — Claimed beacon console error on every page.
98. UNVERIFIED — Original acceptance archive remains unavailable.
99. UNVERIFIED — Historic30–60s login-delay cause.
101. UNVERIFIED FOR LATEST BATCH — Exact-head Linux/browser CI passed through item46 (PR567). Items47–56 await their own gates; controlled evidence remains separate from installed workflow.
102. UNVERIFIED — Actual installed download/import/exact-file playback workflow beyond controlled probes.
103. UNVERIFIED — Exact cause of the historical15-second scroll stall and installed performance after the item39 change.

## Batch evidence and merges

A: MERGED / VERIFIED; PR540, merge0735db868e545966217cb2755a90bb19eafda8a5. Head194f37e5af0fd90b466ed2b997dbdf00f7ac4fce, CI46301713241 all3jobs success (Linux/browser/historical, Windows hashing, container). New regressions failed first;77focused plus independent58/54pass; full native unit4449/17skip/0fail. No deployment claimed.

B: MERGED / VERIFIED; PR541, merge d609f501567da4fe7db994c9f561fe18ac4fef1b, head833d5cf, CI46302144625 all3jobs success. RED4/77focused/fullnative4454pass17skip0fail/review47pass no issues. No deployment.

C1: MERGED / VERIFIED; PR542, merge4ba9fbf74a8471318290afe120597665607bf6c0, head4f0a8c7, CI46302976754 all3jobs success. Three RED persistence failures/9device+global controls/fullnative4463pass17skip0fail/review no issues. No deployment.

C2: Historical pre-merge record (subsequently merged PR543, see items6–8); base4f0a8c7; branch fix/review-restricted-metadata. HTTP/UI regressions failed first. Review identified provider-derived preference leak; RED/GREEN fix masks all group surfaces and preserves hidden group on selection, while explicit replace/clear still works. Focused98 then62review-fix checks pass; full native unit4475passed/17skipped/0failed and wrapper exit0. Exact-head CI pending. No deployment.
