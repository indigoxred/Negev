// Prowlarr can use a magnet URI as the GUID. Keep it bounded across every
// search, review, and submission gate without truncating the identity.
export const MAX_RELEASE_GUID_LENGTH = 2_048;
// A configured multi-indexer search can aggregate one bounded page per source.
// This row limit is independent of the decoded HTTP byte ceiling.
export const MAX_PROWLARR_ROWS_PER_INDEXER = 1_000;
export const MAX_LISTING_RETRY_MS = 86_400_000;
