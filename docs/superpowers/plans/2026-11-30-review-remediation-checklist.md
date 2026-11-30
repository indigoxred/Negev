# Review remediation checklist

Updated 30 November 2026 (Sydney). v0.0.344 is deployed and healthy. [Fresh live acquisition and playback](../../operations/2026-11-30-live-acquisition-verification.md) completes item 102; automatic recovery ran, but rescan dispatch remains unverified (91). Item 98 remains deferred. The [Cloudflare follow-up](../../operations/2026-11-30-cloudflare-verification.md) records the resumed checks and Negev-only analytics exclusion. [Deployment verification](../../releases/v0.0.343-verification.md) retains the earlier release evidence.

| Status | Original 1–102 | Additional 103 | Total |
|---|---:|---:|---:|
| Complete | 91 | 0 | 91 |
| Incomplete / unverified | 4 | 1 | 5 |
| Deferred by owner | 1 | 0 | 1 |
| Not required | 6 | 0 | 6 |
| Total | 102 | 1 | 103 |

All original IDs are retained once. Complete includes verified existing behaviour and bounded investigations, not only new fixes. Current fixes do not establish historical causes or actors.

Validation: v0.0.344 full suite 4,668 passed / 17 skipped / zero failures; exact-head CI and publisher including browsers passed. Cloudflare follow-up: 36 focused tests passed, PC/NAS public checks passed, six authenticated pages had zero beacon scripts or captured console errors. The acquisition preflight fix retains all identity, file and availability guards; strict CSP remains unchanged.

## Deferred by owner

98\. DEFERRED BY USER / ORIGINAL LINKS LOCATED — Original archive links were found independently, but their bytes/checks remain behind ChatGPT Library sign-in. Owner permits independently recovered checks to continue; reconstructed acceptance was rerun and published separately. No original archive execution is claimed, and no further owner input was requested.

## Not required

60\. NOT REQUIRED — Assessed three modulepreload hints: cold medians 763 ms without hints and 767 ms with hints (three runs each; 80 ms/script delay). No repeatable gain, so no hints added. PR #573 merge 3344192947662a5ccb7baf25ce60968c0f03cbc3, head e679541 CI run 46325667526 all three jobs passed.

61\. NOT REQUIRED — Assessed official licensed WOFF2 fonts: 11,523 bytes smaller than current Brotli TTFs, but a different glyph/metric/outline build. Kept current fonts. PR #573 merge 3344192947662a5ccb7baf25ce60968c0f03cbc3, head e679541 CI run 46325667526 all three jobs passed.

66\. NOT REQUIRED — History headings and older-page feedback explicitly count loaded rows; preserve partial counts rather than invent totals.

68\. NOT REQUIRED — Presence, exact aired coverage, playable show items and scheduled episodes retain distinct labels; aggregation never implies completion.

69\. NOT REQUIRED — Existing Library service/HTTP already forwards validated cached exact regular coverage; cards show partial/full/aired fractions or unconfirmed fallback. No new provider reads or invented completeness.

92\. NOT REQUIRED — The live bonus ledger has one row, already playable and inactive, with no hold reason. No terminal bonus rows need repair; no reset performed.

## Complete

1\. COMPLETE — Matched-route policy enforced; PR #540 merge 0735db868e545966217cb2755a90bb19eafda8a5. Exact-head CI run 46301713241 passed all three jobs, including Linux browser and historical acceptance.

2\. COMPLETE — Opaque public release identity; same PR #540/CI. Private receipt/candidate identity preserved. Deployment remains separate.

3\. COMPLETE — Separate origin/channel keys; PR #541 merge d609f501567da4fe7db994c9f561fe18ac4fef1b, head 833d5cf, CI run 46302144625 all three jobs passed. Old cookies rejected; forced re-login upon deployment documented.

4\. COMPLETE — Final ordinary-request session authorization; PR #542 merge 4ba9fbf74a8471318290afe120597665607bf6c0, head 4f0a8c7, CI run 46302976754 all three jobs passed. Existing committed work retained.

5\. COMPLETE — Final preparation authorization; same PR #542/CI. Device and global revocation controls pass.

6\. COMPLETE — Restricted release/group metadata withheld; PR #543 merge 088d9800a97db385cdb0c969a266f9369d48368b, head 2b7505a, CI run 46304851044 all three jobs passed. Review group leak addressed with regression tests.

7\. COMPLETE — Unverified/rejected/bonus/sidecar filenames withheld; same PR #543/CI. Saved group intent preserved; explicit replace/clear supported.

8\. COMPLETE — Hidden history retains opaque actions/counts, strips catalogue coordinates/links/artwork; same PR #543/CI.

9\. COMPLETE — Exact unsent pack recovery; PR #544 merge a9d5210c41b4aaa661bab237e8ee9c59f15c7947, head 29b4bfb, CI run 46306001299 all three jobs passed. Review fixes cover manual choice and advancing exact public proof.

10\. COMPLETE — Active independent exclusion before retained uncertainty; same PR #544/CI. Combined files, retained uncertainty, claim races and ambiguous sends stay guarded.

11\. COMPLETE — Historical durable subtitle exclusions; PR #545 merge 3bfebf281f626a734fb71756be40d06967d9882c, head ed53bc7, CI run 46306581157 all three jobs passed. Actual v336/v338 interrupted-upgrade publication tests pass.

12\. COMPLETE — Exact incoming bonus proof despite offline sibling; same PR #545/CI. Inode/identity/ambiguity/public-proof controls preserved.

13\. COMPLETE — Idle-lane runtime queue recovery; PR #546 merge 451c6bd0c873a3f349e1e09a88cc23755de8ec4c, head 845575b, CI run 46306919094 all three jobs passed. Durable and uncertain attempts remain held.

14\. COMPLETE — Modern qBittorrent401 rejection latches safely; PR #547 merge 0fe70f8bd31d99d7acbb883ea2ae5dd794d9c48b, head a06d441, CI run 46307206390 all three jobs passed.403ban/access latch preserved; installed proxy qualification remains95.

15\. COMPLETE — Exact observed-card generation fence; PR #548 merge 72af388194c4f806fd0baca0af874f2fcc88ba72, head 7a4a5f8, CI run 46308098961 all three jobs passed. Uncontended invalidation retained.

16\. COMPLETE — Arrival retry requires exact-file/current multipart-member proof; same PR #548/CI. Old-copy, same-ID generation and unrelated-member controls pass.

17\. COMPLETE — Incomplete title observations defer without consuming progress or prior valid proof; same PR #548/CI. HTTP-started job and healthy retry covered.

18\. COMPLETE — Positive discovery progresses during tail churn; PR #549 merged d5ee1410a2111807477dc818bbb8bb454a4b7e98, head c8ce71c, CI run 46308427373 all three jobs passed. Drifting passes still cannot retire omissions or clear feed-gap debt.

19\. COMPLETE — Historical multipart backfill proves every exact physical component; PR #550 merge e3520d36d8b3964b8eb58d43627301d5a423c265, exacthead05e7736, CI run 46309286299 all three jobs passed. Both member positions and stale first/sibling generation controls pass.

20\. COMPLETE — Current proof reads use SELECT-only component filtering; PR #551 merge 3bc539cbd5268821f179e737c3e2f35c4c3f23b3, head 1a09459, CI run 46309820254 all three jobs passed. Writer-lock and stale multipart read controls pass.

21\. COMPLETE — Measured direct claim indexes; PR #552 merge 3c142e1caa7f6da7700d95689be47b500071dd86, head d8fad55, CI run 46310342631 all three jobs passed. Fairness/leases preserved; synthetic plans/timings are not deployed-latency proof.

22\. COMPLETE — Bounded/cancellable feed startup, join, list, reconnect and stop; PR #553 merge 0a9383f82bc62e85592140c6d393652c3eda4e0a, head 40ff988, CI run 46310934426 all three jobs passed. Fixed5-minute retry retained and late callbacks suppressed.

23\. COMPLETE — Expired review open must not implicitly select again. PR #554 merge 003f97d7772e241d3800fa68d66e7e0d148a8aeb, head 4d0cef8, CI run 46313057762 all three jobs passed.

24\. COMPLETE — Lost-ack recovery for live proposals. PR #554 merge 003f97d7772e241d3800fa68d66e7e0d148a8aeb, head 4d0cef8, CI run 46313057762 all three jobs passed.

25\. COMPLETE — Review flags on resolved pending-title replay. PR #554 merge 003f97d7772e241d3800fa68d66e7e0d148a8aeb, head 4d0cef8, CI run 46313057762 all three jobs passed.

26\. COMPLETE — Movie retries honour pending review when created=false. PR #554 merge 003f97d7772e241d3800fa68d66e7e0d148a8aeb, head 4d0cef8, CI run 46313057762 all three jobs passed.

27\. COMPLETE — Provenance of English-title absence. PR #555 merge 6d1ec88b023ceb093cf2270ebe5f7106e3cd37e2, head 1093630, CI run 46313084043 all three jobs passed.

28\. COMPLETE — One error-triggered recovery refresh under exact-hash CSP, route/invitation preservation, no unknown-hash aliases. PR #556 merge c7114135121c35ffa49e9ee9b670af326e8eb6ec, head acc9f21, CI run 46314405451 all three jobs passed including new entry/dependency/CSS browsers.

29\. COMPLETE — Fresh exclusive output directory preserves previous evidence; atomic manifest publish after unchanged full qualification. Failure diagnostics retained without success;3 regressions pass. PR #557 merge 3fe27f35f724909e9860bd2695a702f35ea83b78, head 045a021, CI run 46315074762 all three jobs passed.

30\. COMPLETE — Detached request activity lasts through settlement; separate request outcome/time, no false completion at launch or idle rotation. Media pacing and shutdown tests pass. PR #558 merge ad89845f4c0ca59d7587121a7b643197de2ed7c7, head 7fda020, CI run 46314066014 all three jobs passed.

31\. COMPLETE — Bounded due/identity cursor advances despite failed retry writes;25 due bonuses progress at75s cadence. One active observation and all ledger exclusions preserved. PR #558 merge ad89845f4c0ca59d7587121a7b643197de2ed7c7, head 7fda020, CI run 46314066014 all three jobs passed.

32\. COMPLETE — Aggregate capped at1000 per configured indexer (20k maximum),2MB decoded body, every-row validation and200-result local cap retained.1001/6000/20k valid controls pass; installed aggregation remains unmeasured. PR #559 merge 5fde9b8647a847f16e58f73952691a970586d397, head 17af2e3, CI run 46314460284 all three jobs passed.

33\. COMPLETE — Cold ranking evaluates post-fetch time; concurrent cold readers share the same refresh. Stale fallback and provider retry deadlines retained. PR #560 merge 80297dbefc4406491f80b7708100361072db125e, head 635a636, CI run 46315128776 all three jobs passed.

34\. COMPLETE — Keyed opaque ordered-set revision; changed continuation asks for explicit refresh without appending mixed pages. Discover/Airing real markers pass; Airing auto-refresh stops at paging admission. PR #560 merge 80297dbefc4406491f80b7708100361072db125e, head 635a636, CI run 46315128776 all three jobs passed.

35\. COMPLETE — Shared4-read/256-queued list classification gate,4s waiter deadline; timed-out providers retain slots until settlement. Unknowns hidden; final session/scope/permission checks preserved. PR #561 merge 2affef6c0bc5b3d5db9d0d1b4e03c7edad2b47c6, head e5a2acf, CI run 46315636376 all three jobs passed.

36\. COMPLETE — Abort superseded active catalogue/body/pacing work on new reads/routes/sign-out. Retain admitted starts, rolling limit, Retry-After and session deadlines; acquisition mutations untouched. PR #562 merge 916327aeb5c847cc493289e174bee161ad056a48, head 20eea00, CI run 46316057439 all three jobs passed.

37\. COMPLETE — Guard awaited preferences before assignment and error display; session/account/route/response epochs cover null and stale valid data. Weekly schedule shares guards. PR #563 merge 2c88d5d9e5bfe4ef75b34b357320f2dcf4fd9e99, head e21d5ec, CI run 46316482203 all three jobs passed.

38\. COMPLETE — Empty Library copy waits for exhausted cursor and absence of cards. Empty continuations, later cards and previously loaded cards tested. PR #563 merge 2c88d5d9e5bfe4ef75b34b357320f2dcf4fd9e99, head e21d5ec, CI run 46316482203 all three jobs passed.

39\. COMPLETE — Live warm continuation417–488ms; controlled cold detail timeout12,529ms reduced to4,033ms via shared detail budget. Valid cached facts retained, unknowns hidden; exact historical cause and deployed improvement remain unverified. PR #564 merge a3c05566c8d58a40e0e7fbe6ec34524a6a968baa, head fc1e59c, CI run 46317156054 all three jobs passed.

40\. COMPLETE — Real controller/CSS at375px overflow818px→375px;360/709/1200 also fit. Full labels, native Down selection and upcoming request guard preserved. Four Linux browser fixtures passed CI. PR #565 merge fe7c437d0734ec8a18a7ef859c84e926a967945d, head eb13425, CI run 46317749668 all three jobs passed.

41\. COMPLETE — Search and Discover cards use native title links; modified-click behavior retained. Unchecked placeholders still expose no label/poster. PR #566 merge 11be0061159417f218699ca561c9c3d8e97bcc84, exact-head 2911e95 CI run 46319907981 all three jobs passed.

42\. COMPLETE — New title route focuses stable main landmark once, without scroll jump or repeated hydration focus. PR #566 merge 11be0061159417f218699ca561c9c3d8e97bcc84, exact-head 2911e95 CI run 46319907981 all three jobs passed.

43\. COMPLETE — Restore within original result list after Back and asynchronous replacement; include both Airing lists. Hidden/closed controls, same-title duplicates, user intent and session reset covered. PR #566 merge 11be0061159417f218699ca561c9c3d8e97bcc84, exact-head 2911e95 CI run 46319907981 all three jobs passed.

44\. COMPLETE — Requests status uses a native pressed-button group; UI, accessibility state and styles agree. Built-in Space/Enter and actual-app regression pass. PR #566 merge 11be0061159417f218699ca561c9c3d8e97bcc84, exact-head 2911e95 CI run 46319907981 all three jobs passed.

45\. COMPLETE — Year choices follow nonempty catalogue groups, preserve active selections and include future source years. PR #567 merge 19a7763f2b65e026a0652bf5abf9c63205fc7c45, head 71a4439 CI run 46319944432 all three jobs passed.

46\. COMPLETE — Cards show source year/season and explicitly announced titles show Upcoming; no availability inference. PR #567 merge 19a7763f2b65e026a0652bf5abf9c63205fc7c45, head 71a4439 CI run 46319944432 all three jobs passed.

47\. COMPLETE — PR #579 (fce1ae4081b75ccef4208b011d99812b0e681246), exact-head CI 46340875813 passed. Real continuation controls reproduced the lost seasonal-shelf context; the regression passes with context retained and no shelf fetch on appended pages. Installed v0.0.343 scrolling reached 54 ranked cards in a 2,011 ms continuation while retaining six visible seasonal cards without duplication. Catalogue revision, session and pacing guards remain intact; Airing remains separate.

48\. COMPLETE — Completed/cancelled groups start expanded; focused-request opening remains temporary. PR #569 merge a4ed7e6bceb94936bc0d7aa3090dc5471323a3a9, head cfbfcc4 CI run 46321886700 all three jobs passed. Live signed-in check: completed history starts expanded, remembers collapse across navigation, and was restored expanded.

49\. COMPLETE — Per-account/group local preference, safe storage fallback; refresh preserves visible open/closed state and ignores stale/detached toggles. PR #569 merge a4ed7e6bceb94936bc0d7aa3090dc5471323a3a9, head cfbfcc4 CI run 46321886700 all three jobs passed.

50\. COMPLETE — Cloudflare domain-wide automatic RUM caused the injected beacon. Negev-specific exclusion plus an active exact-host Disable RUM configuration rule now prevent it. PC/NAS public HTML and all six authenticated browser pages contain no beacon; strict CSP is unchanged. Another site retains its existing analytics. See the Cloudflare verification record.

51\. COMPLETE — Page routing owns Requests/Admin reads, including initial entry; Discover avoids eager unrelated APIs. PR #570 merge 31e5746dd767d1434ed25493270c395de9fc32d6, head 5c23c3e CI run 46323119534 all three jobs passed.

52\. COMPLETE — Service commits own automatic tracking, including pending/previews; real SQLite probe proves two writes become one. PR #570 merge 31e5746dd767d1434ed25493270c395de9fc32d6, head 5c23c3e CI run 46323119534 all three jobs passed.

53\. COMPLETE — Admin request reference has its own line without a leading separator. PR #570 merge 31e5746dd767d1434ed25493270c395de9fc32d6, head 5c23c3e CI run 46323119534 all three jobs passed.

54\. COMPLETE — Removed unused requestFailureMessage import. PR #570 merge 31e5746dd767d1434ed25493270c395de9fc32d6, head 5c23c3e CI run 46323119534 all three jobs passed.

55\. COMPLETE — Removed unused preferredDisplayTitle tracking constructor input. PR #570 merge 31e5746dd767d1434ed25493270c395de9fc32d6, head 5c23c3e CI run 46323119534 all three jobs passed.

56\. COMPLETE — Removed eight earlier, identical CSS declarations under matching top-level selectors. Responsive rules, fallback values and cascade order retained. PR #571 merge 082f84dc83256998a5dc906a8c9e23b5bb0b55a1, head eb6364c CI run 46324502070 all three jobs passed.

57\. COMPLETE — Tunnel and installed listener/origin settings inspected. Forwarded visitor headers remain untrusted intentionally; existing per-account budgets isolate members behind the tunnel, with a bounded shared peer cap. Focused tests verify another account can sign in after five failures against one account, and forged forwarding cannot evade limits. No proxy trust or listener changes were needed.

58\. COMPLETE — Weekly list explicitly says one entry per title using earliest scheduled episode; aggregation and episode proof unchanged. PR #572 merge 17a893d0acbe9b8924ddcd3e0b90973e5fbe8e9c, head dea209d CI run 46325664437 all three jobs passed.

59\. COMPLETE — Phone shortcut focuses and scrolls to Airing’s weekly heading without changing route or adding API reads. Verified at phone width. PR #572 merge 17a893d0acbe9b8924ddcd3e0b90973e5fbe8e9c, head dea209d CI run 46325664437 all three jobs passed.

62\. COMPLETE — Header reuses existing 32 px artwork: 3,156 bytes instead of 76,798. Other icon URLs retained. PR #573 merge 3344192947662a5ccb7baf25ce60968c0f03cbc3, head e679541 CI run 46325667526 all three jobs passed.

63\. COMPLETE — Original 2,989,447-byte artwork loads once on demand. Existing URL, exact bytes and revalidation retained; app pages do not download it. PR #573 merge 3344192947662a5ccb7baf25ce60968c0f03cbc3, head e679541 CI run 46325667526 all three jobs passed.

64\. COMPLETE — Asset aliases share compression bytes and ETags while retaining distinct cache policies and security headers. Real-route probe reduced two compressions to one. PR #573 merge 3344192947662a5ccb7baf25ce60968c0f03cbc3, head e679541 CI run 46325667526 all three jobs passed.

65\. COMPLETE — Invitation dates include readable local date/time/zone using the Requests pattern; invalid dates remain unavailable. PR #574 merge 04731a71d3e0e51d229f3e25959b259e0cd37224, head 059eca3 CI run 46325670208 all three jobs passed.

67\. COMPLETE — Account actions align in shared columns; phone grid wraps. Self-disable/delete absent; disabled-only delete unchanged. PR #574 merge 04731a71d3e0e51d229f3e25959b259e0cd37224, head 059eca3 CI run 46325670208 all three jobs passed.

70\. COMPLETE — Existing behaviour verified: Loaded history counts/pagination feedback.

71\. COMPLETE — Existing behaviour verified: Admin account rows fit phones.

72\. COMPLETE — Existing behaviour verified: Start/End date labels.

73\. COMPLETE — Existing behaviour verified: Anime name in title tab.

74\. COMPLETE — Existing behaviour verified: Invitation creator wording.

75\. COMPLETE — Existing behaviour verified: Binary file sizes/exact-byte tooltips.

76\. COMPLETE — Existing behaviour verified: v338 recent-baseline upgrade warning/commands.

77\. COMPLETE — v0.0.344 is installed and healthy. All 348 installed source files match released Git blobs; all 46 public versioned assets match the installation. Guarded cutover preserved six accounts, 74 requests, five credential files, 16 mounts, runtime settings and 29 unrelated containers. The later addition of the authorized attempt 331 publication was isolated; other protected sets and credentials stayed equal.

78\. COMPLETE — Existing behaviour verified: Session timeout/body-abort/retry behavior.

79\. COMPLETE — Existing behaviour verified: Local-only startup diagnostics.

80\. COMPLETE — Released native unit suite: 4,665 passed, 17 expected skips, zero failures; exact-head CI/publisher including browser, Windows hashing and container checks passed. Cloudflare follow-up added 36 passing focused proxy/URL-boundary checks and public/browser verification without runtime changes. Independent implementation and record reviews completed.

81\. COMPLETE — Fresh authorized production registry audit: zero advisories across 90 dependencies.

82\. COMPLETE — Existing behaviour verified: Ordinary-season and Airing acceptance positives.

83\. COMPLETE — Existing behaviour verified: Manual, quality, ownership and claim guards.

84\. COMPLETE — Existing behaviour verified: Physical hardlink/multipart safety; backfill19 separate.

85\. COMPLETE — Existing behaviour verified: Temporary listed404 recovery and wrong-root holds.

86\. COMPLETE — Existing behaviour verified: Fresh bonus sidecars/selecting-state lost-ack recovery.

87\. COMPLETE — Existing behaviour verified: Stable5000-ID lookup correctness/eight-read bound.

88\. COMPLETE — Existing behaviour verified: Historical retired file full-inventory rediscovery fixture.

89\. COMPLETE — Clean released-source acceptance: 27 reconstructed scenarios, all separate groups and 11 pinned historical API checks passed. Groups overlap; this is not installed automatic-rescan proof.

90\. COMPLETE — Published clean v0.0.344 reconstructed acceptance archive, SHA256 8b5721ae69c9a436d72b387ebe990299b5b10915e0a297f0a9443253b3990aaa; GitHub digest and 248782-byte size verified. 27 reconstructed scenarios, all separate groups and 11 historical API checks passed. This is independently reconstructed evidence; original archive testing remains deferred (98).

93\. COMPLETE — Five configured indexers checked; no configured credential values matched six GUIDs in nine saved controls. A 435-result current sample contained no credential-query/path GUIDs. Deployed public release IDs are opaque. This bounded audit cannot establish whether any historical browser response exposed a credential.

94\. COMPLETE — Inspected exact anime hostname tunnel route and default HTTP settings, managed headers, URL normalization, legacy Page Rules, snippets and Worker routes. No request rewrites/header transforms, Page Rules, snippets or Workers alter Negev. Incoming Cloudflare normalization is on; normalization to origin is off. All eight tested anonymous URL variants return 401/404 from PC and NAS. Routing was not changed.

95\. COMPLETE — Installed qBittorrent v5.3.0: valid-credential login and protected reads succeed; anonymous protected read returns 403. An isolated instance of the exact installed image returned 401 for bad synthetic credentials and 403 for its isolated ban; repeated gate reads made only one login attempt. Temporary instance removed. Production received no failed logins or deliberate bans.

100\. COMPLETE — Proved recovery of a real v0.0.336 saved attempt after its first descriptor export failed: no start on failure, another restart, then one add/start. Physical publication excludes the skipped OVA/exclusive subtitle and keeps the main subtitle. Controlled proof; no installed-prevalence claim. PR #576 merge 9fefb38d5336bdbae1898abf147323cb54962a63, head 6f891c3 CI run 46325676707 all three jobs passed.

101\. COMPLETE — PR #580 exact head 77cebf866a380a7949bc8ebaac397ba85357214d passed all CI jobs (46359027317), including browser, Windows hashing and container checks. Released tree dcdebd14c0be70f0b0de18cbe6f8e003a6ff3a96 matches it. Tagged v0.0.344 publisher 46360179526 passed. Independent review found no issues; final documentation changes no tested runtime code.

102\. COMPLETE — Real normal-workflow request 98, Voices of a Distant Star / AniDB 104 episode 555, produced new attempt 331 and one recorded start operation. Download and same-file publication, Shoko file 20533, exact public Plex part 554115, matched 64 KiB source/served bytes and actual 20-second video/audio decode (600 frames) pass. Watched progress unchanged; live UI shows Ready to watch. The request/start occurred on v0.0.343; v0.0.344 preserved the active attempt and completed publication/recovery/playback. Title-hydration defect found in this test fixed by PR #580. No claim resets or manufactured arrivals.

## Incomplete / unverified

91\. INCOMPLETE / DISPATCH UNVERIFIED — The real fresh attempt 331 automatically reached observed → linked/playable at 16:49:31 Sydney. Recovery correctly skipped rescan because Shoko had already linked the exact file. Journal totals: 18 observed, 18 linked, 0 dispatch; 0 remaining eligible recovery attempts. Installed recovery and its skip branch are proven; automatic rescan POST still needs a genuine unlinked arrival. Owner resumed this item, so it is not a user deferral. No links, claims or service settings were changed to force a rescan.

96\. INCOMPLETE / ORIGINAL ACTIVATION UNVERIFIED — Current injection source is established and Negev analytics is disabled. Available dashboard history was checked, including 2 September–30 November and the audit of this session’s changes, but the original enabling actor/date was not established. No accusation or activation-date claim is made. Older full-history evidence was not retrieved.

97\. INCOMPLETE / HISTORICAL CLAIM UNVERIFIED — The past claim of beacon errors on every page cannot be proved from current checks. Today the underlying beacon issue is fixed: all six authenticated pages contain zero beacon scripts and produce zero captured console errors. Current success is not historical evidence.

99\. INCOMPLETE / HISTORICAL CAUSE UNVERIFIED — No matching historical slow-request trace found in 79 retained logs. Latest post-deployment HTML 30 ms; five anonymous session samples 23/11/10/23/11 ms. Earlier signed-out built-in browser check displayed the v0.0.342 login form in 176 ms. Current measurements do not prove the cause of the historical 30–60-second browser delay.

103\. INCOMPLETE / HISTORICAL CAUSE UNVERIFIED — The historical 15-second scroll stall cannot be attributed from available traces. Cold-detail regression is fixed (39); latest installed v0.0.343 real scroll continuation loaded the next page in 2,011 ms, retained six seasonal cards, and had no horizontal overflow. Current success does not establish the earlier incident’s cause.
