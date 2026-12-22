import {settledRemnants} from './stall-import.mjs';
import {createHash} from 'node:crypto';
import { MAX_ACQUISITION_TARGETS } from '../acquisition/torrent-file-limits.mjs';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { readImportRootState } from './import-root-state.mjs';
import { readImportRootInventory } from './import-root-inventory.mjs';
import { classifyShokoImportBaseline } from './shoko-import-baseline.mjs';
import { partitionOwnedPendingImports } from
  './partition-owned-pending-imports.mjs';

const unavailable = () => ({ state: 'unavailable' });
const count = (value) => Number.isSafeInteger(value) && value >= 0;

// A bounded, read-only indicator of queued Shoko work and, when mounted,
// files still in Import. Even an empty root plus idle queue does not prove
// that imports settled or a target is absent. Avoid /api/v3/File here:
// Shoko filters its full file collection before paging.
export async function readShokoImportActivity({ baseUrl, apiKey,
  importRoot, managedFolderId, readSidecarTorrent, qbitImportSavePath,
  target, getHandoff, getPureMove, verifyResidual, ownedSubtree = '',
  withFingerprint = false, includeObservedPaths = false, settledManual = false, now = Date.now, fetchImpl = fetch,
  // Pure manifests can contain 500 selected files plus their directories.
  // Keep the existing hard inventory ceiling and conservative unknown state.
  timeoutMs = 10_000, maxBaselineEntries = getPureMove ? 1_000 : 256 } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Shoko URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username ||
      base.password || base.pathname !== '/' || base.search || base.hash ||
      typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey) ||
      (managedFolderId !== undefined &&
        (!Number.isSafeInteger(managedFolderId) || managedFolderId < 1 ||
         importRoot === undefined)) ||
      (readSidecarTorrent !== undefined &&
        (typeof readSidecarTorrent !== 'function' ||
         managedFolderId === undefined ||
         typeof qbitImportSavePath !== 'string' ||
         !qbitImportSavePath.startsWith('/'))) ||
      typeof withFingerprint !== 'boolean' || typeof includeObservedPaths !== 'boolean' ||
      (ownedSubtree !== '' && (typeof ownedSubtree !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(ownedSubtree))) ||
      !Number.isSafeInteger(maxBaselineEntries) ||
      maxBaselineEntries < 1 || maxBaselineEntries > 1_000 ||
      (withFingerprint && (importRoot === undefined ||
        managedFolderId === undefined)) ||
      ((target !== undefined || getHandoff !== undefined) &&
        (managedFolderId === undefined ||
         typeof getHandoff !== 'function' ||
         !Number.isSafeInteger(target?.anidbId) || target.anidbId < 1 ||
         !Array.isArray(target.episodeIds) ||
         target.episodeIds.length < 1 || target.episodeIds.length > MAX_ACQUISITION_TARGETS ||
         target.episodeIds.some((id) => !Number.isSafeInteger(id) || id < 1))) ||
      (getPureMove !== undefined && typeof getPureMove !== 'function') ||
      typeof now !== 'function' ||
      typeof fetchImpl !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError('Invalid Shoko activity configuration');
  }
  const read = async (url, maximumBytes) => {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return null;
    }
    return readBoundedJson(response, maximumBytes);
  };
  try {
    const readRecognizedBaseline = async () => {
      const inventory = await readImportRootInventory({ root: importRoot,
        maxEntries: maxBaselineEntries });
      if (inventory.state !== 'inventory') return unavailable();
      if (inventory.files.length === 0) return {
        ...inventory, unrelatedPendingKeys: [] };
      const sidecarPaths = inventory.files.filter((file) =>
        /\.parts$/i.test(file.relativePath));
      if (sidecarPaths.length > 16) return { state: 'busy' };
      const sidecarTorrents = [];
      for (const file of sidecarPaths) {
        const hash = /^\.([0-9a-f]{40}|[0-9a-f]{64})\.parts$/i
          .exec(file.relativePath)?.[1];
        if (!hash || !readSidecarTorrent) return { state: 'busy',
          reason: 'active_or_unknown_sidecar' };
        sidecarTorrents.push({ relativePath: file.relativePath,
          torrent: await readSidecarTorrent(hash.toLowerCase()) });
      }
      const pageSize = Math.min(256, maxBaselineEntries);
      const items = [];
      let total = null;
      for (let pageNumber = 1;
        pageNumber <= Math.ceil(maxBaselineEntries / pageSize);
        pageNumber++) {
        const url = new URL(`/api/v3/ManagedFolder/${managedFolderId}/File`, base);
        url.searchParams.set('pageSize', String(pageSize));
        url.searchParams.set('page', String(pageNumber));
        url.searchParams.set('include', 'XRefs');
        const page = await read(url, 2_000_000);
        if (!Number.isSafeInteger(page?.Total) || page.Total < 0 ||
            page.Total > maxBaselineEntries || !Array.isArray(page.List) ||
            (total !== null && total !== page.Total)) return unavailable();
        total = page.Total;
        const expected = Math.min(pageSize, total - items.length);
        if (page.List.length !== expected) return unavailable();
        items.push(...page.List);
        if (items.length === total) break;
      }
      if (items.length !== total) return unavailable();
      const page = { Total: total, List: items };
      const settled=target?.emptyRecovery && verifyResidual && withFingerprint ?
        await settledRemnants({inventory,items,getPureMove,verifyResidual,ownedSubtree,target}):undefined;
      const attributed = target === undefined ? null :
        partitionOwnedPendingImports({ diskFiles: inventory.files,
          shokoPage: page, managedFolderId, getHandoff, getPureMove,
          target, ownedSubtree, settled,
          maxEntries: maxBaselineEntries, nowMs: now() });
      if (attributed?.state === 'held') return { state: 'busy',
        reason: attributed.reason };
      const baseline = classifyShokoImportBaseline({
        diskFiles: attributed?.diskFiles ?? inventory.files,
        shokoPage: attributed?.shokoPage ?? page, managedFolderId, sidecarTorrents,
        qbitImportSavePath, nowMs: now(), maxFiles: maxBaselineEntries,
        settledManual: settledManual && withFingerprint && !getPureMove && !getHandoff });
      if ((settledManual || attributed?.stale) && baseline.state === 'recognized_baseline') {
        const keys = items.map(f=>JSON.stringify([f.ID,f.Updated,f.SeriesIDs,f.MetadataCrossReferences,
          f.Hashes,f.Locations?.map(l=>[l.ManagedFolderID,l.RelativePath])])).sort();
        const evidence = attributed?.stale ? [inventory.fingerprint,keys,attributed.stale.sort((a,b)=>a-b)] :
          [inventory.fingerprint,keys];
        inventory.fingerprint=createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
      }
      return baseline.state === 'recognized_baseline' ?
        { ...inventory, unrelatedPendingKeys:
          attributed?.unrelatedPendingKeys ?? [] } :
        { state: 'busy', reason: baseline.reason };
    };
    let beforeInventory;
    if (importRoot !== undefined) {
      if (managedFolderId !== undefined) {
        beforeInventory = await readRecognizedBaseline();
        if (beforeInventory.state !== 'inventory') return beforeInventory;
      } else {
        const before = await readImportRootState({ root: importRoot });
        if (before.state === 'busy') return { state: 'busy' };
        if (before.state !== 'empty_observed') return unavailable();
      }
    }
    const queue = await read(new URL('/api/v3/Queue', base), 100_000);
    if (!queue || ![queue.WaitingCount, queue.BlockedCount,
      queue.ScheduledCount, queue.TotalCount].every(count) ||
      !Array.isArray(queue.CurrentlyExecuting) ||
      queue.CurrentlyExecuting.length > 1_000 || !Array.isArray(queue.Pools) ||
      queue.Pools.length > 100 || queue.Pools.some((pool) =>
        !count(pool?.ActiveWorkers)) ||
      queue.TotalCount !== queue.WaitingCount + queue.BlockedCount +
        queue.CurrentlyExecuting.length) return unavailable();
    if (queue.WaitingCount || queue.BlockedCount ||
        queue.CurrentlyExecuting.length ||
        queue.Pools.some((pool) => pool.ActiveWorkers > 0)) return { state: 'busy', reason:'queue_active' };
    let quietFingerprint;
    if (importRoot !== undefined) {
      if (managedFolderId !== undefined) {
        const afterInventory = await readRecognizedBaseline();
        if (afterInventory.state !== 'inventory') return afterInventory;
        if (beforeInventory.fingerprint !== afterInventory.fingerprint ||
            JSON.stringify(beforeInventory.unrelatedPendingKeys) !==
              JSON.stringify(afterInventory.unrelatedPendingKeys)) {
          return { state: 'busy',reason:'inventory_changed' };
        }
        quietFingerprint = afterInventory.fingerprint;
      } else {
        const after = await readImportRootState({ root: importRoot });
        if (after.state === 'busy') return { state: 'busy' };
        if (after.state !== 'empty_observed') return unavailable();
      }
    }
    if (queue.ScheduledCount) return { state: 'scheduled_unverified' };
    // Both observations of a mounted Import root were empty or fully
    // accounted for, and the queue was idle between them. This is useful
    // triage, never an absence fence.
    if (withFingerprint) {
      const observedAtMs = now();
      if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0 ||
          !/^[0-9a-f]{64}$/.test(quietFingerprint)) return unavailable();
      return { state: 'quiet_observed', fingerprint: quietFingerprint,
        observedAtMs,
        ...(includeObservedPaths ? {observedPathKeys: beforeInventory.files.map(file => `${managedFolderId}:${file.relativePath}`).sort()} : {}),
        ...(target === undefined ? {} :
          { unrelatedPendingKeys: beforeInventory.unrelatedPendingKeys }) };
    }
    return { state: importRoot === undefined
      ? 'queue_idle_unverified' : 'quiet_observed' };
  } catch { return unavailable(); }
}
