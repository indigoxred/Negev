# Multipart hardlink fix and v0.0.337 release

> Use superpowers:executing-plans; keep one fresh whole-branch review before merge.

Goal: a verified second path to the same physical multipart member must not invalidate availability. Publish the already-merged review fixes and this correction as one discoverable version after tests/review.

Spec: user's accepted four-step hardlink explanation, plus the release gap verified on GitHub: main b19ef66 contains all eight batches, newest version tag v0.0.336, newest GitHub Release entry v0.0.195. Existing publishing/deployment authorization persists.

Constraints: retain exact registered identity, same-inode physical checks, roots/readability, complete ordered Parts of one Media, unique members, coherent 0–100 coverage, known public libraries, original comparison bounds and current proof fences. Never merge different copies, actual duplicate Parts or conflicting claims. No media writes or library rearrangement. Missing external acceptance archive and installed unattended-rescan qualification remain separate.

Approach: investigate duplicate proof records from independently verified Shoko aliases. Collapse identical membership/witness matches only within one accepted Shoko source record; distinct source rows remain separate. Reject repeated positive Plex Media IDs before flattening. Preserve the multipart composer’s original strict membership checks. Broader inode-only or basename-based collapse could conceal conflicting members and is rejected. Reuse this dedicated clean checkout on a feature branch; no new worktree or dependency installation.

Review focus: alias multiplicity versus genuine repeated Parts; physical copies versus hardlinks; conflicting registered/coverage claims; alternate Media separation and non-first requested files; publication of exactly the tested source without weakening gates or changing acquisition settings.

- [ ] Reproduce on current main using real hardlinks and full Shoko/Plex readers plus physical observer. Existing no-alias case must remain available.
- [ ] Minimal exact-witness de-duplication. Verify canonical proof unchanged, alias cutover, non-first target, wrong copy, missing/reversed/gapped/overlapping/extra parts and Media separation. Preserve identity-conflict checks and budgets.
- [ ] Full native unit suite and one fresh branch review; Important findings RED→GREEN then full suite.
- [ ] Update package/compose/setup pin and concise release notes for v0.0.337, covering all changes since v0.0.336. Push PR and require exact-tip Linux browser/unit, Windows hashing and Docker CI before merge.
- [ ] Tag verified merged source; wait for versioned image publication. Create a matching GitHub Release entry and verify tag/image/release point to the intended source. Do not infer installed rescan qualification from unit tests or enable unattended acquisition as part of publishing.
