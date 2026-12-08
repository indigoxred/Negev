import { createHash } from 'node:crypto';
import path from 'node:path';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { episodeNumbers } from './plan-torrent-targets.mjs';
import { subtitleAssociatedWithVideo } from './exclusive-subtitle-names.mjs';

export const DEFAULT_PUBLISHED_NAME_BYTES = 230;
// Installed Unraid Mover reserves eight bytes from NAME_MAX (255).
export const MAX_PUBLISHED_NAME_BYTES = 247;
export const MIN_PUBLISHED_NAME_BYTES = 64;
export const validPublishedNameLimit = value => Number.isInteger(value) &&
  value >= MIN_PUBLISHED_NAME_BYTES && value <= MAX_PUBLISHED_NAME_BYTES;
export const publishedFileName = file => file.publishedName ?? file.name;

const bytes = value => Buffer.byteLength(value, 'utf8');
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const coordinateTokens = /(?<![\p{L}\p{N}])(?:s\d{1,3}e\d{1,4}(?:v\d{1,2})?(?:[-–]e?\d{1,4})?|e\d{1,4}(?:v\d{1,2})?|(?:special|episode|ova|oad|ona|sp)[ ._-]*\d{1,4}|s\d{1,4})(?![\p{L}\p{N}])/giu;
const editionTokens = /(?<![\p{L}\p{N}])(?:director(?:'s|s)?[ ._-]+cut|extended[ ._-]+edition|theatrical[ ._-]+cut|uncut|unrated|remastered|(?:season|part|cour)[ ._-]+(?:\d{1,3}|i{1,3}|iv|v)|\d{1,3}(?:st|nd|rd|th)[ ._-]+season|s\d{1,3}|(?:19|20)\d{2})(?![\p{L}\p{N}])/giu;

function prefix(value, limit) {
  let text = '', used = 0;
  for (const { segment } of segmenter.segment(value)) {
    const size = bytes(segment);
    if (used + size > limit) break;
    text += segment;
    used += size;
  }
  return text.trimEnd().replace(/[ ._-]+$/u, '');
}

function shortenedStem(name, limit) {
  const { name: stem, ext, dir } = path.posix.parse(name);
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 24);
  const coordinates = [...stem.matchAll(coordinateTokens), ...stem.matchAll(
    /-\s+\d{1,4}(?:-\d{1,4}|v\d{1,2})?(?=\s|$)/giu)];
  const editions = [...stem.matchAll(editionTokens)].filter(match =>
    !coordinates.some(coordinate => coordinate.index === match.index));
  const hashes = [...stem.matchAll(/(?:\[[0-9a-f]{8}\]|\([0-9a-f]{8}\))/giu)];
  const markers = [...coordinates, ...editions, ...hashes].sort((a, b) => a.index - b.index);
  const tags = list => list.map(match => ' ' + match[0]).join('');
  const suffix = ' [negev-' + digest + ']';
  const headBudget = limit - bytes(tags(markers) + suffix);
  if (headBudget < 8) return null;
  const head = prefix(stem, headBudget);
  // A clipped marker could be read as a new episode number. Keep the whole
  // token in the suffix and remove its partly included prefix.
  const crossing = markers.find(match => match.index < head.length && match.index + match[0].length > head.length);
  const clean = crossing ? prefix(stem.slice(0, crossing.index), headBudget) : head;
  const result = clean + tags(markers.filter(match => match.index + match[0].length > clean.length)) + suffix;
  return clean && bytes(result) <= limit &&
    JSON.stringify(episodeNumbers(name)) === JSON.stringify(episodeNumbers(path.posix.join(dir, result + ext)))
    ? result : null;
}

export function validPublishedNames(files) {
  const physical = new Set();
  const directories = new Set();
  for (const file of files) {
    const name = publishedFileName(file);
    const kind = torrentFileKind(file.name);
    if (typeof name !== 'string' || !['video', 'subtitle'].includes(kind)) return false;
    if (file.publishedName !== undefined && (name === file.name ||
        torrentFileKind(name) !== kind ||
        path.posix.dirname(name) !== path.posix.dirname(file.name) ||
        path.posix.extname(name) !== path.posix.extname(file.name) ||
        bytes(path.posix.basename(name)) > MAX_PUBLISHED_NAME_BYTES)) return false;
    const key = name.toLowerCase();
    if (physical.has(key) || directories.has(key)) return false;
    for (let parent = path.posix.dirname(key); parent !== '.'; parent = path.posix.dirname(parent)) {
      if (physical.has(parent)) return false;
      directories.add(parent);
    }
    physical.add(key);
  }
  return true;
}

export function planPublishedNames(files, limit) {
  const videos = files.filter(file => torrentFileKind(file.name) === 'video');
  const subtitles = files.filter(file => torrentFileKind(file.name) === 'subtitle');
  const mapping = new Map();
  const associations = new Map(subtitles.map(file =>
    [file.name, videos.filter(video => subtitleAssociatedWithVideo(file.name, video.name))]));
  for (const video of videos) {
    const source = path.posix.parse(video.name);
    const members = [{ file: video, tail: source.ext }, ...subtitles
      .filter(file => associations.get(file.name).includes(video))
      .map(file => ({ file, tail: path.posix.basename(file.name).slice(source.name.length) }))];
    if (members.every(({ file }) => bytes(path.posix.basename(file.name)) <= limit)) continue;
    if (members.slice(1).some(({ file }) => associations.get(file.name).length !== 1)) return null;
    const stem = shortenedStem(video.name, limit - Math.max(...members.map(member => bytes(member.tail))));
    if (!stem) return null;
    for (const { file, tail } of members) mapping.set(file.name,
      path.posix.join(path.posix.dirname(file.name), stem + tail));
  }
  for (const file of subtitles) {
    if (!mapping.has(file.name) && bytes(path.posix.basename(file.name)) > limit) {
      // Keep complete language/forced qualifiers on associated subtitles.
      // A long unassociated name is unsafe to guess at.
      return null;
    }
  }
  const proposed = files.map(file => mapping.has(file.name)
    ? { ...file, publishedName: mapping.get(file.name) } : file);
  return validPublishedNames(proposed) ? proposed : null;
}
