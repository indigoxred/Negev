# Fresh live acquisition and playback

Verified 30 November 2026 (Sydney), with owner authorization to choose a missing
episode and use the normal workflow. Original review archives (item 98) remain
deferred.

The test used **Voices of a Distant Star / Hoshi no Koe**, AniDB 104, regular
episode 555. No prior request or acquisition attempt existed for this title.
Shoko initially reported the episode not imported. The browser submitted a
one-time request with future monitoring off: request 98, at 16:10 Sydney.

## Result: item 102 complete

- Normal Auto-Pick selected one release and one episode. The first preflight held
  before download because metadata hydration changed the canonical title from
  English to Japanese and the cached preview had omitted its checked identity.
- [PR #580](https://github.com/indigoxred/Negev/pull/580) fixes that defect by
  retaining the checked identity and retrieval query and refreshing legacy
  positive cache evidence. The regression failed before the fix. Exact selected
  hashes, files, episode consent, current same-ID aliases and final metainfo
  checks remain mandatory. Independent review found no issues.
- The normal retry, after the old short-lived preview expired and metadata was
  loaded, created attempt 331 at 16:41:30. It recorded one start operation;
  actual transfer was separately observed in the UI. No request or claim was
  reset, duplicated or forced.
- The request and download began on v0.0.343. The reviewed v0.0.344 cutover
  preserved the active attempt and all protected records exactly. Download
  completion, publication, recovery and playback were observed on v0.0.344.
  This also exercised resuming the real in-progress workflow across restart.
- Attempt 331 published its single file at 16:44:27. Shoko file 20533 covers
  exactly episode 555. Its device, inode, size and modification time still match
  the publication manifest, before and after the playback checks.
- Exact public Plex evidence identifies library 102, rating key 563250, part
  554115, bound to that same physical file. A 65,536-byte HTTP 206 range matched
  source bytes. The check was repeated after recovery and playback.
- A 64 MiB range from that exact Plex part was fed to an existing full FFmpeg
  decoder on the PC. Required video and audio decoded successfully: 600 video
  frames and 20,000,000 microseconds, both processes exited zero. Watched progress
  was not changed. This proves a 20-second playback sample, not a full-film watch
  or the Plex Web player's interface.
- Plex's standalone NAS transcoder lacked a HEVC decoder and failed the first
  decode check; it was not counted as success. The existing ShareX FFmpeg
  supports HEVC and passed without installing software or modifying the media.
- The authenticated Negev UI shows Completed / Ready to watch, all one requested
  episode playable; the title page shows 1/1 regular episodes available. Specials
  remain separately unconfirmed. No captured browser errors.

## Item 91: installed recovery verified; dispatch still unverified

At 16:49:31 the installed, unattended recovery worker recorded `observed` then
`linked` for attempt 331/file 20533 and marked the recovery done/playable. It
correctly sent no rescan: Shoko had already recognized and linked the file.

The journal now has 18 observed and 18 linked files, zero dispatch events, and
zero remaining eligible recovery attempts. This genuine arrival proves the
installed recovery/skip branch. It does **not** prove an automatic rescan POST.
Item 91 remains incomplete for that narrower dispatch requirement, not deferred
by the owner. It needs a real published file that Shoko leaves unlinked through
the normal grace and confirmation checks. No existing link, claim, queue state or
service setting was altered to manufacture that condition. Additional downloads
that are also directly recognized would not prove dispatch either.

## Preservation and evidence boundaries

The cutover's stopped baseline matched all 16 protected recordsets, six users,
74 requests, five credential files, 16 mounts and runtime settings; 29 unrelated
containers were unchanged. A later fixed-snapshot check correctly detected the
live attempt adding its new publication record. Follow-up comparison isolated
that sole protected-set difference to `pure_move_intents`, attempt 331. Other
protected recordsets and credentials stayed equal. No database rollback occurred.
Integrity and foreign-key checks pass; service healthy, no restarts or error logs.

Diagnostics used read-only production queries and provider GETs. Exact public
proof used an isolated temporary proof database. Media tokens stayed in runtime
memory and request headers. Public records omit credentials and local paths.

Private evidence: `.superpowers/sdd/2026-11-30-live-workflow/` and
`.superpowers/sdd/2026-11-30-live-v344/`. Public release/build evidence is linked in
[the v0.0.344 verification record](../releases/v0.0.344-verification.md).
