# Static delivery measurements

30 November 2026, Windows Node24 and the built-in browser. These are controlled measurements, not a diagnosis of the historical login delay.

- **Module preloads:** the real43-module graph, no browser cache and an added80ms delay per script. Baseline DOM ready:778,762,763ms; three targeted leaf hints:769,760,767ms. Medians763vs767ms show no repeatable gain. No hints added. Hints tested: release-choice-fields, season-availability-presentation and request-feedback.
- **Fonts:** current four TTFs total365,976 bytes, or133,619 bytes with Brotli. The author's [official3.100 release](https://github.com/wix-incubator/wixmadefor/releases/tag/3.100) supplies the matching named weights as WOFF2 totaling122,096 bytes:11,523 bytes smaller. Its TTF companions have726glyphs versus701 currently, with different cmap, metrics and outlines. This is a font-build change as well as a format change; retain the current fonts. The existing OFL license remains bundled. No third-party font requests added.
- **Header icon:** reuse the existing3,156-byte32px rendition instead of the76,798-byte192px rendition displayed at32px. Same project artwork; deployment/touch icons remain available.
- **Original artwork:** the2,989,447-byte README image is not downloaded by the app page. It used to be read and hashed at every service startup. Its existing URL now loads once on demand, sharing concurrent reads and retaining exact bytes/ETag revalidation. This avoids that startup allocation; no historical latency claim follows.
- **Compression aliases:** legacy and release URLs previously compressed identical script bytes independently. They now share one encoding cache and tag while preserving their distinct cache policies. Real-route instrumentation checks one Brotli compression across both aliases; negotiation/decompression and304tests remain intact.

Responsive browser tests and the full native suite gate this batch's merge. CSP remains strict; no analytics or remote font domains are permitted.
