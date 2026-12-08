import path from 'node:path';
import { torrentFileKind } from './evaluate-stopped-manifest.mjs';

const stem = name => name.slice(0, -path.posix.extname(name).length);

// Recognize direct sidecars and Subs/Subtitles directly below the video.
export function subtitleAssociatedWithVideo(subtitle, video) {
  const directory = path.posix.dirname(video);
  const subDirectory = path.posix.dirname(subtitle);
  const local = directory === subDirectory ? subtitle :
    path.posix.dirname(subDirectory) === directory && /^(?:subs|subtitles)$/i.test(path.posix.basename(subDirectory))
      ? path.posix.join(directory, path.posix.basename(subtitle)) : null;
  return local !== null && (stem(local) === stem(video) || stem(local).startsWith(stem(video) + '.'));
}

// Ambiguous or unrelated sidecars stay selected.
export function exclusiveSubtitleNames(files, excludedVideos, retainedVideos) {
  return files.filter(file => torrentFileKind(file.name) === 'subtitle' &&
    excludedVideos.some(video => subtitleAssociatedWithVideo(file.name, video)) &&
    !retainedVideos.some(video => subtitleAssociatedWithVideo(file.name, video))).map(file => file.name);
}

export function selectedTorrentSubtitles(files, excludedNames) {
  const excluded = new Set(excludedNames);
  return files.filter(file => torrentFileKind(file.name) === 'subtitle' && !excluded.has(file.name));
}
