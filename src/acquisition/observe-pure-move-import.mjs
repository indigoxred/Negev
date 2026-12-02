import { MAX_ACQUISITION_TARGETS, MAX_ACQUISITION_VIDEOS } from './torrent-file-limits.mjs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { localPath, validMount } from '../availability/known-card-availability.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/observe-pure-move-import');
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const sameIds = (left, right) => Array.isArray(left) &&
  left.length === right.length && new Set(left).size === left.length &&
  left.every((id) => right.includes(id));
const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
};

export async function probePureMovedFile({ filePath, allowedRoot, expectedSize }) {
  try {
    const [rootReal, fileReal, before] = await Promise.all([
      realpath(allowedRoot), realpath(filePath),
      lstat(filePath, { bigint: true }),
    ]);
    if (!within(rootReal, fileReal) || !before.isFile() ||
        before.isSymbolicLink() || before.size !== BigInt(expectedSize)) {
      return held('file_unavailable');
    }
    const [after, afterReal] = await Promise.all([
      lstat(filePath, { bigint: true }), realpath(filePath),
    ]);
    if (afterReal !== fileReal || before.dev !== after.dev ||
        before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs) return held('file_changed');
    return { state: 'candidate', candidateKey:
      `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}` };
  } catch (error) { return heldAfter(error, 'file_unavailable'); }
}

// A Shoko episode already in the library may have the same title and size as
// a new handoff. Only the physical inode recorded before the pure move can
// associate Shoko's file ID with this attempt, without rehashing the video.
export async function observePureMoveImport({ move, target, shokoMount,
  readEpisode, probeImpl = probePureMovedFile, allowIncompletePositive = false,
  fileNames = null } = {}) {
  // An uncertain durable move may have been consumed by Shoko before Negev
  // saved publication. The exact inode match proves downstream content, not
  // that Negev's publication journal completed.
  if (!['published_observed', 'publish_unknown'].includes(move?.status)) {
    return held('publish_not_observed');
  }
  const manifestFiles = move.manifest?.files;
  const videos = Array.isArray(manifestFiles) ? manifestFiles.filter((file) =>
    Array.isArray(file.episodeIds) && file.scope !== 'bonus') : null;
  if (!validId(target?.anidbId) || !Array.isArray(target.episodeIds) ||
      target.episodeIds.length < 1 || target.episodeIds.length > MAX_ACQUISITION_TARGETS ||
      target.episodeIds.some((id) => !validId(id)) ||
      !Array.isArray(videos) || videos.length < 1 || videos.length > MAX_ACQUISITION_VIDEOS ||
      videos.some((file) => !Array.isArray(file.episodeIds) ||
        file.episodeIds.length < 1 || file.episodeIds.some((id) => !validId(id)) ||
        !validId(file.size) || !/^\d+$/.test(file.dev) ||
        !/^\d+$/.test(file.ino) || !/^\d+$/.test(file.mtimeNs)) ||
      !sameIds([...new Set(videos.flatMap((file) => file.episodeIds))],
        target.episodeIds) || !validMount(shokoMount) ||
      (fileNames !== null && (!Array.isArray(fileNames) || fileNames.length < 1 ||
        new Set(fileNames).size !== fileNames.length ||
        fileNames.some(name => !videos.some(file => file.name === name)))) ||
      typeof readEpisode !== 'function' || typeof probeImpl !== 'function' ||
      typeof allowIncompletePositive !== 'boolean') {
    throw new TypeError('Invalid pure import observation');
  }
  const files = fileNames === null ? videos : videos.filter(file => fileNames.includes(file.name));
  const episodeIds = new Set(files.flatMap(file => file.episodeIds));
  const episodes = new Map();
  for (const episodeId of episodeIds) {
    let result;
    try { result = await readEpisode({ anidbId: target.anidbId, episodeId }); }
    catch (error) { return heldAfter(error, 'shoko_unavailable'); }
    if (result?.state === 'not_imported') return { state: 'awaiting_shoko', episodeId };
    // A bonus may use a validated positive witness from an incomplete episode
    // listing. It must still match the journalled inode below and pass its
    // separate exact-file public proof. This never proves absence/completeness.
    if (result?.state !== 'ok' || (result.complete !== true &&
        !(allowIncompletePositive && result.complete === false)) ||
        !Array.isArray(result.files) || result.files.length > 50) {
      return held('shoko_unavailable');
    }
    episodes.set(episodeId, result.files);
  }
  const observed = [];
  const usedIds = new Set();
  for (const expected of files) {
    const candidates = episodes.get(expected.episodeIds[0]).filter((file) =>
      validId(file?.fileId) && file.anidbId === target.anidbId &&
      file.size === expected.size && sameIds(file.episodeIds, expected.episodeIds) &&
      expected.episodeIds.every((id) => file.coverage?.some((range) =>
        range.episodeId === id && range.start === 0 && range.end === 100)) &&
      Array.isArray(file.sourcePaths) && file.sourcePaths.length > 0 &&
      file.sourcePaths.length <= 20);
    const matching = new Map();
    for (const file of candidates) {
      for (const source of file.sourcePaths) {
        const filePath = localPath(source, shokoMount);
        if (!filePath) continue;
        let probe;
        try { probe = await probeImpl({ filePath,
          allowedRoot: shokoMount.localRoot, expectedSize: expected.size }); }
        catch { continue; }
        if (probe?.state === 'candidate' &&
            probe.candidateKey ===
              `${expected.dev}:${expected.ino}:${expected.size}:${expected.mtimeNs}`) {
          matching.set(file.fileId, file);
        }
      }
    }
    if (matching.size === 0) return { state: 'awaiting_shoko',
      episodeId: expected.episodeIds[0] };
    if (matching.size !== 1) return held('ambiguous_shoko_file');
    const file = [...matching.values()][0];
    const releaseEvidence = file.releaseEvidence ??
      (validId(file.anidbFileId) ? 'registered' : null);
    if (!releaseEvidence) return held('shoko_provenance_unverified');
    for (const episodeId of expected.episodeIds.slice(1)) {
      if (!episodes.get(episodeId).some((other) =>
        other.fileId === file.fileId && other.anidbId === file.anidbId &&
        other.size === file.size &&
        sameIds(other.episodeIds, expected.episodeIds) &&
        other.coverage?.some((range) =>
          range.episodeId === episodeId && range.start === 0 && range.end === 100))) {
        return { state: 'awaiting_shoko', episodeId };
      }
    }
    if (usedIds.has(file.fileId)) return held('ambiguous_shoko_file');
    usedIds.add(file.fileId);
    observed.push({ name: expected.name, fileId: file.fileId,
      releaseEvidence });
  }
  return { state: 'shoko_files_identified', files: observed };
}
