import { requestRoute, titleRoute } from './consumer-route.mjs';

export const seasonExtraKinds = {
  special: 'Special', ova: 'OVA', ona: 'ONA', movie: 'Film',
};

function extraStatus(extra) {
  const state = extra.status || extra.availability;
  return {
    available: 'Playable in Plex',
    upcoming: 'Waiting for release',
    waiting_release: 'Waiting for release',
    awaiting_release_details: 'Waiting for release details',
    waiting_for_pack: 'Looking for a pack with the season',
    pending_verification: 'Verifying in the Library',
    in_progress: 'Acquisition in progress',
    manual_required: 'Waiting for Manual Pick',
    queued: 'Queued for a separate release',
    cancelled: 'Cancelled',
    unavailable: 'Temporarily unavailable',
  }[state] ?? (extra.mode === 'manual' && extra.requestId
    ? 'Waiting for Manual Pick' : 'Waiting for a release');
}

export function renderSeasonExtrasReceipt(element, group, title) {
  const receipt = element('section', undefined, 'season-extras-receipt');
  receipt.tabIndex = -1;
  const heading = element('h3', title || `Season extras · #${group.id}`);
  receipt.append(heading);
  if (Number.isSafeInteger(group.parentRequestId)) {
    const link = element('a', `Season request #${group.parentRequestId}`, 'text-link');
    link.href = requestRoute(group.parentRequestId);
    receipt.append(link);
  } else if (!title && Number.isSafeInteger(group.anidbId)) {
    const link = element('a', 'View season', 'text-link');
    link.href = titleRoute(group.anidbId);
    receipt.append(link);
  }
  if (['auto', 'manual'].includes(group.parentFutureMode)) {
    receipt.append(element('p', 'Future season episodes use ' +
      (group.parentFutureMode === 'auto' ? 'Auto-Pick.' : 'Manual Pick.')));
  }
  if (Number.isSafeInteger(group.parentRequestId) && ['auto', 'manual'].includes(group.residualMode)) {
    receipt.append(element('p', 'Extras needing separate releases use ' +
      (group.residualMode === 'auto' ? 'Auto-Pick.' : 'Manual Pick.')));
  }
  const list = element('ul', undefined, 'season-extras-receipt-items');
  for (const extra of group.extras ?? []) {
    const entry = element('li');
    const label = [extra.title, extra.label].filter(Boolean).join(' · ') || 'Selected extra';
    if (Number.isSafeInteger(extra.requestId)) {
      const link = element('a', label, 'text-link');
      link.href = requestRoute(extra.requestId);
      entry.append(link);
    } else entry.append(element('span', label));
    entry.append(element('span', extraStatus(extra), 'muted'));
    list.append(entry);
  }
  receipt.append(list);
  return receipt;
}
