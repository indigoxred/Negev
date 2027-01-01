import { titledEpisode } from './titled-episode.mjs';
import { fractionalEpisode } from '../web/public/release-choice-fields.mjs';
import { exclusiveSubtitleNames } from './exclusive-subtitle-names.mjs';
import { MAX_TORRENT_FILES, MAX_ACQUISITION_VIDEOS } from './torrent-file-limits.mjs';
import path from 'node:path';
import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { isOptionalClip, torrentFileKind, validTorrentFileSize } from './evaluate-stopped-manifest.mjs';
import { isStandalonePackClip } from './pack-bonus-name.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { completeFilmComponentGroups, filmComponent, numberedFilmCollection } from '../web/public/film-editions.mjs';

const held = (reason) => ({ state: 'held', reason });
export const MAX_VIDEO_BYTES = 64 * 1024 ** 3;
// Descriptor safety and selected payload are bounded independently. Only
// real, distinct regular coordinates of a completed series earn headroom.
export const packByteLimit = count => Math.max(64, Math.min(256, 3 * count)) * 1024 ** 3;
const confirmedStandaloneSpecial = Symbol('confirmedStandaloneSpecial');

export const hasExactRegularTarget = (detail, request) =>
  detail?.state === 'details' && detail.complete === false && detail.kind === 'series' &&
  detail.anidbId === request?.anidbId && request.kind === 'series' && !request.monitorFuture &&
  Number.isSafeInteger(detail.total) && detail.total > 2_000 &&
  request.episodeIds?.length === 1 && request.episodeIds[0] === detail.exactEpisodeId &&
  detail.episodes?.length === 1 && detail.episodes[0].id === detail.exactEpisodeId &&
  detail.episodes[0].type === 'Episode';
const literalTitleTokens = (value) => typeof value === 'string'
  ? value.normalize('NFKC').toLocaleLowerCase('en')
    .replace(/&/g, ' and ').replace(/×/g, ' x ')
    .match(/[\p{L}\p{N}]+/gu) ?? [] : [];
const specialClipMarker = /(?<![\p{L}\p{N}])(?:ncop|nced|op|ed|pv|trailer|teaser|(?:clean|creditless)[ ._-]+(?:opening|ending))(?:[ ._-]*\d+(?:v\d+)?)?(?![\p{L}\p{N}])/iu;
const titleTokens = (value) => literalTitleTokens(value).flatMap((token, index, all) => {
      if (token === 'season' && /^0*[1-9]\d*$/.test(all[index + 1] ?? '')) return [];
      const season = /^s0*([1-9]\d*)$/.exec(token);
      return [season ? season[1] : token];
    });
// A search hit may be unrelated despite matching episode numbers. This is
// provisional title evidence; completed bytes still need exact AniDB proof.
export const matchesTrustedReleaseTitle = (releaseTitle, ...titles) => {
  // The first bracket in a torrent name normally identifies its release
  // group. It must not establish the anime identity by itself.
  const withoutGroup = typeof releaseTitle === 'string' ?
    releaseTitle.replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u, '') : releaseTitle;
  const matches = (release, key) => {
    const compact = key.join('');
    if (compact.length < 2) return false;
    return release.includes(compact) || release.some((_, index) =>
      key.every((word, offset) => release[index + offset] === word));
  };
  const literalRelease = literalTitleTokens(withoutGroup);
  const release = titleTokens(withoutGroup);
  // A trusted name can itself end in Season. Match that literal identity
  // before a following episode number is normalized as a season annotation.
  // Explicit wrong-season coordinates remain the separate installment guard.
  return titles.some(title => matches(literalRelease, literalTitleTokens(title)) ||
    matches(release, titleTokens(title)));
};


// Retrieval only: a catalogue year may follow explicit season labels in a
// release name. This never establishes identity without independent previews.
export function matchesSeasonLabelledTitle(releaseTitle, ...titles) {
  // Exact reordered cour qualifier is only a planning hint. Both preflight
  // and dispatch still require independent filename or registration proof.
  const reordered=typeof releaseTitle==='string'&&releaseTitle.replace(
    /\b((?:19|20)\d{2})[ ._-]+Cour[ ._-]+([1-4])\b/iu,'$1 $2 Cour');
  if(reordered&&reordered!==releaseTitle&&titles.some(t=>typeof t==='string'&&
      /\((?:19|20)\d{2} [1-4] Cour\)$/iu.test(t)&&matchesTrustedReleaseTitle(reordered,t)))return true;
  const tokens = (value) => typeof value === 'string'
    ? value.normalize('NFKC').toLocaleLowerCase('en')
      .replace(/&/g, ' and ').replace(/×/g, ' x ')
      .match(/[\p{L}\p{N}]+/gu) ?? [] : [];
  const release = tokens(typeof releaseTitle === 'string' ?
    releaseTitle.replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u, '') : releaseTitle);
  return titles.some((title) => {
    if (typeof title !== 'string' || !/\((?:19|20)\d{2}\)\s*$/u.test(title)) return false;
    const key = tokens(title);
    const year = key.pop();
    if (key.join('').length < 2 || !key.every((word, index) => release[index] === word)) return false;
    let index = key.length;
    const seasons = [];
    while (index < release.length) {
      const tag = /^s(\d{1,3})$/u.exec(release[index]);
      const season = tag ? Number(tag[1]) : release[index] === 'season' &&
        /^\d{1,3}$/u.test(release[index + 1] ?? '') ? Number(release[index + 1]) : null;
      if (season === null) break;
      if (season < 1 || season > 99) return false;
      seasons.push(season);
      index += tag ? 1 : 2;
    }
    return seasons.length > 0 && new Set(seasons).size === 1 && release[index] === year;
  });
}

export function episodeNumbers(name) {
  if(fractionalEpisode(name))return null;
  const stem = path.posix.basename(name, path.posix.extname(name));
  if (/(?<!\d)\d{1,4}\s*(?:\+|&|\band\b)\s*\d{1,4}(?!\d)/iu.test(stem)) return null;
  const matches = [];
  const plainRegular = /^(0*[1-9]\d*)$/.exec(stem);
  const plainPair = /^(0*[1-9]\d*)-(0*[1-9]\d*)$/.exec(stem);
  const plainSpecial = /^s(0*[1-9]\d*)(?:v\d{1,2})?$/i.exec(stem);
  const seasonEpisodes = [...stem.matchAll(
    /(?:^|[ ._-])[Ss](\d{1,3})[Ee](\d{1,4})(?:v\d{1,2})?(?=$|[ ._-])/gi)];
  const singleEpisodes = [...stem.matchAll(
    /(?:^|[ ._-])[Ee](0*[1-9]\d{0,3})(?:v\d{1,2})?(?=$|[ ._-])/gi)];
  // A second coordinate or a range must never be treated as one episode.
  if (seasonEpisodes.length > 1 ||
      (seasonEpisodes.length > 0 &&
        (/(?:^|[ ._-])[Ee]\d{1,4}(?=$|[ ._-])/i.test(stem) ||
          /[Ss]\d{1,3}[Ee]\d{1,4}-\d{1,4}/i.test(stem)))) return null;
  for (const match of seasonEpisodes) {
    const season = Number(match[1]);
    const episode = Number(match[2]);
    if (season > 99 || episode < 1) return null;
    matches.push({ type: season === 0 ? 'Special' : 'Episode',
      digits: match[2] });
  }
  for (const match of singleEpisodes) {
    matches.push({ type: 'Episode', digits: match[1] });
  }
  if (plainRegular) matches.push({ type: 'Episode', digits: plainRegular[1] });
  if (plainPair) matches.push({ type: 'Episode', digits: plainPair[1], endDigits: plainPair[2] });
  if (plainSpecial) matches.push({ type: 'Special', digits: plainSpecial[1] });
  for (const match of stem.matchAll(/(?:^|\s)-\s+(0*[1-9]\d*)(?:_?v\d{1,2})?(?=\s|$)/gi)) {
    matches.push({ type: 'Episode', digits: match[1] });
  }
  for (const match of stem.matchAll(/(?:^|\s)-\s+(0*[1-9]\d*)-(0*[1-9]\d*)(?=\s|$)/g)) {
    matches.push({ type: 'Episode', digits: match[1], endDigits: match[2] });
  }
  for (const match of stem.matchAll(/(?:^|\s)-\s+s(0*[1-9]\d*)(?:v\d{1,2})?(?=\s|$)/gi)) {
    matches.push({ type: 'Special', digits: match[1] });
  }
  // Older DVD releases often put the episode immediately before a bracketed
  // source tag and CRC32, e.g. Show_01_[DVD][4BD6D6B5]. Do not treat a
  // bare underscore number or a release year as an episode coordinate.
  for (const match of stem.matchAll(/_(0*[1-9]\d{0,3})_(?=\[(?:DVD|BD|WEB|1080p|720p)\])/gi)) {
    matches.push({ type: 'Episode', digits: match[1] });
  }
  // Some packs keep the title delimiter but replace both spaces with underscores.
  // Require a media tag so a bare underscore number remains unnumbered.
  for (const match of stem.matchAll(/_-_(0*[1-9]\d{0,2})(?:v\d{1,2})?_(?=\((?:\d{1,2}bit_)?(?:(?:DVD|BD|WEB)(?:(?:480|576|720|1080|2160)p)?|(?:720|1080)p)(?=[ ._)-]|$))/gi)) {
    matches.push({ type: 'Episode', digits: match[1] });
  }
  const checksumEpisode = /_ep(0*[1-9]\d{0,2})_\([a-f0-9]{8}\)$/iu.exec(stem);
  if (checksumEpisode) {
    const context = path.posix.join(path.posix.dirname(name), stem.slice(0, checksumEpisode.index));
    if (/(?<![\p{L}\p{N}])(?:ep?\d+|s\d+e\d+)(?![\p{L}\p{N}])/iu.test(context)) return null;
    if (!/(?<![\p{L}\p{N}])(?:s\d+|ovas?|oads?|onas?|specials?|extras?|credits?|trailers?|ncop\d*|nced\d*)(?![\p{L}\p{N}])/iu.test(context))
      matches.push({ type: 'Episode', digits: checksumEpisode[1] });
  }
  // Complete season packs also use a space before the source tag, e.g.
  // Show 01 [BD 1080p]. The source tag keeps a year in a title from becoming
  // episode evidence.
  for (const match of stem.matchAll(/(?:^|\s)(0*[1-9]\d{0,2})\s+(?=\[(?:DVD|BD|WEB|1080p|720p)\b)/gi)) {
    matches.push({ type: 'Episode', digits: match[1] });
  }
  if (matches.length === 0) {
    // A title-only one-off can be planned provisionally, but an explicit
    // episode coordinate in a format we do not parse must stay ambiguous.
    return /[Ss]\d{1,3}[Ee]\d{1,4}|(?:^|[ ._-])[Ee]\d{1,4}(?=$|[ ._-])/i.test(stem)
      ? null : { type: 'Unnumbered', numbers: [] };
  }
  // An explicit coordinate outside the ordinary delimiters is still
  // conflicting evidence when the filename already names a target.
  const allCoordinates = [...stem.matchAll(
    /(?<![\p{L}\p{N}])(?:s\d{1,3})?e\d{1,4}(?:v\d{1,2})?(?=$|[^\p{L}\p{N}])/giu)];
  if (allCoordinates.length !== seasonEpisodes.length + singleEpisodes.length) return null;
  const distinct = [...new Map(matches.map((match) => [
    `${match.type}:${match.digits}:${match.endDigits ?? ''}`, match,
  ])).values()];
  if (distinct.length !== 1 || !Number.isSafeInteger(Number(distinct[0].digits))) return null;
  const match = distinct[0];
  const start = Number(match.digits);
  if (!match.endDigits) return { type: match.type, numbers: [start] };
  const end = Number(match.endDigits);
  if (!Number.isSafeInteger(end) || end !== start + 1) return null;
  return { type: match.type, numbers: [start, end] };
}

export function inspectStorySpecialName(name, ...trustedTitles) {
  if (torrentFileKind(name) !== 'video' || name.includes(':')) return null;
  const stem = name.slice(0, -path.posix.extname(name).length);
  const basename = path.posix.basename(stem);
  const seasonZero = /(?<![\p{L}\p{N}])s0{1,3}e(0*[1-9]\d{0,3})(?:v\d{1,2})?(?![\p{L}\p{N}])/iu.exec(stem);
  const short = /(?:^|(?<=\s-\s))s(0*[1-9]\d{0,3})(?:v\d{1,2})?(?=\s|$)/i.exec(basename);
  const labelled = /(?<![\p{L}\p{N}])(?:ova|oad|special|sp)[ ._-]*0*([1-9]\d{0,3})(?:v\d{1,2})?(?![\p{L}\p{N}])/iu.exec(basename);
  const special = seasonZero ?? short ?? labelled;
  if (!special) return specialClipMarker.test(stem) ? { state: 'clip' } : null;
  const marker = seasonZero ? 'season-zero' : short ? 'short' : 'labelled';
  const offset = seasonZero ? special.index : stem.length - basename.length + special.index;
  const title = stem.slice(stem.length - basename.length, offset).trim();
  const number = Number(special[1]);
  const prefix = stem.slice(stem.length - basename.length, offset);
  const group = /^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u.exec(prefix)?.[0] ?? '';
  const titleKey = literalTitleTokens(prefix.slice(group.length)).join(' ');
  const trustedKeys = new Set(trustedTitles.map(name => literalTitleTokens(name).join(' '))
    .filter(key => key.length >= 2));
  const knownTitle = trustedKeys.has(titleKey);
  // Only a full trusted title can explain a marker-like word. Keep every
  // other directory, the release group, and the suffix in the clip scan.
  const directory = stem.slice(0, stem.length - basename.length);
  const before = knownTitle ? stem.slice(0, stem.length - basename.length) + group
    : stem.slice(0, offset);
  const remnant = (before + ' ' + stem.slice(offset + special[0].length))
    .replace(/(?<![\p{L}\p{N}])([1-9]\d{2,4})[x×]([1-9]\d{2,4})(?![\p{L}\p{N}])/giu,
      (match, width, height) => +width >= 320 && +width <= 16_384 &&
        +height >= 200 && +height <= 16_384 ? ' ' : match);
  const clipDirectory = directory.split('/').map(part => {
    const group = /^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u.exec(part)?.[0] ?? '';
    const title = part.slice(group.length)
      .replace(/(?:\s*\[(?:\d{3,4}p|BD|Blu-?ray|WEB(?:-DL)?|x26[45]|HEVC|AV1|FLAC|AAC)\])+\s*$/iu, '');
    // Remove only an exact known title; retain the group and any marker-like suffix.
    if (trustedKeys.has(literalTitleTokens(part).join(' '))) return '';
    return trustedKeys.has(literalTitleTokens(title).join(' ')) ? group : part;
  }).join('/');
  const clipContext = clipDirectory + before.slice(directory.length) + ' ' + stem.slice(offset + special[0].length);
  const conflictingCoordinate = /(?<![\p{L}\p{N}])(?:s\d+[ ._-]*e\d+|e\d+|\d+x\d+|(?:ova|oad|special|sp|ep|episode)[ ._-]*\d+)(?:v\d+)?(?![\p{L}\p{N}])/iu;
  // A season folder can describe the enclosing installment. An extra short
  // S-number in the filename itself still contradicts the exact coordinate.
  const conflictingShort = /(?<![\p{L}\p{N}])s\d+(?:v\d+)?(?![\p{L}\p{N}])/iu
    .test(path.posix.basename(remnant));
  const otherNumber = /(?:\s-\s+|[[\(]\s*)\d{1,3}(?:v\d{1,2})?(?=$|[\s\]\)_.-])/iu;
  const range = /^[ ._]*(?:[-–+&]|and\b)[ ._]*\d/iu.test(stem.slice(offset + special[0].length));
  const parsed = marker === 'labelled' ? null : episodeNumbers(name);
  if ((marker !== 'labelled' && (parsed?.type !== 'Special' || parsed.numbers[0] !== number)) ||
      offset <= stem.lastIndexOf('/') || conflictingCoordinate.test(remnant) || conflictingShort ||
      specialClipMarker.test(clipContext) || otherNumber.test(remnant) || range) {
    return { state: 'ambiguous', marker, title };
  }
  return { state: 'numbered', number, marker, title };
}

// A complete pack can establish an episode coordinate from its file set.
// Constant title, season, year, and resolution numbers do not vary across
// files; the single position covering every requested regular number does.
// This is never used for one-file guesses or a partly numbered season.
function completePackNumbers(files, wantedNumbers, { allowAbsolute = false } = {}) {
  if (files.length < 2 || files.length !== wantedNumbers.size) return null;
  const tokens = files.map((file) => {
    // A bracketed hexadecimal checksum varies per file but is not episode
    // numbering. Keep short [01] coordinates and source tags in the scan.
    const stem = path.posix.basename(file.name, path.posix.extname(file.name))
      .replace(/\[[0-9a-f]{7,16}\]/giu, '');
    if (/(?<!\d)\d{1,4}\s*[-–]\s*\d{1,4}(?!\d)/u.test(stem)) return null;
    return [...stem.matchAll(/(?<!\d)0*([1-9]\d{0,3})(?!\d)/gu)]
      .map((match) => Number(match[1]));
  });
  if (tokens.some((row) => !row || row.length !== tokens[0].length)) return null;
  const varying = [];
  for (let index = 0; index < tokens[0].length; index++) {
    const numbers = tokens.map((row) => row[index]);
    if (new Set(numbers).size > 1) varying.push(numbers);
  }
  if (varying.length > 1) return { state: 'ambiguous' };
  if (varying.length !== 1 || new Set(varying[0]).size !== files.length) return null;
  const sourceNumbers = varying[0];
  if (sourceNumbers.every((number) => wantedNumbers.has(number))) {
    return { state: 'mapped', numbers: sourceNumbers };
  }
  if (!allowAbsolute) return null;
  const ordered = [...sourceNumbers].sort((a, b) => a - b);
  const wanted = [...wantedNumbers].sort((a, b) => a - b);
  // Only a full 1..N installment and a disjoint contiguous absolute run.
  // Never shift a subset, a partly overlapping run, or conflicting explicit
  // coordinates. This is provisional scope evidence, not file identity proof.
  if (!wanted.every((number, index) => number === index + 1) ||
      ordered[0] <= wanted.at(-1) ||
      !ordered.every((number, index) => number === ordered[0] + index) ||
      files.some((file, index) => {
        const parsed = episodeNumbers(file.name);
        return parsed?.type !== 'Episode' || parsed.numbers.length !== 1 ||
          parsed.numbers[0] !== sourceNumbers[index];
      })) return null;
  return { state: 'mapped', sourceNumbers,
    numbers: sourceNumbers.map((number) => number - ordered[0] + 1) };
}

export async function planWithStandaloneSpecialPrediction(input, offlineLookup, offlineCache) {
  const plan = planTorrentTargets(input);
  if (plan.reason !== 'ambiguous_or_unrequested_video' || typeof offlineLookup !== 'function' ||
      input.request.kind !== 'series' || input.request.episodeIds.length !== 1) return plan;
  const [episodeId] = input.request.episodeIds;
  const episode = input.detail.episodes.find(entry => entry.id === episodeId && entry.type === 'Special');
  if (!episode) return plan;
  const videos = input.prepared.files.filter(file => torrentFileKind(file.name) === 'video' &&
    !isStandalonePackClip(file.name));
  const numbered = videos.map(file => ({ file,
    marker: inspectStorySpecialName(file.name, input.detail.title, input.trustedTitle) }))
    .filter(({ marker }) => marker?.state === 'numbered' && marker.marker === 'labelled' &&
      marker.number === episode.number);
  if (numbered.length !== 1 && (numbered.length > 1 || videos.length !== 1)) return plan;
  const { file, marker } = numbered[0] ?? { file: videos[0],
    marker: inspectStorySpecialName(videos[0].name, input.detail.title, input.trustedTitle) };
  const filename = path.posix.basename(file.name);
  if (filename.length > 255) return plan;
  const generic = !marker && /^(.*?)[ ._-]+special(?:[ ._]+(?:DVD|BD|WEB|720p|1080p)|[ ._]*[[\(]|$)/iu
    .exec(path.posix.basename(filename, path.posix.extname(filename)));
  if (!generic && (marker?.state !== 'numbered' || marker.marker !== 'labelled' ||
      marker.number !== episode.number)) return plan;
  const label = generic?.[1] ?? marker.title;
  const labelNumber = episodeNumbers(`${label}.mkv`);
  const labelWords = literalTitleTokens(label.replace(/^\s*\[[^\]\r\n]{1,120}\]\s*(?=\S)/u, '')).join(' ');
  const exactTitle = [input.detail.title, input.trustedTitle].some(title => literalTitleTokens(title).join(' ') === labelWords);
  if (!matchesTrustedReleaseTitle(label, input.detail.title, input.trustedTitle) ||
      (generic ? !exactTitle : !exactTitle && labelNumber?.type !== 'Unnumbered')) return plan;
  let evidence = offlineCache?.get(filename);
  if (!evidence) {
    try { evidence = await offlineLookup({ filename }); }
    catch { return held('provider_unavailable'); }
    if (evidence?.state === 'busy') return {state:'held',reason:'metadata_reader_busy',readerBusy:true};
    offlineCache?.set(filename, evidence);
  }
  const check = evaluateOfflinePreview(evidence, { animeId: input.request.anidbId, episodeIds: [episodeId], filename });
  if (check.reason === 'provider_unavailable') return held('provider_unavailable');
  if (check.state !== 'accepted') return check.state === 'rejected' ? held('shoko_preview_wrong_identity') : plan;
  return planTorrentTargets({ ...input, [confirmedStandaloneSpecial]: { name: file.name, episodeId } });
}

// Provisional filename-to-AniDB episode mapping. A successful plan permits
// only a stopped candidate reservation; it never proves registered video bytes.
// A franchise alias and a regular season coordinate can name an entirely
// different work. Short works can still use those coordinates when the file
// carries the full work title or independent evidence verifies its identity.
export function shortWorkSeasonCoordinateFiles(detail, files, releaseTitle = '') {
  if (!['OVA', 'OAD', 'ONA', 'Web', 'Special', 'TV Special'].includes(detail.format)) return [];
  const regularCoordinate = /(?<![\p{L}\p{N}])s0*[1-9]\d{0,2}[ ._-]*e\d{1,4}(?:v\d{1,2})?(?![\p{L}\p{N}])/iu;
  const seasonLabel = /(?<![\p{L}\p{N}])(?:season[ ._-]+0*[1-9]\d{0,2}|0*[1-9]\d{0,2}(?:st|nd|rd|th)[ ._-]+season)(?![\p{L}\p{N}])/iu;
  const abbreviatedSeason = /(?<![\p{L}\p{N}])s0*[1-9]\d{0,2}(?![\p{L}\p{N}])/iu;
  const needsIdentity = (name, enclosing) => (regularCoordinate.test(name) || seasonLabel.test(name) ||
    enclosing && abbreviatedSeason.test(name)) &&
    !matchesTrustedReleaseTitle(name, detail.title);
  return files.filter(file => {
    const locations = file.name.split('/');
    const basename = locations.pop();
    // A bare S-number in the file itself can identify a Special.
    return needsIdentity(basename, false) ||
      [releaseTitle, ...locations].some(name => needsIdentity(name, true));
  });
}

export function hasReleaseEditionConflict({ detail, releaseTitle, trustedTitles = [], files }) {
  const names = [releaseTitle, ...files.map(file => path.posix.basename(file.name))]
    .map(name => String(name ?? '').replace(/^\s*\[[^\]]+\]\s*/u, ''));
  // A shared film title does not identify a separate OVA.
  if (detail.kind === 'movie') {
    const ova = /(?<![\p{L}\p{N}])(?:OVA|OAD|ONA)(?![\p{L}\p{N}])/iu;
    return ![detail.title, ...trustedTitles].some(title => ova.test(title ?? '')) &&
      names.some(name => ova.test(name));
  }
  // Only a year tied to the extra's format identifies that edition.
  const editionYear = /\s\(((?:19|20)\d{2})\)$/u.exec(detail.title)?.[1];
  if (!editionYear || !['OVA', 'OAD', 'ONA', 'Web'].includes(detail.format)) return false;
  return names.some(name => {
    const years = [...name.matchAll(/(?<![\p{L}\p{N}])(?:(19\d{2}|20\d{2})\)?[ ._-]+(?:OVA|OAD|ONA)|(?:OVA|OAD|ONA)[ ._-]+\(?(19\d{2}|20\d{2}))(?![\p{L}\p{N}])/giu)]
      .map(match => match[1] ?? match[2]);
    return years.some(year => year !== editionYear);
  });
}

const cleanFilmLabel = value => value
  .replace(/^(?:\s*\[[^\]\r\n]{1,120}\]\s*)+/u, '')
  .replace(/(?:\s*\[(?:\d{3,4}p|[a-f\d]{8})\])+\s*$/iu, '');

function planNumberedFilm({ regular, requested, videos, releaseTitle, titles, titleMatched }) {
  if (!titleMatched || requested.size !== 1 || videos.length !== 1) return held('ambiguous_movie_scope');
  const episode = regular.find(row => requested.has(row.id));
  if (!episode) return held('ambiguous_movie_scope');
  const expected = filmComponent(episode);
  const subtitle = literalTitleTokens(expected.description).join(' ');
  const parents = new Set(titles.map(title => literalTitleTokens(title).join(' ')));
  const file = videos[0];
  const fileLabel = path.posix.basename(file.name, path.posix.extname(file.name));
  for (const label of [releaseTitle, fileLabel]) {
    const actual = filmComponent({ title: cleanFilmLabel(label) });
    if (actual?.family !== 'part' || actual.number !== expected.number || actual.total !== null ||
        literalTitleTokens(actual.description).join(' ') !== subtitle ||
        (actual.edition && !parents.has(literalTitleTokens(actual.edition).join(' ')))) {
      return held('ambiguous_movie_scope');
    }
  }
  return { state: 'planned_targets', episodeIds: [episode.id],
    plannedFiles: [{ name: file.name, size: file.size, episodeIds: [episode.id] }] };
}

function planFilmParts({ regular, requested, videos, files, titles, titleMatched }) {
  if (!titleMatched) return held('release_title_mismatch');
  const editionIds = completeFilmComponentGroups(regular)
    .find(ids => [...requested].every(id => ids.includes(id)));
  if (!editionIds) return held('ambiguous_movie_scope');
  const parts = new Map(regular.filter(episode => editionIds.includes(episode.id))
    .map(episode => {
      const { edition, family, total, number } = filmComponent(episode);
      return [number, { episodeId: episode.id, edition, family, total }];
    }));
  const normalizedTitles = titles.filter(title => typeof title === 'string')
    .map(title => title.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en'));
  const plannedFiles = [];
  const excludedVideoNames = [];
  const seenParts = new Set();
  for (const file of videos) {
    const stem = cleanFilmLabel(path.posix.basename(file.name, path.posix.extname(file.name)));
    const actual = filmComponent({ title: stem });
    const part = actual && parts.get(actual.number);
    const matchesEdition = part && (part.edition === actual.edition ||
      normalizedTitles.some(title => part.edition
        ? [`${title} - ${part.edition}`, `${title} · ${part.edition}`].includes(actual.edition)
        : title === actual.edition));
    if (!matchesEdition || actual.family !== part.family || actual.total !== part.total ||
        seenParts.has(part.episodeId)) return held('ambiguous_movie_scope');
    seenParts.add(part.episodeId);
    if (requested.has(part.episodeId)) {
      plannedFiles.push({ name: file.name, size: file.size, episodeIds: [part.episodeId] });
    } else excludedVideoNames.push(file.name);
  }
  if (!plannedFiles.length) return held('no_requested_video');
  const excludedSubtitleNames = exclusiveSubtitleNames(files, excludedVideoNames,
    plannedFiles.map(file => file.name));
  return { state: 'planned_targets', episodeIds: plannedFiles.map(file => file.episodeIds[0]).sort((a, b) => a - b),
    plannedFiles, ...(excludedVideoNames.length ? { excludedVideoNames } : {}),
    ...(excludedSubtitleNames.length ? { excludedSubtitleNames } : {}) };
}

// A chapter label is useful only as a complete, consistent TV sequence.
function chapterSequence(videos, regular, titles) {
  const numbers=new Map(), extras=[], invalid={state:'ambiguous'};
  const labels=titles.filter(Boolean).map(t=>t.normalize('NFC').toLowerCase());
  if (!videos.some(file=>/^.+? - Chapter \d+ - /i.test(path.posix.basename(file.name))) ||
      !videos.every(file=>/^.+? - (Chapter|Extra) \d/i.test(path.posix.basename(file.name))))return null;
  for(const file of videos) {
    const name=path.posix.basename(file.name,path.posix.extname(file.name));
    const match=/^(.+?) - (Chapter|Extra) (\d{1,4}) - (.+)$/i.exec(name);
    if (!match || !labels.includes(match[1].normalize('NFC').toLowerCase()) ||
        !/\p{L}/u.test(match[4]) || isOptionalClip(file.name) ||
        /\b(?:ova|oad|special|movie|trailer|preview|sample|ncop|nced|credits?|op|ed|pv)(?=\W|\d|$)/i.test(match[4]) ||
        /\b(?:chapter|extra|s(?:eason)?|e(?:p(?:isode)?)?)[ ._#-]*\d|\b\d{1,3}\s*x\s*\d| - \d+(?:\b|$)/i.test(match[4].replaceAll('_',' ')))return invalid;
    if (match[2].toLowerCase()==='extra')extras.push(file.name);
    else numbers.set(file.name,Number(match[3]));
  }
  const seen=new Set(numbers.values());
  return numbers.size===regular.length && seen.size===regular.length &&
    regular.every(e=>seen.has(e.number)) ? {numbers,extras} : invalid;
}

export function planTorrentTargets({ request, detail, prepared,
  releaseTitle, trustedTitle, allowTitleMetadataVariation = false,
  [confirmedStandaloneSpecial]: specialMatch,
  today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!Number.isSafeInteger(request?.id) || request.id < 1 ||
      request.status !== 'held' ||
      !['series', 'movie'].includes(request.kind) ||
      !(isCompleteAniDbDetail(detail, request.anidbId) || hasExactRegularTarget(detail, request)) ||
      typeof detail.restricted !== 'boolean' ||
      detail.kind !== request.kind ||
      !Array.isArray(request.episodeIds) || request.episodeIds.length < 1 ||
      request.episodeIds.length > 2_000 ||
      request.episodeIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
      new Set(request.episodeIds).size !== request.episodeIds.length ||
      prepared?.state !== 'prepared_stopped' ||
      !Array.isArray(prepared.files) || prepared.files.length < 1 ||
      prepared.files.length > MAX_TORRENT_FILES) return held('invalid_planning_evidence');
  const requested = new Set(request.episodeIds);
  const titleMatched = matchesTrustedReleaseTitle(releaseTitle,
    trustedTitle, detail.title) || allowTitleMetadataVariation === true &&
    matchesSeasonLabelledTitle(releaseTitle, trustedTitle, detail.title);
  if ((trustedTitle !== undefined || releaseTitle !== undefined) &&
      !titleMatched) {
    return held('release_title_mismatch');
  }
  if (hasReleaseEditionConflict({ detail, releaseTitle, trustedTitles: [trustedTitle],
    files: prepared.files.filter(file => torrentFileKind(file?.name) === 'video') })) {
    return held('related_installment_mismatch');
  }
  const regular = detail.episodes.filter((episode) => episode.type === 'Episode');
  const detailIds = new Set(detail.episodes.map((episode) => episode.id));
  if (request.episodeIds.some((id) => !detailIds.has(id))) return held('target_missing');
  const hasRequestedSpecial = detail.episodes.some((episode) =>
    episode.type === 'Special' && requested.has(episode.id));

  const videos = [];
  const names = new Set();
  let totalBytes = 0;
  for (const file of prepared.files) {
    const kind = torrentFileKind(file?.name);
    if (!kind || !validTorrentFileSize(kind, file.size) ||
        names.has(file.name.toLowerCase())) return held('unsafe_or_unselected_file');
    names.add(file.name.toLowerCase());
    if (kind === 'video') {
      const special = inspectStorySpecialName(file.name, detail.title, trustedTitle);
      if (special?.state === 'ambiguous' && (special.marker === 'season-zero' ||
          hasRequestedSpecial && episodeNumbers(file.name)?.type !== 'Episode')) {
        return held('ambiguous_or_unrequested_video');
      }
      totalBytes += file.size;
      videos.push(file);
    }
  }
  if (videos.length < 1 || videos.length > MAX_ACQUISITION_VIDEOS ||
      !Number.isSafeInteger(totalBytes) || videos.some(file=>file.size>MAX_VIDEO_BYTES) ||
      (totalBytes > MAX_VIDEO_BYTES && (request.kind!=='series' ||
        inferReleaseState({...detail,today}).state!=='completed' ||
        totalBytes>packByteLimit(regular.length)))) {
    return held('video_budget_exceeded');
  }
  if (hasExactRegularTarget(detail, request)) {
    const [episode] = detail.episodes;
    const coordinate = videos.length === 1 ? episodeNumbers(videos[0].name) : null;
    if (coordinate?.type !== 'Episode' || coordinate.numbers.length !== 1 ||
        coordinate.numbers[0] !== episode.number) return held('ambiguous_or_unrequested_video');
    return { state: 'planned_targets', episodeIds: [episode.id],
      plannedFiles: [{ name: videos[0].name, size: videos[0].size, episodeIds: [episode.id] }] };
  }
  // The enlarged capacity is for established completed series only. Unknown
  // schedules and Airing catch-up retain the former per-attempt boundary.
  if (videos.length > 50 && (request.kind !== 'series' ||
      inferReleaseState({ ...detail, today }).state !== 'completed')) {
    return held('large_pack_requires_completed_series');
  }
  if (request.kind === 'movie') {
    if (numberedFilmCollection(regular)) {
      return planNumberedFilm({ regular, requested, videos, releaseTitle,
        titles: [trustedTitle, detail.title], titleMatched });
    }
    if (regular.some(episode => requested.has(episode.id) && filmComponent(episode))) {
      return planFilmParts({ regular, requested, videos, files: prepared.files,
        titles: [trustedTitle, detail.title], titleMatched });
    }
    if (videos.length !== 1 || request.episodeIds.length !== 1 ||
        !regular.some((episode) => episode.id === request.episodeIds[0])) {
      return held('ambiguous_movie_scope');
    }
    return { state: 'planned_targets', episodeIds: [...request.episodeIds],
      plannedFiles: [{ name: videos[0].name, size: videos[0].size,
        episodeIds: [...request.episodeIds] }] };
  }

  const excludedVideoNames = hasRequestedSpecial ? [] : videos.filter((file) =>
    isOptionalClip(file.name)).map((file) => file.name);
  const chapters = !hasRequestedSpecial && titleMatched && regular.length>=2 &&
    ['TV Series','TV'].includes(detail.format) && (detail.episodeCount??regular.length)===regular.length &&
    inferReleaseState({...detail,today}).state==='completed'
    ? chapterSequence(videos,regular,[detail.title,trustedTitle]) : null;
  if (chapters?.state==='ambiguous') return held('ambiguous_pack_numbering');
  if (chapters) excludedVideoNames.push(...chapters.extras);
  const targetVideos = videos.filter((file) => !excludedVideoNames.includes(file.name));

  const requestedRegularNumbers = new Set(detail.episodes.filter((episode) =>
    episode.type === 'Episode' && requested.has(episode.id))
    .map((episode) => episode.number));
  const sequenceNumbers = titleMatched && targetVideos.length === regular.length
    ? new Set(regular.map(episode => episode.number)) : requestedRegularNumbers;
  const needsSequence = targetVideos.some((file) => {
    const episode = episodeNumbers(file.name);
    return episode === null || episode.type === 'Unnumbered';
  });
  const allowAbsolute = titleMatched && regular.length === sequenceNumbers.size &&
    targetVideos.every((file) => {
      const parsed = episodeNumbers(file.name);
      return parsed?.type === 'Episode' && parsed.numbers.length === 1 &&
        !sequenceNumbers.has(parsed.numbers[0]);
    });
  const packSequence = chapters ? {state:'mapped',numbers:targetVideos.map(file=>chapters.numbers.get(file.name))} : hasRequestedSpecial || (!needsSequence && !allowAbsolute) ? null :
    completePackNumbers(targetVideos, sequenceNumbers, { allowAbsolute });
  if (packSequence?.state === 'ambiguous') return held('ambiguous_pack_numbering');

  const byNumber = new Map();
  for (const episode of detail.episodes.filter((item) =>
    item.type === 'Episode' || item.type === 'Special')) {
    if (!Number.isSafeInteger(episode.number) || episode.number < 1 ||
        byNumber.has(`${episode.type}:${episode.number}`)) {
      return held('ambiguous_catalogue_number');
    }
    byNumber.set(`${episode.type}:${episode.number}`, episode.id);
  }
  const plannedFiles = [];
  const targets = new Set();
  const mappedTargets = new Set();
  const trustedUnnumberedTitle = typeof trustedTitle === 'string' &&
    trustedTitle.length <= 120 && releaseTitle?.length <= 500 &&
    titleMatched;
  const soleUnnumberedTarget = targetVideos.length === 1 &&
    request.episodeIds.length === 1 && regular.length === 1 &&
    regular[0].id === request.episodeIds[0] && trustedUnnumberedTitle
    ? regular[0].id : null;
  for (const [index, file] of targetVideos.entries()) {
    const anchor=titleMatched && !chapters && titledEpisode(releaseTitle,prepared.files);
    const episode = anchor ? {type:'Episode',numbers:[anchor.episode]} : chapters ? {type:'Episode',numbers:[chapters.numbers.get(file.name)]} : episodeNumbers(file.name);
    if (hasRequestedSpecial && titleMatched && episode?.type === 'Unnumbered' &&
        isStandalonePackClip(file.name)) {
      excludedVideoNames.push(file.name);
      continue;
    }
    const inferred = packSequence?.state === 'mapped' ? packSequence.numbers[index] : null;
    if (inferred !== null && episode === null) return held('ambiguous_pack_numbering');
    if (inferred !== null && episode?.type !== 'Unnumbered' &&
        (episode.type !== 'Episode' || episode.numbers.length !== 1 ||
          episode.numbers[0] !== (packSequence.sourceNumbers?.[index] ?? inferred))) {
      return held('ambiguous_pack_numbering');
    }
    const ids = specialMatch?.name === file.name ? [specialMatch.episodeId] :
      inferred !== null ? [byNumber.get(`Episode:${inferred}`)] :
      episode?.type === 'Unnumbered' && soleUnnumberedTarget
      ? [soleUnnumberedTarget]
      : episode?.type === 'Unnumbered' ? null
        : episode?.numbers.map((number) => byNumber.get(`${episode.type}:${number}`));
    if (!ids || ids.length === 0 || ids.some((id) =>
      !id || mappedTargets.has(id))) {
      return held('ambiguous_or_unrequested_video');
    }
    for (const id of ids) mappedTargets.add(id);
    if (ids.some(id => !requested.has(id))) {
      // A physical file can be excluded as a whole. A file containing both a
      // wanted and an excluded episode cannot be split and remains held.
      if (!titleMatched || ids.some(id => requested.has(id)) ||
          (inferred === null && episode?.type !== 'Episode' &&
            !(hasRequestedSpecial && episode?.type === 'Special'))) {
        return held('ambiguous_or_unrequested_video');
      }
      excludedVideoNames.push(file.name);
      continue;
    }
    for (const id of ids) targets.add(id);
    plannedFiles.push({ name: file.name, size: file.size, episodeIds: ids });
  }
  if (plannedFiles.length === 0) return held('no_requested_video');
  if (totalBytes > MAX_VIDEO_BYTES) {
    const count = ids => new Set(regular.filter(e=>ids.has(e.id)).map(e=>e.id)).size;
    if (totalBytes > packByteLimit(count(mappedTargets)) ||
        plannedFiles.reduce((n,f)=>n+f.size,0) > packByteLimit(count(targets))) {
      return held('video_budget_exceeded');
    }
  }
  const excludedSubtitleNames = exclusiveSubtitleNames(prepared.files, excludedVideoNames,
    plannedFiles.map(file => file.name));
  return { state: 'planned_targets',
    episodeIds: [...targets].sort((a, b) => a - b), plannedFiles,
    ...(packSequence?.sourceNumbers ? { numberingEvidence: 'complete_absolute_sequence',
      absoluteOffset: Math.min(...packSequence.sourceNumbers) - 1 } :
      packSequence?.state === 'mapped' ? { numberingEvidence: 'complete_regular_sequence' } : {}),
    ...(excludedVideoNames.length ? { excludedVideoNames } : {}),
    ...(excludedSubtitleNames.length ? { excludedSubtitleNames } : {}) };
}

// Check full descriptor coverage without expanding the authorized selection.
// Used both for ranking and again on freshly retrieved metainfo before Add.
export function coversRegularSeason(input, plan, allowExpansion) {
  if (plan?.state !== 'planned_targets') return false;
  const {detail, request, prepared} = input;
  const ids = detail.episodes.filter(e=>e.type==='Episode').map(e=>e.id);
  if (ids.length < 2 || (detail.episodeCount && ids.length !== detail.episodeCount) ||
      !request.episodeIds.every(id=>ids.includes(id))) return false;
  const covers = p => p.state === 'planned_targets' && ids.every(id=>p.episodeIds.includes(id));
  if (covers(plan) || plan.completeSeason === true) return true;
  if (!allowExpansion || prepared.files.length < ids.length) return false;
  const full = planTorrentTargets({...input,request:{...request,episodeIds:ids}});
  return covers(full) && plan.plannedFiles.every(f=>full.plannedFiles.some(g=>
    g.name===f.name && g.size===f.size && JSON.stringify(g.episodeIds)===JSON.stringify(f.episodeIds)));
}
