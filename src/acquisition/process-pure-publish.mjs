import path from 'node:path';
import { preparePureMove } from './pure-move-handoff.mjs';
import { publishPureMove } from './publish-pure-move.mjs';
import { observePureMoveImport } from './observe-pure-move-import.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/process-pure-publish');

export async function processPurePublish({ attemptId, betweenFiles, nowMs, now = () => nowMs, pureMoves,
  stagingHostPath, holdingRoot, importRoot, target, shokoMount, readEpisode, readPacer, ed2kMode, signal,
  readExtraIdentity, verifyMainIdentity, getEd2kMode, checkMedia,
  prepare = preparePureMove, publish = publishPureMove,
  observe = observePureMoveImport } = {}) {
  if (!Number.isSafeInteger(attemptId) || attemptId < 1 ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      typeof now !== 'function' || typeof pureMoves?.getIntent !== 'function' ||
      typeof stagingHostPath !== 'string' || !path.isAbsolute(stagingHostPath) ||
      typeof holdingRoot !== 'string' || !path.isAbsolute(holdingRoot) ||
      typeof importRoot !== 'string' || !path.isAbsolute(importRoot) ||
      typeof prepare !== 'function' || typeof publish !== 'function') {
    throw new TypeError('Invalid pure publish coordinator');
  }
  const row = pureMoves.getIntent(attemptId);
  if (!row) return held('move_intent_missing');
  const manifest = row.manifest;
  if (manifest?.attemptId !== attemptId ||
      path.normalize(manifest.stagingRoot ?? '') !==
        path.join(stagingHostPath, manifest.torrentHash ?? '') ||
      path.normalize(path.dirname(manifest.holdingPath ?? '')) !==
        path.normalize(holdingRoot)) {
    return held('move_intent_conflict');
  }
  if (row.status === 'moving') {
    const result = await prepare({ attemptId, torrentHash: manifest.torrentHash,
      stagingRoot: manifest.stagingRoot, holdingRoot, importRoot,
      files: manifest.files, resumeExisting: true,
      recordIntent: (intent) => pureMoves.recordIntent({ ...intent, nowMs }) });
    if (result?.state !== 'prepared') return result ?? held('move_outcome_unknown');
    const saved = pureMoves.markPrepared({ attemptId, nowMs: now() });
    if (saved?.state !== 'prepared') return held('move_outcome_unknown');
  }
  const input = { attemptId, ...(betweenFiles ? {betweenFiles} : {}), ledger: pureMoves, holdingRoot, importRoot, nowMs, now,
    ...(readPacer ? { readPacer } : {}), ...(ed2kMode ? { ed2kMode } : {}), ...(signal ? { signal } : {}),
    ...(verifyMainIdentity ? { verifyMainIdentity } : {}), ...(readExtraIdentity ? { readExtraIdentity } : {}),
    ...(checkMedia ? {checkMedia} : {}), ...(getEd2kMode ? { getEd2kMode } : {}) };
  const result = await publish(input);
  if (!['published_tree_absent', 'published_tree_partial'].includes(result?.reason) ||
      row.status !== 'publish_unknown') return result;
  if (!target || !shokoMount || typeof readEpisode !== 'function' ||
      typeof pureMoves.recordContentPresent !== 'function') {
    return held('publish_outcome_unknown');
  }
  const remaining = new Set(result.remainingFiles ?? []);
  const videos = manifest.files.filter(file => Array.isArray(file.episodeIds) && file.scope !== 'bonus');
  const missingVideos = videos.filter(file => !remaining.has(file.name));
  if (!missingVideos.length) return held('publish_outcome_unknown');
  // An exact remaining file, including a sidecar, corroborates the watched
  // tree. An empty directory by itself cannot establish publication.
  const split = remaining.size > 0;
  if (split && manifest.files.some(file => !remaining.has(file.name) &&
      !missingVideos.includes(file))) return held('publish_outcome_unknown');
  let observed;
  try { observed = await observe({ move: row, target, shokoMount,
    readEpisode, ...(split ? { fileNames: missingVideos.map(file => file.name) } : {}) }); }
  catch (error) { return heldAfter(error, 'publish_outcome_unknown'); }
  if (observed?.state !== 'shoko_files_identified') {
    return observed?.reason === 'ambiguous_shoko_file'
      ? observed : held('publish_outcome_unknown');
  }
  try {
    if (result.reason === 'published_tree_partial') {
      const checked = await publish({ ...input, reconcileOnly: true });
      if (checked?.state === 'published_observed') return checked;
      if (checked?.reason === 'published_tree_partial' &&
          checked.remainingFiles.length === remaining.size &&
          checked.remainingFiles.every(file => remaining.has(file))) {
        // The exact remaining tree and each moved inode account for every
        // file. The receipt describes physical publication only.
        if (split) return pureMoves.markPublished({ attemptId, nowMs: now() });
      } else if (split || checked?.reason !== 'published_tree_absent') {
        return held('publish_outcome_unknown');
      }
    }
    const saved = pureMoves.recordContentPresent({ attemptId,
      files: observed.files, nowMs: now() });
    return saved?.state === 'content_present'
      ? held('content_present_unattributed') : held('publish_outcome_unknown');
  } catch (error) { return heldAfter(error, 'publish_outcome_unknown'); }
}
