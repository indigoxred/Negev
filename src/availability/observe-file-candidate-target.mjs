import { observeIndexedTarget } from './observe-indexed-target.mjs';
import { probePhysicalCandidate } from './physical-plex-part.mjs';
import { includesProvenFile } from './multipart-availability.mjs';

const unknown = () => ({ state: 'unknown', reason: 'file_identity_unverified' });
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const key = (value) => `${value.anidbId}:${value.episodeId}`;
const sorted = values => JSON.stringify([...values].sort());
const sameSource = (a,b) => a && b && a.updated===b.updated && a.observedMs===b.observedMs;
const matchesEpisodeFile = (fresh,file,episode,target) => {
  if(fresh?.state!=='candidate'||fresh.fileId!==file.fileId||fresh.size!==file.size||
      fresh.anidbFileId!==file.anidbFileId||fresh.releaseEvidence!==(file.releaseEvidence??'registered')||
      !Array.isArray(fresh.sourcePaths)||!Array.isArray(file.sourcePaths)||
      sorted(fresh.sourcePaths)!==sorted(file.sourcePaths)||!Array.isArray(fresh.pairs)||
      !Array.isArray(file.episodeIds)||sorted(fresh.pairs.filter(p=>p.anidbId===target.anidbId).map(p=>p.episodeId))!==sorted(file.episodeIds))return false;
  const identity=fresh.identities?.find(p=>p.anidbId===target.anidbId&&p.episodeId===target.episodeId);
  if(identity?.shokoEpisodeId!==episode.shokoEpisodeId||identity?.shokoSeriesId!==episode.shokoSeriesId)return false;
  const coverage=fresh.coverage??fresh.pairs.map(p=>({episodeId:p.episodeId,start:0,end:100}));
  if(!Array.isArray(coverage)||!Array.isArray(file.coverage))return false;
  const ranges=values=>values.filter(p=>p.episodeId===target.episodeId).map(p=>JSON.stringify([p.start,p.end]));
  return sorted(ranges(coverage))===sorted(ranges(file.coverage));
};

// A current inventory timestamp alone does not prove the coverage in an
// episode response. Re-read each selected file, including unchanged-timestamp
// replacements, before allowing a multipart witness into the durable journal.
export async function verifyMultipartMetadata({ proof, episode, target,
  readFileCandidate, readSourceRevision } = {}) {
  if (!Array.isArray(proof?.parts) || proof.parts.length < 2 ||
      proof.parts.length > 8 || !Array.isArray(episode?.files)) return unknown();
  const sources = proof.parts.map(part => {
    const source = readSourceRevision?.(part.fileId);
    return source ? {fileId:part.fileId,updated:source.updated,observedMs:source.observedMs} : null;
  });
  for (const [i,part] of proof.parts.entries()) {
    const source=sources[i];
    if(readSourceRevision && (!source || !sameSource(source,readSourceRevision(part.fileId))))return unknown();
    let fresh;
    try { fresh=await readFileCandidate({fileId:part.fileId}); }
    catch { return {state:'unknown',reason:'observer_incomplete'}; }
    if(fresh?.reason==='read_budget_exhausted')return fresh;
    if(fresh?.state==='busy'||fresh?.state==='unavailable')return {state:'unknown',reason:'observer_incomplete'};
    const file=episode.files.find(file=>file.fileId===part.fileId);
    if(!file||!matchesEpisodeFile(fresh,file,episode,target)||
        (source&&(fresh.updated!==source.updated||!sameSource(source,readSourceRevision(part.fileId)))))return unknown();
  }
  return {state:'verified',...(readSourceRevision?{sourceRevisions:sources.map(source=>({...source,metadataVersion:1}))}:{})};
}

// Reuse one fresh Shoko file candidate for its linked episodes. The public
// observer still reads the selected Plex card and proves the same readable
// file; this function neither persists a badge nor authorizes acquisition.
export async function observeFileCandidateTarget({ candidate, target,
  publicLibraryIds, cardIndex, readPlex, shokoMount, plexMount, plexMounts,
  proveImpl, probeImpl = probePhysicalCandidate, now = Date.now,
  readShoko, readSourceRevision, readFileCandidate } = {}) {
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
    if (typeof readSourceRevision !== 'function' || typeof readFileCandidate !== 'function') return unknown();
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
    const revisions = new Map();
    for (const file of episode.files) {
      const source = readSourceRevision(file.fileId);
      if (source && typeof source.updated === 'string' && Number.isFinite(Date.parse(source.updated)) &&
          Number.isSafeInteger(source.observedMs) && source.observedMs >= 0) {
        revisions.set(file.fileId, { fileId: file.fileId, updated: source.updated, observedMs: source.observedMs });
      }
    }
    const result = await observeIndexedTarget({ target: { ...target, fileId: candidate.fileId },
      publicLibraryIds, cardIndex, readShoko: async () => episode, readPlex,
      shokoMount, plexMount, plexMounts, proveImpl, probeImpl, now, includeProof: true });
    if (result.multipart !== true || !includesProvenFile(result, candidate.fileId)) return unknown();
    const sourceRevisions = result.proof.parts.map(part => revisions.get(part.fileId));
    if (sourceRevisions.some(source => !source)) return unknown();
    // Episode responses may contain an older sibling, even when inventory
    // already knows its replacement generation. Independently read each
    // selected file's metadata and bind it to the fenced physical witness.
    for(const source of sourceRevisions){
      if(!sameSource(source,readSourceRevision(source.fileId)))return unknown();
      let fresh;
      try{fresh=await readFileCandidate({fileId:source.fileId});}catch{return {state:'unknown',reason:'observer_incomplete'};}
      if(fresh?.reason==='read_budget_exhausted')return fresh;
      if(fresh?.state==='busy'||fresh?.state==='unavailable')return {state:'unknown',reason:'observer_incomplete'};
      const file=episode.files.find(file=>file.fileId===source.fileId);
      if(!file||fresh?.updated!==source.updated||!matchesEpisodeFile(fresh,file,episode,target)||
          !sameSource(source,readSourceRevision(source.fileId)))return unknown();
    }
    return { ...result, proof:{...result.proof,parts:result.proof.parts.map(part=>({...part,metadataVersion:1}))},
      sourceRevisions:sourceRevisions.map(source=>({...source,metadataVersion:1})) };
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
  return observeIndexedTarget({ target, publicLibraryIds, cardIndex,
    readShoko: async () => shoko, readPlex, shokoMount, plexMount,
    plexMounts, proveImpl, probeImpl, now, includeProof: true });
}
