# Reconstructed acquisition acceptance

> Historical evidence. The old publication and repair procedures are retired. Do not run them on current requests. Follow [native delivery and recovery](acquisition-recovery.md).

The original acceptance archive is missing. This replaces its evidence with a
repeatable, named reconstruction; it does not claim to recover the original run.

Run with Node 24 and the pinned Git tags available:

```sh
node tools/qualify-reconstructed-acceptance.mjs .superpowers/acceptance-evidence
```

The runner checks each group's expected count and writes named TAP logs, a JSON
manifest, historical module hashes, and before/after synthetic SQLite databases.
CI runs it as well as the full unit and browser suites.

Use a new output directory for every run. Existing directories are refused so
their evidence cannot be mixed with a failed rerun. A failed run keeps its logs
without a success manifest; `manifest.json` is published atomically only after
all checks pass. The original archive remains unavailable.

| Group | Cases | What is exercised |
| --- | ---: | --- |
| Reconstructed S/P/O matrix | 27 | Ownership changes, absolute numbering, combined-file refusal, cold public proof, real Plex-reader outages and overlapping packs |
| Ordinary seasons | 12 | 6/12/24/60 episodes; none owned, last missing, or even episodes owned |
| Airing journeys | 3 | Catch-up, caught-up and pre-premiere; later episodes on the same watch |
| Double ownership change | 1 | Two nonadjacent changes before one start |
| Preparation cancellation | 4 | Before/after promotion, exact replay/fresh key, real HTTP and durable ledgers |
| Preview quotas | 3 | Twelve distinct abandoned previews, twelve same-title closes, ten live drafts and refused eleventh |
| Historical models H01–H11 | 11 | Completion, selected subsets, closed watches, expanded finales and unresolved/released work |
| Actual historical API runs | 11 | Five v336 upgrade moments, sent-start guard, unknown publication guard, v326 promotion and three association negatives |

Provider and downloader responses are controlled fixtures. Planning, torrent
metainfo, SQLite journals, add/start boundaries and restarts use production code.
The cold-proof case also uses actual local files and the physical public observer,
then verifies durable completion through the request queue. These runs do not
establish behavior against a live provider or an installed unattended rescan.

The historical API runs extract unmodified relative module dependencies from
pinned v0.0.336 (`7712c94`) and v0.0.326 (`5cec4c6`) Git objects. Old APIs create the
databases and close before current APIs open those same databases. External
downloader state stays in place across the upgrade. Manual choices, full request
scope and one-send receipts are checked. An old uncertain publication stays held;
the [operator recovery procedure](legacy-publication-recovery.md) applies.

H01–H11 instead replay existing SQL models with their stated provenance. The
v319–321 seeds named `closed-watch` contain open watches: those three cases
explicitly close the watch before testing migration. They are labelled as modified
historical models, not databases newly created by old APIs.

The original review supplied totals rather than every scenario label. S/P/O and
H labels therefore name equivalent reconstructed contracts. Separate groups are
not added to the original 27-case total. Safety controls also remain in the full
suite: changed metainfo, owner access, mounts, active claims, manual choices and
uncertain external writes must continue to block unsafe operations.
