import path from 'node:path';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { MAX_ACQUISITION_VIDEOS } from './torrent-file-limits.mjs';
import { episodeNumbers, inspectStorySpecialName, matchesTrustedReleaseTitle } from './plan-torrent-targets.mjs';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { createReadDeadline } from './read-deadline.mjs';

const held = (reason) => ({ state: 'held', reason });
const relatedTitleVariants = (title) => {
  // Release names sometimes drop the final plural "s" of a known subtitle.
  // Apply this only to a separately identified AniDB relation, never as
  // positive evidence for the requested installment.
  const singular = title.replace(/(\p{L}{3,}[^s])s$/iu, '$1');
  return singular === title ? [title] : [title, singular];
};
const roman = { i: 1, ii: 2, iii: 3, iv: 4, v: 5 };
const seasonTitleText = value => value.normalize('NFKC')
  .replace(/&/g, ' and ').replace(/×/g, ' x ');
// Mask only the trailing Season word belonging to a full trusted title.
// Numeric coordinates elsewhere in that same name remain negative evidence.
const maskTrustedSeasonWords = (name, titles) => {
  const leadingGroup = /^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u.exec(name)?.[0].length ?? 0;
  const tokens = [...name.slice(leadingGroup).matchAll(/[\p{L}\p{N}]+/gu)]
    .map(match => ({ word: match[0].toLocaleLowerCase('en'),
      start: leadingGroup + match.index, end: leadingGroup + match.index + match[0].length }));
  let masked = name;
  for (const title of titles) {
    const words = seasonTitleText(title).replace(/(?:\s*\((?:19|20)\d{2}\)|\s*\[(?:19|20)\d{2}\]|\s+(?:19|20)\d{2})\s*$/u, '').toLocaleLowerCase('en').match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length < 2 || words.at(-1) !== 'season') continue;
    for (let i = 0; i <= tokens.length - words.length; i++) {
      if (!words.every((word, j) => tokens[i + j].word === word)) continue;
      const token = tokens[i + words.length - 1];
      masked = masked.slice(0, token.start) + ' '.repeat(token.end - token.start) + masked.slice(token.end);
    }
  }
  return masked;
};
// Explicit coordinates are negative evidence only. Ordinary episode numbers,
// catalogue years and a prequel relationship do not establish a season number.
export const releaseSeasons = (name, trustedTitles = []) => {
  name = seasonTitleText(name);
  const ordinal = /(?<![\p{L}\p{N}])0*([1-9]\d?)(?:st|nd|rd|th)[ ._-]+season(?=$|[^\p{L}\p{N}])/giu;
  const ordinals = [...name.matchAll(ordinal)].map(match => Number(match[1]));
  // Do not read the episode in "2nd Season - 01" again as "Season 01".
  const remainder = maskTrustedSeasonWords(name, trustedTitles).replace(ordinal, ' ');
  return [...ordinals, ...[
    ...remainder.matchAll(/(?<![\p{L}\p{N}])season[ ._-]+(?:0*([1-9]\d?)|(i|ii|iii|iv|v))(?=$|[^\p{L}\p{N}])/giu),
    ...remainder.matchAll(/(?<![\p{L}\p{N}])s0*([1-9]\d?)(?=(?:e\d{1,4}(?:v\d{1,2})?|v\d{1,2})?(?=$|[^\p{L}\p{N}]))/giu),
  ].map(match => match[2] ? roman[match[2].toLowerCase()] : Number(match[1]))];
};
const titleSeason = title => {
  const seasons = new Set(releaseSeasons(title));
  return seasons.size === 1 ? [...seasons][0] : null;
};

export function catalogueSeasonForPartition(title, aliases, related) {
  const numbers = new Set([title, ...aliases].map(titleSeason).filter(Boolean));
  if (numbers.size > 1) return null;
  if (numbers.size === 1) return [...numbers][0];
  const types = related.items.map(item => item.relation?.toLowerCase());
  return types.includes('sequel') && !types.includes('prequel') ? 1 : null;
}

// Only fresh, complete catalogue detail can disambiguate a short S-number.
// An unselected or multiply labelled Special cannot clear a season guard.
export function requestedSpecialTargets(detail, anidbId, episodeIds) {
  if (detail?.kind !== 'series' || !isCompleteAniDbDetail(detail, anidbId)) return new Map();
  const requested = new Set(episodeIds);
  const specials = detail.episodes.filter(episode => episode.type === 'Special');
  const counts = new Map();
  for (const { number } of specials) counts.set(number, (counts.get(number) ?? 0) + 1);
  return new Map(specials.filter(({ id, number }) =>
    requested.has(id) && Number.isSafeInteger(number) && number > 0 && counts.get(number) === 1)
    .map(({ id, number }) => [number, id]));
}

const parsedSpecialNumber = (name) => {
  const parsed = episodeNumbers(name);
  return parsed?.type === 'Special' && parsed.numbers.length === 1 ? parsed.numbers[0] : null;
};

export function shortSpecialCoordinate(name, { releaseTitle = false } = {}) {
  const hasExtension = !releaseTitle || torrentFileKind(name) === 'video';
  const file = path.posix.basename(name);
  const stem = hasExtension ? path.posix.basename(file, path.posix.extname(file)) : file;
  const number = parsedSpecialNumber(hasExtension ? file : file + '.mkv');
  if (number === null) return null;
  // Only remove the one clearly delimited episode token, leaving parent
  // folders, group tags and all other season annotations visible.
  const tokens = [...stem.matchAll(/(?:^|\s-\s+)(s(0*[1-9]\d*)(?:v\d{1,2})?)(?=\s|$)/gi)];
  const token = tokens[0];
  if (tokens.length !== 1 || Number(token[2]) !== number ||
      (token[0] === token[1] && stem !== token[1]) ||
      /(?:^|[ ._-])s0{1,3}e\d/i.test(stem)) return null;
  const start = name.length - file.length + token.index + token[0].length - token[1].length;
  return { number, masked: name.slice(0, start) + ' '.repeat(token[1].length) +
    name.slice(start + token[1].length) };
}

// A title can be the prefix of a separately listed sequel or side story.
// Direct AniDB relations provide conservative negative evidence before any
// bytes are downloaded; completed bytes still require exact AniDB proof.
export function checkRelatedInstallment(evidence = {}) {
  return checkRelatedFileCoordinates(evidence, new Map());
}

const editionSuffix = /(?:\s*\((?:19|20)\d{2}\)|\s*\[(?:19|20)\d{2}\]|\s+(?:19|20)\d{2})\s*$/u;
const sharedNameKey = name => seasonTitleText(name).replace(editionSuffix, '')
  .toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ');
const exactTitleWords = name => seasonTitleText(name).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// An indirect catalogue title has to lead the actual release label or file
// basename. An arbitrary bracket tag, directory, or subtitle is insufficient.
function namesInstallment(label, key) {
  const labelText = seasonTitleText(label).replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u, '');
  const words = [...labelText.matchAll(/[\p{L}\p{N}]+/gu)];
  if (!key.length || !key.every((word, index) => words[index]?.[0].toLowerCase() === word)) return false;
  const last = words[key.length - 1];
  const rest = labelText.slice(last.index + last[0].length);
  return /^[\s._–—-]*(?:$|[[(|]|(?:s\d{1,3}(?:e\d{1,4})?|e?\d{1,4})(?:v\d{1,2})?(?=$|[\s._[(-]))/iu.test(rest);
}

// A shared name lets the worker try exact registration. Specific relation
// names, explicit editions and all file coordinates still hold independently.
export function canVerifySharedListingAliases(evidence) {
  return checkRelatedInstallment(evidence).reason === 'related_installment_mismatch' &&
    checkRelatedFileCoordinates(evidence, new Map(), true, true).state === 'related_title_clear';
}

export function hasSharedRelatedReleaseName(requestedTitle, requestedAliases, related, releaseTitle) {
  if (related?.state !== 'related_titles' || !Array.isArray(related.items)) return false;
  const names = new Set([requestedTitle, ...requestedAliases].map(sharedNameKey));
  return related.items.some(item => [item.title, ...(item.aliases ?? [])].some(name =>
    typeof name === 'string' && names.has(sharedNameKey(name)) &&
      matchesTrustedReleaseTitle(releaseTitle, name.replace(editionSuffix, ''))));
}

export function checkSelectedBonusInstallment({ detail, file, related, parentRelated, parentTitle,
  parentAliases = [], requestedAliases = [] }) {
  const anidbId = detail?.anidbId;
  const name = path.posix.basename(file.name);
  const special = detail?.episodes?.find(episode => episode.type === 'Special' &&
    file.episodeIds?.length === 1 && file.episodeIds[0] === episode.id);
  if (special) {
    const marker = inspectStorySpecialName(file.name, detail?.title, ...requestedAliases);
    if (marker && (marker.state !== 'numbered' || marker.number !== special.number)) {
      return held('ambiguous_or_unrequested_video');
    }
  }
  // The enclosing pack directory can legitimately name the parent season.
  // Retain explicit installment labels in directories belonging to the extra.
  const directories = file.name.split('/').slice(0, -1);
  if (directories.length && parentRelated?.anidbId !== anidbId && Array.isArray(parentRelated?.items) &&
      Array.isArray(requestedAliases) &&
      matchesTrustedReleaseTitle(directories[0], parentTitle, ...parentAliases)) {
    const parentScope = { ...parentRelated, items: [...parentRelated.items.filter(item => item?.anidbId !== anidbId),
      { anidbId, title: detail?.title, aliases: requestedAliases.slice(0, 20) }] };
    const parentFolder = checkRelatedInstallment({ anidbId: parentRelated.anidbId, requestedTitle: parentTitle,
      requestedAliases: parentAliases, related: parentScope, fileNames: [directories[0]] });
    if (parentFolder.state === 'related_title_clear') directories.shift();
  }
  const evidence = { anidbId, requestedTitle: detail?.title, requestedAliases,
    specialTargets: requestedSpecialTargets(detail, anidbId, file.episodeIds),
    fileNames: [name, ...directories],
    plannedFiles: [{ ...file, name }] };
  const checked = checkRelatedInstallment({ ...evidence, related });
  if (checked.state !== 'related_title_clear' || !parentRelated || parentRelated.anidbId === anidbId) return checked;
  const siblings = Array.isArray(parentRelated.items) ? parentRelated.items.filter(item => item?.anidbId !== anidbId) : null;
  // These are the parent's edges. Their labels can contradict the file, but
  // their sequel/prequel direction says nothing about the extra's season.
  return checkRelatedFileCoordinates({ ...evidence,
    related: { ...parentRelated, anidbId, items: siblings, indirectInstallments: [] } }, new Map(), false);
}

function checkRelatedFileCoordinates({ anidbId, requestedTitle, requestedAliases = [], related,
  releaseTitle, fileNames, plannedFiles, specialTargets = new Map() }, excludedSpecials,
  compareSeasons = true, registryProbe = false) {
  const titleOnly = fileNames === undefined && typeof releaseTitle === 'string' && releaseTitle.trim();
  const indirectInstallments = related?.indirectInstallments ?? [];
  if (!Number.isSafeInteger(anidbId) || anidbId < 1 ||
      typeof requestedTitle !== 'string' || !requestedTitle.trim() ||
      !Array.isArray(requestedAliases) || requestedAliases.length > 50 ||
      requestedAliases.some(title => typeof title !== 'string' || title.length > 500) ||
      related?.state !== 'related_titles' || related.anidbId !== anidbId ||
      !Array.isArray(related.items) || related.items.length > 50 ||
      !Array.isArray(indirectInstallments) || indirectInstallments.length > 16 ||
      indirectInstallments.some(item => !Number.isSafeInteger(item?.anidbId) || item.anidbId < 1 ||
        item.anidbId === anidbId || typeof item.title !== 'string' || !item.title.trim()) ||
      (!titleOnly && (!Array.isArray(fileNames) || fileNames.length < 1 ||
        fileNames.length > MAX_ACQUISITION_VIDEOS ||
        fileNames.some((name) => typeof name !== 'string' || !name.trim()))) ||
      (releaseTitle !== undefined && typeof releaseTitle !== 'string') ||
      related.items.some((item) => !Number.isSafeInteger(item?.anidbId) ||
        item.anidbId < 1 || item.anidbId === anidbId ||
        typeof item.title !== 'string' || !item.title.trim() ||
        (item.aliases !== undefined &&
          (!Array.isArray(item.aliases) || item.aliases.length > 20 ||
            item.aliases.some((alias) => typeof alias !== 'string' ||
              alias.length < 2 || alias.length > 120 ||
              /[\x00-\x1f\x7f]/.test(alias)))))) {
    return held('related_title_unavailable');
  }
  const titles = [requestedTitle, ...requestedAliases];
  const names = [...(releaseTitle === undefined ? [] : [releaseTitle]), ...(fileNames ?? [])];
  let coordinateNames = names;
  if (specialTargets.size) {
    const fileSpecials = new Set();
    const checkedFiles = (fileNames ?? []).map((name) => {
      if (torrentFileKind(name) !== 'video') return name;
      const number = parsedSpecialNumber(name);
      if (excludedSpecials.get(name) === number) return shortSpecialCoordinate(name)?.masked ?? name;
      const id = specialTargets.get(number);
      if (!id || (plannedFiles !== undefined && !plannedFiles.some(file =>
        file.name === name && file.episodeIds?.length === 1 && file.episodeIds[0] === id))) return name;
      const stem = path.posix.basename(name, path.posix.extname(name));
      const bare = /^s(?:0{1,3}e\d{1,4}|0*[1-9]\d*)(?:v\d{1,2})?(?:\s+(?:\[[^\]]*\]|\([^\)]*\)))*$/i.test(stem);
      if (!bare && !matchesTrustedReleaseTitle(stem, ...titles)) return name;
      fileSpecials.add(number);
      return shortSpecialCoordinate(name)?.masked ?? name;
    });
    const titleCoordinate = releaseTitle === undefined ? null :
      shortSpecialCoordinate(releaseTitle, { releaseTitle: true });
    const acceptsTitleSpecial = titleCoordinate && specialTargets.has(titleCoordinate.number) &&
      matchesTrustedReleaseTitle(releaseTitle, ...titles) &&
      (titleOnly || fileSpecials.has(titleCoordinate.number));
    coordinateNames = [...(releaseTitle === undefined ? [] : [
      acceptsTitleSpecial ? titleCoordinate.masked : releaseTitle,
    ]), ...checkedFiles];
  }
  const aliasSeasons = new Set(titles.map(titleSeason).filter(Boolean));
  // Conflicting aliases must not erase explicit canonical negative evidence.
  const namedSeason = titleSeason(requestedTitle) ??
    (aliasSeasons.size === 1 ? [...aliasSeasons][0] : null);
  const hasPrequel = related.items.some((item) =>
    item.relation?.toLowerCase() === 'prequel');
  const hasSequel = related.items.some((item) =>
    item.relation?.toLowerCase() === 'sequel');
  // Some indexers label a separately catalogued sequel S02 under the first
  // installment's name. Episode numbers alone must not cross that boundary.
  if (compareSeasons && coordinateNames.some((name) => releaseSeasons(name, titles).some((season) =>
    (namedSeason !== null && season !== namedSeason) ||
    (namedSeason === null && season > 1 && !hasPrequel && hasSequel)))) {
    return held('related_installment_mismatch');
  }
  if (related.items.some((item) => {
    const variants = [item.title, ...(item.aliases ?? [])]
      .flatMap(relatedTitleVariants);
    const contrary = registryProbe ? variants.filter(variant => editionSuffix.test(variant) ||
      !titles.some(title => sharedNameKey(title) === sharedNameKey(variant))) : variants;
    return (registryProbe || variants.every((title) =>
      !matchesTrustedReleaseTitle(requestedTitle, title))) &&
      names.some((name) => matchesTrustedReleaseTitle(name, ...contrary));
  })) {
    return held('related_installment_mismatch');
  }
  if (indirectInstallments.length) {
    const labels = [...(releaseTitle === undefined ? [] : [releaseTitle]),
      ...(fileNames ?? []).map(name => path.posix.basename(name, path.posix.extname(name)))];
    const ownTitles = titles.map(exactTitleWords);
    const otherTitles = indirectInstallments.map(item => exactTitleWords(item.title))
      .filter(other => !ownTitles.some(own => own.join(' ') === other.join(' ')));
    if (otherTitles.some(other => labels.some(label => namesInstallment(label, other) &&
      !ownTitles.some(own => own.length > other.length && namesInstallment(label, own))))) {
      return held('related_installment_mismatch');
    }
  }
  return { state: 'related_title_clear' };
}

// A short S-number may also describe a separate unwanted Special. Its
// preflight and final metainfo plans must both exclude the entire file.
// Require an independent full-episode filename prediction before removing
// only that token from the season guard. Candidate-title and start checks
// never use this path.
export async function checkRelatedPackInstallment(evidence, { detail, requestedEpisodeIds,
  plan, offlineLookup, offlineCache, maxElapsedMs } = {}) {
  const original = checkRelatedInstallment(evidence);
  if (original.reason !== 'related_installment_mismatch' ||
      typeof offlineLookup !== 'function' || plan?.state !== 'planned_targets' ||
      !plan.excludedVideoNames?.length || !evidence.specialTargets?.size) return original;
  const selectedIds = new Set(evidence.specialTargets.values());
  if (!plan.episodeIds.some(id => selectedIds.has(id))) return original;

  const requested = new Set(requestedEpisodeIds);
  const unselectedIds = detail.episodes.filter(episode => !requested.has(episode.id)).map(episode => episode.id);
  const targets = requestedSpecialTargets(detail, evidence.anidbId, unselectedIds);
  const titleNames = [evidence.requestedTitle, ...(evidence.requestedAliases ?? [])];
  const excludedSpecials = new Map();
  for (const name of plan.excludedVideoNames) {
    if (!evidence.fileNames.includes(name) || torrentFileKind(name) !== 'video' ||
        plan.plannedFiles.some(file => file.name === name)) continue;
    const coordinate = shortSpecialCoordinate(name);
    const filename = path.posix.basename(name);
    const stem = path.posix.basename(filename, path.posix.extname(filename));
    if (!coordinate || !targets.has(coordinate.number) || filename.length > 255 ||
        !matchesTrustedReleaseTitle(stem, ...titleNames)) continue;
    excludedSpecials.set(name, coordinate.number);
  }
  if (!excludedSpecials.size || excludedSpecials.size > 20) return original;
  const checked = checkRelatedFileCoordinates(evidence, excludedSpecials);
  if (checked.state !== 'related_title_clear') return original;

  const budget = createReadDeadline(maxElapsedMs);
  for (const [name, number] of excludedSpecials) {
    const filename = path.posix.basename(name);
    let prediction = offlineCache?.get(filename);
    if (!prediction) {
      try { prediction = await budget.read(signal => offlineLookup({ filename }, signal)); }
      catch { return held('provider_unavailable'); }
      if (budget.expired) return held('metadata_reader_busy');
      if (prediction?.state === 'busy') return {state:'held',reason:'metadata_reader_busy',readerBusy:true};
      offlineCache?.set(filename, prediction);
    }
    const verified = evaluateOfflinePreview(prediction, {
      animeId: evidence.anidbId, episodeIds: [targets.get(number)], filename,
    });
    if (verified.reason === 'provider_unavailable') return held('provider_unavailable');
    if (verified.state !== 'accepted') return original;
  }
  return checked;
}
