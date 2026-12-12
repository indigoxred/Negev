import { createHash } from 'node:crypto';
import { prepareStoryExtra } from '../requests/story-extras.mjs';
import { MAX_INDIVIDUAL_EXTRAS, seasonExtraWorkKey } from './public/season-extra-catalogue.mjs';

const seasonAlreadySatisfied = new Set(['already_monitored', 'already_monitored_elsewhere', 'already_available',
  'watch_already_completed']);
const held = (reason, unavailable = false) => ({ state: 'held', reason, unavailable });
const exactKey = row => `${row.anidbId}:${row.episodeId}`;

export async function checkSelectedExtraOwnership(ids, { allowedAnidbIds, ownershipGate }) {
  if (ids.length === 0) return null;
  if (allowedAnidbIds !== null && ids.some(id => !allowedAnidbIds.includes(id))) {
    return held('title_not_in_cutover');
  }
  if (ownershipGate) {
    const freshness = await ownershipGate.refresh().catch(() => null);
    if (freshness?.state !== 'ready') return held('sonarr_ownership_unavailable', true);
    for (const id of ids) {
      const status = ownershipGate.status(id);
      if (status !== 'eligible') {
        return status === 'owned' ? held('title_sonarr_owned') :
          status === 'unmapped' ? held('sonarr_identity_unmapped') :
            held('sonarr_ownership_unavailable', true);
      }
    }
  }
  return null;
}

export function createStoryExtrasService({
  requests, readExtras, confirmKnownTitle, prepareRequest, ensurePublicScope, recentlyAvailable,
  getAcquisitionReady, allowedAnidbIds, ownershipGate, wakeRequest, onNewParent, now, today,
}) {
  const receipt = group => {
    if (!group) return null;
    const { id, anidbId, parentRequestId, packState, createdMs, residualMode } = group;
    const parent = parentRequestId ? requests.getRequest(parentRequestId) : null;
    const parentControl = parent ? requests.getReleaseControl(parentRequestId, now()) : null;
    return { id, anidbId, parentRequestId, packState, createdMs, residualMode,
      ...(parent?.status === 'held' && parent.monitorFuture && !parent.watchClosed
        ? { parentFutureMode: parentControl.mode } : {}),
      parentNeedsReleaseChoice: parent?.status==='held' && !parent.cancelled && !group.parentCancelled && parentControl?.mode === 'manual' && parentControl.phase === 'selecting',
      extras: group.extras.map(row => {
        const { anidbId, episodeId, title, label, kind, requestId, eligibleAfterMs } = row;
        const request = requestId ? requests.getRequest(requestId) : null;
        const control = request ? requests.getReleaseControl(requestId, now()) : null;
        const mode = control?.mode ?? row.mode;
        const available = recentlyAvailable(row);
        let status;
        if (available) status = 'available';
        else if (request?.status === 'cancelled') status = 'cancelled';
        else if (eligibleAfterMs > now()) status = 'upcoming';
        else if (['published', 'identified', 'playable', 'attention'].includes(row.packStatus)) {
          status = 'pending_verification';
        } else if (row.childAcquisitionStarted ||
            row.packAttemptId && row.packStatus !== 'skipped') status = 'in_progress';
        else if (row.availability === 'pending_verification') status = 'awaiting_release_details';
        else if (row.availability === 'available' || !requestId) status = 'pending_verification';
        else if (mode === 'manual' && control?.phase === 'selecting') {
          status = 'manual_required';
        } else status = row.availability === 'in_progress' ? 'in_progress' : 'queued';
        return { anidbId, episodeId, title, label, kind, requestId, mode, eligibleAfterMs,
          availability: available ? 'available' : eligibleAfterMs > now() ? 'upcoming' : 'unconfirmed', status };
      }) };
  };

  return {
    async readOptions({ anidbId, mayRead, allowRestricted }) {
      if (!await confirmKnownTitle({ anidbId })) return { state: 'unavailable' };
      await ensurePublicScope();
      const { state, options, relatedIncomplete } = await readExtras({ anidbId, mayRead, allowRestricted });
      return { state, options, relatedIncomplete: relatedIncomplete === true };
    },
    async submit({ ownerUserId, anidbId, includeSeason, extras, requestKey,
      releaseMode, residualMode, commandKey, mayRead, authorizeCommit }) {
      await ensurePublicScope();
      const stored = requests.findRequestGroup(ownerUserId, requestKey);
      if (stored) {
        if (stored.commandHash !== createHash('sha256').update(commandKey).digest('hex')) {
          return held('idempotency_key_conflict');
        }
        const denied = authorizeCommit(false);
        if (denied) return { state: 'held', denied };
        const group=receipt(stored);
        const parentCancelled=!!group.parentRequestId && requests.getRequest(group.parentRequestId)?.status==='cancelled';
        const statuses=group.extras.map(e=>e.status);
        if(group.parentRequestId)statuses.push(parentCancelled?'cancelled':'active');
        if(statuses.includes('cancelled')) {
          group.outcome=statuses.every(s=>s==='cancelled')?'cancelled':'partially_cancelled';
          group.parentCancelled=parentCancelled;
        } else if(statuses.length && statuses.every(s=>s==='available')) group.outcome='available';
        return { state: 'submitted', group };
      }
      if (!getAcquisitionReady()) return held('acquisition_unavailable', true);
      if (!await confirmKnownTitle({ anidbId })) return held('unknown_title');
      const selectedIds = [...new Set(extras.map(row => row.anidbId))];
      const evaluated = await readExtras({ anidbId, mayRead, selectedIds });
      if (evaluated.state !== 'extras') return held('extras_unavailable', true);
      const options = new Map(evaluated.options.map(row => [exactKey(row), row]));
      const selections = extras.map(row => options.get(exactKey(row)));
      if (selections.some(item => !item)) return held(
        evaluated.relatedIncomplete ? 'extras_unavailable' : 'extra_selection_changed',
        evaluated.relatedIncomplete);
      if (selections.length > MAX_INDIVIDUAL_EXTRAS) {
        const selected = new Set(extras.map(exactKey));
        const works = Map.groupBy(evaluated.options, seasonExtraWorkKey);
        let individual = selections.length;
        for (const [key, members] of works) {
          if (key && members.every(row => selected.has(exactKey(row)))) individual -= members.length;
        }
        if (individual > MAX_INDIVIDUAL_EXTRAS) return held('extra_selection_changed');
      }
      const films = selections.filter(row => row.kind === 'movie').map(row => row.anidbId);
      if (new Set(films).size !== films.length) return held('ambiguous_movie_scope');
      const ready = selections.map(option => {
        const detail = evaluated.details.get(option.anidbId);
        const intent = option.availability === 'available'
          ? { availability: 'available', eligibleAfterMs: null, request: null }
          : prepareStoryExtra({ option, detail, today: today(), nowMs: now(),
            releaseMode: residualMode });
        const linkedWork = option.work || option.anidbId !== anidbId && ['ova', 'ona'].includes(option.kind);
        return { ...option, ...intent, workKey: linkedWork ? seasonExtraWorkKey(option) : null, key: `x${option.anidbId}_${option.episodeId}` };
      });
      let parent = null;
      let existingParentId = null;
      if (includeSeason) {
        if (evaluated.details.get(anidbId)?.kind !== 'series') return held('invalid_season_selection');
        const parentKey = createHash('sha256').update(`extra-season:${requestKey}`).digest('base64url');
        const result = await prepareRequest({ requesterId: ownerUserId, anidbId, scope: 'installment',
          requestKey: parentKey, releaseMode, allowManualWatchOnly: true });
        if (result.state === 'prepared') parent = result.submission;
        else if (seasonAlreadySatisfied.has(result.reason)) {
          existingParentId = result.reason === 'already_monitored' ? result.requestId : null;
        } else if (result.requestId && !result.created) {
          existingParentId = result.requestId;
        } else return held(result.reason ?? 'season_request_unavailable');
      }
      const writes = [...new Set([...(parent ? [anidbId] : []),
        ...ready.filter(row => row.availability !== 'available').map(row => row.anidbId)])];
      const ownership = await checkSelectedExtraOwnership(writes, { allowedAnidbIds, ownershipGate });
      if (ownership) return ownership;
      const restricted = evaluated.details.get(anidbId)?.restricted !== false ||
        parent?.intent.restricted === true ||
        selections.some(row => evaluated.details.get(row.anidbId)?.restricted !== false);
      const denied = authorizeCommit(restricted);
      if (denied) return { state: 'held', denied };
      const result = requests.submitGroup({ ownerUserId, anidbId, requestKey, commandKey,
        parent, existingParentId, parentMode: parent?.releaseMode ?? releaseMode, extras: ready, residualMode,
        allowPack: false, nowMs: now() });
      if (result.state !== 'submitted') return result;
      if (result.created === true) {
        const parentId = result.group.parentRequestId;
        if (result.group.packAnchor && parentId) {
          wakeRequest(parentId);
          onNewParent({ requestId: parentId, ownerUserId, anidbId });
        }
        const readyAutoRequests = new Set(result.group.extras
          .filter(row => row.requestId && row.mode === 'auto' && !(row.eligibleAfterMs > now()))
          .map(row => row.requestId));
        for (const id of readyAutoRequests) wakeRequest(id);
      }
      return { state: 'submitted', group: receipt(result.group) };
    },
    get(ownerUserId, groupId) { return receipt(requests.getRequestGroup(ownerUserId, groupId)); },
    list(input) {
      const page = requests.listRequestGroups(input);
      return { items: page.items.map(receipt), nextBeforeId: page.nextBeforeId };
    },
  };
}
