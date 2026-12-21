import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import { constants } from 'node:fs';
import { chmod, lstat, open, readdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { ed2kFile, ED2K_CHUNK_SIZE } from '../identity/ed2k.mjs';
import { validRegisteredEd2k } from './registered-single-release.mjs';
import { publishedFileName, validPublishedNames } from './published-file-name.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason, detailReason) => ({ state: 'held', reason,
  ...(detailReason ? { detailReason } : {}) });
const heldAfter = heldReporter('acquisition/publish-pure-move');

function within(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative));
}

async function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const handle = await open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function findPureMoveTreeFiles(root, files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_TORRENT_FILES ||
      !validPublishedNames(files)) return null;
  const expected = new Map(files.map((file) => [publishedFileName(file), file]));
  const expectedDirs = new Set();
  for (const name of expected.keys()) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) expectedDirs.add(parts.slice(0, i).join('/'));
  }
  const found = new Set();
  const seenDirs = new Set();
  async function walk(directory, prefix, depth) {
    if (depth > 32 || found.size > MAX_TORRENT_FILES || seenDirs.size > expectedDirs.size) return false;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const target = path.join(directory, entry.name);
      const stat = await lstat(target, { bigint: true });
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        if (!expectedDirs.has(name)) return false;
        seenDirs.add(name);
        if (!await walk(target, name, depth + 1)) return false;
      } else if (stat.isFile()) {
        const file = expected.get(name);
        if (!file || found.has(file.name) || stat.size !== BigInt(file.size) ||
            String(stat.dev) !== file.dev || String(stat.ino) !== file.ino ||
            String(stat.mtimeNs) !== file.mtimeNs) return false;
        found.add(file.name);
      } else return false;
    }
    return true;
  }
  try {
    return await walk(root, '', 0) ? found : null;
  } catch { return null; }
}

export async function inspectPureMoveTree(root, files) {
  const found = await findPureMoveTreeFiles(root, files);
  return found !== null && found.size === files.length;
}

export function needsPublicationIdentity(file, verifyMainIdentity) {
  return Array.isArray(file.episodeIds) && (file.registeredEd2k !== undefined ||
    verifyMainIdentity || file.scope === 'bonus');
}

async function pathStatus(target) {
  try { return await lstat(target, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

// The journal is already prepared and all selected files live in private
// holding. A whole-directory rename is the only watched-folder mutation.
// If a crash follows rename, the exact destination tree resolves the outcome.
export async function publishPureMove({ attemptId, betweenFiles, ledger, holdingRoot,
  importRoot, nowMs, now = () => nowMs, renamePrepared = rename, reconcileOnly = false, readPacer, ed2kMode, signal,
  readExtraIdentity, verifyMainIdentity = false, getEd2kMode, checkMedia } = {}) {
  if (!Number.isSafeInteger(attemptId) || attemptId < 1 ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      typeof now !== 'function' || typeof ledger?.getIntent !== 'function' ||
      typeof ledger?.beginPublish !== 'function' ||
      typeof ledger?.markPublished !== 'function' ||
      typeof holdingRoot !== 'string' || !path.isAbsolute(holdingRoot) ||
      typeof importRoot !== 'string' || !path.isAbsolute(importRoot) ||
      typeof renamePrepared !== 'function' || typeof reconcileOnly !== 'boolean') {
    throw new TypeError('Invalid pure publish configuration');
  }
  // Long verification and intervening publications must not consume the
  // recognition or bonus ownership windows before a durable receipt exists.
  const complete = () => ledger.markPublished({ attemptId, nowMs: now() });
  const row = ledger.getIntent(attemptId);
  if (!row || !['prepared', 'publish_unknown', 'published_observed'].includes(row.status)) {
    return held('move_not_prepared');
  }
  if (row.status === 'published_observed') return { state: 'published_observed' };
  const manifest = row.manifest;
  if (manifest?.attemptId !== attemptId || !Array.isArray(manifest.files) ||
      manifest.files.length < 1) return held('manifest_changed');
  let roots;
  try {
    const stats = await Promise.all([holdingRoot, importRoot].map((root) =>
      lstat(root, { bigint: true })));
    if (stats.some((stat) => !stat.isDirectory() || stat.isSymbolicLink()) ||
        stats[0].dev !== stats[1].dev) return held('unsafe_move_roots');
    roots = await Promise.all([holdingRoot, importRoot].map((root) => realpath(root)));
    if (within(roots[0], roots[1]) || within(roots[1], roots[0]) ||
        path.dirname(manifest.holdingPath) !== roots[0] ||
        path.basename(manifest.holdingPath) !==
          `negev-${attemptId}-${manifest.torrentHash.slice(0, 16)}`) {
      return held('unsafe_move_roots');
    }
  } catch (error) { return heldAfter(error, 'unsafe_move_roots'); }
  const destination = path.join(roots[1], path.basename(manifest.holdingPath));
  let from, to;
  try {
    [from, to] = await Promise.all([pathStatus(manifest.holdingPath),
      pathStatus(destination)]);
  } catch (error) { return heldAfter(error, 'publish_outcome_unknown'); }
  if (to && from) return held('destination_exists');
  if (to && row.status === 'publish_unknown') {
    if (!to.isDirectory() || to.isSymbolicLink()) return held('publish_outcome_unknown');
    try {
      const found = await findPureMoveTreeFiles(destination, manifest.files);
      if (!found) return held('publish_outcome_unknown');
      const final = await pathStatus(destination);
      if (!final?.isDirectory() || to.dev !== final.dev || to.ino !== final.ino ||
          to.mtimeNs !== final.mtimeNs || await pathStatus(manifest.holdingPath)) {
        return held('publish_outcome_unknown');
      }
      if (found.size === manifest.files.length) return complete();
      return { ...held('published_tree_partial'),
        remainingFiles: manifest.files.filter(file => found.has(file.name)).map(file => file.name) };
    } catch (error) { return heldAfter(error, 'publish_outcome_unknown'); }
  }
  // Shoko may consume the watched directory before a failed journal write is
  // retried. Its absence is uncertain, not evidence that file bytes changed.
  if (!from && !to && row.status === 'publish_unknown') {
    return held('published_tree_absent');
  }
  if (reconcileOnly) return held('publish_outcome_unknown');
  if (!from || to || !from.isDirectory() || from.isSymbolicLink() ||
      from.dev !== (await lstat(roots[0], { bigint: true })).dev) return held('manifest_changed');
  let probe, relocation;
  if (!await inspectPureMoveTree(manifest.holdingPath, manifest.files)) {
    if(row.status!=='prepared'||!verifyMainIdentity||!ledger.prepareRelocation)return held('manifest_changed');
    try {
      probe=await ledger.prepareRelocation(manifest);
      if(!probe || !await inspectPureMoveTree(manifest.holdingPath,[probe.file]))return held('manifest_changed');
      const pending=await probe.precheck?.();
      if(pending)return held('manifest_changed',pending);
      manifest.files=[probe.file];
    } catch {return held('manifest_changed')}
  }
  const checkedFiles = manifest.files.filter(file => needsPublicationIdentity(file, verifyMainIdentity));
  if (checkedFiles.some(file => file.registeredEd2k === undefined) && typeof readExtraIdentity !== 'function') {
    return held('extra_identity_unavailable', 'identity_reader_unavailable');
  }
  if (!ed2kMode && checkedFiles.some(file => file.size % ED2K_CHUNK_SIZE === 0)) {
    ed2kMode = await getEd2kMode?.();
    if (!ed2kMode) return held('ed2k_boundary_mode_unverified');
  }
  // Resolve provider-dependent identities before rereading pinned videos.
  // Every pinned digest still has to match before publication.
  checkedFiles.sort((a, b) => Number(Boolean(a.registeredEd2k)) - Number(Boolean(b.registeredEd2k)));
  const witnesses = [];
  const registrations = [];
  for (const file of checkedFiles) {
    if (witnesses.length && betweenFiles && !signal?.aborted) await betweenFiles();
    const identify = result => manifest.files.length===1 ? result :
      {...result,fileIndex:manifest.files.indexOf(file)};
    const fileHold = (...args) => identify(held(...args));
    if (file.registeredEd2k !== undefined && !validRegisteredEd2k(file.registeredEd2k)) return fileHold('manifest_changed');
    const pathname = path.join(manifest.holdingPath, ...publishedFileName(file).split('/'));
    try {
      signal?.throwIfAborted();
      const stat = await pathStatus(pathname);
      if (!stat?.isFile() || String(stat.dev) !== file.dev || String(stat.ino) !== file.ino ||
          String(stat.mtimeNs) !== file.mtimeNs || stat.size !== BigInt(file.size)) {
        return fileHold('manifest_changed');
      }
      // Retry provider failures without rereading untouched private media.
      // Previously pinned bytes keep their existing publication rehash.
      const fingerprint = !probe && !file.registeredEd2k
        ? [manifest.torrentHash, pathname, stat.dev, stat.ino, stat.size, stat.mtimeNs,
          stat.ctimeNs, ed2kMode ?? 'edonkey'].join('\0') : null;
      let cachedDigest;
      try {
        if (fingerprint) cachedDigest = ledger.getPendingDigest?.(attemptId, file.name, fingerprint);
      } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
      const ed2k = cachedDigest ?? (await ed2kFile(pathname, { expectedStat: stat, pacer: readPacer, mode: ed2kMode,
        ...(probe ? {onBytes:probe.pieces.accept} : {}),
        yieldCpu: () => yieldToEventLoop(undefined, { signal }) })).ed2k;
      try {
        if (fingerprint && !cachedDigest) ledger.savePendingDigest?.(attemptId, file.name, fingerprint, ed2k);
      } catch (error) { return heldAfter(error, 'attempt_unavailable'); }
      if (file.registeredEd2k !== undefined) {
        if (ed2k !== file.registeredEd2k) return fileHold('file_wrong_identity', 'registered_digest_mismatch');
      }
      if (checkMedia && !probe) {
        const refusal = await checkMedia({file,pathname,stat,signal}).catch(()=>'media_probe_unavailable');
        if (refusal !== null) return fileHold(['selection_changed','quality_conflict','audio_conflict',
          'subtitle_conflict','invalid_media_tracks'].includes(refusal) ? 'file_wrong_identity' :
          'extra_identity_unavailable',refusal ?? 'media_probe_unavailable');
      }
      if (!file.registeredEd2k || probe) {
        const identity = await Promise.resolve().then(() =>
          readExtraIdentity({ file, ed2k })).catch(() => ({ reason: 'provider_unavailable' }));
        if (identity?.state === 'rejected') return fileHold('file_wrong_identity', identity.reason ?? 'wrong_identity');
        if (identity?.state === 'accepted') {
          if (identity.isCorrupted === true) return fileHold('file_wrong_identity', 'registered_file_corrupt');
          if (identity.coverage?.some(part => part.start !== 0 || part.end !== 100)) {
            return fileHold('file_wrong_identity', 'partial_episode_coverage');
          }
        }
        if (probe && identity?.state !== 'accepted') return fileHold('manifest_changed','registration_unverified');
        // A checked handoff is not a registration. Keep the immutable
        // publication witness but never manufacture a registered digest.
        if (!probe && checkMedia && file.scope !== 'bonus' && identity?.state === 'held' &&
            ['registry_no_matching_digest','registry_provider_unavailable','registry_match_without_full_proof','lookup_inconclusive',
              'provider_unavailable'].includes(identity.reason)) {
          witnesses.push({pathname,stat,file});
          continue;
        }
        if (identity?.state !== 'accepted' || identity.isCorrupted !== false ||
            !Array.isArray(identity.coverage) || identity.coverage.length !== file.episodeIds.length ||
            new Set(identity.coverage.map(part => part.episodeId)).size !== file.episodeIds.length ||
            identity.coverage.some(part => !file.episodeIds.includes(part.episodeId))) {
          return fileHold('extra_identity_unavailable', identity?.reason && identity.state !== 'accepted'
            ? identity.reason : identity?.state !== 'accepted' ? 'identity_result_unavailable'
              : identity.isCorrupted !== false ? 'corruption_status_unverified' : 'invalid_episode_coverage');
        }
        if (probe) {
          const pieces=probe.pieces.complete();
          if (probe.stat.ctimeNs!==stat.ctimeNs || stat.nlink!==1n || !await probe.confirm(ed2k))
            return held('manifest_changed',probe.hold??'relocation_verification_failed');
          relocation={snapshot:probe.snapshot,ino:file.ino,pieces,ed2k};
        }
        if (file.scope !== 'bonus') registrations.push({name:file.name,ed2k});
      }
      witnesses.push({ pathname, stat, file });
    } catch (error) {
      if(probe)return held('manifest_changed');
      return signal?.aborted ? held('service_stopping') : heldAfter(error, 'file_changed_or_unavailable');
    }
  }
  if (checkedFiles.length && !await inspectPureMoveTree(manifest.holdingPath, manifest.files)) return held('manifest_changed');
  if (checkedFiles.length && signal?.aborted) return held('service_stopping');
  if(relocation){
    const latest=await pathStatus(witnesses[0].pathname);
    if(!latest?.isFile() || latest.nlink!==1n ||
      ['dev','ino','size','mtimeNs','ctimeNs'].some(k=>latest[k]!==witnesses[0].stat[k]))return held('manifest_changed');
  }
  const begin = ledger.beginPublish({ attemptId, nowMs: now(), registrations, ...(relocation?{relocation}:{}) });
  if (begin?.state !== 'publish_unknown') return held('publish_outcome_unknown');
  try {
    // The holding parent is private. Each nested directory must be traversable
    // by Shoko after publication, including releases with subdirectories.
    const directories = new Set();
    for (const file of manifest.files) {
      const parts = publishedFileName(file).split('/');
      for (let i = 1; i < parts.length; i++) {
        directories.add(path.join(manifest.holdingPath, ...parts.slice(0, i)));
      }
    }
    for (const directory of directories) await chmod(directory, 0o755);
    await chmod(manifest.holdingPath, 0o755);
    for (const witness of witnesses) {
      const latest = await pathStatus(witness.pathname);
      if (!latest?.isFile() || latest.dev !== witness.stat.dev || latest.ino !== witness.stat.ino ||
          latest.size !== witness.stat.size || latest.mtimeNs !== witness.stat.mtimeNs ||
          latest.ctimeNs !== witness.stat.ctimeNs) return manifest.files.length===1 ? held('manifest_changed') :
            {...held('manifest_changed'),fileIndex:manifest.files.indexOf(witness.file)};
    }
    await renamePrepared(manifest.holdingPath, destination);
    await syncDirectory(roots[0]);
    await syncDirectory(roots[1]);
  } catch (error) {
    return held(error?.code === 'EXDEV' ? 'cross_filesystem_move' : 'publish_outcome_unknown');
  }
  try { return complete(); }
  catch (error) { return heldAfter(error, 'publish_outcome_unknown'); }
}
