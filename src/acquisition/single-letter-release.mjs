import path from 'node:path';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { torrentFileKind, validTorrentFileSize } from './evaluate-stopped-manifest.mjs';
import { MAX_VIDEO_BYTES } from './plan-torrent-targets.mjs';
import { trustedSingleLetterTitle, trustedTargetedQuery } from './trusted-release-queries.mjs';

const held = reason => ({ state: 'held', reason });
const titleAndEpisode = /^(?:\s*\[[^\]\r\n]{1,120}\]\s*)?(\p{L})(?:[ ._]+(?:-[ ._]+)?|[ ._]*-[ ._]*)(?:(?:s0*1[ ._-]*)?e)?(0*[1-9]\d{0,3})(?:v[1-9]\d?)?(?=$|[ ._[(])(.*)$/iu;
const mediaTag = /^(?:[1-9]\d{2,3}p|[1-9]\d{2,3}x[1-9]\d{2,3}|[a-f\d]{8}|(?:8|10|12)bit|web|dl|webrip|bluray|bdrip|bd|h26[45]|x26[45]|hevc|av1|aac|flac)$/i;
const sameLetter = (left, right) => left.toLocaleLowerCase('en') === right.toLocaleLowerCase('en');

// A one-letter name has no safe token-only match. The name itself must be
// at the front, with an exact regular coordinate and only media tags after it.
export function singleLetterEpisodeNumber(name, title) {
  if (typeof name !== 'string' || name.length > 500 || typeof title !== 'string') return null;
  const listing = name.trim();
  const extension = torrentFileKind(listing) === 'video' ? path.posix.extname(listing) : '';
  return parseCoordinate(extension ? listing.slice(0, -extension.length) : listing, title);
}

function parseCoordinate(name, title) {
  const match = titleAndEpisode.exec(name);
  if (!match || !sameLetter(match[1], title)) return null;
  const suffix = match[3];
  return /^[\w\s.()\[\]-]*$/u.test(suffix) &&
    (suffix.match(/[a-z\d]+/gi) ?? []).every(tag => mediaTag.test(tag)) ? Number(match[2]) : null;
}

export function singleLetterReleaseTarget(detail, request, aliases, candidateTitle) {
  const title = trustedSingleLetterTitle(detail.title, aliases);
  if (!title || request.kind !== 'series') return null;
  const number = singleLetterEpisodeNumber(candidateTitle, title);
  const matches = detail.episodes.filter(episode => episode.type === 'Episode' && episode.number === number);
  return matches.length === 1 && request.episodeIds.includes(matches[0].id)
    ? { title, episode: matches[0], query: trustedTargetedQuery(title, aliases, number) } : null;
}

export function matchesSingleLetterFile(name, title, number) {
  if (torrentFileKind(name) !== 'video') return false;
  const directories = name.split('/');
  const filename = directories.pop();
  return parseCoordinate(path.posix.basename(filename, path.posix.extname(filename)).trim(), title) === number &&
    directories.every(part => sameLetter(part, title) || parseCoordinate(part.trim(), title) === number);
}

export function planSingleLetterEpisode(target, files) {
  if (files.some(file => {
    const kind = torrentFileKind(file?.name);
    return !kind || !validTorrentFileSize(kind, file.size);
  })) return held('unsafe_or_unselected_file');
  const videos = files.filter(file => torrentFileKind(file.name) === 'video');
  if (videos.length !== 1 || !matchesSingleLetterFile(videos[0].name, target.title, target.episode.number)) {
    return held('ambiguous_or_unrequested_video');
  }
  const { name, size } = videos[0];
  if (size > MAX_VIDEO_BYTES) return held('video_budget_exceeded');
  const episodeIds = [target.episode.id];
  return { state: 'planned_targets', episodeIds, plannedFiles: [{ name, size, episodeIds }] };
}

export async function verifySingleLetterEpisode(offlineLookup, anidbId, file) {
  if (!Number.isSafeInteger(file.size) || file.size > MAX_VIDEO_BYTES || file.size < 1) return held('video_budget_exceeded');
  if (!offlineLookup) return held('release_title_mismatch');
  const filename = path.posix.basename(file.name);
  let evidence;
  try { evidence = await offlineLookup({ filename }); }
  catch { return held('provider_unavailable'); }
  const result = evaluateOfflinePreview(evidence, { animeId: anidbId, episodeIds: file.episodeIds, filename });
  if (result.state === 'accepted') return null;
  return held(result.reason === 'provider_unavailable' ? 'provider_unavailable' :
    result.state === 'rejected' ? 'shoko_preview_wrong_identity' : 'release_title_mismatch');
}
