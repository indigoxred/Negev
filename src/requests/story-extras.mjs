import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { planRequest } from './plan-request.mjs';
import { requestReleaseState } from './submit-held-request.mjs';

const formats = new Map([
  ['OVA', 'ova'], ['Web', 'ona'], ['Movie', 'movie'], ['TV Special', 'special'],
  ['TV Short', 'special'],
]);
const exactDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const usableTitle = value => typeof value === 'string' && value.trim() && value.trim().length <= 300 &&
  !/[\x00-\x1f\x7f]/.test(value);
const safeDetail = detail => detail?.state === 'details' && detail.complete === true &&
  typeof detail.restricted === 'boolean' && usableTitle(detail.title);
const unavailable = () => ({ availability: 'pending_verification', eligibleAfterMs: null, request: null });

function releasePlan(detail, episode, today) {
  const scheduled = [episode.airDate, detail.airDate].filter(exactDate).sort().at(-1);
  const due = scheduled > today ? scheduled : null;
  const effectiveDay = due ?? today;
  const releaseState = requestReleaseState(detail, effectiveDay);
  if (!['airing', 'completed'].includes(releaseState)) return unavailable();
  const intent = planRequest({ detail, releaseState,
    scope: 'episodes', episodeIds: [episode.id], today: effectiveDay });
  if (intent.state !== 'ready') return unavailable();
  return { availability: due ? 'upcoming' : 'missing',
    eligibleAfterMs: due === null ? null : Date.parse(due),
    intent: { ...intent, title: detail.title.trim(), restricted: detail.restricted } };
}

export function prepareStoryExtra({ option, detail, today, nowMs, releaseMode }) {
  if (!safeDetail(detail) || option.anidbId !== detail.anidbId) return unavailable();
  const episode = detail.episodes.find(row => row.id === option.episodeId);
  if (!['Episode', 'Special'].includes(episode?.type)) return unavailable();
  const planned = releasePlan(detail, episode, today);
  const { availability, eligibleAfterMs } = planned;
  // Store an exact address even if the publication date is still unknown.
  // The send boundary checks the current release independently of this intent.
  let intent = planned.intent;
  if (!intent) {
    const exact = planRequest({ detail, releaseState: 'completed', scope: 'episodes',
      episodeIds: [episode.id], today });
    if (exact.state !== 'ready') return unavailable();
    intent = { ...exact, title: detail.title.trim(), restricted: detail.restricted };
  }
  return { availability, eligibleAfterMs,
    request: { intent, nowMs, releaseMode,
      commandKey: JSON.stringify([detail.anidbId, 'episodes', [episode.id]]) } };
}

export async function checkStoryExtraRelease({ targets, loadPage, today }) {
  const byTitle = Map.groupBy(targets, target => target.anidbId);
  let restricted = false;
  for (const [anidbId, rows] of byTitle) {
    const detail = await collectAniDbDetail({ anidbId, loadPage });
    if (!safeDetail(detail)) return { state: 'held', reason: 'detail_unavailable' };
    restricted ||= detail.restricted;
    for (const target of rows) {
      const episode = detail.episodes.find(row => row.id === target.episodeId);
      if (!['Episode', 'Special'].includes(episode?.type)) {
        return { state: 'held', reason: 'target_missing' };
      }
      const planned = releasePlan(detail, episode, today);
      if (planned.availability !== 'missing') {
        return { state: 'held', reason: 'selected_extra_not_released' };
      }
    }
  }
  return { state: 'authorized', restricted };
}

function storyLabel(detail, episode, ownSeason) {
  const raw = usableTitle(episode.title) ? episode.title.trim() : '';
  if (ownSeason) {
    return raw && !/^(?:episode\s+)?(?:s|special\s*)\s*\d+$/i.test(raw)
      ? raw : `Special S${episode.number}`;
  }
  return raw || (detail.kind === 'movie' ? detail.title.trim() : `Episode ${episode.number}`);
}

export function createStoryExtrasReader({ loadPage, readRelations, today, recentlyAvailable }) {
  return async ({ anidbId, mayRead, selectedIds = null, allowRestricted = true }) => {
    const load = id => collectAniDbDetail({ anidbId: id, loadPage });
    const season = await load(anidbId);
    if (!safeDetail(season) || season.restricted && !allowRestricted) {
      return { state: 'unavailable', options: [] };
    }
    const currentDate = today();
    const details = new Map([[anidbId, season]]);
    const collect = async (detail, kind, relation = null) => {
      const ownSeason = relation === null;
      const episodes = detail.episodes.filter(episode =>
        episode.type === (ownSeason ? 'Special' : 'Episode'));
      return Promise.all(episodes.map(async episode => {
        const available = await recentlyAvailable({ anidbId: detail.anidbId, episodeId: episode.id });
        const plan = available ? null : releasePlan(detail, episode, currentDate);
        return { anidbId: detail.anidbId, episodeId: episode.id, kind,
          title: detail.title.trim(), label: storyLabel(detail, episode, ownSeason), relation,
          restricted: detail.restricted,
          availability: available ? 'available' : plan.availability === 'upcoming' ? 'upcoming' : 'unconfirmed',
          airDate: exactDate(episode.airDate) ? episode.airDate : null };
      }));
    };
    const options = await collect(season, 'special');
    if (selectedIds !== null && !selectedIds.some(id => id !== anidbId)) {
      return { state: 'extras', anidbId, options, details };
    }
    const related = await readRelations({ anidbId });
    if (related?.state !== 'related_titles' || related.anidbId !== anidbId) {
      return { state: 'extras', anidbId, options, details, relatedIncomplete: true };
    }
    const allEdges = Map.groupBy(related.items, row => row.anidbId);
    const sideStories = [...allEdges].filter(([id, edges]) =>
      Number.isSafeInteger(id) && id > 0 && id !== anidbId &&
      edges.every(row => row.relation === 'SideStory') &&
      (selectedIds === null || selectedIds.includes(id))).map(([id]) => id);
    let relatedIncomplete = false;
    for (let index = 0; index < sideStories.length; index += 4) {
      const rows = await Promise.all(sideStories.slice(index, index + 4).map(async id => {
        if (!await mayRead(id)) return [];
        const detail = await load(id);
        if (!safeDetail(detail)) {
          relatedIncomplete = true;
          return [];
        }
        if (detail.restricted && !allowRestricted) return [];
        const kind = formats.get(detail.format);
        if (!kind) return [];
        details.set(id, detail);
        return collect(detail, kind, 'SideStory');
      }));
      options.push(...rows.flat());
    }
    return { state: 'extras', anidbId, options, details, relatedIncomplete };
  };
}
