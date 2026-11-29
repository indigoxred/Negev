# Core acquisition repair plan — checklist 1–4

> Execute inline with superpowers:executing-plans; one fresh branch review after tasks.

Base c4f188c (v338); branch fix/checklist-acquisition-core. Binding spec and constraints: `2026-11-29-review-checklist-1-23.md` and outer claim audits.

1. Turn source-list outage scratch observation into intended-behavior regression using real Plex reader, collector, stopped-start coordinator and persistent queue. Two failures/restart/recovery start the existing torrent once. Keep positively mismatched source held. Classify unavailable source snapshots separately; do not globally retry unverified source evidence.
2. Reproduce same-ID/different-inode and different-ID bonus cases using real files, physical proof, durable bonus ledger and production adapter. Carry exact fileId/storageKey through the public lookup and require complete matching proof at final settlement. Add only-other-inode-public and missing/changed evidence negatives. Bound comparisons and preserve all existing fences.
3. Reproduce actual add/start of separately mapped unclaimed members from a full pack while a singleton remains active. Keep full request scope, existing claim, one-send accounting, manual/group/quality policy. Combined videos and ambiguous mapping remain held. Filter only on positive current active claims under the same reservation transaction; recheck before add/start and never infer public availability from an active download.
4. Real SQLite commit/lost whole acknowledgement/exact replay must recover only durable still-selecting Auto reviews once. Retain expired/consumed/no-target/other-session negatives and no duplicate requests. Use server durable state instead of created:false alone.

Each task: write intended-behavior tests; observe RED; minimal source fix; targeted GREEN; commit with ledger evidence. Full unit suite plus one fresh reviewer and exact-tip Linux browser/Windows hashing/Docker CI before merge. Review focus: outage versus mismatch; physical identity versus Shoko ID; active claim versus playable ownership; inseparable files; stale reservation and response generations; review replay after already-consumed control; no automatic replay of uncertain writes.
