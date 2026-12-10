const validId = value => Number.isSafeInteger(value) && value > 0;
const episodeGuid = /^tv\.plex\.agents\.custom\.shoko:\/\/episode\/e[1-9][0-9]*$/;
const segmentGuid = /^tv\.plex\.agents\.custom\.shoko:\/\/episode\/e([1-9][0-9]*)p[1-9][0-9]*$/;
const showGuid = /^tv\.plex\.agents\.custom\.shoko:\/\/show\/[1-9][0-9]*$/;

export function validSplitComponents(proof) {
  const parts = proof?.parts;
  if (proof?.splitEpisode !== true || !Array.isArray(parts) || parts.length < 2 || parts.length > 8) return false;
  const first = parts[0];
  if (!first || ['fileId','libraryId','ratingKey','mediaId','partId','storageKey'].some(key => first[key] !== proof[key])) return false;
  const distinct = ['fileId','anidbFileId','ratingKey','mediaId','partId','storageKey','itemGuid'];
  return distinct.every(key => new Set(parts.map(part => part?.[key])).size === parts.length) &&
    parts.every((part,index) => part?.splitEpisode === true && [part.fileId,part.anidbFileId,part.libraryId,part.ratingKey,part.mediaId,part.partId].every(validId) &&
      typeof part.storageKey === 'string' && part.storageKey.length > 0 && part.storageKey.length <= 128 &&
      part.libraryId === first.libraryId && part.showGuid === first.showGuid &&
      validId(part.parentShowKey) && part.parentShowKey === first.parentShowKey &&
      showGuid.test(part.showGuid) && (episodeGuid.test(part.itemGuid) ||
        validId(part.segmentEpisodeId) && segmentGuid.exec(part.itemGuid)?.[1] === String(part.segmentEpisodeId)) &&
      part.partCount === 1 && part.partIndex === 0 &&
      part.coverageStart === (index ? parts[index-1].coverageEnd : 0) &&
      Number.isFinite(part.coverageEnd) && part.coverageEnd > part.coverageStart && part.coverageEnd <= 100) &&
    parts.at(-1).coverageEnd === 100;
}

// Use one complete Shoko cohort. Leaving alternate versions out by picking
// arbitrary interval combinations could produce a false positive.
export function combinedSplitEpisodeProof({target, shoko, provenParts}) {
  if (!['series','movie'].includes(target.kind) || target.storageKey !== undefined || shoko.complete !== true ||
      shoko.files.length < 2 || shoko.files.length > 8) return null;
  const parts = [];
  for (const file of shoko.files) {
    if (!validId(file.anidbFileId) || file.anidbId !== target.anidbId) return null;
    const ranges = file.coverage?.filter(range => range.episodeId === target.episodeId);
    if (ranges?.length !== 1) return null;
    const matches = provenParts.filter(part => part.fileId === file.fileId && part.singleMediaId);
    if (matches.length !== 1) return null;
    const {singleMediaId, itemGuid, showGuid, presentation, ...match} = matches[0];
    parts.push({...match, splitEpisode:true, mediaId:singleMediaId, partIndex:0, partCount:1,
      itemGuid, showGuid, anidbFileId:file.anidbFileId,
      coverageStart:ranges[0].start, coverageEnd:ranges[0].end});
  }
  parts.sort((left,right) => left.coverageStart-right.coverageStart);
  const proof = {...parts[0],splitEpisode:true,parts};
  if (!validSplitComponents(proof) ||
      target.fileId !== undefined && !parts.some(part => part.fileId === target.fileId &&
        (target.storageKey === undefined || part.storageKey === target.storageKey))) return null;
  return {state:'available',fileId:parts[0].fileId,fileIds:parts.map(part => part.fileId),multipart:true,proof};
}
