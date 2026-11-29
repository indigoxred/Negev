# Checklist 13–18 and 21: request feedback and measured polish

Execute inline on the existing checkout. Base f85d27e; lifecycle PR536 is reviewed and awaits CI independently. Preserve collapsed-history choices, navigation, display preferences, manual release choices, authentication and CSP.

13. Test actual request-controller pagination into closed/open completed/cancelled sections. Show counts explicitly labelled loaded and an append announcement; do not invent server totals or open closed history.
14. Test active/used/revoked/expired invitations with absent/null dates and separate creator/redeemer names. State creation ownership explicitly; never append an ambiguous final by-name or Invalid Date.
15. Test request reference as a separately wrappable link with no leading separator, retaining route and timestamp.
16. Test expanded subtitle and rejected-file sizes in readable units with exact bytes retained in title/technical text. Main release sorting/size values remain unchanged.
17. Repeat safe public startup measurements. Capture bounded, privacy-safe stage diagnostics if slow startup recurs; otherwise ship tested bounded diagnostics with no invented historical root cause.
18. Measure actual artwork/font/module/background-read costs. Apply only justified compatible changes; retain the same artwork. Clearly distinguish bytes and controlled latency experiments from production evidence.
21. Audit CSS duplication, helpers, exports and branches. Remove only proven unused code; retain non-equivalent safety logic and unmerged history.

Each behavioral fix gets RED/GREEN tests. Record measurements in outer outputs. Full native suite, fresh branch review and exact-tip Linux browser/Windows/Docker CI before merge. Items19/20 remain explicitly deferred. Installed rescan and reconstructed historical acceptance remain22/23.
