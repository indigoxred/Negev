# Acquisition recovery and RSS wake-up

## Native delivery since v0.0.475

Negev checks releases before download and records the selected files, claims and stopped Add. Start requires a fresh match to that plan, current permissions, ownership, destination and availability checks. qBittorrent writes to the existing Shoko Import. Shoko owns hashing, native identification, the existing Offline Importer fallback and movement to managed storage. Relay exposes matched files to Plex. Negev observes transfer status and independently checks library availability.

## Investigating a delayed request

1. Match the request and target IDs to the attempt, registration and Start. An unresolved send needs reconciliation. Preserve the registration, claims and payload. Never replay Add or Start as a diagnostic.
2. Compare the downloader observations with the native completion receipt. Shoko may already have moved one episode while the pack is downloading. A missing path alone establishes neither completion nor a stalled download. A user stop, an unmatched file or a delay in Plex must never trigger replacement. Only the existing guarded stalled-transfer policy can authorize one automatic alternative.
3. Keep catalogue gaps, provider failures, native file misses and fallback results separate. Missing episode metadata can use the existing rate-limited title refresh. A filename preview is advisory. A missing advisory entry proves nothing about actual registration. For unmatched deliveries, preserve the file and refer to Shoko's existing identification and recovery records.
4. Check each exact episode, Shoko file and current public Plex part independently. A receipt can precede library evidence or arrive after it. Another playable copy can satisfy a member request without proving that this particular file matched. Keep first-attempt, automatic fallback and assisted outcomes separate.

Negev does not inspect downloaded media, rescan files, publish or move them, manage Shoko associations or run a second importer. Leave legacy handoff records intact. Do not run historical repair procedures on native attempts. See [setup](setup.md) and [rollback](restore.md).

## RSS

Installed Prowlarr feeds remain the source of notifications. Initial feed entries are seeded without acquisition wakes. New matching entries record the request, indexer, GUID digest, advertised title, publication time, observation time and whether the acquisition deadline changed. Raw provider URLs and credentials are not recorded in the wake journal. Wake evidence is retained for thirty days.

After a durable feed commit, Negev invalidates that title's search cache and wakes its guarded request worker. A bounded, coalesced metadata refresh of that exact active watch then adds any newly listed aired targets and wakes acquisition again. Explicit episode-number hints can ask the existing rate-limited hydrator for missing AniDB metadata; they never establish file identity. A pending refresh gets up to two local follow-up reads one minute apart, with shutdown cancellation. It does not create another request or choose a release. Restart recovery retains durable deadlines. Failed feed reads retry with bounded provider backoff; normal successful polling remains hourly while airing.

Attempt creation, start intent, native transfer observation, Shoko file records and exact Plex proofs provide subsequent stage timestamps. These timestamps are observations, not a claim that torrent download or third-party processing always completes within a fixed duration. A genuinely new RSS-to-Plex arrival remains a live acceptance requirement; synthetic feed tests alone do not meet it.
