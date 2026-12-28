import {clipLabel} from './pack-bonus-name.mjs';
import path from 'node:path';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { exclusiveSubtitleNames } from './exclusive-subtitle-names.mjs';
import { episodeNumbers, matchesTrustedReleaseTitle, MAX_VIDEO_BYTES, packByteLimit, planTorrentTargets } from './plan-torrent-targets.mjs';
import { catalogueSeasonForPartition, checkRelatedInstallment } from './related-installment-guard.mjs';
import { isOptionalClip, torrentFileKind, validTorrentFileSize } from './evaluate-stopped-manifest.mjs';
import { MAX_ACQUISITION_VIDEOS, MAX_TORRENT_FILES } from './torrent-file-limits.mjs';
import { createReadDeadline } from './read-deadline.mjs';

const held = reason => ({ state: 'held', reason });

function seasonRange(releaseTitle) {
  if (typeof releaseTitle !== 'string') return null;
  const spans = [...releaseTitle.matchAll(/(?:^|[ ._-])(?:s|season[ ._-]+)(\d{1,3})\s*(?:[-–+]|\bto\b)\s*(?:s|season[ ._-]+)(\d{1,3})(?![\p{L}\p{N}])/giu)];
  const span = spans[0];
  if (spans.length !== 1 || Number(span[1]) < 1 || Number(span[2]) > 99 ||
      Number(span[1]) >= Number(span[2])) return null;
  return { label: releaseTitle.replace(span[0], ' '), low: Number(span[1]), high: Number(span[2]) };
}

// A base title stripped from a numbered same-ID title is a retrieval hint
// only. It cannot make a listing eligible through the ordinary planner.
export function mixedSeasonTitleHint(releaseTitle, titles) {
  const range = seasonRange(releaseTitle);
  if (!range) return null;
  const bases = titles.map(title => title.replace(
    /[ ._–-]+(?:\(?season[ ._-]+[1-9]\d?\)?|[1-9]\d?(?:st|nd|rd|th)[ ._-]+season|s0*[1-9]\d?)$/iu, '').trim());
  return bases.find(title => title.length >= 2 && matchesTrustedReleaseTitle(range.label, title)) ?? null;
}

// The search-stage exception only permits a descriptor read. Contradictory
// titles outside the explicit season range remain visible to the guard.
export function canInspectMixedSeasonListing(evidence) {
  const range = seasonRange(evidence.releaseTitle);
  if (!range || !mixedSeasonTitleHint(evidence.releaseTitle, [evidence.requestedTitle, ...evidence.requestedAliases]) ||
      checkRelatedInstallment({ ...evidence, releaseTitle: range.label }).state !== 'related_title_clear') return false;
  const season = catalogueSeasonForPartition(evidence.requestedTitle, evidence.requestedAliases, evidence.related);
  return season !== null && season >= range.low && season <= range.high;
}

function fileCoordinate(name) {
  const parts = name.split('/');
  const filename = parts.pop();
  const stem = path.posix.basename(filename, path.posix.extname(filename));
  const explicit = [...stem.matchAll(/(?:^|[ ._-])s(\d{1,3})e\d{1,4}(?!\d)/giu)];
  const folders = parts.flatMap(part => {
    const folder = /^(?:season[ ._-]*|s)(\d{1,3})$/iu.exec(part.trim());
    return folder ? [Number(folder[1])] : /^specials?$/iu.test(part.trim()) ? [0] : [];
  });
  const seasons = new Set([...folders, ...explicit.map(match => Number(match[1]))]);
  // A folder and a predicted identity cannot erase a second explicit coordinate.
  // Ignore technical dimensions such as 1920x1080 and keep episode captions.
  const competing = /(?:^|[^a-z0-9])(?:\d{1,2}x\d{1,3}|s\d{1,3}(?:p|pt|part)\d+(?:e\d+)?)(?:v\d+)?(?![a-z0-9])/i;
  const first = stem.trimStart().replace(/^(?:\[[^\]]+\]\s*)+/,'').split(/[ ._\-]/)[0];
  if (explicit.length && (competing.test(stem.replace(/(?<=\d)×(?=\d)/g,'x')) || clipLabel.test(first))) return { conflict: true, seasons };
  if (seasons.size > 1 || explicit.length > 1) return { conflict: true, seasons };
  const [season] = seasons;
  const episode = episodeNumbers(name);
  return { season, episode, seasons };
}

function canPartitionSeries(request, detail) {
  return request.kind === 'series' && !request.monitorFuture &&
    isCompleteAniDbDetail(detail, request.anidbId) &&
    !['OVA', 'OAD', 'ONA', 'Web', 'Special', 'TV Special'].includes(detail.format);
}

export function hasSeasonPartitionCoordinates({ request, detail, files }) {
  if (!canPartitionSeries(request, detail)) return false;
  const seasons = new Set(files.filter(file => torrentFileKind(file?.name) === 'video')
    .flatMap(file => [...fileCoordinate(file.name).seasons]));
  return seasons.size > 1 && [...seasons].some(season => season > 0);
}

// A partition only authorizes provisional selection. The original descriptor
// is still submitted and every selected byte still goes through publication.
export async function planSeasonPartition({ input, allFiles, related, aliases,
  offlineLookup, offlineCache, maxElapsedMs } = {}) {
  const { request, detail, prepared, releaseTitle } = input;
  if (!canPartitionSeries(request, detail)) return null;
  const videos = prepared.files.filter(file => torrentFileKind(file.name) === 'video');
  const rows = videos.map(file => ({ file, ...fileCoordinate(file.name) }));
  const present = new Set(rows.flatMap(row => [...row.seasons]));
  const regularSeasons = [...present].filter(season => season > 0);
  if (present.size < 2 || !regularSeasons.length) return null;
  if (regularSeasons.length === 1 && planTorrentTargets(input).state === 'planned_targets') return null;
  const requested = new Set(request.episodeIds);
  if (!detail.episodes.filter(episode => requested.has(episode.id)).every(episode => episode.type === 'Episode')) return null;
  if (rows.some(row => row.conflict)) return held('ambiguous_or_unrequested_video');

  const titles = [detail.title, ...aliases];
  const evidence = { anidbId: request.anidbId, requestedTitle: detail.title, requestedAliases: aliases, related };
  // Remove only an explicit range belonging to this listing. Keep all other
  // edition words visible to the existing related-title guard.
  const range = seasonRange(releaseTitle);
  if (range && !regularSeasons.every(n => n >= range.low && n <= range.high)) {
    return held('related_installment_mismatch');
  }
  const label = range?.label ?? releaseTitle;
  const matchedTitle = titles.find(title => matchesTrustedReleaseTitle(label, title)) ??
    mixedSeasonTitleHint(releaseTitle, titles);
  if (!matchedTitle) return held('release_title_mismatch');
  const listing = checkRelatedInstallment({ ...evidence, releaseTitle: label });
  if (listing.state !== 'related_title_clear') return listing;
  const season = catalogueSeasonForPartition(detail.title, aliases, related);
  if (!present.has(season)) return held('related_installment_mismatch');

  const positions = new Set();
  for (const { file, season: coordinate, episode } of rows) {
    if (coordinate === undefined && isOptionalClip(file.name)) continue;
    if (coordinate === 0 && episode?.type === 'Special' && episode.numbers.length === 1) continue;
    if (!Number.isSafeInteger(coordinate) || coordinate < 1 || coordinate > 99 ||
        episode?.type !== 'Episode' || episode.numbers.length !== 1 ||
        positions.has(`${coordinate}:${episode.numbers[0]}`)) return held('ambiguous_or_unrequested_video');
    positions.add(`${coordinate}:${episode.numbers[0]}`);
  }
  const unique = new Set();
  const fullVideos = [];
  for (const file of allFiles) {
    const kind = torrentFileKind(file?.name);
    if (!kind || !validTorrentFileSize(kind, file.size) || unique.has(file.name.toLowerCase())) {
      return held('unsafe_or_unselected_file');
    }
    unique.add(file.name.toLowerCase());
    if (kind === 'video') fullVideos.push(file);
  }
  if (allFiles.length > MAX_TORRENT_FILES || fullVideos.length > MAX_ACQUISITION_VIDEOS ||
      fullVideos.some(file=>file.size>MAX_VIDEO_BYTES) ||
      fullVideos.reduce((sum,file)=>sum+file.size,0)>packByteLimit(rows.filter(row=>row.season===season).length)) return held('video_budget_exceeded');
  const today = input.today ?? new Date().toISOString().slice(0, 10);
  if (fullVideos.reduce((sum,file)=>sum+file.size,0)>MAX_VIDEO_BYTES &&
      inferReleaseState({...detail,today}).state!=='completed')return held('video_budget_exceeded');
  if (fullVideos.length > 50 && inferReleaseState({ ...detail, today }).state !== 'completed') {
    return held('large_pack_requires_completed_series');
  }

  const installment = rows.filter(row => row.season === season);
  const catalogueNumbers = new Set(detail.episodes.filter(row => row.type === 'Episode').map(row => row.number));
  if (installment.some(row => !catalogueNumbers.has(row.episode.numbers[0]))) {
    return held('ambiguous_or_unrequested_video');
  }
  const files = installment.map(row => row.file);
  const relation = checkRelatedInstallment({ ...evidence, fileNames: files.map(file => file.name) });
  if (relation.state !== 'related_title_clear') return relation;
  const mapped = planTorrentTargets({ ...input, releaseTitle: label, trustedTitle: matchedTitle,
    prepared: { ...prepared, files } });
  if (mapped.state !== 'planned_targets') return mapped;
  if (typeof offlineLookup !== 'function') return held('provider_unavailable');
  const budget = createReadDeadline(maxElapsedMs);
  const basenameCounts = new Map();
  for (const file of fullVideos) {
    const key = path.posix.basename(file.name).normalize('NFKC').toLowerCase();
    basenameCounts.set(key, (basenameCounts.get(key) ?? 0) + 1);
  }
  for (const file of mapped.plannedFiles) {
    const filename = path.posix.basename(file.name);
    if (filename.length > 255 || basenameCounts.get(filename.normalize('NFKC').toLowerCase()) !== 1) {
      return held('ambiguous_or_unrequested_video');
    }
    let preview = offlineCache?.get(filename);
    if (!preview) {
      try { preview = await budget.read(signal => offlineLookup({ filename }, signal)); }
      catch { return held('provider_unavailable'); }
      if (budget.expired) return held('metadata_reader_busy');
      if (preview?.state === 'busy') return {state:'held',reason:'metadata_reader_busy',readerBusy:true};
      offlineCache?.set(filename, preview);
    }
    const verdict = evaluateOfflinePreview(preview, { animeId: request.anidbId, episodeIds: file.episodeIds, filename });
    if (verdict.state !== 'accepted') return held(verdict.state === 'rejected' ? 'shoko_preview_wrong_identity' : verdict.reason);
  }
  const chosen = new Set(mapped.plannedFiles.map(file => file.name));
  const excludedVideoNames = videos.filter(file => !chosen.has(file.name)).map(file => file.name);
  return { ...mapped, numberingEvidence: 'verified_season_partition', excludedVideoNames,
    ...(installment.length===catalogueNumbers.size?{completeSeason:true}:{}),
    excludedSubtitleNames: exclusiveSubtitleNames(prepared.files, excludedVideoNames, [...chosen]) };
}
