import { matchesSharedChoice } from '../requests/request-group-ledger.mjs';
import { posix as path } from 'node:path';
import { evaluateOfflinePreview } from '../identity/evaluate-offline-preview.mjs';
import { acceptsShokoVideo } from './shoko-video-extensions.mjs';
import { createReadDeadline } from './read-deadline.mjs';
import { planRegisteredCandidate } from './registered-single-release.mjs';
import { checkSelectedBonusInstallment } from './related-installment-guard.mjs';

// Match a single descriptor against all selected IDs. The bonus journal uses
// real filename evidence and still verifies the downloaded bytes at publication.
export async function planSharedRegisteredExtras({ group, request, detail, prepared, primary, related,
  aliases, extensions, offlineLookup, readRegisteredIdentity }) {
  if (!group?.shared || primary?.episodeIds?.length !== 1 || !primary.registeredEd2k ||
      typeof offlineLookup !== 'function' || typeof readRegisteredIdentity !== 'function' ||
      related?.state !== 'related_titles') return null;
  const episodeIds = [primary.episodeIds[0], ...group.extras.map(extra => extra.episodeId)];
  if (!episodeIds.every(id => detail.episodes.some(episode => episode.id === id && episode.type === 'Special'))) return null;
  const joint = await planRegisteredCandidate({ request: { ...request, episodeIds, linkedExtraWork: true },
    detail, prepared, readRegisteredIdentity, allowPartial: true });
  if (joint?.state === 'held' && joint.reason === 'provider_unavailable') return joint;
  if (joint?.state !== 'planned_targets' ||
      joint.plannedFiles.reduce((sum, file) => sum + file.size, 0) > 64 * 1024 ** 3) return null;
  const anchor = joint.plannedFiles.find(file => file.episodeIds[0] === primary.episodeIds[0]);
  if (anchor?.name !== primary.name || anchor.size !== primary.size || anchor.registeredEd2k !== primary.registeredEd2k) return null;
  if (extensions?.state !== 'extensions') return { state: 'held', reason: 'shoko_settings_unavailable' };
  const files = [];
  const budget = createReadDeadline(5_000);
  for (const extra of group.extras) {
    const mapped = joint.plannedFiles.find(file => file.episodeIds[0] === extra.episodeId);
    if (!mapped || !matchesSharedChoice(extra.choice, mapped) || !acceptsShokoVideo(mapped.name, extensions)) continue;
    const file = { name: mapped.name, size: mapped.size, episodeIds: mapped.episodeIds,
      anidbId: request.anidbId, kind: 'special', evidence: 'shoko_filename_prediction',
      registeredEd2k: mapped.registeredEd2k };
    if (checkSelectedBonusInstallment({ detail, file, related, requestedAliases: aliases }).state !== 'related_title_clear') {
      continue;
    }
    const filename = path.basename(file.name);
    if (filename.length > 255) continue;
    const prediction = await budget.read(() => Promise.resolve().then(() => offlineLookup({ filename })).catch(() => null));
    const exact = evaluateOfflinePreview(prediction, { animeId: file.anidbId, episodeIds: file.episodeIds, filename });
    if (['provider_unavailable', 'invalid_offline_evidence'].includes(exact.reason)) {
      return { state: 'held', reason: 'provider_unavailable' };
    }
    if (exact.state !== 'accepted') continue;
    files.push(file);
  }
  return files.length ? { files, excludedVideoNames: [...joint.excludedVideoNames,
    ...joint.plannedFiles.filter(file => file.name !== primary.name && !files.some(picked => picked.name === file.name))
      .map(file => file.name)] } : null;
}
