import { createHash } from 'node:crypto';
import { includesProvenFile } from './multipart-availability.mjs';
import { compareProviderRevisions } from './shoko-provider-revision.mjs';

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
const load = () => ({ cardReads: 0, physicalProbes: 0 });
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const comparePairs = (left, right) => left.anidbId - right.anidbId ||
  left.episodeId - right.episodeId;
const pairSignature = (pairs) => Array.isArray(pairs)
  ? JSON.stringify([...pairs].sort(comparePairs)
    .map(({ anidbId, episodeId }) => [anidbId, episodeId])) : null;
// Shoko link and location arrays are sets. Keep both the saved pair offset
// and the before/after identity check stable if their response order changes.
const canonicalCandidate = (candidate) => candidate?.state !== 'candidate'
  ? candidate : { ...candidate,
    pairs: Array.isArray(candidate.pairs) ? [...candidate.pairs].sort(comparePairs)
      : candidate.pairs,
    identities: Array.isArray(candidate.identities)
      ? candidate.identities.map((identity) => ({ ...identity,
        tmdbMovieIds: Array.isArray(identity.tmdbMovieIds)
          ? [...identity.tmdbMovieIds].sort((a, b) => a - b)
          : identity.tmdbMovieIds })).sort((a, b) =>
        compareText(JSON.stringify(a), JSON.stringify(b)))
      : candidate.identities,
    coverage: Array.isArray(candidate.coverage) ? [...candidate.coverage].sort((a,b)=>
      a.episodeId-b.episodeId || a.start-b.start || a.end-b.end) : candidate.coverage == null
      ? candidate.pairs?.map(pair=>({episodeId:pair.episodeId,start:0,end:100})).sort((a,b)=>a.episodeId-b.episodeId) : candidate.coverage,
    sourcePaths: Array.isArray(candidate.sourcePaths)
      ? [...candidate.sourcePaths].sort() : candidate.sourcePaths };
const fingerprint = (candidate) => createHash('sha256').update(JSON.stringify([
  candidate.fileId, candidate.updated, candidate.size,
  candidate.anidbFileId, candidate.releaseEvidence,
  candidate.pairs, candidate.identities, candidate.sourcePaths, candidate.coverage,
])).digest('hex');

// Source-only, bounded Shoko files per tick. A fresh exact observation is a
// proposal; only the proof ledger's atomic source-generation guard may save it.
export function createFileBackfillWorker({ cursor, inventory, readCandidate,
  resolveKind, observeCandidate, proofs, directQueue, isSupplemental = () => false, now = Date.now,
  maxPairChecks = 10, maxFilesPerTick = 1 } = {}) {
  if (typeof cursor?.claim !== 'function' ||
      typeof cursor.record !== 'function' ||
      typeof inventory?.listFileHintIds !== 'function' ||
      typeof inventory.getFile !== 'function' ||
      [readCandidate, resolveKind, observeCandidate, now].some((fn) =>
        typeof fn !== 'function') ||
      typeof proofs?.observeGuarded !== 'function' ||
      !Number.isSafeInteger(maxPairChecks) ||
      maxPairChecks < 1 || maxPairChecks > 10 ||
      !Number.isSafeInteger(maxFilesPerTick) ||
      maxFilesPerTick < 1 || maxFilesPerTick > 10) {
    throw new TypeError('Invalid file backfill worker');
  }
  let busy = false;
  let failedReceipt = null;
  let readFailures = 0;
  const processOne = async (budget, seen) => {
    const claim = cursor.claim({ inventory, nowMs: now(), limit: 1, seen });
    if (claim.state !== 'claimed') return claim;
    const fileId = claim.fileIds[0];
    if (seen.has(fileId)) return { state: 'pass_repeated' };
    seen.add(fileId);
    const finish = (outcome, checkedPairs, available, { reason, confirmSuperseded } = {}) => {
      const saved = cursor.record({ claim, outcomes: [{ fileId,
        ...outcome }], nowMs: now(), ...(confirmSuperseded ? { confirmSuperseded } : {}) });
      if (!['recorded', 'partial'].includes(saved.state)) return saved;
      failedReceipt = null;
      readFailures = 0;
      return { state: saved.state === 'partial' ? 'partial' : 'checked',
        ...(reason ? { reason } : {}),
        checkedPairs, available, load: { ...budget } };
    };
    const claimExpired = () => {
      const ageMs = now() - claim.claimedMs;
      return Number.isSafeInteger(ageMs) && ageMs >= 15 * 60_000;
    };
    const metadataBusy = () => claimExpired()
      ? finish({ state: 'held' }, 0, 0, { reason: 'metadata_busy_deferred' })
      : { state: 'held', reason: 'metadata_busy' };
    const sourceReadFailed = () => {
      const receipt = `${claim.pass}:${claim.receipt}`;
      if (failedReceipt !== receipt) {
        failedReceipt = receipt;
        readFailures = 0;
      }
      // The cursor survives restart while this retry counter does not.
      // Age the saved claim out so repeated restarts cannot pin the pass.
      if (claimExpired()) {
        return finish({ state: 'unknown' }, 0, 0);
      }
      if (++readFailures === 1) {
        return { state: 'held', reason: 'source_read_unavailable' };
      }
      return finish({ state: 'unknown' }, 0, 0);
    };
    let source, candidate;
    try {
      source = inventory.getFile(fileId);
      if (source?.state !== 'linked' || !validTime(source.observedMs)) {
        return finish({ state: 'unknown', terminal: true }, 0, 0);
      }
      candidate = canonicalCandidate(await readCandidate({ fileId }));
    } catch { return sourceReadFailed(); }
    if (candidate?.state === 'busy') {
      return metadataBusy();
    }
    if (candidate?.state === 'unavailable') return sourceReadFailed();
    if (candidate?.state === 'inaccessible') {
      const unknown = { state: 'unknown' };
      if (candidate.fileId !== fileId ||
          compareProviderRevisions(candidate.updated, source.updated) !== 0 ||
          !/^[a-f0-9]{64}$/.test(candidate.locationSignature) ||
          !cursor.canRetireSupersededArrival?.({ claim, fileId, nowMs: now() }) ||
          typeof proofs.hasCurrentExactReplacement !== 'function') {
        return finish(unknown, 0, 0);
      }
      const pairs = pairSignature(candidate.pairs);
      const stillSuperseded = () => {
        try {
          const latest = inventory.getFile(fileId);
          return latest?.state === 'linked' && latest.updated === source.updated &&
            latest.observedMs === source.observedMs && pairs === pairSignature(latest.pairs) &&
            candidate.pairs.every(pair => proofs.hasCurrentExactReplacement({ ...pair, fileId }));
        } catch { return false; }
      };
      if (!stillSuperseded()) return finish(unknown, 0, 0);
      let confirmed;
      try { confirmed = await readCandidate({ fileId }); }
      catch { return finish(unknown, 0, 0); }
      if (confirmed?.state !== 'inaccessible' || confirmed.fileId !== fileId ||
          confirmed.updated !== candidate.updated || pairSignature(confirmed.pairs) !== pairs ||
          confirmed.locationSignature !== candidate.locationSignature) {
        return finish(unknown, 0, 0);
      }
      return finish(unknown, 0, 0, { confirmSuperseded: stillSuperseded });
    }
    if (candidate?.state !== 'candidate' || candidate.fileId !== fileId ||
        compareProviderRevisions(candidate.updated, source.updated) !== 0 || !validId(candidate.size) ||
        !Array.isArray(candidate.pairs) || candidate.pairs.length < 1 ||
        candidate.pairs.length > 100 || candidate.pairs.some((pair) =>
          !validId(pair?.anidbId) || !validId(pair.episodeId))) {
      return finish({ state: 'unknown' }, 0, 0);
    }
    // Only retire rapid arrival work. The rolling inventory still visits
    // the file and a new source generation creates its own arrival.
    if (candidate.pairs.every(pair=>isSupplemental(pair)) &&
        pairSignature(candidate.pairs)===pairSignature(source.pairs)) {
      return finish({state:'unknown',terminal:true},0,0,{reason:'supplemental'});
    }
    const identity = fingerprint(candidate);
    const start = claim.fingerprint === identity ? claim.pairOffset : 0;
    if (start >= candidate.pairs.length) {
      return finish({ state: 'unknown' }, 0, 0);
    }
    let end = Math.min(candidate.pairs.length, start + maxPairChecks);
    let guidDue = false;
    const proposals = [];
    const kinds = new Map();
    for (let index = start; index < end; index++) {
      if (budget.cardReads >= 10 || budget.physicalProbes >= 64) {
        end = index;
        break;
      }
      const pair = candidate.pairs[index];
      if (!kinds.has(pair.anidbId)) {
        let kind;
        try { kind = await resolveKind({ anidbId: pair.anidbId }); }
        catch { return sourceReadFailed(); }
        if (kind?.state === 'busy') {
          return metadataBusy();
        }
        if (kind?.state === 'unavailable') return sourceReadFailed();
        kinds.set(pair.anidbId, kind);
      }
      const kind = kinds.get(pair.anidbId);
      if (!['series', 'movie'].includes(kind)) continue;
      let acceptDirect;
      if(candidate.pairs.length===1){
        try { acceptDirect=directQueue?.beginFileObservation(pair,now()); }
        catch { /* The independent direct check stays due. */ }
      }
      let outcome;
      try { outcome = await observeCandidate({ candidate,
        target: { ...pair, kind }, budget,
        ...(claim.guidDue && index === start ? {guidFirst:true} : {}),
        readSourceRevision: id => {
          const row = inventory.getFile(id);
          // Keep the incoming file bound to the original read, while making
          // every later fence consult its current persisted generation too.
          if(id===fileId && (row?.updated!==source.updated || row?.observedMs!==source.observedMs))return null;
          return row?.state === 'linked' ? { updated: row.updated, observedMs: row.observedMs } : null;
        } }); }
      catch { return sourceReadFailed(); }
      if (outcome?.state === 'busy') {
        return metadataBusy();
      }
      if (['observer_incomplete','source_generation_changed'].includes(outcome?.reason)) {
        return sourceReadFailed();
      }
      if (outcome?.reason === 'guid_deferred') {
        // Keep the exact pending pair, even offset zero, in the same durable
        // lane claim. The next fresh budget serves it before size discovery.
        guidDue = true;
        end = index;
        break;
      }
      if (outcome?.reason === 'read_budget_exhausted') {
        if (index === start) {
          // Defer this pathological file to the next pass so it cannot
          // hold every later file, but report that no pair was checked.
          return finish({ state: 'held' }, 0, 0, { reason: 'read_budget_exhausted' });
        }
        end = index;
        break;
      }
      if (outcome?.state === 'available' &&
          outcome.proof?.fileId === outcome.fileId && outcome.cardRevision &&
          (outcome.multipart === true ? includesProvenFile(outcome, fileId)
            : outcome.fileId === fileId)) {
        proposals.push({ ...pair, acceptDirect, proof: outcome.proof,
          cardRevision: outcome.cardRevision,
          ...(outcome.multipart === true ? { sources: outcome.sourceRevisions } : {}) });
      }
    }
    if (budget.cardReads > 10 || budget.physicalProbes > 64) {
      return { state: 'held', reason: 'file_backfill_budget_exceeded' };
    }
    let confirmed;
    try { confirmed = canonicalCandidate(await readCandidate({ fileId })); }
    catch { return sourceReadFailed(); }
    if (confirmed?.state === 'busy') {
      return metadataBusy();
    }
    if (confirmed?.state === 'unavailable') return sourceReadFailed();
    if (confirmed?.state !== 'candidate' ||
        fingerprint(confirmed) !== identity) {
      return finish({ state: 'unknown' }, end - start, 0);
    }
    inventory.recordIntervals?.(confirmed,source);
    let available = 0;
    for (const proposal of proposals) {
      let saved;
      try {
        saved = proofs.observeGuarded({ anidbId: proposal.anidbId,
          episodeId: proposal.episodeId, proof: proposal.proof,
          revision: { source: proposal.proof.parts
            ? proposal.sources?.find(row => row?.fileId === proposal.proof.fileId)
            : { updated: source.updated, observedMs: source.observedMs },
          ...(proposal.proof.parts ? { sources: proposal.sources } : {}),
          card: proposal.cardRevision }, checkedMs: now() });
      } catch { return { state: 'held', reason: 'proof_write_unavailable' }; }
      if (!['recorded', 'stale'].includes(saved?.state)) {
        return sourceReadFailed();
      }
      if (saved.state === 'recorded') {
        available++;
        try { proposal.acceptDirect?.(proposal.proof,now()); }
        catch { /* A failed optional transaction preserves the direct check. */ }
      }
    }
    if (end < candidate.pairs.length) {
      return finish({ state: 'partial', nextPairOffset: end,
        fingerprint: identity, ...(guidDue ? {guidDue:true} : {}) }, end - start, available);
    }
    // Finish this arrival only when all guarded targets prove this exact file,
    // including validated multipart components. An older episode copy cannot
    // settle retry work for a different incoming physical witness.
    let allAvailable = start===0 && available===candidate.pairs.length;
    if(typeof proofs.getCurrent==='function'){
      try { allAvailable=candidate.pairs.every(pair=>proofs.getCurrent({...pair,fileId}).state==='available'); }
      catch { allAvailable=false; }
    }
    return finish({ state: allAvailable ? 'available' : 'unknown' },
      end - start, available);
  };
  return {
    async runOnce() {
      if (busy) return { state: 'held', reason: 'file_backfill_busy' };
      busy = true;
      try {
        const budget = load();
        const seen = new Set();
        let checkedFiles = 0;
        let deferredFiles = 0;
        let checkedPairs = 0;
        let available = 0;
        for (let index = 0; index < maxFilesPerTick; index++) {
          if (budget.cardReads >= 10 || budget.physicalProbes >= 64) break;
          const result = await processOne(budget, seen);
          if (maxFilesPerTick === 1) return result;
          if (result.state === 'checked') {
            if (['read_budget_exhausted', 'metadata_busy_deferred']
              .includes(result.reason)) deferredFiles++;
            else checkedFiles++;
            checkedPairs += result.checkedPairs;
            available += result.available;
            continue;
          }
          if (result.state === 'idle' || result.state === 'pass_repeated') break;
          if (result.state === 'partial') {
            return { ...result, checkedFiles,
              ...(deferredFiles ? { deferredFiles } : {}),
              checkedPairs: checkedPairs + result.checkedPairs,
              available: available + result.available, load: { ...budget } };
          }
          return checkedFiles || checkedPairs || deferredFiles
            ? { ...result, checkedFiles,
              ...(deferredFiles ? { deferredFiles } : {}),
              checkedPairs, available, load: { ...budget } }
            : result;
        }
        return checkedFiles || checkedPairs || seen.size
          ? { state: 'checked', checkedFiles,
            ...(deferredFiles ? { deferredFiles } : {}), checkedPairs, available,
            load: { ...budget } }
          : { state: 'idle' };
      } finally { busy = false; }
    },
  };
}
