import path from 'node:path';
import { isCompleteAniDbDetail } from '../catalogue/hydration-ledger.mjs';
import { isOptionalClip, torrentFileKind } from './evaluate-stopped-manifest.mjs';
import { isStandalonePackClip } from './pack-bonus-name.mjs';

export const validRegisteredEd2k = value => typeof value === 'string' && /^[A-F0-9]{32}$/.test(value);

export function canMatchRegisteredSingle(request, detail) {
  if (request.monitorFuture || request.episodeIds.length !== 1 ||
      !isCompleteAniDbDetail(detail, request.anidbId)) return false;
  const target = detail.episodes.find(episode => episode.id === request.episodeIds[0]);
  return target?.type === 'Special' || target?.type === 'Episode';
}

export async function planRegisteredSingle({ request, detail, prepared, readRegisteredIdentity }) {
  if (typeof readRegisteredIdentity !== 'function' || !canMatchRegisteredSingle(request, detail) ||
      prepared?.state !== 'prepared_stopped') return null;
  const videos = prepared.files.filter(file => torrentFileKind(file.name) === 'video');
  if (videos.length !== 1 || prepared.files.some(file =>
    !['video', 'subtitle', 'passive'].includes(torrentFileKind(file.name)))) return null;
  const [{ name, size }] = videos;
  if (isOptionalClip(path.posix.basename(name)) || isStandalonePackClip(name) || !Number.isSafeInteger(size) ||
      size < 1 || size > 64 * 1024 ** 3) return null;
  const episodeIds = [...request.episodeIds];
  let ed2k;
  try { ed2k = await readRegisteredIdentity({ anidbId: request.anidbId,
    file: { name, size, episodeIds } }); }
  catch { return { state: 'held', reason: 'provider_unavailable' }; }
  if (ed2k?.state === 'held' && ed2k.reason === 'provider_unavailable') return ed2k;
  return validRegisteredEd2k(ed2k) ? { state: 'planned_targets', episodeIds,
    plannedFiles: [{ name, size, episodeIds, registeredEd2k: ed2k }] } : null;
}
