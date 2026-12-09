import { MULTIPART_METADATA_VERSION } from './multipart-proof-components.mjs';
import { observeIndexedTarget } from './observe-indexed-target.mjs';
import { probePhysicalCandidate } from './physical-plex-part.mjs';
import { includesProvenFile } from './multipart-availability.mjs';
import { compareProviderRevisions, providerRevisionOlder } from './shoko-provider-revision.mjs';

const unknown = () => ({ state: 'unknown', reason: 'file_identity_unverified' });
export const sourceGenerationChanged = () => ({ state: 'unknown', reason: 'source_generation_changed' });
export const providerEvidenceSuperseded = (revisions, readProviderRevision) =>
  revisions.some(({ fileId, updated }) => providerRevisionOlder(updated, readProviderRevision?.(fileId)));
export const verifiedMultipartProof = (proof, observationVersion, providerRevisions) => ({
  ...proof,
  ...(Number.isSafeInteger(observationVersion) ? { observationVersion } : {}),
  parts: proof.parts.map(part => {
    const sourceUpdated = providerRevisions.find(revision => revision.fileId === part.fileId)?.updated;
    return { ...part, metadataVersion: MULTIPART_METADATA_VERSION,
      ...(sourceUpdated ? { sourceUpdated } : {}) };
  }),
});
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const key = (value) => `${value.anidbId}:${value.episodeId}`;
const sorted = values => JSON.stringify([...values].sort());
const sameSource = (a,b) => a && b && a.updated===b.updated && a.observedMs===b.observedMs;
const metadataContradiction = (fresh,file,episode,target,part) => {
  if(fresh.fileId!==file.fileId||fresh.size!==file.size||
      fresh.anidbFileId!==file.anidbFileId||fresh.releaseEvidence!==(file.releaseEvidence??'registered')||
      !Array.isArray(fresh.sourcePaths)||!Array.isArray(file.sourcePaths)||
      sorted(fresh.sourcePaths)!==sorted(file.sourcePaths))return 'file';
  const identity=fresh.identities?.find(p=>p.anidbId===target.anidbId&&p.episodeId===target.episodeId);
  if(identity?.shokoEpisodeId!==episode.shokoEpisodeId||identity?.shokoSeriesId!==episode.shokoSeriesId)return 'episode';
  // A true Movie card is bound to the TMDB identity selected during its
  // physical proof. Extra current mappings do not revoke that identity, and
  // native Shoko episode cards use their episode/show identity instead.
  if(part?.tmdbMovieId!==undefined && (!validId(part.tmdbMovieId) ||
      !Array.isArray(identity.tmdbMovieIds) || !identity.tmdbMovieIds.includes(part.tmdbMovieId)))return 'episode';
  const coverage=fresh.coverage??fresh.pairs.map(p=>({episodeId:p.episodeId,start:0,end:100}));
  if(!Array.isArray(coverage)||!Array.isArray(file.coverage))return 'episode';
  const ranges=values=>values.filter(p=>p.episodeId===target.episodeId).map(p=>JSON.stringify([p.start,p.end]));
  return sorted(ranges(coverage))===sorted(ranges(file.coverage)) ? null : 'episode';
};

// A current inventory timestamp alone does not prove the coverage in an
// episode response. Re-read each selected file, including unchanged-timestamp
// replacements, before allowing a multipart witness into the durable journal.
export async function verifyMultipartMetadata({ proof, episode, target,
  readFileCandidate, readSourceRevision, readProviderRevision, sourceSnapshots, readFileMutationRevision,
  mutationSnapshots, hasSourceChanged, hasWithdrawalChanged, onMetadataContradiction,
  coverageGap = false } = {}) {
  if (!Array.isArray(proof?.parts) || proof.parts.length < 2 ||
      proof.parts.length > 8 || !Array.isArray(episode?.files)) return unknown();
  const sources = proof.parts.map(part => {
    const source=sourceSnapshots ? sourceSnapshots.get(part.fileId) : readSourceRevision?.(part.fileId);
    return source?{updated:source.updated,observedMs:source.observedMs}:null;
  });
  const mutations=proof.parts.map(part=>mutationSnapshots
    ? mutationSnapshots.get(part.fileId) : readFileMutationRevision?.(part.fileId));
  const current = () => proof.parts.every((part,i) => {
    if(hasWithdrawalChanged?.(part))return false;
    if(hasSourceChanged?.(part))return false;
    if(readFileMutationRevision && mutations[i]!==readFileMutationRevision(part.fileId))return false;
    if(!readSourceRevision)return true;
    const live=readSourceRevision(part.fileId)??null;
    return sources[i] ? sameSource(sources[i],live) : live===null;
  });
  const providerRevisions = [];
  for (const [i,part] of proof.parts.entries()) {
    if(!current())return sourceGenerationChanged();
    const file=episode.files.find(file=>file.fileId===part.fileId);
    if(!file)return unknown();
    const observedRevision = sources[i]?.updated;
    const latestRevision = readProviderRevision?.(part.fileId) ?? observedRevision;
    if (providerRevisionOlder(file.updated, latestRevision)) return sourceGenerationChanged();
    let fresh;
    try { fresh=await readFileCandidate({fileId:part.fileId}); }
    catch { return {state:'unknown',reason:'observer_incomplete'}; }
    if(!current())return sourceGenerationChanged();
    if(fresh?.reason==='read_budget_exhausted')return fresh;
    if(fresh?.state!=='candidate')return {state:'unknown',reason:'observer_incomplete'};
    if (providerRevisionOlder(fresh.updated, latestRevision) ||
        providerRevisionOlder(fresh.updated, file.updated)) return sourceGenerationChanged();
    const providerRevision = { fileId: part.fileId, updated: fresh.updated };
    const contradiction=metadataContradiction(fresh,file,episode,target,part);
    if(contradiction) {
      if (coverageGap) return sourceGenerationChanged();
      const withdrawal = onMetadataContradiction?.({ parts: proof.parts, contradicted: [part],
        providerRevisions: [providerRevision],
        ...(contradiction === 'file' ? { changedFileId: part.fileId } : {}) });
      if (withdrawal?.state === 'held') return sourceGenerationChanged();
      return unknown();
    }
    if (!coverageGap && observedRevision !== undefined && compareProviderRevisions(fresh.updated, observedRevision) !== 0) {
      return sourceGenerationChanged();
    }
    providerRevisions.push(providerRevision);
  }
  // The last asynchronous read may invalidate any earlier member. Check the
  // entire captured set together before publishing even a live witness.
  if (!current() || providerEvidenceSuperseded(providerRevisions, readProviderRevision)) return sourceGenerationChanged();
  return {state:'verified',providerRevisions,...(sources.every(Boolean)
    ? {sourceRevisions:sources.map((source,i)=>({...source,fileId:proof.parts[i].fileId,metadataVersion:MULTIPART_METADATA_VERSION}))} : {})};
}

export function verifyGapBeforeWithdrawal({ onMetadataContradiction, ...options }) {
  if (!onMetadataContradiction) return undefined;
  return async ({ parts, episode }) => {
    const result = await verifyMultipartMetadata({ ...options, proof: { parts },
      episode, coverageGap: true });
    return result.state === 'verified' ? onMetadataContradiction({ parts, providerRevisions: result.providerRevisions }) :
      { state: 'held', reason: result.reason };
  };
}

// Reuse one fresh Shoko file candidate for its linked episodes. The public
// observer still reads the selected Plex card and proves the same readable
// file; this function neither persists a badge nor authorizes acquisition.
export async function observeFileCandidateTarget({ candidate, target,
  publicLibraryIds, cardIndex, readPlex, shokoMount, plexMount, plexMounts,
  proveImpl, probeImpl = probePhysicalCandidate, now = Date.now,
  readShoko, readSourceRevision, readProviderRevision, readFileCandidate, readGapCandidate = readFileCandidate,
  readFileMutationRevision,
  hasSourceChanged, hasWithdrawalChanged, observationVersion, onMetadataContradiction, rereadSplit } = {}) {
  if (!validId(target?.anidbId) || !validId(target.episodeId) ||
      !['series', 'movie'].includes(target.kind) ||
      candidate?.state !== 'candidate' || !validId(candidate.fileId) ||
      !validId(candidate.size) ||
      !['registered', 'anidb_flagged', 'shoko_user_link', 'shoko_offline_link']
        .includes(candidate.releaseEvidence) ||
      (['registered', 'anidb_flagged'].includes(candidate.releaseEvidence) &&
        !validId(candidate.anidbFileId)) ||
      !Array.isArray(candidate.pairs) || candidate.pairs.length < 1 ||
      candidate.pairs.length > 100 ||
      candidate.pairs.some((pair) =>
        !validId(pair?.anidbId) || !validId(pair.episodeId)) ||
      !Array.isArray(candidate.identities) ||
      candidate.identities.length !== candidate.pairs.length ||
      !Array.isArray(candidate.sourcePaths) ||
      candidate.sourcePaths.length < 1 || candidate.sourcePaths.length > 20) {
    return unknown();
  }
  if (candidate.identities.some((item) =>
    !validId(item?.anidbId) || !validId(item.episodeId) ||
    !validId(item.shokoSeriesId) || !validId(item.shokoEpisodeId) ||
    !Array.isArray(item.tmdbMovieIds) || item.tmdbMovieIds.length > 20 ||
    item.tmdbMovieIds.some((id) => !validId(id)))) return unknown();
  if (providerRevisionOlder(candidate.updated,
    readProviderRevision?.(candidate.fileId) ?? readSourceRevision?.(candidate.fileId)?.updated)) {
    return sourceGenerationChanged();
  }
  const pairKeys = new Set(candidate.pairs.map(key));
  const identityKeys = new Set(candidate.identities.map(key));
  if (pairKeys.size !== candidate.pairs.length ||
      identityKeys.size !== candidate.identities.length ||
      [...identityKeys].some((value) => !pairKeys.has(value))) return unknown();
  const identity = candidate.identities.find((item) =>
    item.anidbId === target.anidbId && item.episodeId === target.episodeId);
  if (!identity) return unknown();
  const episodeIds = candidate.identities.filter((item) =>
    item.anidbId === target.anidbId).map((item) => item.episodeId);
  const linkedShokoEpisodeIds = target.kind === 'series'
    ? candidate.identities.filter((item) =>
      item.anidbId === target.anidbId &&
      item.shokoSeriesId === identity.shokoSeriesId)
      .map((item) => item.shokoEpisodeId)
    : [];
  if (new Set(linkedShokoEpisodeIds).size !== linkedShokoEpisodeIds.length) {
    return unknown();
  }
  const ranges = candidate.coverage?.filter(range => range.episodeId === target.episodeId);
  if (ranges?.length === 1 && Number.isFinite(ranges[0].start) && Number.isFinite(ranges[0].end) &&
      ranges[0].start >= 0 && ranges[0].end <= 100 && ranges[0].start < ranges[0].end &&
      (ranges[0].start > 0 || ranges[0].end < 100) && typeof readShoko === 'function') {
    if (typeof readFileCandidate !== 'function') return unknown();
    let episode;
    try { episode = await readShoko({ anidbId: target.anidbId, episodeId: target.episodeId }); }
    catch { return { state: 'unknown', reason: 'observer_incomplete' }; }
    if (episode?.reason === 'read_budget_exhausted') return episode;
    if (episode?.state !== 'ok' || !Array.isArray(episode.files) || episode.files.length > 50 ||
        episode.shokoEpisodeId !== identity.shokoEpisodeId || episode.shokoSeriesId !== identity.shokoSeriesId) {
      return { state: 'unknown', reason: 'observer_incomplete' };
    }
    const incoming = episode.files.filter(file => file.fileId === candidate.fileId);
    if (incoming.length !== 1 || incoming[0].anidbId !== target.anidbId || incoming[0].size !== candidate.size ||
        (validId(candidate.anidbFileId) && incoming[0].anidbFileId !== candidate.anidbFileId) ||
        !incoming[0].coverage?.some(range => range.episodeId === target.episodeId &&
          range.start === ranges[0].start && range.end === ranges[0].end) ||
        !Array.isArray(incoming[0].sourcePaths) ||
        JSON.stringify([...incoming[0].sourcePaths].sort()) !== JSON.stringify([...candidate.sourcePaths].sort())) return unknown();
    // Snapshot every possible member before the asynchronous physical/card
    // proof. Only its selected (at most eight) members may enter the journal.
    const revisions = new Map(), mutations=new Map();
    for (const file of episode.files) {
      if(readFileMutationRevision)mutations.set(file.fileId,readFileMutationRevision(file.fileId));
      const source = readSourceRevision?.(file.fileId);
      if (source && typeof source.updated === 'string' && Number.isFinite(Date.parse(source.updated)) &&
          Number.isSafeInteger(source.observedMs) && source.observedMs >= 0) {
        revisions.set(file.fileId, { fileId: file.fileId, updated: source.updated, observedMs: source.observedMs });
      }
    }
    const metadataOptions = { target, readSourceRevision, readProviderRevision, readFileCandidate,
      sourceSnapshots: revisions, readFileMutationRevision, mutationSnapshots: mutations,
      hasSourceChanged, hasWithdrawalChanged, onMetadataContradiction };
    let result = await observeIndexedTarget({ target: { ...target, fileId: candidate.fileId },
      publicLibraryIds, cardIndex, readShoko: async () => episode, readPlex,
      shokoMount, plexMount, plexMounts, proveImpl, probeImpl, now, includeProof: true,
      onMetadataContradiction: verifyGapBeforeWithdrawal({
        ...metadataOptions, readFileCandidate: readGapCandidate }) });
    if (result.proof?.splitEpisode) {
      if (typeof rereadSplit !== 'function') return unknown();
      result = await rereadSplit({result,episode,splitTarget:{...target,fileId:candidate.fileId}});
      if (result.state !== 'available') return result;
    }
    if (result.reason === 'source_generation_changed') return sourceGenerationChanged();
    if (result.multipart !== true || !includesProvenFile(result, candidate.fileId)) return unknown();
    const metadata=await verifyMultipartMetadata({ ...metadataOptions, proof:result.proof, episode });
    if(metadata.state!=='verified')return metadata;
    if (providerEvidenceSuperseded(metadata.providerRevisions, readProviderRevision) ||
        result.proof.parts.some(part=>hasWithdrawalChanged?.(part)) ||
        result.proof.parts.some(part => hasSourceChanged?.(part))) return sourceGenerationChanged();
    return { ...result, proof:verifiedMultipartProof(result.proof, observationVersion, metadata.providerRevisions),
      ...(metadata.sourceRevisions?{sourceRevisions:metadata.sourceRevisions}:{}) };

  }
  const shoko = { state: 'ok', complete: true,
    shokoEpisodeId: identity.shokoEpisodeId,
    shokoSeriesId: identity.shokoSeriesId,
    linkedShokoEpisodeIds,
    tmdbMovieIds: identity.tmdbMovieIds,
    files: [{ fileId: candidate.fileId,
      ...(validId(candidate.anidbFileId) ?
        { anidbFileId: candidate.anidbFileId } : {}),
      anidbId: target.anidbId,
      episodeIds, coverage: candidate.coverage ?? episodeIds.map((episodeId) => ({
        episodeId, start: 0, end: 100 })), size: candidate.size,
      sourcePaths: candidate.sourcePaths }] };
  const result = await observeIndexedTarget({ target, publicLibraryIds, cardIndex,
    readShoko: async () => shoko, readPlex, shokoMount, plexMount,
    plexMounts, proveImpl, probeImpl, now, includeProof: true });
  if (result.state === 'available' &&
      providerRevisionOlder(candidate.updated,
        readProviderRevision?.(candidate.fileId) ?? readSourceRevision?.(candidate.fileId)?.updated)) {
    return sourceGenerationChanged();
  }
  return result;
}
