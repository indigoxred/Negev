import path from 'node:path';
import { combinedMultipartProof, includesProvenFile, multipartCoverageGroups } from './multipart-availability.mjs';
import { combinedSplitEpisodeProof } from './split-episode-proof.mjs';
import { evaluateExactAvailability } from './exact-availability.mjs';
import { provePhysicalPlexPart } from './physical-plex-part.mjs';

const unknown = (reason) => ({ state: 'unknown', reason });
const inside = (root, candidate) => {
  const relative = path.posix.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('../') &&
    !path.posix.isAbsolute(relative));
};
const validRemote = (value) => typeof value === 'string' &&
  path.posix.isAbsolute(value) && path.posix.normalize(value) === value &&
  !/[\0\r\n\\]/.test(value);
export const validMount = (mapping) => validRemote(mapping?.appRoot) && mapping.appRoot !== '/' &&
  typeof mapping.localRoot === 'string' && path.isAbsolute(mapping.localRoot) &&
  path.normalize(mapping.localRoot) === mapping.localRoot &&
  !/[\0\r\n]/.test(mapping.localRoot);
export const localPath = (remote, mapping) => {
  if (!validRemote(remote) || !inside(mapping.appRoot, remote)) return null;
  const relative = path.posix.relative(mapping.appRoot, remote);
  return path.join(mapping.localRoot, ...relative.split('/'));
};

// This joins one known Plex card to one exact Shoko AniDB episode. It is
// positive evidence only: missing cards, Shoko 404s and incomplete key
// discovery cannot prove absence or authorize acquisition.
export async function observeKnownCardAvailability({ target, shoko, plex,
  publicLibraryIds, shokoMount, plexMount, plexMounts, maxChecks = 64,
  proveImpl = provePhysicalPlexPart, onMetadataContradiction } = {}) {
  const mounts = plexMounts ?? (plexMount ? [plexMount] : []);
  if (!Number.isSafeInteger(target?.anidbId) || target.anidbId <= 0 ||
      !Number.isSafeInteger(target.episodeId) || target.episodeId <= 0 ||
      (target.fileId !== undefined && (!Number.isSafeInteger(target.fileId) || target.fileId <= 0)) ||
      (target.storageKey !== undefined && (target.fileId === undefined ||
        typeof target.storageKey !== 'string' || !target.storageKey || target.storageKey.length > 256)) ||
      !Array.isArray(publicLibraryIds) || publicLibraryIds.length === 0 ||
      publicLibraryIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      !validMount(shokoMount) || !Array.isArray(mounts) ||
      mounts.length < 1 || mounts.length > 8 ||
      mounts.some((mapping) => !validMount(mapping)) ||
      mounts.some((mapping, index) => mounts.some((other, otherIndex) =>
        index !== otherIndex && inside(mapping.appRoot, other.appRoot))) ||
      !Number.isSafeInteger(maxChecks) || maxChecks < 0 || maxChecks > 256 ||
      typeof proveImpl !== 'function') throw new TypeError('Invalid availability mounts or budget');
  if (shoko?.state !== 'ok' || typeof shoko.complete !== 'boolean' ||
      !Array.isArray(shoko.files) ||
      plex?.state !== 'ok' || plex.complete !== true || !Array.isArray(plex.parts) ||
      shoko.files.length > 50 || plex.parts.length > 400 ||
      shoko.files.length === 0 || plex.parts.some((part) =>
        !Number.isSafeInteger(part?.libraryId) || part.libraryId <= 0 ||
        !Number.isSafeInteger(part.size) || part.size <= 0 ||
        typeof part.plexPath !== 'string')) return unknown('observer_incomplete');
  // A different Plex show cannot prove this installment. A different episode
  // card within the correct show requires the registered-file and physical
  // checks below. An AniDB movie can use a native Anime episode card or a
  // true Plex Movie card with one exact Shoko-linked TMDB ID.
  if (!['series', 'movie'].includes(target.kind) ||
      !Number.isSafeInteger(shoko.shokoEpisodeId) || shoko.shokoEpisodeId < 1 ||
      !Number.isSafeInteger(shoko.shokoSeriesId) || shoko.shokoSeriesId < 1) {
    return unknown('card_identity_unverified');
  }
  const episodeGuid = `tv.plex.agents.custom.shoko://episode/e${shoko.shokoEpisodeId}`;
  const showGuid = `tv.plex.agents.custom.shoko://show/${shoko.shokoSeriesId}`;
  const movieGuid = Array.isArray(shoko.tmdbMovieIds) &&
    shoko.tmdbMovieIds.length === 1 &&
    Number.isSafeInteger(shoko.tmdbMovieIds[0]) && shoko.tmdbMovieIds[0] > 0
    ? `tmdb://${shoko.tmdbMovieIds[0]}` : null;
  const linkedIds = shoko.linkedShokoEpisodeIds;
  if (linkedIds !== undefined &&
      (!Array.isArray(linkedIds) || linkedIds.length > 100 ||
        linkedIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
        new Set(linkedIds).size !== linkedIds.length ||
        (target.kind === 'series' &&
          !linkedIds.includes(shoko.shokoEpisodeId)))) {
    return unknown('card_identity_unverified');
  }
  const alternateEpisodeGuid =
    /^tv\.plex\.agents\.custom\.shoko:\/\/episode\/e[1-9][0-9]*$/;
  // Relay uses pN for a metadata segment of the same Shoko episode.
  // Accept that card only for an AniDB-registered file; the later physical
  // witness and full episode-coverage checks still apply.
  const segmentEpisodeGuid = new RegExp(
    `^tv\\.plex\\.agents\\.custom\\.shoko:\\/\\/episode\\/e${shoko.shokoEpisodeId}p[1-9][0-9]*$`);
  const siblingGuids = target.kind === 'series' && shoko.files.length === 1 &&
    Array.isArray(linkedIds)
    ? new Set(linkedIds.map((id) =>
      `tv.plex.agents.custom.shoko://episode/e${id}`)) : null;
  const exactParts = plex.parts.filter((part) =>
    (part.cardType === 'episode' && part.itemGuid === episodeGuid &&
      part.showGuid === showGuid) ||
    (target.kind === 'movie' && part.cardType === 'movie' && movieGuid &&
      (part.itemGuid === movieGuid || part.externalGuids?.includes(movieGuid))));
  // Plex can attach the exact AniDB-registered file to another episode card
  // of the same Shoko show. User-linked files retain the narrower known
  // sibling rule. Physical identity and full coverage remain mandatory.
  const siblingParts = target.kind === 'series' && shoko.files.length === 1
    ? plex.parts.filter((part) =>
    part.cardType === 'episode' && part.itemGuid !== episodeGuid &&
      part.showGuid === showGuid && siblingGuids?.has(part.itemGuid)) : [];
  // A registered anime film may also be presented as a native Plex episode.
  // Select alternate episode cards by show here, then bind each one to the
  // particular registered file in the physical comparison below.
  const registeredEpisodeParts =
    shoko.files.some((file) => Number.isSafeInteger(file?.anidbFileId) &&
      file.anidbFileId > 0)
    ? plex.parts.filter((part) => part.cardType === 'episode' &&
      part.itemGuid !== episodeGuid && part.showGuid === showGuid &&
      (alternateEpisodeGuid.test(part.itemGuid) ||
        segmentEpisodeGuid.test(part.itemGuid))) : [];
  // Plex can keep a local episode GUID while its parent show remains linked
  // to Shoko. Accept only the exact local card under that public show, then
  // require the same readable physical file and full AniDB episode coverage.
  const localParts = target.kind === 'series' && shoko.files.length === 1
    ? plex.parts.filter((part) =>
      part.cardType === 'episode' && part.showGuid === showGuid &&
        Number.isSafeInteger(part.ratingKey) && part.ratingKey > 0 &&
        part.itemGuid === `local://${part.ratingKey}` &&
        !part.externalGuids?.some((guid) =>
          guid.startsWith('tv.plex.agents.custom.shoko://episode/') &&
          guid !== episodeGuid)) : [];
  const identityParts = [...new Set([...exactParts, ...siblingParts,
    ...registeredEpisodeParts, ...localParts])];
  if (identityParts.length === 0) return unknown('card_identity_unverified');
  if (maxChecks === 0) return unknown('comparison_budget_exceeded');
  const publicIds = new Set(publicLibraryIds);
  const files = [];
  const parts = [];
  const provenParts = [];
  let checks = 0;
  let incompletePhysical = false;
  let unmapped = false;
  for (const file of shoko.files) {
    if (file?.anidbId !== target?.anidbId || !file.episodeIds?.includes(target.episodeId) ||
        !Array.isArray(file.sourcePaths) || file.sourcePaths.length === 0 ||
        file.sourcePaths.length > 20 || !Number.isSafeInteger(file.size) || file.size <= 0) {
      return unknown('observer_incomplete');
    }
    let matched = false;
    // Repeated paths of this accepted source row may prove one Plex member.
    // Distinct rows must remain distinct, even if they reuse a local file ID.
    const provenForFile=new Set();
    for (const remoteSource of file.sourcePaths) {
      const shokoPath = localPath(remoteSource, shokoMount);
      if (!shokoPath) { unmapped = true; continue; }
      for (const part of identityParts) {
        if (registeredEpisodeParts.includes(part) &&
            !(Number.isSafeInteger(file.anidbFileId) &&
              file.anidbFileId > 0)) continue;
        if (!publicIds.has(part.libraryId) || part.size !== file.size || part.inaccessible === true) continue;
        const mapping = mounts.find((entry) => localPath(part.plexPath, entry));
        const plexPath = mapping && localPath(part.plexPath, mapping);
        if (!plexPath) { unmapped = true; continue; }
        if (++checks > maxChecks) return unknown('comparison_budget_exceeded');
        let witness;
        try {
          witness = await proveImpl({ shokoPath, plexPath,
            shokoRoot: shokoMount.localRoot, plexRoot: mapping.localRoot,
            expectedSize: file.size });
        } catch { return unknown('physical_evidence_incomplete'); }
        if (witness?.state === 'same_file' && typeof witness.storageKey === 'string' &&
            witness.storageKey.length > 0) {
          matched = true;
          files.push({ fileId: file.fileId, anidbId: file.anidbId,
            episodeIds: file.episodeIds, coverage: file.coverage,
            storageKey: witness.storageKey });
          parts.push({ storageKey: witness.storageKey, libraryId: part.libraryId,
            readable: (part.partCount ?? 1) === 1 });
          const proof = { fileId: file.fileId, libraryId: part.libraryId,
            ratingKey: part.ratingKey, partId: part.partId,
            storageKey: witness.storageKey,
            ...(part.cardType==='movie' && part.partCount>1
              ? {tmdbMovieId:shoko.tmdbMovieIds[0]} : {}),
            ...(part.cardType === 'episode' && part.singleMediaId !== undefined ? {
              singleMediaId: part.singleMediaId, itemGuid: part.itemGuid, showGuid: part.showGuid,
              ...(segmentEpisodeGuid.test(part.itemGuid) ? { segmentEpisodeId: shoko.shokoEpisodeId } : {}),
              parentShowKey: part.parentShowKey
            } : {}),
            ...(part.mediaId !== undefined ? { mediaId: part.mediaId,
              partIndex: part.partIndex, partCount: part.partCount } : {}),
            ...(part.cardType === 'episode' && part.itemGuid !== episodeGuid &&
                !segmentEpisodeGuid.test(part.itemGuid)
              ? { presentation: 'alternate_card' } : {}) };
          const signature=JSON.stringify(proof);
          if(!provenForFile.has(signature)){
            provenForFile.add(signature);provenParts.push(proof);
          }
        } else if (['file_unavailable', 'file_changed'].includes(witness?.reason)) {
          incompletePhysical = true;
        } else if (witness?.reason !== 'different_file' && witness?.reason !== 'size_mismatch') {
          return unknown('physical_evidence_incomplete');
        }
      }
    }
    if (!matched) files.push({ fileId: file.fileId, anidbId: file.anidbId,
      episodeIds: file.episodeIds, coverage: file.coverage,
      storageKey: `unmatched:${file.fileId}` });
  }
  // Prefer the explicitly journalled recovery version, while retaining every
  // physical claim for the conflicting-storage check.
  if (target.fileId !== undefined) files.sort((a,b) =>
    Number(b.fileId === target.fileId) - Number(a.fileId === target.fileId));
  let result = evaluateExactAvailability({ target,
    shoko: { state: 'ok', complete: true, files },
    plex: { state: 'ok', complete: true, parts }, publicLibraryIds });
  if (result.state === 'held' && ['partial_episode','plex_part_unreadable'].includes(result.reason) ||
      result.state === 'available' && target.fileId !== undefined &&
      result.fileId !== target.fileId) {
    result = combinedMultipartProof({ target, files, provenParts }) ?? result;
  }
  if (result.state === 'held' && result.reason === 'partial_episode') {
    result = combinedSplitEpisodeProof({ target, shoko, provenParts }) ?? result;
  }
  // A registered playable file is positive proof even if a sibling could
  // not be parsed. A partial Shoko response cannot support a negative claim.
  if (shoko.complete === false && result.state !== 'available') {
    return unknown('observer_incomplete');
  }
  // One known card cannot establish a complete negative observation.
  if (result.state === 'absent') return unknown('observer_incomplete');
  if (shoko.complete && typeof onMetadataContradiction === 'function' &&
      (result.state === 'available' || (result.state === 'held' && result.reason === 'partial_episode'))) {
    // Each fully witnessed Media has its own generation. A competing newer
    // proof protects that Media without vetoing a verified alternate.
    let conflicted = false;
    for (const { parts, complete } of multipartCoverageGroups({ target, files, provenParts })) {
      if (!complete && (await onMetadataContradiction({ parts, episode: shoko }))?.state === 'held') {
        conflicted = true;
      }
    }
    if (conflicted && result.state !== 'available') return { state: 'held', reason: 'source_generation_changed' };
  }
  if (result.state === 'available') {
    if (result.multipart) return target.fileId === undefined || includesProvenFile(result,target.fileId,target.storageKey)
      ? result : unknown('requested_file_unverified');
    const proof = provenParts.find((part) => (part.partCount ?? 1) === 1 && part.fileId === result.fileId &&
      (target.storageKey === undefined || part.storageKey === target.storageKey) &&
      Number.isSafeInteger(part.ratingKey) && part.ratingKey > 0 &&
      Number.isSafeInteger(part.partId) && part.partId > 0);
    const { singleMediaId, itemGuid, showGuid, parentShowKey, segmentEpisodeId, ...scalar } = proof ?? {};
    const witnessed = proof ? { ...result, proof: scalar } : result;
    return target.fileId === undefined || includesProvenFile(witnessed,target.fileId,target.storageKey)
      ? witnessed : unknown('requested_file_unverified');
  }
  if (result.state === 'held') return result;
  if (unmapped) return unknown('path_mapping_failed');
  return incompletePhysical ? unknown('physical_evidence_incomplete') : result;
}
