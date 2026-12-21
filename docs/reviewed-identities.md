# Reviewed episode identities

A release may use a different order from a catalogue. The optional local
`<database path>.identities.json` file belongs to the operator. It is loaded
at startup. Never commit this private inventory or expose it to clients.
Keep the review and playback evidence separately. With no installation and
no document the provider interpretation applies. The first valid document
is pinned at startup. An invalid first document prevents startup. Once
pinned, a missing, invalid or changed document holds the pinned coordinates
as unknown and raises a reconciliation warning. Restart alone never approves
a different revision.

Version 1 has an editions array and a lowercase SHA-256 checksum of the UTF-8
bytes of `JSON.stringify(editions)`. This checks accidental changes. Trust
comes from the same restricted local access as the database. No HTTP writer
or provider can approve a mapping. Each edition has an anidbId, evidence
reference, sources and episodes. Each source specifies the original anime,
registered episode ID, Shoko file ID (file), provider path, decimal
device:inode:size:mtimeNs stamp, public Plex library, rating key (rating),
media and part IDs, and ordered user-facing segment labels. Set alternate
to true for an Other entry. Do not put paths or private notes in labels.
Each target has episodeId, regular number, expected story count (count) and
ordered parts, each [file, one-based segment]. Cover each declared segment
once. Explicitly remap any disputed regular registration in that edition.
See the synthetic examples in test/reviewed-identities.test.mjs.

Approve only with independently verified content, destination and complete
coverage. A label, size or numbering match alone is insufficient. Keep
both source and destination within the same authorized audience. The reader
requires current public proof, matching inventory, version and local file
identity. A version chooser cannot guarantee the intended part, so direct
links are withheld for ambiguous entries. Story links open full Plex items,
not time offsets. Plex can continue to show its original numbering.

Corrections do not change provider records, grant import or publication
authority, or alter how downloaded files are matched. Loss of the positive
withdraws the reviewed result. Uncertain identity blocks new requests.
A retired file, withdrawn part and missing physical path allow ordinary
request checks to resume. Partial groups and changed versions require
review. Revalidate after library migrations or file replacement. No
background media scanning or hashing is required.

## Offline approval and reversal

1. Stop all Negev processes using this database. Read the installed digest
   from `SELECT revision FROM identity_manifest WHERE singleton=1`. Keep the
   last approved private document available for reversal. Check both digests
   against the independent review record. Review every changed file, its
   registration, destination, part, story, stamp and playability, preserving
   other approved editions.
2. Atomically install the whole validated sidecar. Run from the matching
   source tree with the same database path used by Negev.

   ```sh
   node tools/approve-reviewed-revision.mjs "$DB" "$INSTALLED_SHA256" "$APPROVED_SHA256"
   ```

   The two digests identify the previous and replacement **editions arrays**.
   A stale prior digest, a changed document or missing protected coordinates
   fails approval. The transaction resets affected title-job reuse, keeping
   independent Shoko and Plex evidence. On error check the installed pin
   before restarting. If it is unchanged, restore the pinned document.
3. Restart and check the reconciliation warning, original series, reviewed
   coverage and every exact playback destination. To reverse an approved
   update, stop Negev, restore the previous sidecar and run the same command
   with the two digest arguments reversed. Verify after restarting.
4. Only with explicit approval to remove protected coordinates, append
   `--retire` for a partial retirement. For complete retirement the sidecar
   must be absent and the new digest must be SHA-256 of the two UTF-8 bytes
   `[]`. Append `--retire-all`. Adding coordinates after full retirement
   still requires the command with the empty-array digest as the prior pin.
   Reversal that removes coordinates is itself a retirement.

## Native corrections

The media operator should reconcile each native association and regenerate
the complete reviewed edition with the new registration and exact current
physical and Plex witnesses. Check all original and chronological positions
individually, including unaffected entries and other protected titles. Verify
withdrawal and restoration only with disposable fixtures. No live withdrawal
is required. A one-story source which now uniquely proves its own reviewed
destination can stop excluding its former registration. Missing proof,
ambiguous versions, conflicting associations, grouped stories and unrelated
copies cannot release that exclusion by inference. Every acquisition still
needs the normal live absence and import checks. An unresolved identity
conflict needs independent review before approval.
