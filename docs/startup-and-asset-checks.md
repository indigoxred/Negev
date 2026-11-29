# Investigating a slow initial page

The historical 30–60-second delay has not been reproduced. Ten anonymous checks
through the public URL on 29 November 2026 measured HTML at 13–91 ms and session
responses at 12–33 ms. These samples do not identify the earlier cause.

If initial session checking settles after five seconds, the browser console
records one **Negev startup timings** entry. It contains rounded DNS, connection,
HTML first-byte/body, script-ready and session-read times, plus aggregate script
count/transfer bytes and whether sign-in, sign-out or retry was shown. It sends
nothing elsewhere and records no URLs, cookies, link codes or account data.
The existing 15-second session deadline and explicit Retry remain in place.

For a recurrence, retain that timing entry and whether the page was blank,
showed “Checking your session…”, or showed a browser/tunnel error. A failure
before JavaScript loads needs browser/network evidence; this diagnostic cannot
report an app that never started.

## Asset and cleanup assessment

The reviewed baseline had 41 scripts including the entry point, a longest import
path of five edges, and a maximum shortest discovery distance of three edges.
JavaScript transferred about 87 KB under the server's normal Brotli policy;
the four fonts about 134 KB. The startup diagnostic adds one small direct import.

Those byte counts do not prove that scripts, fonts or artwork caused the old
delay. The chosen artwork remains unchanged. Font conversion, preload hints and
lazy signed-in reads were not applied without a measured latency/compatibility
benefit. Request/admin background reads begin after session display.

A separate anonymous HTTP experiment fetched the live 41-module graph using
dependency discovery (97/65 ms) and an upfront list (83/52 ms). All four runs
retrieved the same 362,446 decoded bytes. This small experiment excludes browser
execution/rendering and does not establish a meaningful end-user latency win.
No new font converter was installed for this optional assessment.

The two reported unused imports were already absent. The CSS audit found five
tiny redundant blocks, alongside intentional cascade/responsive overrides;
removing them has negligible transfer value. No exported helper or CLI was
proven removable. Historical branches are retained: cached tracking refs and
merged ancestry alone do not establish that another checkout no longer needs
them. These are recorded audit decisions, not untested bulk deletions.
