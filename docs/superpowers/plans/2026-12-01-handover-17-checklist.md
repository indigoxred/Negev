# Final handover checklist

Items 1–17 were implemented, independently reviewed, merged into main, deployed as v0.0.347 and tested after deployment. [Verification record](2026-12-01-handover-17-verification.md).

Complete: **17**. Incomplete: **0**. Deferred: **0**. Not required: **0**. Total: **17**. These counts cover this batch only.

1. **Complete** — Optional catalogue work checks access before starting and committing.

2. **Complete** — Proven-unsent Auto reservations recover atomically; ambiguous sends stay held.

3. **Complete** — Contradictory multipart metadata withdraws saved availability, including unchanged timestamps and local ranges.

4. **Complete** — Multipart responses recheck every component revision, including sparse inventories and same-tick mutations.

5. **Complete** — Fresh movie metadata must match the selected Plex identity.

6. **Complete** — On-demand multipart verification works without a complete inventory.

7. **Complete** — Temporary Plex failures remain retryable while other title entries progress.

8. **Complete** — Future group preferences preserve valid Manual Pick consent.

9. **Complete** — Account deletion handles acquisition journals and retained history safely.

10. **Complete** — Admin presence uses the same complete multipart verification.

11. **Complete** — Obsolete failed Shoko rejoins cannot stop a newer healthy connection.

12. **Complete** — Older optional files receive bounded, fair retries.

13. **Complete** — Fresh Discover navigation refreshes; title Back restores loaded cards and focus.

14. **Complete** — Learned English titles apply when the preference is enabled later.

15. **Complete** — A focused request keeps an explicit collapse through polling and Refresh.

16. **Complete** — Whole-title counts clearly identify their own check and expired results.

17. **Complete** — Legacy Manual recovery requires exact retained proof or a new explicit selection through the real dialog and API.
