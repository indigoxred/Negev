# Reviewed episode identities

A release may use a different order from a catalogue. The optional local
`<database path>.identities.json` file belongs to the operator. It is loaded
at startup. Never commit this private inventory or expose it to clients.
Keep the review and playback evidence separately. Install a validated new
document atomically and restart Negev. To revert, restore the previous
document and restart. Without a document the provider interpretation applies.
An invalid document prevents startup. Review the data before removing any
override because this can restore a known incorrect provider label.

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
