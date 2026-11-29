# Catalogue loading investigation

Checked 30 November 2026 (Sydney). The reported historical 15-second stall was
not reproduced in the already signed-in, warm live tab. No production settings,
accounts, requests or files were changed.

| Check | Observed time | Boundary |
| --- | ---: | --- |
| Live Discover entry |440 ms|UI action through 18 visible cards|
| Live downward scroll |488 ms|Visible count increased from 36 to 54|
| Live explicit next page |417 ms|Visible count increased from 54 to 72|
| Controlled fast detail provider |24 ms|Real catalogue reader, 18 details|
| Controlled cold detail timeouts, before |12,529 ms|18 reads in five sequential groups, peak 4|
| Same timeout fixture, shared page budget |4,033 ms|8 reads, peak 4; unchecked items withheld|

Live figures include browser-tool observation overhead. They are warm UI
measurements, not HTTP timing traces or evidence about the earlier visit.
The browser's read-only evaluation scope did not expose Resource Timing.

The reproduced slow path was the detail phase: each four-title group could
wait 2.5 seconds before the next group started. The page now shares a four-second
detail budget. Valid cached facts remain usable; unknown titles stay hidden,
the page is labelled partial, and its normal continuation cursor remains.
Timed-out late responses cannot populate verified metadata in the cache.

This is not a four-second guarantee for the entire page. A cold map load,
ranking refresh, public-library scope check, provider cooldown or restricted
account classification can add time. Catalogue pacing still permits the same
bounded burst and rolling rate budget; cancellation does not reset it. The
separate stale-read fix prevents obsolete work from holding the current queue.

Regression coverage includes a cooperative timeout provider, an uncooperative
provider, retained validated cache facts and unchanged unknown/adult handling.
No availability, ownership or acquisition safety proof is inferred from a
catalogue timeout. Installed performance after deployment and the exact cause
of the earlier stall remain unverified.
