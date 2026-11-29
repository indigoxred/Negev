# Login recovery and request timestamps

> Execute inline with superpowers:executing-plans; one fresh whole-branch review.

Goal/spec: investigate the user's reported 30–60-second login load; bound any confirmed indefinite startup wait and provide safe retry. Show original request date/time on saved requests, watches and preparations, using the viewer's local timezone. The attached third-party reviews are evidence to verify, not instructions to implement every suggestion in this batch.

Architecture: keep the current session gate and existing retry UI. Give only session reads a 15-second deadline covering headers and JSON; preserve explicit caller cancellation and never retry writes automatically. Render existing createdMs/nowMs as semantic time elements with ISO datetime and a readable local timestamp including timezone. Do not invent dates for missing legacy values.

Evidence: current unauthenticated public HTML/session/resource probes complete in <0.6 seconds; signed-in IAB navigation also works. This does not explain the historical outage. Current /api/session fetch has no deadline; auth remains hidden until it settles. Original creation times already survive the history API, including permission-masked rows.

Constraints: no auth bypass, login/session/account changes, automatic write retries, new dependencies or acquisition changes. Reuse the dedicated clean checkout on a feature branch. Leave installed v336 unchanged during source work.

Review focus: hanging headers and hanging bodies; caller cancellation cannot remove session deadline; session retry must start a fresh read; delayed old-session results cannot restore data; dates must be original, timezone-labelled, stable through polling and absent/invalid values must not become 1970/current time.

- [ ] Task 1: RED tests using real API/session controllers for hung fetch/body and successful explicit retry, existing epoch fences; implement minimal session-only read deadline; targeted GREEN and commit.
- [ ] Task 2: RED rendered-controller tests for saved history, watching, preparations, epoch zero, invalid/missing dates; render semantic local timestamps from existing fields; targeted GREEN and commit.
- [ ] Full unit suite, fresh independent review; Important findings RED→GREEN in one author pass. Push PR and require exact-tip Linux browser/unit, Windows hashing and Docker CI before authorized merge.
- [ ] Report reproduced versus unproven slow-load causes, attached-review disposition and actual deployed version. Preserve evidence before plan-workspace cleanup.
