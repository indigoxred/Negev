# Re-review eight-item checklist

Scope: owner-approved items1–8 following v0.0.347. Completion requires tests, independent review, main integration, deployment and checks afterward.

Counts: {"IN_PROGRESS":4,"REVIEWED":4}. Total8.

1. **IN_PROGRESS** — Scoped multipart withdrawal Final review reproduced accepted-refresh and scalar deletion races; fixing before merge.

2. **REVIEWED** — Safe unsent claim release on account deletion Owning and coordinator tests plus independent review passed; deployment checks pending.

3. **REVIEWED** — Direct availability authorization Both routes and in-flight permission changes pass tests and independent review; deployment checks pending.

4. **REVIEWED** — Immediate legacy-choice queue wake Owning and coordinator tests plus independent review passed; deployment checks pending.

5. **REVIEWED** — Fresh Discover starts at top Lifecycle tests, real desktop/phone clicks and independent review passed; exact release checks pending.

6. **IN_PROGRESS** — Reverify release identity and Back controls Preparing full-suite, exact-head CI, installed-image and live verification.

7. **IN_PROGRESS** — Resolve stale-response generation safety Final review reproduced accepted-refresh and scalar deletion races; fixing before merge.

8. **IN_PROGRESS** — Resolve identical-refresh conflict handling Final review also found a scalar positive crossing an accepted deletion; correcting before release.
