import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import path from 'node:path';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { isPackBonusVideo } from './pack-bonus-name.mjs';
export { isPackBonusVideo } from './pack-bonus-name.mjs';
import { acceptsShokoVideo } from './shoko-video-extensions.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { isSideStoryRelation } from '../catalogue/story-relations.mjs';
import { episodeNumbers, inspectStorySpecialName, matchesTrustedReleaseTitle } from './plan-torrent-targets.mjs';
import { checkRelatedInstallment, checkSelectedBonusInstallment, requestedSpecialTargets, shortSpecialCoordinate } from './related-installment-guard.mjs';

const validId = (id) => Number.isSafeInteger(id) && id > 0;

const NONREGULAR = new Set(['Special', 'Credit', 'Trailer', 'Parody', 'Other']);
const titleWords = value => value.normalize('NFKC').toLowerCase()
  .match(/[\p{L}\p{N}]+/gu) ?? [];
const shortWorkFormats = new Set(['OVA', 'OAD', 'ONA', 'Web']);

function completeDetail(detail, anidbId) {
  return detail?.state === 'details' && detail.anidbId === anidbId &&
    detail.complete === true && detail.nextPage === null &&
    Number.isSafeInteger(detail.total) && Array.isArray(detail.episodes) &&
    detail.episodes.length === detail.total &&
    ['movie', 'series'].includes(detail.kind) && typeof detail.restricted === 'boolean' &&
    detail.episodes.every((episode) => validId(episode?.id) && validId(episode.number) &&
      typeof episode.type === 'string' && typeof episode.title === 'string') &&
    new Set(detail.episodes.map((episode) => episode.id)).size === detail.episodes.length;
}

function bonusKind(detail, episode, sameSeries, storyScope) {
  if (episode.type !== 'Episode' && !NONREGULAR.has(episode.type)) return null;
  if (storyScope && !['Episode', 'Special'].includes(episode.type)) return null;
  if (sameSeries) return NONREGULAR.has(episode.type)
    ? (episode.type === 'Special' ? 'special' : 'extra') : null;
  if (detail.kind === 'movie') return 'movie';
  const format = String(detail.format ?? detail.type ?? '').replace(/[ _-]/g, '').toLowerCase();
  if (['ova', 'oad'].includes(format) || storyScope && ['ona', 'web'].includes(format)) return 'ova';
  if (format === 'tvspecial' || storyScope && format === 'tvshort') return 'special';
  return null;
}

// Read-only enrichment. This is a filename prediction, never verification of
// downloaded bytes. Callers retain all original manifest/path safety gates.
export async function planPackBonuses({ request, detail, files, related,
  offlineLookup, loadDetail, readOwnership, readStoryRelations, readRelatedTitles, releaseQueries, allowRestricted = false,
  videoExtensions, requestedAliases = [], packExtras, omitUnselectedSeasonZero = false } = {}) {
  if (!Array.isArray(files)) throw new TypeError('Invalid pack files');
  const mainFiles = [], optional = [], bonusFiles = [], skippedBonuses = [];
  if (detail?.episodes?.some(e=>e.type!=='Episode' && request?.episodeIds?.includes(e.id))) {
    return { mainFiles: [...files], bonusFiles, skippedBonuses };
  }
  const deadline = Date.now() + 10_000;
  const expired = Symbol('deadline');
  let stopped = false;
  // Supplemental relations share the optional file-evidence budget.
  async function read(callback) {
    const remaining = deadline - Date.now();
    if (stopped || remaining <= 0) { stopped = true; return expired; }
    let timer;
    try {
      const value = await Promise.race([
        Promise.resolve().then(callback).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => resolve(expired), remaining); }),
      ]);
      if (value === expired || Date.now() >= deadline) { stopped = true; return expired; }
      return value;
    } finally { clearTimeout(timer); }
  }
  const selectedByTarget = packExtras && new Map(packExtras.map(extra => [`${extra.anidbId}:${extra.episodeId}`, extra]));
  const selectedCrossTitle = packExtras?.some(extra => extra.anidbId !== request.anidbId);
  const storyEvidence = selectedCrossTitle && typeof readStoryRelations === 'function'
    ? await read(() => readStoryRelations({ anidbId: request.anidbId })) : related;
  const exactRows = value => value?.state === 'related_titles' &&
    value.anidbId === request.anidbId && Array.isArray(value.items) && value.items.length <= 50
    ? value.items : [];
  const generalRows = packExtras ? exactRows(related) : [];
  const storyRows = packExtras ? exactRows(storyEvidence) : [];
  const conflictingRoles = new Set(generalRows.filter(item => !isSideStoryRelation(item?.relation))
    .map(item => item?.anidbId));
  const storyGroups = Map.groupBy(storyRows, item => item?.anidbId);
  const relatedStories = [...storyGroups].filter(([id, items]) =>
    validId(id) && id !== request.anidbId && !conflictingRoles.has(id) &&
    items.every(item => isSideStoryRelation(item?.relation)))
    .map(([, items]) => items[0]);
  const storyIds = new Set(relatedStories.map(item => item.anidbId));
  const selectedSpecials = packExtras && requestedSpecialTargets(detail, request.anidbId,
    packExtras.filter(extra => extra.anidbId === request.anidbId).map(extra => extra.episodeId));
  const catalogueSpecials = packExtras && requestedSpecialTargets(detail, request.anidbId,
    (detail?.episodes ?? []).filter(episode => episode.type === 'Special').map(episode => episode.id));
  const priorityFiles = new Set();
  const tentative = new Map();
  const proven = new Set();
  const numberedSpecialTargets = new Map();
  for (const file of files) {
    const markedBonus = isPackBonusVideo(file?.name);
    const video = packExtras && torrentFileKind(file?.name) === 'video';
    const stem = video ? path.posix.basename(file.name, path.posix.extname(file.name)) : '';
    const ownShort = video && catalogueSpecials?.size && shortSpecialCoordinate(file.name);
    const special = inspectStorySpecialName(file?.name, detail?.title, ...requestedAliases);
    const catalogueShort = special?.marker === 'short' && ownShort && catalogueSpecials.has(ownShort.number) &&
      matchesTrustedReleaseTitle(stem, detail.title, ...requestedAliases);
    const namedSpecial = special?.marker === 'labelled' && catalogueSpecials?.size &&
      matchesTrustedReleaseTitle(special.title, detail.title, ...requestedAliases);
    const conflictingShort = special?.state === 'ambiguous' && special.marker === 'short' &&
      catalogueSpecials?.size && matchesTrustedReleaseTitle(special.title, detail.title, ...requestedAliases);
    const coordinate = conflictingShort || special?.marker === 'season-zero' ||
      catalogueShort || namedSpecial ? special : null;
    if (coordinate?.state === 'ambiguous') {
      return { state: 'held', reason: 'ambiguous_or_unrequested_video' };
    }
    const specials = coordinate && Array.isArray(detail?.episodes)
      ? detail.episodes.filter(episode => episode?.type === 'Special' && episode.number === coordinate.number)
      : [];
    if (coordinate && (markedBonus || specials.length === 1)) {
      const conflict = related === undefined ? null : checkRelatedInstallment({
        anidbId: request.anidbId, requestedTitle: detail.title, requestedAliases,
        ...(catalogueShort ? { specialTargets: catalogueSpecials } : {}),
        related, fileNames: [file.name],
      });
      // A separate S00 episode needs no provider read when the explicit
      // selection excludes it and the existing edition guard found no conflict.
      if (omitUnselectedSeasonZero && !selectedCrossTitle && special.marker === 'season-zero' &&
          !selectedSpecials?.has(special.number) && conflict?.state !== 'held') {
        skippedBonuses.push({ name: file.name, size: file.size, reason: 'bonus_unselected' });
        continue;
      }
      // A filename that contradicts the parent may belong to a separately
      // named and independently linked bonus, but cannot prove parent scope.
      const relatedTitleIds = conflict?.reason === 'related_installment_mismatch' && markedBonus
        ? related.items.filter(item => matchesTrustedReleaseTitle(path.posix.basename(file.name),
          item.title, ...(item.aliases ?? []))).map(item => item.anidbId)
        : [];
      if (conflict?.state === 'held' && !relatedTitleIds.length) return conflict;
      numberedSpecialTargets.set(file, { episodeId: specials.length === 1 ? specials[0].id : null,
        requireParent: !markedBonus,
        relatedTitleIds });
      if (selectedSpecials?.has(coordinate.number)) priorityFiles.add(file);
    }
    const words = relatedStories.length && video
      ? titleWords(stem.replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u, '')) : [];
    // A distinct related title must lead the filename. A suffix cannot
    // override the main show's explicit episode coordinate.
    const namedRelated = words.length ? relatedStories.filter(item => [item.title, ...(item.aliases ?? [])]
      .some(title => {
        const prefix = typeof title === 'string' ? titleWords(title) : [];
        return prefix.join('').length >= 2 && prefix.every((word, index) => words[index] === word);
      })) : [];
    if (namedRelated.length === 1 && packExtras.some(extra => extra.anidbId === namedRelated[0].anidbId)) {
      priorityFiles.add(file);
    }
    if (!markedBonus && (catalogueShort || !numberedSpecialTargets.has(file) &&
        namedRelated.length === 1 && episodeNumbers(file.name)?.numbers.length <= 1)) {
      tentative.set(file, catalogueShort ? request.anidbId : namedRelated[0].anidbId);
    }
    if (markedBonus || numberedSpecialTargets.has(file) || tentative.has(file)) optional.push(file);
    else mainFiles.push(file);
  }
  if (priorityFiles.size) optional.sort((a, b) => Number(priorityFiles.has(b)) - Number(priorityFiles.has(a)));
  const selectedTargets = new Set();
  let selectedBytes=mainFiles.filter(f=>torrentFileKind(f.name)==='video').reduce((sum,f)=>sum+f.size,0);
  const skip = (file, reason) => skippedBonuses.push({ name: file.name, size: file.size, reason });
  const details = new Map();
  const bonusRelations = new Map();
  const shortWorkNumbers = shortWorkFormats.has(detail?.format) ? new Set(
    detail.episodes.filter(episode => episode.type === 'Episode' &&
      request.episodeIds.includes(episode.id)).map(episode => episode.number)) : new Set();
  // Only for retry decisions. A short-work alias may omit the catalogue
  // year on disk. Never use the shortened name to authorize a file.
  const retryTitles = [detail?.title, ...requestedAliases];
  const suffix = /\s\((?:19|20)\d{2}\)$/u.exec(detail?.title)?.[0];
  if (shortWorkNumbers.size && suffix) {
    for (const alias of retryTitles.slice()) {
      if (typeof alias === 'string' && alias.endsWith(suffix)) retryTitles.push(alias.slice(0, -suffix.length));
    }
  }
  const potentiallyRequired = (file) => {
    if (!shortWorkNumbers.size) return false;
    const filename = path.posix.basename(file.name);
    if (!matchesTrustedReleaseTitle(filename, ...retryTitles)) return false;
    const special = inspectStorySpecialName(file.name, ...retryTitles);
    if (special?.state === 'clip' || special?.state === 'ambiguous') return false;
    const number = special?.number ?? episodeNumbers(file.name)?.numbers[0] ??
      Number(/(?:^|[ ._-])ep?(\d{1,4})(?=[ ._()-]|$)/iu.exec(filename)?.[1]);
    return shortWorkNumbers.has(number);
  };
  if (validId(request?.anidbId)) details.set(request.anidbId, detail);
  async function ownDetail(anidbId) {
    if (details.has(anidbId)) return details.get(anidbId);
    const collected = await collectAniDbDetail({ anidbId, loadPage: async (args) => {
      const page = await read(() => loadDetail(args));
      return page;
    } });
    const result = collected;
    details.set(anidbId, result);
    return result;
  }
  for (const [index, file] of optional.entries()) {
    if (index >= 20) { skip(file, 'bonus_limit'); continue; }
    const required = potentiallyRequired(file);
    if (stopped || Date.now() >= deadline) {
      if (required) return { state: 'held', reason: 'provider_unavailable' };
      skip(file, 'bonus_deadline'); continue;
    }
    if (!validId(request?.anidbId) || typeof offlineLookup !== 'function') {
      skip(file, 'bonus_provider_unavailable'); continue;
    }
    if (!Number.isSafeInteger(file.size) || file.size < 1) {
      skip(file, 'invalid_bonus_file'); continue;
    }
    if (!acceptsShokoVideo(file.name, videoExtensions)) {
      skip(file, 'shoko_video_format_unsupported'); continue;
    }
    const filename = path.posix.basename(file.name);
    if (filename.length > 255) { skip(file, 'invalid_bonus_file'); continue; }
    const preview = await read(() => offlineLookup({ filename }));
    if (required && preview?.status !== 200 && preview?.status !== 204) {
      return { state: 'held', reason: 'provider_unavailable' };
    }
    if (preview === expired) { skip(file, 'bonus_deadline'); continue; }
    const ref = preview?.release?.CrossReferences?.[0];
    const anidbId = ref?.AnidbAnimeID, episodeId = ref?.AnidbEpisodeID;
    if (!validId(anidbId) || !validId(episodeId) || evaluateOfflinePreview(preview, {
      animeId: anidbId, episodeIds: [episodeId], filename,
    }).state !== 'accepted') {
      skip(file, 'bonus_identity_unproven'); continue;
    }
    const sameSeries = anidbId === request.anidbId;
    const expectedSpecial = numberedSpecialTargets.get(file);
    if (expectedSpecial && (sameSeries
      ? expectedSpecial.episodeId !== episodeId || expectedSpecial.relatedTitleIds.length > 0
      : expectedSpecial.requireParent || (expectedSpecial.relatedTitleIds.length > 0 &&
        !expectedSpecial.relatedTitleIds.includes(anidbId)))) {
      return { state: 'held', reason: 'shoko_preview_wrong_identity' };
    }
    if(anidbId===request.anidbId&&request.episodeIds?.includes(episodeId)&&detail?.episodes?.some(e=>e.id===episodeId&&e.type==='Episode')){
      mainFiles.push(file); tentative.delete(file); continue;
    }
    if(typeof loadDetail!=='function'||typeof readOwnership!=='function'){skip(file,'bonus_provider_unavailable');continue;}
    const targetKey=anidbId+':'+episodeId;
    const selected = selectedByTarget?.get(targetKey);
    if (tentative.has(file) && tentative.get(file) !== anidbId) { skip(file, 'bonus_identity_unproven'); continue; }
    if (selectedByTarget && !selected && !tentative.has(file)) { skip(file, 'bonus_unselected'); continue; }
    if (!tentative.has(file) && selectedTargets.has(targetKey)) { skip(file, 'bonus_duplicate_target'); continue; }
    if (!sameSeries && !(selectedByTarget ? storyIds.has(anidbId) :
      related?.state === 'related_titles' && related.anidbId === request.anidbId &&
      Array.isArray(related.items) && related.items.some(item => item?.anidbId === anidbId))) {
      skip(file, 'bonus_unrelated_identity'); continue;
    }
    const metadata = await ownDetail(anidbId);
    if (stopped) { skip(file, 'bonus_deadline'); continue; }
    if (!completeDetail(metadata, anidbId)) { skip(file, 'bonus_metadata_unavailable'); continue; }
    if (metadata.restricted && allowRestricted !== true) { skip(file, 'bonus_restricted'); continue; }
    const episode = metadata.episodes.find((item) => item.id === episodeId);
    const kind = episode && bonusKind(metadata, episode, sameSeries, !!selectedByTarget);
    if (!kind) { skip(file, 'bonus_type_unproven'); continue; }
    if (tentative.has(file) && !sameSeries) {
      const numbering = episodeNumbers(file.name);
      if (numbering.numbers.length && (numbering.type !== episode.type || numbering.numbers[0] !== episode.number)) {
        skip(file, 'bonus_identity_unproven'); continue;
      }
    }
    proven.add(file);
    if (selectedByTarget && !selected) { skip(file, 'bonus_unselected'); continue; }
    if (selectedTargets.has(targetKey)) { skip(file, 'bonus_duplicate_target'); continue; }
    if (selected) {
      if (!bonusRelations.has(anidbId)) {
        const ownRelated = sameSeries && related ? related : readRelatedTitles
          ? await read(() => readRelatedTitles({ anidbId, includeIndirect: false })) : { state: 'related_titles', anidbId, items: [] };
        const ownAliases = sameSeries ? requestedAliases : releaseQueries
          ? await read(() => releaseQueries({ anidbId })) : [];
        bonusRelations.set(anidbId, { related: ownRelated, requestedAliases: ownAliases });
      }
      const check = checkSelectedBonusInstallment({ ...bonusRelations.get(anidbId), detail: metadata,
        file: { ...file, episodeIds: [episodeId] }, parentRelated: related,
        parentTitle: detail.title, parentAliases: requestedAliases });
      if (check.state !== 'related_title_clear') return check;
    }
    const ownership = await read(() => readOwnership({ anidbId, episodeId }));
    if (ownership === expired) { skip(file, 'bonus_deadline'); continue; }
    if (ownership?.state !== 'missing') { skip(file, 'bonus_ownership_unproven'); continue; }
    selectedTargets.add(targetKey);
    bonusFiles.push({ name: file.name, size: file.size, anidbId,
      episodeIds: [episodeId], kind, evidence: 'shoko_filename_prediction' });
  }
  for (const file of tentative.keys()) if (!proven.has(file)) mainFiles.push(file);
  const unprovenNames = new Set([...tentative.keys()].filter(file => !proven.has(file)).map(file => file.name));
  // Main identity may have been recovered from a bonus-looking name above.
  // Allocate optional slots only after the complete main/subtitle set is known.
  let slots=Math.max(0,MAX_TORRENT_FILES-mainFiles.filter(f=>['video','subtitle'].includes(torrentFileKind(f.name))).length);
  selectedBytes=mainFiles.filter(f=>torrentFileKind(f.name)==='video').reduce((sum,f)=>sum+f.size,0);
  const bounded=[];
  for(const file of bonusFiles){
    if(slots===0){skip(file,'bonus_file_limit');continue;}
    if(!Number.isSafeInteger(selectedBytes+file.size)||selectedBytes+file.size>64*1024**3){skip(file,'bonus_byte_budget');continue;}
    bounded.push(file);slots--;selectedBytes+=file.size;
  }
  return { mainFiles, bonusFiles:bounded, skippedBonuses:skippedBonuses.filter(file => !unprovenNames.has(file.name)) };
}

export function selectedPackCoverage(extras, files) {
  const selected = new Set(files.map(file => `${file.anidbId}:${file.episodeIds[0]}`));
  const coveredKeys = [], missingKeys = [];
  for (const extra of extras) {
    const list = selected.has(`${extra.anidbId}:${extra.episodeId}`) ? coveredKeys : missingKeys;
    list.push(extra.key);
  }
  return { coveredKeys, missingKeys };
}




