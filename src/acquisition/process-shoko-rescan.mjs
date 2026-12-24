import { includesProvenFile } from '../availability/multipart-availability.mjs';
import { MAX_ACQUISITION_VIDEOS } from './torrent-file-limits.mjs';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { publishedFileName } from './published-file-name.mjs';
import { probePureMovedFile } from './observe-pure-move-import.mjs';
import { ed2kFile, ED2K_CHUNK_SIZE } from '../identity/ed2k.mjs';
import { makeBytePacer } from '../identity/read-pacer.mjs';
import { validRegisteredEd2k } from './registered-single-release.mjs';
import { findMovedShokoFile } from './find-moved-shoko-file.mjs';
import { localPath, validMount } from '../availability/known-card-availability.mjs';

const held = (reason) => ({ state: 'held', reason });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const FILES_PER_TURN = 20;
const PROVIDER_CALLS_PER_TURN = 80;
const TURN_MS = 8_000;
const PROBE_MS = 2_000;
const RECHECK_PATHS_PER_BATCH = 8;
const MOVED_LOOKUP_MS = 30 * 60_000;

// A cross-turn negative is reusable only if every directory controlling
// the name stayed the same. A missing ancestor is fenced by its nearest
// existing parent. Symlinks and unavailable directory metadata are never
// valid checkpoint evidence.
async function directoryWitness(root, filePath, reads) {
  const relative = path.relative(root, path.dirname(filePath));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const ancestors = relative ? relative.split(path.sep) : [];
  if (ancestors.length > 64) return null;
  const revisions = [];
  let current = root;
  for (let index = 0; index <= ancestors.length; index++) {
    if (!reads.has(current)) {
      reads.set(current, lstat(current, { bigint: true }).catch(error =>
        error?.code === 'ENOENT' ? 'missing' : null));
    }
    const status = await reads.get(current);
    if (status === 'missing' && index > 0) {
      revisions.push('missing');
      break;
    }
    if (!status?.isDirectory?.() || status.isSymbolicLink() || status.ino === 0n ||
        status.mtimeNs <= 0n || status.ctimeNs <= 0n) return null;
    revisions.push([status.dev, status.ino, status.mtimeNs, status.ctimeNs].join(':'));
    current = path.join(current, ancestors[index] ?? '');
  }
  return createHash('sha256').update(revisions.join('|')).digest('hex');
}

async function sourceAbsent(filePath) {
  try { await lstat(filePath); return false; }
  catch (error) { return error?.code === 'ENOENT'; }
}

async function fileRevision(filePath) {
  if (!filePath) return null;
  try {
    const file = await lstat(filePath, { bigint: true });
    return file.isFile() ? [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':') : null;
  } catch { return null; }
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

const metrics = {turns:0, elapsedMs:0, bytesHashed:0, providerUnits:0, probes:0, linked:0, lastTurn:null};
export const recoveryMetrics = () => ({...metrics});
export async function processShokoRescan(options) {
  const start=performance.now();
  try {
    const result=await runTurn(options);
    if(result?.state==='linked')metrics.linked++;
    return result;
  } finally {
    metrics.turns++;
    metrics.lastTurn=Date.now();
    metrics.elapsedMs+=Math.round(performance.now()-start);
  }
}
async function runTurn({ item, ledger, importRoot,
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
    ledger.endAttempt({ attemptId, review: true, reason, nowMs });
    return held(reason);
  };
  if (nowMs - publishedMs < 300_000) return { state: 'awaiting_shoko' };
  const sweep = ledger.getSweep?.(attemptId);
  const started = performance.now();
  let providerCalls = 0;
  let probeMs = 0;
  const canRead = (calls = 1) => providerCalls <= PROVIDER_CALLS_PER_TURN - calls &&
    now() - nowMs < TURN_MS && performance.now() - started < TURN_MS;
  // Do not start a second read after exhausting the turn. Allow the current
  // operation to settle under its own timeout while this worker owns its lane.
  const bounded = fn => typeof fn !== 'function' ? fn : (...args) => {
    if (!canRead()) throw new Error('Shoko recovery turn finished');
    providerCalls++; metrics.providerUnits++;
    return fn(...args);
  };
  const pathLookup = readFile;
  const episodeLookup = findFileIds;
  const readEpisodeNominations = async (episodeIds) => {
    const observations = [];
    for (const episodeId of episodeIds) {
      const result = await episodeLookup({ anidbId, episodeId });
      const ids = Array.isArray(result) ? result : result?.fileIds;
      if (!Array.isArray(ids) || ids.length > 10 || ids.some(id => !validId(id)) ||
          new Set(ids).size !== ids.length ||
          (!Array.isArray(result) && !/^[a-f0-9]{64}$/.test(result?.fingerprint ?? ''))) {
        throw new Error('Invalid Shoko nominations');
      }
      observations.push(result);
    }
    if (observations.length === 1) return observations[0];
    const fileIds = [...new Set(observations.flatMap(result => Array.isArray(result) ? result : result.fileIds))];
    return { fileIds, fingerprint: createHash('sha256').update(JSON.stringify(observations)).digest('hex') };
  };
  const nominateEpisodes = (episodeIds) => {
    if (!canRead(episodeIds.length)) throw new Error('Shoko recovery turn finished');
    providerCalls += episodeIds.length; metrics.providerUnits += episodeIds.length;
    return readEpisodeNominations(episodeIds);
  };
  // Refresh the nomination pages together even when one read can consume
  // the soft time budget. Reserve all provider slots before starting.
  const refreshMovedNominations = ({ basenamePath, sourcePath, episodeIds }) => {
    const calls = episodeIds.length + (sourcePath ? 2 : 1);
    if (!canRead(calls)) return null;
    providerCalls += calls; metrics.providerUnits += calls;
    return Promise.allSettled([
      Promise.resolve().then(() => readEpisodeNominations(episodeIds)),
      Promise.resolve().then(() => pathLookup({ sourcePath: basenamePath })),
      ...(sourcePath ? [Promise.resolve().then(() => pathLookup({ sourcePath }))] : []),
    ]);
  };
  readQueue = bounded(readQueue);
  readFile = bounded(readFile);
  readFileById = bounded(readFileById);
  readMetadata = bounded(readMetadata);
  readUnrecognized = bounded(readUnrecognized);
  hydrateMetadata = bounded(hydrateMetadata);
  const hasExactLookup = typeof findFileIds === 'function' || typeof readFileById === 'function';
  const delay = (state, reason, ms = 60_000) => {
    ledger.delayAttempt({ attemptId, nextDueMs: nowMs + ms, nowMs,
      pendingProcessing: state === 'awaiting_shoko' && reason === 'shoko_processing' });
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
  const isPhysicalCheckpoint = (value) => ['moved', 'physical'].includes(value?.phase);
  const recovery = new Map(sweep?.recovery ?? []);
  if (isPhysicalCheckpoint(sweep?.resume)) recovery.set(first, sweep.resume);
  let index = first;
  let resume = null;
  let publicReadStarted = false;
  // Reserve before I/O, including failed reads. Small files can share the
  // previous twelve-chunk ceiling without letting a pack monopolise a turn.
  let relocationChunks = 12;
  let relocationFiles = 4;
  // Keep digest progress separate from provider continuations. A successful
  // file must not lose its byte witness while another file uses its turn.
  const digests = new Map(sweep?.digests ?? []);
  const catchUp = sweep?.catchUp === true;
  const verifyPublic = async (video, fileId, offset = 0, witness = {}) => {
    const storageKey = witness.storageKey ?? `${video.dev}:${video.ino}:${video.size}`;
    const revision = await fileRevision(witness.path);
    if (witness.previousRevision && revision !== witness.previousRevision) {
      reviewHold('shoko_file_changed');
      review = true;
      return;
    }
    for (let episodeIndex = offset; episodeIndex < video.episodeIds.length; episodeIndex++) {
      // A complete Shoko nomination can consume the soft deadline. Allow
      // one Plex read to finish that verification, within the hard call cap.
      // Otherwise each retry can spend its entire turn on the same fences.
      if (providerCalls >= PROVIDER_CALLS_PER_TURN ||
          !canRead() && (publicReadStarted || !witness.closeSlowNomination)) {
        resume = { phase: 'plex', episodeIndex, fileId,
          ...(revision ? { revision } : {}),
          ...(witness.soleNomination ? { soleNomination: witness.soleNomination } : {}) };
        return;
      }
      let publicResult;
      publicReadStarted = true;
      providerCalls++; metrics.providerUnits++;
      try { publicResult = await verifyPlex({ requestId, anidbId,
        episodeId: video.episodeIds[episodeIndex], fileId, storageKey }); }
      catch { publicResult = null; }
      if (revision && await fileRevision(witness.path) !== revision ||
          witness.sourcePath && !await sourceAbsent(witness.sourcePath)) {
        reviewHold('shoko_file_changed');
        review = true;
        return;
      }
      if (!includesProvenFile(publicResult, fileId, storageKey)) {
        if (witness.sourcePath) {
          resume = { phase: 'plex', episodeIndex, fileId, revision, soleNomination: witness.soleNomination };
        } else {
          deferFile('awaiting_plex', 'plex_publication_pending');
        }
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
    if (index > first && !canRead(12 + videos[index].episodeIds.length * 2)) break;
    if (catchUp && !recovery.has(index) && !(index === first && sweep?.resume)) continue;
    const video = videos[index];
    const prior = ledger.getFile(attemptId, video.name);
    const continuation = recovery.get(index) ?? (index === first ? sweep?.resume : null);
    recovery.delete(index);
    // A saved Plex offset is only progress. Recheck the file witness and
    // Shoko's competing IDs before resuming public verification.
    const resumeEpisode = (fileId) => continuation?.phase === 'plex' && continuation.revision &&
      prior?.status === 'linked' && prior.fileId === fileId && continuation.fileId === fileId &&
      Number.isSafeInteger(continuation.episodeIndex) && continuation.episodeIndex >= 0 &&
      continuation.episodeIndex < video.episodeIds.length ? continuation.episodeIndex : 0;
    let metadataChecked = false;
    if (continuation?.phase === 'metadata' && readMetadata) {
      metadataChecked = await checkMetadata(video, continuation.episodeIndex);
      if (resume) break files;
      if (!metadataChecked) continue;
    }
    const child = path.join(importRoot,
      `negev-${attemptId}-${manifest.torrentHash.slice(0, 16)}`);
    const local = path.join(child,
      ...publishedFileName(video).split('/'));
    const insideChild = path.relative(child, local);
    if (!insideChild || insideChild === '..' ||
        insideChild.startsWith(`..${path.sep}`) ||
        path.isAbsolute(insideChild)) {
      return reviewHold('published_file_outside_tree');
    }
    const relative = path.relative(shokoMount.localRoot, local);
    const sourceUnderMount = relative && relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    if (shokoSourcePath === null && !sourceUnderMount) {
      return reviewHold('shoko_source_outside_mount');
    }
    const sourcePath = shokoSourcePath === null
      ? path.posix.join(shokoMount.appRoot, ...relative.split(path.sep))
      : path.posix.join(shokoSourcePath, path.basename(importRoot),
        path.basename(child), ...insideChild.split(path.sep));
    const sourceRoot = sourceUnderMount ? shokoMount.localRoot : path.dirname(importRoot);
    // Availability of another copy does not establish this attempt's ownership.
    // Check the publication journal before adopting or reusing any Shoko ID.
    if (![video.dev, video.ino, video.mtimeNs].every(value =>
      typeof value === 'string' && /^\d+$/.test(value))) {
      deferFile('held', 'published_identity_missing'); continue files;
    }
    const identity = `${video.dev}:${video.ino}:${video.size}:${video.mtimeNs}`;
    const physicalResume = isPhysicalCheckpoint(continuation) && continuation.identity === identity &&
      continuation.sourcePath === sourcePath && continuation.priorFileId === (prior?.fileId ?? null) &&
      nowMs >= continuation.checkedMs && nowMs - continuation.checkedMs < MOVED_LOOKUP_MS ? continuation : null;
    const probeProgress = new Map(physicalResume?.probeProgress ?? []);
    let missCheckpoint = null;
    let confirmMissNamespaces = null;
    const checkedHere = new Set();
    const matchesHere = new Map();
    const missedLocations = new Map();
    const remember = (checkpoint) => ({ ...checkpoint, identity, sourcePath,
      priorFileId: prior?.fileId ?? null, checkedMs: nowMs,
      probeProgress: [...probeProgress].slice(-120), ...(missCheckpoint ? { missCheckpoint } : {}) });

    const cachedDigest = digests.get(index);
    let relocation = (cachedDigest?.digest === video.registeredEd2k && cachedDigest?.identity === identity &&
      cachedDigest?.name === video.name ? cachedDigest.value : null) ?? physicalResume?.relocation ?? (continuation?.phase === 'plex' ? continuation.relocation : null);
    const continueRecovery = checkpoint => recovery.set(index, remember({ ...checkpoint, relocation }));
    let physicalProbes = 0;
    const cutoff = () => physicalProbes > 0 && probeMs >= PROBE_MS;
    const mappedPath = (location) => {
      if (location?.IsAccessible !== true) return null;
      return location.AbsolutePath === sourcePath ? local : localPath(location.AbsolutePath, shokoMount);
    };

    // A filesystem relocation can change the inode. This fallback is only
    // for bytes pinned and verified at publication and a single Shoko ID.
    const verifyRelocation = validRegisteredEd2k(video.registeredEd2k) &&
      video.size <= 64 * 1024 ** 3 && video.size % ED2K_CHUNK_SIZE !== 0 ?
      async file => {
        const filePath = mappedPath(file.Locations[0]);
        if (!filePath || filePath === local || path.basename(filePath) !== path.posix.basename(publishedFileName(video)) ||
            !await sourceAbsent(local)) return false;
        try {
          const stat = await lstat(filePath, { bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(video.size) ||
              String(stat.mtimeNs) !== video.mtimeNs || await realpath(filePath) !==
              path.join(await realpath(shokoMount.localRoot), path.relative(shokoMount.localRoot, filePath))) return false;
          const storageKey = [stat.dev, stat.ino, stat.size].join(':');
          const revision = [storageKey, stat.mtimeNs, stat.ctimeNs].join(':');
          if (relocation?.fileId !== file.ID || relocation.path !== filePath ||
              relocation.revision !== revision) relocation = { fileId: file.ID, path: filePath, revision, storageKey };
          digests.set(index, { name: video.name, identity, digest: video.registeredEd2k, value: relocation });
          if (relocation.matched !== undefined) return relocation;
          if (!relocationChunks || !relocationFiles || !canRead()) return null;
          const maxChunks = Math.min(relocationChunks, Math.ceil(video.size / ED2K_CHUNK_SIZE));
          relocationChunks -= maxChunks;
          relocationFiles--;
          const result = await ed2kFile(filePath, { expectedStat: stat, checkpoint: relocation.checkpoint,
            maxChunks, pacer: measuredPacer() });
          if (await fileRevision(filePath) !== revision || !await sourceAbsent(local)) return null;
          if (result.checkpoint) {
            relocation.checkpoint = result.checkpoint;
          } else {
            delete relocation.checkpoint;
            relocation.matched = result.ed2k === video.registeredEd2k;
          }
          // Re-read nominations on a fresh turn before adopting a digest.
          return null;
        } catch { return false; }
      } : null;
    const probeLocation = async (location, confirm = false) => {
      if (location?.IsAccessible !== true) return false;
      const source = location.AbsolutePath;
      const filePath = mappedPath(location);
      if (!filePath) return false;
      if (!confirm && cutoff()) return null;
      physicalProbes++; metrics.probes++;
      const probeStarted = performance.now();
      const probeClock = now();
      try {
        const probe = await probeImpl({ filePath, allowedRoot:
          source === sourcePath ? importRoot : shokoMount.localRoot, expectedSize: video.size });
        return probe?.state === 'candidate' && probe.candidateKey === identity;
      } catch { return undefined; }
      finally { probeMs += Math.max(performance.now() - probeStarted, now() - probeClock); }
    };
    const physicallyMatches = async (file) => {
      if (!Array.isArray(file?.Locations) || file.Locations.length > 20) return false;
      const key = createHash('sha256').update(JSON.stringify([file.ID, file.Size,
        file.Locations.map(location => [location?.AbsolutePath, location?.IsAccessible === true])])).digest('hex');
      const progress = probeProgress.get(key);
      if (progress?.matched !== undefined) {
        matchesHere.set(file.ID, { key, location: file.Locations[progress.matched] });
        return true;
      }
      for (let offset = progress?.next ?? 0; offset < file.Locations.length; offset++) {
        const location = file.Locations[offset];
        const matched = await probeLocation(location);
        if (matched === null) { probeProgress.set(key, { next: offset }); return null; }
        if (matched === undefined) return undefined;
        if (!matched) continue;
        probeProgress.set(key, { matched: offset });
        checkedHere.add(key);
        matchesHere.set(file.ID, { key, location });
        return true;
      }
      probeProgress.set(key, { next: file.Locations.length });
      missedLocations.set(key, file.Locations);
      return false;
    };
    const confirmMatch = async (fileId, { ignoreCutoff = false, fresh = false } = {}) => {
      const matched = matchesHere.get(fileId);
      return matched ? (!fresh && checkedHere.has(matched.key)) ||
        await probeLocation(matched.location, ignoreCutoff) : false;
    };
    const checkMisses = async (fileId) => {
      const locations = [...missedLocations].flatMap(([key, paths]) =>
        paths.map(location => ({ key, filePath: mappedPath(location) }))).filter(row => row.filePath);
      if (!locations.length) return true;
      const checkStarted = performance.now();
      const checkClock = now();
      // Directory timestamps can alias on a fast hardlink creation. Bind the
      // checkpoint to the positive file's link count across turns and again
      // after the last source and candidate probes. No extra media reads.
      const selectedPath = mappedPath(matchesHere.get(fileId)?.location);
      const readLinks = async () => {
        try {
          const file = await lstat(selectedPath, { bigint: true });
          return file.isFile() && String(file.dev) === video.dev &&
            String(file.ino) === video.ino && file.nlink > 0n ? String(file.nlink) : null;
        } catch { return null; }
      };
      const links = await readLinks();
      if (!links) {
        probeProgress.clear();
        return false;
      }
      const checkpointKey = createHash('sha256').update(JSON.stringify([locations, fileId])).digest('hex');
      const priorMisses = movedResume?.missCheckpoint?.key === checkpointKey
        ? movedResume.missCheckpoint.witnesses : null;
      const witnesses = Array.isArray(priorMisses) && priorMisses.length <= locations.length
        ? [...priorMisses] : [];
      const witnessFor = async ({ filePath }, reads) => {
        const revision = await directoryWitness(filePath === local ? sourceRoot : shokoMount.localRoot, filePath, reads);
        return revision && createHash('sha256').update(revision + ':' + links).digest('hex');
      };
      const snapshot = (batch, reads) => Promise.all(batch.map(row => witnessFor(row, reads)));
      const exclude = async ({ filePath }) => {
        try {
          const current = await lstat(filePath, { bigint: true });
          // A matching inode could change in place without changing its
          // directory. Its size or mtime cannot establish a negative here.
          return !current.isFile() ||
            `${current.dev}:${current.ino}` !== `${video.dev}:${video.ino}`;
        } catch (error) {
          return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
        }
      };
      const restartWitnesses = () => {
        missCheckpoint = { key: checkpointKey, witnesses: [] };
        return false;
      };
      const pauseWitnesses = () => {
        missCheckpoint = { key: checkpointKey, witnesses };
        return false;
      };
      const firstUnchecked = witnesses.length;
      const captureReads = new Map();
      const usedProbeBudget = () => Math.max(performance.now() - checkStarted, now() - checkClock) >= PROBE_MS;
      for (let offset = firstUnchecked; offset < locations.length; offset += RECHECK_PATHS_PER_BATCH) {
        if (offset !== firstUnchecked && (usedProbeBudget() || !canRead())) return pauseWitnesses();
        const batch = locations.slice(offset, offset + RECHECK_PATHS_PER_BATCH);
        // Capture each path's namespace before excluding it. One closing
        // confirmation revalidates these captures even on the first turn.
        const before = await snapshot(batch, captureReads);
        if (before.some(signature => !signature)) return pauseWitnesses();
        const excluded = await Promise.all(batch.map(exclude));
        if (excluded.every(Boolean)) {
          witnesses.push(...before);
          continue;
        }
        // A newly possible match or unreadable path invalidates the miss.
        // The next slice must apply the full mounted-path probe.
        batch.forEach(({ key }, i) => { if (!excluded[i]) probeProgress.delete(key); });
        return restartWitnesses();
      }
      // An already-started file probe may consume the rest of the turn.
      // Keep its evidence so the next turn only has to refresh the names.
      if (firstUnchecked < locations.length && usedProbeBudget() && !canRead()) return pauseWitnesses();
      confirmMissNamespaces = async (sourceWitness) => {
        // The positive inode probe and source absence check can both wait
        // on storage. Confirm all competing names in one fresh snapshot.
        // The provider caps paths and directoryWitness caps depth. Keep a
        // fixed number of directory walks in flight and share their reads.
        const replayReads = new Map();
        if (sourceWitness !== undefined && (!sourceWitness ||
            await directoryWitness(sourceRoot, local, replayReads) !== sourceWitness)) return pauseWitnesses();
        const current = new Array(locations.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(RECHECK_PATHS_PER_BATCH, locations.length) }, async () => {
          while (next < locations.length) {
            const offset = next++;
            current[offset] = await witnessFor(locations[offset], replayReads);
          }
        }));
        if (await readLinks() !== links) {
          probeProgress.clear();
          return restartWitnesses();
        }
        if (current.some((signature, i) => !signature || signature !== witnesses[i])) {
          locations.forEach(({ key }, i) => {
            if (current[i] !== witnesses[i]) probeProgress.delete(key);
          });
          return restartWitnesses();
        }
        return true;
      };
      return true;
    };
    const movedResume = physicalResume?.phase === 'moved' &&
      (physicalResume.includeSource || await sourceAbsent(local)) ? physicalResume : null;
    if (physicalResume?.phase === 'moved' && !movedResume) probeProgress.clear();
    let matches = [];
    // A resumed lookup still checks source absence on disk. Re-read the
    // provider source page only when that page owns the current candidates.
    if (!movedResume || movedResume.progress.step === 'path') {
      try { matches = await readFile({ sourcePath }); }
      catch { matches = null; }
    }
    if (!Array.isArray(matches) || matches.length >= 100) {
      deferFile('held','shoko_provider_unavailable'); continue files;
    }
    const exact = matches.filter((file) => file?.Size === video.size &&
      validId(file.ID) && Array.isArray(file.Locations) &&
      file.Locations.some((location) =>
        location?.AbsolutePath === sourcePath &&
        location.IsAccessible === true));
    // A source result can still advertise the old location after a move.
    // Route source-linked results through the same exact-ID uniqueness check
    // even when the filesystem still has the file at the source path.
    const occupiedSource = matches.some(file => Array.isArray(file?.Locations) &&
      file.Locations.some(location => location?.AbsolutePath === sourcePath &&
        location.IsAccessible === true));
    const includeSource = movedResume?.includeSource === true || hasExactLookup && exact.length === 1 &&
      exactLink(exact[0], anidbId, video.episodeIds, true) === true;
    if (includeSource || exact.length === 0 && !occupiedSource) {
      const continueLookup = progress => continueRecovery({ phase: 'moved', progress, includeSource });
      const moved = await findMovedShokoFile({
        previous: movedResume?.progress ?? (continuation?.phase === 'plex' && prior?.fileId === continuation.fileId
          ? continuation.soleNomination : undefined),
        initialMatches: matches, priorFileId: prior?.fileId ?? null,
        video, sourcePath, includeSource, appRoot: shokoMount.appRoot, canRead, readFile, readFileById,
        findFileIds: typeof findFileIds === 'function' ? () => nominateEpisodes(video.episodeIds) : null,
        refreshNominations: ({ basenamePath, includeSource }) => refreshMovedNominations({ basenamePath,
          sourcePath: includeSource ? sourcePath : null, episodeIds: video.episodeIds }),
        exactLink: file => exactLink(file, anidbId, video.episodeIds, true), physicallyMatches, verifyRelocation,
      });
      if (moved.state === 'continuing') {
        continueLookup(moved.progress);
        continue files;
      }
      if (moved.state === 'relocation_digest_mismatch') {
        reviewHold('shoko_relocation_digest_mismatch'); review = true; continue;
      }
      if (moved.state === 'unavailable') {
        deferFile('held', 'shoko_provider_unavailable'); continue;
      }
      if (moved.state === 'ambiguous' ||
          (moved.state === 'linked' && (includeSource || !prior || prior.fileId === moved.fileId))) {
        if (moved.relocation) missedLocations.clear(); // Sole nomination, rechecked by digest and revision.
        if (moved.state === 'linked' && !await checkMisses(moved.fileId)) {
          continueLookup(moved.progress);
          continue files;
        }
        const fileIds = moved.fileIds ?? [moved.fileId];
        // A decision can finish at most two exact positive checks even if
        // provisional discovery used its soft budget. They settle together
        // while this worker still owns the lane.
        const confirmed = moved.relocation
          ? [await fileRevision(moved.relocation.path) === moved.relocation.revision]
          : await Promise.all(fileIds.map(fileId => confirmMatch(fileId, {
            ignoreCutoff: true, fresh: fileIds.length > 1 || missedLocations.size > 0,
          })));
        if (confirmed.some(value => !value)) {
          fileIds.forEach((fileId, offset) => {
            if (!confirmed[offset]) probeProgress.delete(matchesHere.get(fileId)?.key);
          });
          continueLookup(moved.progress);
          continue files;
        }
        const sourceWitness = confirmMissNamespaces && !includeSource
          ? await directoryWitness(sourceRoot, local, new Map()) : undefined;
        if (!includeSource && !await sourceAbsent(local)) {
          deferFile('awaiting_shoko', 'shoko_processing'); continue;
        }
        if (confirmMissNamespaces && !await confirmMissNamespaces(sourceWitness)) {
          continueLookup(moved.progress);
          continue files;
        }
        if (moved.state === 'ambiguous') {
          reviewHold('shoko_identity_ambiguous'); review = true; continue;
        }
        const { fileId } = moved;
        if (prior && prior.fileId !== fileId) {
          reviewHold('shoko_file_changed'); review = true; continue;
        }
        const publicFilePath = moved.relocation?.path ?? mappedPath(matchesHere.get(fileId)?.location);
        if (continuation?.phase === 'plex' && continuation.revision &&
            await fileRevision(publicFilePath) !== continuation.revision) {
          reviewHold('shoko_file_changed'); review = true; continue;
        }
        if (!prior) {
          const observed = ledger.observeFile({ attemptId, fileName: video.name, fileId, nowMs });
          if (observed.state !== 'observed') return observed;
        }
        const linked = ledger.markLinked({ attemptId, fileName: video.name, fileId, nowMs });
        if (linked.state !== 'linked') return linked;
        await verifyPublic(video, fileId, resumeEpisode(fileId),
          { path: publicFilePath, storageKey: moved.relocation?.storageKey,
            sourcePath: moved.relocation ? local : undefined,
            previousRevision: moved.relocation?.revision ?? (continuation?.phase === 'plex' ? continuation.revision : undefined),
            soleNomination: moved.soleNomination,
            closeSlowNomination: Boolean(moved.relocation) || moved.progress.ids?.length > 1 || continuation?.phase === 'plex' });
        if (resume) {
          if (moved.relocation) {
            recovery.set(index, remember({ ...resume, relocation: moved.relocation }));
            resume = null;
            continue files;
          }
          break files;
        }
        continue;
      }
      if (includeSource) {
        deferFile('awaiting_shoko', 'published_file_unverified'); continue;
      }
    }
    if (exact.length !== 1 || !Array.isArray(exact[0].SeriesIDs)) {
      if (exact.length > 1) { reviewHold('shoko_identity_ambiguous'); review=true; continue; }
      deferFile('awaiting_shoko',matches.length ? 'shoko_file_mismatch' : 'shoko_processing'); continue files;
    }
    const file = exact[0];
    const physical = await physicallyMatches(file) && await confirmMatch(file.ID);
    if (!physical) {
      if (physical === null) { continueRecovery({ phase: 'physical' }); continue files; }
      // A moved, still unassociated file cannot be attributed by its
      // current path alone. Independent public availability stays live.
      if (physical === false && videos.length === 1 && !sweep && prior?.status === 'unresolved' &&
          prior.fileId === file.ID && !file.SeriesIDs.length && nowMs - prior.updatedMs >= 86_400_000) {
        const observation = ledger.getObservation?.(attemptId);
        if (observation?.state === 'review' && observation.reason === 'shoko_unrecognized_file') {
          return delay('awaiting_shoko', 'published_file_unverified', 15 * 60_000);
        }
      }
      deferFile('awaiting_shoko', 'published_file_unverified');
      continue files;
    }
    if (prior && prior.fileId !== file.ID) {
      reviewHold('shoko_file_changed'); review=true; continue;
    }
    if (exactLink(file, anidbId, video.episodeIds, true)) {
      const publicFilePath = mappedPath(matchesHere.get(file.ID)?.location);
      if (continuation?.phase === 'plex' && continuation.revision &&
          await fileRevision(publicFilePath) !== continuation.revision) {
        reviewHold('shoko_file_changed'); review = true; continue;
      }
      if (!prior) {
        const observed = ledger.observeFile({attemptId,fileName:video.name,fileId:file.ID,nowMs});
        if (observed.state !== 'observed') return observed;
      }
      if (prior?.status !== 'linked') ledger.markLinked({ attemptId,
        fileName: video.name, fileId: file.ID, nowMs });
      await verifyPublic(video, file.ID, resumeEpisode(file.ID),
        { path: publicFilePath, previousRevision: continuation?.phase === 'plex' ? continuation.revision : undefined });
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
    providerCalls++; metrics.providerUnits++;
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
  // Work on unfinished files, then run one normal sweep to recheck every
  // nomination and Plex proof. A catch-up pass can never commit by itself.
  if (index < videos.length || recovery.size > 0 || catchUp) {
    const finishedMs = Math.max(nowMs, now());
    const nextSweep = index >= videos.length;
    ledger.saveSweep?.({ attemptId,
      progress: { fileIndex: nextSweep ? 0 : index,
        digests: [...digests], catchUp: nextSweep ? videos.length > 1 && digests.size > 0 && recovery.size > 0 : catchUp,
        resume, recovery: [...recovery], review: !nextSweep && review,
        pending: nextSweep ? null : pending, deferred: nextSweep ? null : deferred },
      nextDueMs: finishedMs + 60_000, nowMs: finishedMs });
    if (review) return { state: 'rescan_unresolved', requestId, attemptId };
    return { ...(deferred ?? (recovery.size > 0
      ? { state: 'awaiting_shoko', reason: 'shoko_recovery_continuation' }
      : { state: pending ?? 'awaiting_shoko' })), requestId, attemptId };
  }
  if (review) {
    ledger.endAttempt({ attemptId, review: true, nowMs, digests:[...digests] });
    return { state: 'rescan_unresolved', requestId, attemptId };
  }
  ledger.clearSweep?.(attemptId);
  if (deferred) return delay(deferred.state,deferred.reason);
  if (pending) {
    ledger.delayAttempt({attemptId,nextDueMs:nowMs+60_000,nowMs});
    return {state:pending,requestId,attemptId};
  }
  const completion = ledger.endAttempt({ attemptId, review: false, nowMs });
  if (completion?.state === 'held') return completion;
  return { state: 'linked', requestId, attemptId };
}

function measuredPacer(){
  const pacer=makeBytePacer({bytesPerSecond:16*1024**2});
  return {afterBytes(n){metrics.bytesHashed+=n;return pacer.afterBytes(n)}};
}
