# A legacy publication is awaiting confirmation

> Historical evidence. The old publication and repair procedures are retired. Do not run them on current requests. Follow [native delivery and recovery](acquisition-recovery.md).

This applies to the older copy-and-rename publisher. The current installation
uses pure move. A read-only check on 29 November 2026 found 20 legacy handoffs,
all `published_observed`, and no `publish_unknown` rows requiring intervention.

`publish_unknown` means Negev recorded intent but cannot prove whether the
watched-folder rename completed. Fixing permissions does not answer that question.

For an affected installation:

1. Retain a backup and the original receipt. Identify the attempt, evidence digest,
   torrent hash and configured holding/import roots. Keep credentials and private
   paths out of shared reports.
2. Correct mount or read-access problems, then let the ordinary publisher check
   the existing receipt. It does not repeat the rename for an unknown outcome.
3. If the exact published directory exists and the holding directory is absent,
   Negev rechecks the complete tree, file hashes, registered identity, subtitles
   and stable physical directory identity before recording publication.
4. If Shoko has already moved the files and both directories are absent, the
   existing downstream reconciliation may record verified content present.
   That receipt explicitly does **not** establish which handoff supplied it or
   that Plex playback is available; those are separate checks.
5. If the evidence remains ambiguous, retain the hold and inspect the original
   process/filesystem records. A remaining holding directory, matching filename,
   playable alternative copy or corrected permissions alone cannot authorize a
   reset. Do not edit the row to `prepared`, replay the rename, or release claims
   just to clear the notice. A future exceptional recovery needs evidence tied to
   that exact operation and a separately reviewed action.

New permission failures are different: the current process can return to
`prepared` only when it knows rename was never called, restores private holding
permissions, and matches its own durable send token. A crash, uncertain rename,
failed privacy restoration or unrelated token keeps the unknown receipt.

Regression coverage: `legacy-publish-permissions.test.mjs` and
`publish-handoff-batch.test.mjs`. Historical upgrade reconstruction is tracked
separately under checklist item 23; this runbook does not claim that missing
original acceptance archive has been recovered.
