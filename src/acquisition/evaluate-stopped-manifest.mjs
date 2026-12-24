import { MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import path from 'node:path';
import { isPackBonusVideo, labelledClip } from './pack-bonus-name.mjs';
import { matchesStagingSavePath } from './staging-save-path.mjs';

const STOPPED_STATES = new Set(['stoppedDL', 'pausedDL']);
const VIDEO = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.webm', '.ts']);
const SUBTITLE = new Set(['.srt', '.ass', '.ssa', '.vtt']);
const PASSIVE_EXCLUDED = new Set(['.txt', '.nfo', '.md5', '.jpg', '.jpeg', '.png', '.webp']);
const soundtrackDirectory = /^(?:CD(?:[ _-]?\d{1,2})?|OST|Soundtracks?)$/i;
const held = (reason) => ({ state: 'held', reason });

function safeName(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') ||
      /^[a-z]:/i.test(name) || (process.platform === 'win32' && name.includes(':')) ||
      /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      path.posix.isAbsolute(name)) return false;
  return name.split('/').every((part) => part && part !== '.' && part !== '..' &&
    !part.endsWith('.') && !part.endsWith(' '));
}

// Shared extension and path policy for both the stopped and completed gates.
export function torrentFileKind(name) {
  if (!safeName(name)) return null;
  const extension = path.posix.extname(name).toLowerCase();
  if (VIDEO.has(extension)) return 'video';
  if (SUBTITLE.has(extension)) return 'subtitle';
  if (PASSIVE_EXCLUDED.has(extension)) return 'passive';
  if (extension === '.flac' && name.split('/').slice(0, -1).some(part => soundtrackDirectory.test(part))) return 'passive';
  return null;
}

export function validTorrentFileSize(kind, size) {
  return Number.isSafeInteger(size) && (size > 0 || (size === 0 && kind === 'passive'));
}

// Only an unplanned video in an explicit top-level Specials directory or a
// standalone opening/ending clip may be excluded before qBittorrent starts.
// An explicitly requested Special stays in the file plan.
export function isOptionalClip(name) {
  if (torrentFileKind(name) !== 'video') return false;
  // A second numeric coordinate can contradict the first. Keep it in
  // the mapping step rather than silently excluding an ambiguous file.
  if (labelledClip(name) && !/(?:menu|preview|cm)[ ._-]*\d/i.test(name)) return true;
  if (/^Specials\//i.test(name)) return true;
  const stem = path.posix.basename(name, path.posix.extname(name));
  const numberedSupplement = /(?:^| - )(?:menu|preview|cm)[ ._-]+\d{1,3}(?:v\d{1,2})?$/i
    .test(stem.replace(/\s*\[[^\]]*\]\s*$/g, '').trim()) &&
    !/(?:^| - )0*[1-9]\d{0,3}(?:v\d+)?(?=$|[ ._([])/i.test(stem) &&
    !/(?<![\p{L}\p{N}])(?:s\d+|e\d+|\d+x\d+)(?![\p{L}\p{N}])/iu.test(stem);
  if (numberedSupplement && !/[Ss]\d{1,3}[Ee]\d{1,4}/.test(stem)) return true;
  const standalone = /^(?:clean|creditless)[ ._-]+(?:opening|ending)(?:[ ._-]*[0-9]+)?$/i.test(stem) ||
    /(?:^|[ ._-])(?:OP|ED)(?:[0-9]+)?(?:v[0-9]+)?(?=$|[ ._-]*\[)/i.test(stem);
  return (standalone || /(?:^|[ ._-])NC(?:OP|ED)(?:v\d+)?(?=$|[ ._-])/i.test(stem)) &&
    !/[Ss]\d{1,3}[Ee]\d{1,4}|(?:^|[ ._-])[Ee]\d{1,4}(?=$|[ ._-])/i.test(stem);
}

// A pre-download, pure file-list gate. This does not prove AniDB registration
// and does not authorize a qBittorrent start or import by itself.
export function evaluateStoppedManifest({ torrent, files, expected,
  allowSelectedPassive = false, plannedFileNames, excludedFileNames, saveRoot }) {
  if (!matchesStagingSavePath(expected, { saveRoot }) || expected.category !== 'negev') {
    throw new TypeError('Invalid stopped-torrent expectation');
  }
  if (!torrent || torrent.hash?.toLowerCase() !== expected.hash.toLowerCase() ||
      torrent.category !== expected.category) return held('wrong_torrent_owner');
  if (torrent.save_path !== expected.savePath) return held('wrong_save_path');
  if (!STOPPED_STATES.has(torrent.state) || torrent.progress !== 0 || torrent.downloaded !== 0 ||
      torrent.auto_tmm !== false || torrent.force_start !== false) {
    return held('not_pristine_stopped');
  }
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_TORRENT_FILES) return held('invalid_file_manifest');

  const indexes = new Set();
  const names = new Set();
  const videos = [];
  const subtitles = [];
  const passive = [];
  const planned = plannedFileNames === undefined ? null : new Set(plannedFileNames);
  if (excludedFileNames !== undefined && !Array.isArray(excludedFileNames)) return held('invalid_file_plan');
  const excluded = new Set(excludedFileNames ?? []);
  if (excludedFileNames !== undefined && (!Array.isArray(excludedFileNames) ||
      excluded.size !== excludedFileNames.length || !planned ||
      excludedFileNames.some(name => !['video','subtitle'].includes(torrentFileKind(name)) ||
        planned.has(name)))) return held('invalid_file_plan');
  if (planned && (planned.size !== plannedFileNames.length ||
      plannedFileNames.some((name) => torrentFileKind(name) !== 'video'))) {
    return held('invalid_file_plan');
  }
  for (const file of files) {
    const kind = torrentFileKind(file?.name);
    if (!Number.isSafeInteger(file?.index) || file.index < 0 || indexes.has(file.index) ||
        !validTorrentFileSize(kind, file.size) ||
        ![0, 1, 6, 7].includes(file.priority) || file.progress !== 0) {
      return held('invalid_file_manifest');
    }
    indexes.add(file.index);
    if (!kind || names.has(file.name.toLowerCase())) return held('unsafe_file');
    names.add(file.name.toLowerCase());
    if (file.priority === 0) continue;
    const item = { index: file.index, name: file.name, size: file.size };
    if (excluded.has(file.name)) {
      if (!allowSelectedPassive) return held('unexpected_selected_file');
      passive.push(item);
    } else if (kind === 'video' && planned && !planned.has(file.name) && (isOptionalClip(file.name) || isPackBonusVideo(file.name))) {
      if (!allowSelectedPassive) return held('unexpected_selected_file');
      passive.push(item);
    } else if (kind === 'video') videos.push(item);
    else if (kind === 'subtitle') subtitles.push(item);
    else if (allowSelectedPassive && kind === 'passive') passive.push(item);
    else return held('unexpected_selected_file');
  }
  if (videos.length === 0) return held('no_selected_video');
  if (passive.length > 0) return { state: 'manifest_needs_exclusions', passive };
  return { state: 'manifest_safe',
    videos: videos.sort((a, b) => a.index - b.index),
    subtitles: subtitles.sort((a, b) => a.index - b.index) };
}
