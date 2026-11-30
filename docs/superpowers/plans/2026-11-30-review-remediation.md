# Review remediation implementation plan

> For agentic workers: use superpowers:executing-plans and test-driven-development. The user authorized this ordered implementation, testing/review of each batch, and merge to main after gates pass.

Goal: complete the user's approved review checklist (102 original entries plus the explicit historical-scroll qualification at item 103) without weakening acquisition, identity, authorization, physical-proof or rate-limit safeguards.

Architecture: retain existing controllers, durable ledgers and worker boundaries. Reproduce each defect through the real consumer before changing it. Use a small fix branch per batch; review the entire batch, pass relevant and full tests, then pass remote CI before merge. Operational evidence is tracked separately from source fixes.

Tech stack: Node >=24, native node:test/SQLite, Fastify, browser ES modules, Linux browser CI, Windows native safety tests.

Spec: the user's approved 102-entry numbered checklist in this chat, recorded in scope below; detailed audit is `../../outputs/Negev-v340-Consolidated-Review-Checklist-20261129.txt` from the repository root (external audit provenance, not a portable runtime dependency).

## Global constraints

- Work in the requested order; tests and review before each merge to main. Merge authorization is already explicit; do not repeatedly request it.
- Preserve uncertain-send holds, active claims, exact torrent/file/storage identity, all requested targets, manual quality/group consent, bounded providers and strict CSP.
- Do not treat uncertainty as absence, broaden proxy trust, retry uncertain writes or reset terminal/active records wholesale.
- Keep Discover distinct from Airing. History expanded by default and choice remembered. Analytics off; no CSP relaxation. Keep current navigation breakpoint.
- Never mark installed proof complete from controlled fixtures; no fabricated media/events.
- Optional items are now authorized for investigation and sensible improvements; if measurement does not justify a change, record the evidence/ruling rather than churn code.
- Preserve original IDs 1–102 and the added item 103. Each entry records pending, in progress, fixed/unmerged, merged/verified, baseline verified, or unverified evidence.

## Review focus

1. Accepted URL representations must receive identical policy even after router normalization.
2. Release search, saved control, proposals and previews must never disclose provider descriptors; browser deduplication and private receipts must still work.
3. Late logout/reclassification during awaits must not create new durable commands or leak metadata.
4. Recovery must preserve potentially sent work, exact physical witnesses and all claim guards.
5. A green native suite with platform skips is not a fresh Linux browser run or installed end-to-end proof.

## Batches and gates

A, items1–2: modify `src/web/user-app.mjs`, `src/acquisition/release-selection.mjs`; tests `test/adult-http-boundaries.test.mjs`, `test/release-selection.test.mjs`, `test/user-release-selection.test.mjs`, plus real receipt and preview tests. Matched route exclusively selects onSend API policy. Public `guid` becomes a server-keyed opaque value for compatibility; raw candidate stays private. Browser consumes this value only as a deduplication key and uses receipts for commands. No identity/receipt change.

B, item3: domain-separated session keys/channel binding in `src/web/user-app.mjs`, cross-channel rejection tests, migration/setup notes. Public and LAN logout/expiry remain enforced.

C, items4–8: final session authorization at request/pending durable writes; safe restricted release/history projections; cover late revocation and safe cancellation counts.

D, items9–14: acquisition reservation, uncertainty, historical sidecar, exact bonus, result-write and authentication recovery. Use physical files/real ledgers, uncertain-send negative controls and supported provider evidence.

E, items15–22: availability generation fences, per-file retries, title outage, inventory progress, multipart discovery, pruning/query plans, feed cancellation. Preserve negative-proof coherence.

F, items23–29: saved-review/acknowledgement/metadata/asset/qualification evidence fixes with stale/session/expiry controls.

G, items30–39: lane status, bonus/indexer/ranking progress, bounded classification and catalogue continuation/scroll investigation. Measure rather than infer historic latency.

H, items40–56: responsive/keyboard/catalogue preferences, analytics, background traffic and narrow cleanup. Browser tests and real-tab read-only checks where appropriate; no personal browser.

I, items57–69: conditional/optional improvements, justified by measurements and user intent; preserve trust boundaries and honest copy.

Validation, items70–90: existing positives are baseline verified, not new fixes. Reverify relevant ones after each changing batch. Final full acceptance/browser/native check.

Evidence, items91–102: investigate independently; mark complete only when actual evidence exists. An unavailable archive or absent genuine live event remains explicitly unverified.

Each batch follows: RED new regressions; verify intended failures; minimal GREEN production changes; targeted positives and `node tools/run-tests.mjs`; independent fresh-context whole-branch review; resolve important findings with RED/GREEN; push branch/PR; verify exact-head CI; merge; record merge SHA and evidence. No intermediate implementation check-ins are required.

## Progress

Updated 30 November 2026. Reviewed implementation batches are merged through PR #579 and v0.0.343 is deployed. Exact-head CI and the versioned publisher passed, including browser tests. Native unit suite: 4,665 passed, 17 skipped, zero failures. Reconstructed acceptance: 27 scenarios, all separate groups and 11 historical API checks passed on the clean merged source.

Official-image rehearsal preserved 106 existing tables and columns and was idempotent. Post-deployment source/public assets, database integrity, credentials, runtime settings, public access controls and bounded exact-file delivery passed. Authenticated live checks covered Discover pagination, request timestamps/history, Library, separate Airing sections, title/return focus and responsive admin controls; the unchanged controls were checked before the final two-line Discover fix. Installed Discover continuation took 2,011 ms and retained six seasonal cards.

The [numbered checklist](2026-11-30-review-remediation-checklist.md) retains all 103 IDs: 90 complete, six not required, three owner deferrals (91, 98, 102), and four incomplete historical questions (96, 97, 99, 103). Cloudflare access resumed; routing/normalization and proxy handling were verified without changing trust or listeners. A Negev-only analytics exclusion and exact-host Disable RUM rule now prevent beacon injection. PC/NAS public tests, 36 focused regressions and all six authenticated browser pages passed. Original activation history and the past all-pages-error claim remain unverified. No runtime change or new release was needed. Original archive retrieval and fresh acquisition/rescan proof remain deferred. No media arrivals were manufactured or completed claims reset.
