// One descriptor/selected-file budget through preflight, completion and pure handoff.
// Large completed packs share this bounded file/target capacity; bonus policy
// and the existing 64 GiB video budget are independent.
export const MAX_TORRENT_FILES = 500;

export const MAX_ACQUISITION_VIDEOS = MAX_TORRENT_FILES;
export const MAX_ACQUISITION_TARGETS = MAX_TORRENT_FILES;

export const MAX_LEGACY_BATCH_FILES = 50;
export const MAX_LEGACY_SUBTITLE_BYTES = 64 * 1024 ** 2;
export const MAX_LEGACY_SUBTITLE_FILE_BYTES = 16 * 1024 ** 2;
export const exceedsLegacySubtitleLimit = files =>
  files.length > MAX_LEGACY_BATCH_FILES ||
  files.some(file => !Number.isSafeInteger(file?.size) || file.size < 1 ||
    file.size > MAX_LEGACY_SUBTITLE_FILE_BYTES) ||
  files.reduce((bytes, file) => bytes + file.size, 0) > MAX_LEGACY_SUBTITLE_BYTES;
export const exceedsLegacyBatchLimit = (episodeIds, files, subtitles = []) =>
  episodeIds.length > MAX_LEGACY_BATCH_FILES || files.length > MAX_LEGACY_BATCH_FILES ||
  exceedsLegacySubtitleLimit(subtitles);
