# Release asset coherence follow-up

Live v339 checking found item5's CSS present in the image/public response but
absent from the existing browser's applied CSSOM. At 375px the real page had a
360px client width and 469px scroll width. The origin sends no-cache; the public
proxy rewrites CSS Cache-Control to max-age=14400. Normal reload reused old CSS.
Do not misdiagnose this as a failed wrapping rule or relax the layout assertions.

1. RED tests through the actual application: stale unversioned cache cannot
   satisfy new page stylesheet URLs; entry and all relative module imports share
   a content revision; wrong revisions and HTML aliases stay unavailable.
2. Serve current scripts/CSS beneath /assets/{clientRevision}/ and rewrite only
   the generated entry URLs. Preserve legacy routes and self-only CSP, fonts,
   artwork, API paths and session behavior. Change index source metadata so old
   pages detect the new client revision. No Cloudflare/analytics settings change.
3. Focused and full native tests, one independent review, exact-tip CI and v340
   publication. Repeat isolated migration rehearsal and guarded native update.
4. Verify source and all public assets; reload the SAME built-in browser profile
   without clearing its cache, check matching version paths and phone-width
   layout, then restore viewport and original collapsed history state.

Item22 still requires natural installed dispatch/same-file public proof. The v339
reconstructed acquisition archive remains valid evidence for its stated source.
