import { includesProvenFile } from '../availability/multipart-availability.mjs';
import { MAX_ACQUISITION_VIDEOS } from './torrent-file-limits.mjs';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { probePureMovedFile } from './observe-pure-move-import.mjs';
import { findMovedShokoFile } from './find-moved-shoko-file.mjs';
import { localPath, validMount } from '../availability/known-card-availability.mjs';

const held = (reason) => ({ state: 'held', reason });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const FILES_PER_TURN = 20;
const PROVIDER_CALLS_PER_TURN = 80;
const TURN_MS = 8_000;
const PROBE_MS = 2_000;
const MOVED_LOOKUP_MS = 30 * 60_000;

async function sourceAbsent(filePath) {
  try { await lstat(filePath); return false; }
  catch (error) { return error?.code === 'ENOENT'; }
}

const exactLink = (item, anidbId, episodeIds,
  requireLocalSeries = false) => {
  if (!Array.isArray(item.SeriesIDs)) return null;
  const linked = item.SeriesIDs.flatMap((series) =>
    series?.SeriesID?.AniDB === anidbId &&
      (!requireLocalSeries || validId(series?.SeriesID?.ID)) &&
      Array.isArray(series.EpisodeIDs)
      ? series.EpisodeIDs.map((episode) => episode.AniDB) : []);
  return linked.length === episodeIds.length &&
    [...linked].sort((a, b) => a - b).every((id, i) =>
      id === [...episodeIds].sort((a, b) => a - b)[i]);
};

export async function processShokoRescan({ item, ledger, importRoot,
  shokoMount, shokoSourcePath = null, readQueue, readFile, readFileById, findFileIds, rescan,
  verifyPlex, probeImpl = probePureMovedFile, hydrateMetadata = null, readUnrecognized = null, readMetadata = null, nowMs, now = () => nowMs } = {}) {
  const { attemptId, requestId, anidbId, publishedMs, manifest } = item ?? {};
  const videos = manifest?.files?.filter((file) =>
    file.scope !== 'bonus' && Array.isArray(file.episodeIds));
  if (![attemptId, requestId, anidbId].every(validId) ||
      !Number.isSafeInteger(publishedMs) || publishedMs < 0 ||
      !Number.isSafeInteger(nowMs) || nowMs < publishedMs ||
      !Array.isArray(videos) || videos.length < 1 || videos.length > MAX_ACQUISITION_VIDEOS ||
      typeof manifest.torrentHash !== 'string' ||
      !/^[a-f0-9]{40}$/i.test(manifest.torrentHash) ||
      !videos.every((file) => typeof file.name === 'string' && file.name &&
        validId(file.size) && file.episodeIds.length > 0 &&
        file.episodeIds.every(validId)) ||
      typeof importRoot !== 'string' || !path.isAbsolute(importRoot) ||
      !validMount(shokoMount) ||
      (shokoSourcePath !== null &&
        (typeof shokoSourcePath !== 'string' ||
          !path.posix.isAbsolute(shokoSourcePath) ||
          path.posix.normalize(shokoSourcePath) !== shokoSourcePath ||
          /[\0\r\n\\]/.test(shokoSourcePath) ||
          !validMount({ ...shokoMount, appRoot: shokoSourcePath }) ||
          (path.posix.relative(shokoMount.appRoot, shokoSourcePath) === '..' ||
            path.posix.relative(shokoMount.appRoot, shokoSourcePath)
              .startsWith('../')))) ||
      typeof ledger?.getFile !== 'function' ||
      typeof ledger?.observeFile !== 'function' ||
      typeof ledger?.beginDispatch !== 'function' ||
      typeof ledger?.markLinked !== 'function' ||
      typeof ledger?.markUnresolved !== 'function' ||
      typeof ledger?.delayAttempt !== 'function' ||
      typeof ledger?.endAttempt !== 'function' ||
      typeof readQueue !== 'function' || typeof readFile !== 'function' ||
      typeof probeImpl !== 'function' || typeof now !== 'function' || typeof rescan !== 'function' || typeof verifyPlex !== 'function' ||
      (hydrateMetadata !== null && typeof hydrateMetadata !== 'function') ||
      (readUnrecognized !== null && typeof readUnrecognized !== 'function') ||
      (readMetadata !== null && typeof readMetadata !== 'function')) {
    throw new TypeError('Invalid Shoko rescan');
  }
  const reviewHold = (reason) => {
    ledger.recordObservation?.({attemptId,state:'review',reason,nowMs});
    ledger.endAttempt({ attemptId, review: true, nowMs });
    return held(reason);
  };
  if (nowMs - publishedMs < 300_000) return { state: 'awaiting_shoko' };
  const sweep = ledger.getSweep?.(attemptId);
  const started = performance.now();
  let providerCalls = 0;
  let probeMs = 0;
  const canRead = () => providerCalls < PROVIDER_CALLS_PER_TURN &&
    now() - nowMs < TURN_MS && performance.now() - started < TURN_MS;
  // Do not start a second read after exhausting the turn. Allow the current
  // operation to settle under its own timeout while this worker owns its lane.
  const bounded = fn => typeof fn !== 'function' ? fn : (...args) => {
    if (!canRead()) throw new Error('Shoko recovery turn finished');
    providerCalls++;
    return fn(...args);
  };
  readQueue = bounded(readQueue);
  readFile = bounded(readFile);
  readFileById = bounded(readFileById);
  findFileIds = bounded(findFileIds);
  readMetadata = bounded(readMetadata);
  readUnrecognized = bounded(readUnrecognized);
  hydrateMetadata = bounded(hydrateMetadata);
  verifyPlex = bounded(verifyPlex);
  const delay = (state, reason, ms = 60_000) => {
    ledger.delayAttempt({ attemptId, nextDueMs: nowMs + ms, nowMs });
    ledger.recordObservation?.({attemptId, state, reason, nowMs});
    return { state, reason, requestId, attemptId };
  };
  let queue;
  const queueReady = async () => {
    if (queue === undefined) {
      try { queue = await readQueue(); } catch { queue = null; }
    }
    return queue?.state === 'queue_idle_unverified';
  };
  let review = sweep?.review === true;
  let pending = sweep?.pending ?? null;
  let dispatched = 0;
  const pendingRank = {awaiting_shoko:0,rescan_unresolved:1,observed:2,rescan_unconfirmed:3,rescan_requested:4};
  const notePending = (state) => { if (!pending || pendingRank[state]>pendingRank[pending]) pending=state; };
  let deferred = sweep?.deferred ?? null;
  const deferFile = (state, reason) => {
    if (!deferred || state === 'awaiting_plex') deferred = { state, reason };
  };
  const first = sweep?.fileIndex >= 0 && sweep.fileIndex < videos.length ? sweep.fileIndex : 0;
  let index = first;
  let resume = null;
  const verifyPublic = async (video, fileId, offset = 0) => {
    const storageKey = `${video.dev}:${video.ino}:${video.size}`;
    for (let episodeIndex = offset; episodeIndex < video.episodeIds.length; episodeIndex++) {
      if (!canRead()) {
        resume = { phase: 'plex', episodeIndex, fileId };
        return;
      }
      let publicResult;
      try { publicResult = await verifyPlex({ requestId, anidbId,
        episodeId: video.episodeIds[episodeIndex], fileId, storageKey }); }
      catch { publicResult = null; }
      if (!includesProvenFile(publicResult, fileId, storageKey)) {
        deferFile('awaiting_plex', 'plex_publication_pending');
        return;
      }
    }
  };
  const checkMetadata = async (video, offset = 0) => {
    for (let episodeIndex = offset; episodeIndex < video.episodeIds.length; episodeIndex++) {
      if (!canRead()) {
        resume = { phase: 'metadata', episodeIndex };
        return false;
      }
      const episodeId = video.episodeIds[episodeIndex];
      let metadata;
      try { metadata = await readMetadata({ anidbId, episodeId }); } catch { metadata = null; }
      if (metadata?.state === 'missing') {
        if (hydrateMetadata && canRead()) {
          try { await hydrateMetadata({ anidbId, missingEpisodeId: episodeId }); }
          catch { deferFile('held', 'shoko_provider_unavailable'); return false; }
        }
        deferFile('awaiting_shoko', 'shoko_metadata_missing');
        return false;
      }
      if (metadata?.state !== 'present') {
        deferFile('held', 'shoko_provider_unavailable');
        return false;
      }
    }
    return true;
  };
  files: for (; index < videos.length && index - first < FILES_PER_TURN && canRead(); index++) {
    const video = videos[index];
    const prior = ledger.getFile(attemptId, video.name);
    const continuation = index === first ? sweep?.resume : null;
    if (continuation?.phase === 'plex' && prior?.status === 'linked' &&
        prior.fileId === continuation.fileId) {
      await verifyPublic(video, prior.fileId, continuation.episodeIndex);
      if (resume) break files;
      continue;
    }
    let metadataChecked = false;
    if (continuation?.phase === 'metadata' && readMetadata) {
      metadataChecked = await checkMetadata(video, continuation.episodeIndex);
      if (resume) break files;
      if (!metadataChecked) continue;
    }
    const child = path.join(importRoot,
      `negev-${attemptId}-${manifest.torrentHash.slice(0, 16)}`);
    const local = path.join(child,
      ...video.name.split('/'));
    const insideChild = path.relative(child, local);
    if (!insideChild || insideChild === '..' ||
        insideChild.startsWith(`..${path.sep}`) ||
        path.isAbsolute(insideChild)) {
      return reviewHold('published_file_outside_tree');
    }
    const relative = path.relative(shokoMount.localRoot, local);
    if (shokoSourcePath === null && (!relative || relative === '..' ||
        relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
      return reviewHold('shoko_source_outside_mount');
    }
    const sourcePath = shokoSourcePath === null
      ? path.posix.join(shokoMount.appRoot, ...relative.split(path.sep))
      : path.posix.join(shokoSourcePath, path.basename(importRoot),
        path.basename(child), ...insideChild.split(path.sep));
    // Availability of another copy does not establish this attempt's ownership.
    // Check the publication journal before adopting or reusing any Shoko ID.
    if (![video.dev, video.ino, video.mtimeNs].every(value =>
      typeof value === 'string' && /^\d+$/.test(value))) {
      deferFile('held', 'published_identity_missing'); continue files;
    }
    const identity = `${video.dev}:${video.ino}:${video.size}:${video.mtimeNs}`;
    const physicalResume = ['moved', 'physical'].includes(continuation?.phase) && continuation.identity === identity &&
      continuation.sourcePath === sourcePath && continuation.priorFileId === (prior?.fileId ?? null) &&
      nowMs >= continuation.checkedMs && nowMs - continuation.checkedMs < MOVED_LOOKUP_MS ? continuation : null;
    const probeProgress = new Map(physicalResume?.probeProgress ?? []);
    const checkedHere = new Set();
    const matchesHere = new Map();
    const staleCompetitors = new Map();
    const remember = (checkpoint) => ({ ...checkpoint, identity, sourcePath,
      priorFileId: prior?.fileId ?? null, checkedMs: physicalResume?.checkedMs ?? nowMs,
      probeProgress: [...probeProgress].slice(-120) });
    let physicalProbes = 0;
    const cutoff = () => physicalProbes > 0 && probeMs >= PROBE_MS;
    const probeLocation = async (location) => {
      if (location?.IsAccessible !== true) return false;
      const source = location.AbsolutePath;
      const filePath = source === sourcePath ? local : localPath(source, shokoMount);
      if (!filePath) return false;
      if (cutoff()) return null;
      physicalProbes++;
      const probeStarted = performance.now();
      const probeClock = now();
      try {
        const probe = await probeImpl({ filePath, allowedRoot:
          source === sourcePath ? importRoot : shokoMount.localRoot, expectedSize: video.size });
        return probe?.state === 'candidate' && probe.candidateKey === identity;
      } catch { return false; }
      finally { probeMs += Math.max(performance.now() - probeStarted, now() - probeClock); }
    };
    const physicallyMatches = async (file, refresh = false) => {
      if (!Array.isArray(file?.Locations) || file.Locations.length > 20) return false;
      const key = createHash('sha256').update(JSON.stringify([file.ID, file.Size,
        file.Locations.map(location => [location?.AbsolutePath, location?.IsAccessible === true])])).digest('hex');
      const progress = refresh ? null : probeProgress.get(key);
      if (progress?.matched !== undefined) {
        matchesHere.set(file.ID, { key, location: file.Locations[progress.matched] });
        return true;
      }
      for (let offset = progress?.next ?? 0; offset < file.Locations.length; offset++) {
        const location = file.Locations[offset];
        const matched = await probeLocation(location);
        if (matched === null) { probeProgress.set(key, { next: offset }); return null; }
        if (!matched) continue;
        probeProgress.set(key, { matched: offset });
        checkedHere.add(key);
        matchesHere.set(file.ID, { key, location });
        return true;
      }
      probeProgress.set(key, { next: file.Locations.length });
      if (progress?.next > 0) staleCompetitors.set(key, file);
      return false;
    };
    const confirmMatch = async (fileId) => {
      const matched = matchesHere.get(fileId);
      return matched ? checkedHere.has(matched.key) || await probeLocation(matched.location) : false;
    };
    const movedResume = physicalResume?.phase === 'moved' && await sourceAbsent(local) ? physicalResume : null;
    if (physicalResume?.phase === 'moved' && !movedResume) probeProgress.clear();
    let matches = [];
    // A resumed lookup still checks source absence on disk. Re-read the
    // provider source page only when that page owns the current candidates.
    if (!movedResume || movedResume.progress.step === 'path') {
      try { matches = await readFile({ sourcePath }); }
      catch { matches = null; }
    }
    if (!Array.isArray(matches) || matches.length > 100) {
      deferFile('held','shoko_provider_unavailable'); continue files;
    }
    const exact = matches.filter((file) => file?.Size === video.size &&
      validId(file.ID) && Array.isArray(file.Locations) &&
      file.Locations.some((location) =>
        location?.AbsolutePath === sourcePath &&
        location.IsAccessible === true));
    // A normal first-pass import can move the file before this delayed check.
    // The old source path then vanishes. Look up only the same basename and
    // require exact episode and physical identity. Shoko may reuse an older
    // logical record, so its Created timestamp cannot prove file ownership.
    const occupiedSource = matches.some(file => Array.isArray(file?.Locations) &&
      file.Locations.some(location => location?.AbsolutePath === sourcePath &&
        location.IsAccessible === true));
    if (exact.length === 0 && !occupiedSource) {
      const moved = await findMovedShokoFile({
        previous: movedResume?.progress, initialMatches: matches, priorFileId: prior?.fileId ?? null,
        video, sourcePath, appRoot: shokoMount.appRoot, canRead, readFile, readFileById,
        findFileIds: typeof findFileIds === 'function' ?
          () => findFileIds({ anidbId, episodeId: video.episodeIds[0] }) : null,
        exactLink: file => exactLink(file, anidbId, video.episodeIds, true), physicallyMatches,
      });
      if (moved.state === 'continuing') {
        resume = remember({ phase: 'moved', progress: moved.progress });
        break files;
      }
      if (moved.state === 'unavailable') {
        deferFile('held', 'shoko_provider_unavailable'); continue;
      }
      if (moved.state === 'ambiguous') {
        // Reconfirm a previously positive pathname before parking the file
        // for review. It may have disappeared between two bounded slices.
        const vanished = [];
        let interrupted = false;
        for (const fileId of new Set(moved.fileIds)) {
          if (!matchesHere.has(fileId)) continue;
          const confirmed = await confirmMatch(fileId);
          if (confirmed === null) { interrupted = true; break; }
          if (!confirmed) vanished.push(matchesHere.get(fileId).key);
        }
        if (interrupted || vanished.length) {
          for (const key of vanished) probeProgress.delete(key);
          const previous = movedResume?.progress;
          const progress = (previous?.step === 'ids' || previous?.step === 'confirm') && previous.ids
            ? { step: 'ids', ids: previous.ids } : { step: matches.length ? 'path' : 'basename' };
          resume = remember({ phase: 'moved', progress });
          break files;
        }
        reviewHold('shoko_identity_ambiguous'); review = true; continue;
      }
      if (moved.state === 'linked' && (!prior || prior.fileId === moved.fileId)) {
        const confirmed = await confirmMatch(moved.fileId);
        if (confirmed === null) {
          resume = remember({ phase: 'moved', progress: movedResume?.progress ??
            { step: matches.length ? 'path' : 'basename' } });
          break files;
        }
        if (!confirmed) {
          deferFile('awaiting_shoko', 'published_file_unverified'); continue;
        }
        // A different Shoko ID can gain a hardlink to this inode without
        // changing its location metadata. Old misses only advance the search.
        for (const competitor of staleCompetitors.values()) {
          if (competitor.ID === moved.fileId) continue;
          const competingMatch = await physicallyMatches(competitor, true);
          if (competingMatch === null) {
            resume = remember({ phase: 'moved', progress: movedResume?.progress ??
              { step: matches.length ? 'path' : 'basename' } });
            break files;
          }
          if (competingMatch) { reviewHold('shoko_identity_ambiguous'); review = true; continue files; }
        }
        if (movedResume && !await sourceAbsent(local)) {
          deferFile('awaiting_shoko', 'shoko_processing'); continue;
        }
        const { fileId } = moved;
        if (!prior) {
          const observed = ledger.observeFile({ attemptId, fileName: video.name, fileId, nowMs });
          if (observed.state !== 'observed') return observed;
        }
        const linked = ledger.markLinked({ attemptId, fileName: video.name, fileId, nowMs });
        if (linked.state !== 'linked') return linked;
        await verifyPublic(video, fileId);
        if (resume) break files;
        continue;
      }
    }
    if (exact.length !== 1 || !Array.isArray(exact[0].SeriesIDs)) {
      if (exact.length > 1) { reviewHold('shoko_identity_ambiguous'); review=true; continue; }
      deferFile('awaiting_shoko',matches.length ? 'shoko_file_mismatch' : 'shoko_processing'); continue files;
    }
    const file = exact[0];
    const physical = await physicallyMatches(file) && await confirmMatch(file.ID);
    if (!physical) {
      if (physical === null) { resume = remember({ phase: 'physical' }); break files; }
      deferFile('awaiting_shoko', 'published_file_unverified');
      continue files;
    }
    if (prior && prior.fileId !== file.ID) {
      reviewHold('shoko_file_changed'); review=true; continue;
    }
    if (exactLink(file, anidbId, video.episodeIds, true)) {
      if (!prior) {
        const observed = ledger.observeFile({attemptId,fileName:video.name,fileId:file.ID,nowMs});
        if (observed.state !== 'observed') return observed;
      }
      if (prior?.status !== 'linked') ledger.markLinked({ attemptId,
        fileName: video.name, fileId: file.ID, nowMs });
      await verifyPublic(video, file.ID);
      if (resume) break files;
      continue;
    }
    if (file.SeriesIDs.length > 0 &&
        !exactLink(file, anidbId, video.episodeIds)) {
      reviewHold('shoko_identity_conflict'); review=true; continue;
    }
    if (readMetadata && !metadataChecked && !await checkMetadata(video)) {
      if (resume) break files;
      continue;
    }
    if (file.SeriesIDs.length && hydrateMetadata) {
      try { await hydrateMetadata({anidbId,missingEpisodeId:video.episodeIds[0]}); }
      catch { deferFile('held','shoko_provider_unavailable'); continue files; }
    }
    if (prior?.status === 'unresolved' && readUnrecognized && !file.SeriesIDs.length) {
      let classification;
      try { classification = await readUnrecognized({fileId:file.ID}); } catch { classification = null; }
      if (classification?.state !== 'unrecognized') { deferFile('awaiting_shoko',
        classification?.state === 'not_unrecognized' ? 'shoko_processing' : 'shoko_provider_unavailable'); continue files; }
    }
    if (prior?.status === 'unresolved') {
      review = true;
      ledger.recordObservation?.({attemptId,state:'review',reason:
        file.SeriesIDs.length ? 'shoko_metadata_missing' : readUnrecognized ? 'shoko_unrecognized_file' : 'registration_unconfirmed',nowMs});
      continue;
    }
    if (prior?.status === 'linked') { reviewHold('shoko_link_lost'); review=true; continue; }
    const dispatchDue = prior?.status === 'observed' && nowMs >= prior.firstSeenMs + 60_000;
    const canPairQueueAndSend = dispatchDue && queue === undefined &&
      providerCalls < PROVIDER_CALLS_PER_TURN - 1;
    if (!await queueReady()) { deferFile('awaiting_shoko',
      !queue?.state || queue.state === 'unavailable' ? 'shoko_provider_unavailable' : 'shoko_processing'); continue files; }
    if (!prior) {
      const observed = ledger.observeFile({ attemptId,
        fileName: video.name, fileId: file.ID, nowMs });
      if (observed.state !== 'observed') return observed;
      notePending('observed'); continue;
    }
    if (prior.status === 'dispatched') {
      if (nowMs < prior.updatedMs + 300_000) {
        ledger.delayAttempt({ attemptId,
          nextDueMs: prior.updatedMs + 300_000, nowMs });
        notePending('awaiting_shoko'); continue;
      }
      ledger.markUnresolved({ attemptId, fileName: video.name,
        fileId: file.ID, nowMs });
      notePending('rescan_unresolved'); continue;
    }
    if (!dispatchDue) {
      ledger.delayAttempt({ attemptId,
        nextDueMs: prior.firstSeenMs + 60_000, nowMs });
      notePending('awaiting_shoko'); continue;
    }
    if (dispatched >= 4) { notePending('awaiting_shoko'); continue; }
    // A successful fresh queue read can finish this file's already-due
    // dispatch. The elapsed limit still prevents starting another file.
    if (!canRead() && !canPairQueueAndSend) { notePending('awaiting_shoko'); continue; }
    providerCalls++;
    const dispatch = ledger.beginDispatch({ attemptId,
      fileName: video.name, fileId: file.ID, nowMs });
    if (dispatch.state !== 'dispatched') return dispatch;
    let result;
    try { result = await rescan({ fileId: file.ID }); }
    catch { result = null; }
    ledger.recordDispatchResult?.({attemptId,fileName:video.name,fileId:file.ID,
      result:result?.state==='accepted'?'accepted':'unconfirmed',nowMs:Math.max(nowMs,now())});
    dispatched++;
    notePending(result?.state === 'accepted' ? 'rescan_requested' : 'rescan_unconfirmed');
  }
  if (index < videos.length) {
    const finishedMs = Math.max(nowMs, now());
    ledger.saveSweep?.({ attemptId,
      progress: { fileIndex: index, resume, review, pending, deferred },
      nextDueMs: finishedMs + 60_000, nowMs: finishedMs });
    if (review) return { state: 'rescan_unresolved', requestId, attemptId };
    return { ...(deferred ?? (['moved', 'physical'].includes(resume?.phase)
      ? { state: 'awaiting_shoko', reason: 'shoko_recovery_continuation' }
      : { state: pending ?? 'awaiting_shoko' })), requestId, attemptId };
  }
  ledger.clearSweep?.(attemptId);
  if (review) {
    ledger.endAttempt({ attemptId, review: true, nowMs });
    return { state: 'rescan_unresolved', requestId, attemptId };
  }
  if (deferred) return delay(deferred.state,deferred.reason);
  if (pending) {
    ledger.delayAttempt({attemptId,nextDueMs:nowMs+60_000,nowMs});
    return {state:pending,requestId,attemptId};
  }
  ledger.recordObservation?.({attemptId,state:'linked',reason:'playable',nowMs});
  ledger.endAttempt({ attemptId, review: false, nowMs });
  return { state: 'linked', requestId, attemptId };
}
