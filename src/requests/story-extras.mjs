import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { isSideStoryRelation } from '../catalogue/story-relations.mjs';
import { planRequest } from './plan-request.mjs';
import { requestReleaseState } from './request-release-state.mjs';

const formats = new Map([
  ['OVA', 'ova'], ['Web', 'ona'], ['Movie', 'movie'], ['TV Special', 'special'],
  ['TV Short', 'special'],
]);
const exactDate = value => parsePartialDate(value, true) !== null;
const usableTitle = value => typeof value === 'string' && value.trim() && value.trim().length <= 300 &&
  !/[\x00-\x1f\x7f]/.test(value);
const safeDetail = detail => detail?.state === 'details' && detail.complete === true &&
  typeof detail.restricted === 'boolean' && usableTitle(detail.title);
const unavailable = () => ({ availability: 'pending_verification', eligibleAfterMs: null, request: null });
const componentLabel = /^(?:part|disc|disk|segment)\s+[1-9]\d*(?:\s*(?:of|\/)\s*[1-9]\d*)?$/i;
const movieComponent = (detail, episode) => detail.kind === 'movie' && episode.type === 'Episode' &&
  typeof episode.title === 'string' && componentLabel.test(episode.title.trim()) && (/(?:of|\/)\s*\d/i.test(episode.title) ||
    detail.episodes.filter(entry => entry.type === 'Episode').length > 1);

function releaseTiming(detail, episode, today) {
  const episodeDate = parsePartialDate(episode.airDate);
  if (episode.airDate && !episodeDate) return null;
  const datedFilm = detail.kind === 'movie' && episode.type === 'Episode' && exactDate(episode.airDate);
  const titleStart = parsePartialDate(detail.airDate, !datedFilm);
  let earliestSafeDay = titleStart?.last;
  // Use the exact edition date to resolve an enclosing title period. A date
  // outside that partial period provides contradictory catalogue evidence.
  if (datedFilm && titleStart && titleStart.first !== titleStart.last) {
    if (episodeDate.first < titleStart.first || episodeDate.last > titleStart.last) return null;
    earliestSafeDay = episodeDate.last;
  }
  const scheduled = [episodeDate?.last, earliestSafeDay].filter(Boolean).sort().at(-1);
  return { datedFilm, due: scheduled > today ? scheduled : null };
}

export function storyExtraReleaseDate(detail, episode, today) {
  return releaseTiming(detail, episode, today)?.due ?? null;
}

export function planStoryExtraRelease(detail, episode, today) {
  const timing = releaseTiming(detail, episode, today);
  if (!timing) return unavailable();
  const { datedFilm, due } = timing;
  const effectiveDay = due ?? today;
  const inferred = requestReleaseState(datedFilm ? { ...detail, episodes: [episode] } : detail, effectiveDay);
  const releaseState = datedFilm && inferred === 'airing' ? 'completed' : inferred;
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
  if (!['Episode', 'Special'].includes(episode?.type) || movieComponent(detail, episode)) return unavailable();
  const planned = planStoryExtraRelease(detail, episode, today);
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
    request: { intent, nowMs, releaseMode, ...(eligibleAfterMs === null ? {} : { eligibleAfterMs }),
      commandKey: JSON.stringify([detail.anidbId, 'episodes', [episode.id]]) } };
}

export async function readStoryExtraReleaseChecks({ targets, loadPage, today }) {
  const byTitle = Map.groupBy(targets, target => target.anidbId);
  const checked = new Map();
  for (const [anidbId, rows] of byTitle) {
    const detail = await collectAniDbDetail({ anidbId, loadPage });
    const episodes = safeDetail(detail) ? new Map(detail.episodes.map(row => [row.id, row])) : null;
    for (const { episodeId } of rows) {
      checked.set(episodeId, checkEpisode(episodes, episodeId, detail, today));
    }
  }
  return checked;
}

function checkEpisode(episodes, episodeId, detail, today) {
  if (!episodes) return { state: 'held', reason: 'detail_unavailable' };
  const episode = episodes.get(episodeId);
  if (!['Episode', 'Special'].includes(episode?.type) || movieComponent(detail, episode)) {
    return { state: 'held', reason: 'target_missing' };
  }
  return checkPlannedRelease(detail, episode, today);
}

function checkPlannedRelease(detail, episode, today) {
  const planned = planStoryExtraRelease(detail, episode, today);
  if (planned.availability === 'missing') return { state: 'authorized', restricted: detail.restricted };
  return { state: 'held', reason: planned.availability === 'upcoming'
    ? 'selected_extra_not_released' : 'selected_extra_release_unknown' };
}

export function checkDatedFilmRelease(detail, episode, today) {
  return detail.kind === 'movie' && episode?.type === 'Episode' && exactDate(episode.airDate) &&
    !movieComponent(detail, episode) ? checkPlannedRelease(detail, episode, today) : null;
}

export async function checkDirectStoryRelease({ detail: first, episodeIds, loadPage, today }) {
  const selected = new Set(episodeIds);
  const onFirstPage = (first.episodes ?? []).filter(episode => selected.has(episode.id));
  if (first.kind === 'series' && onFirstPage.length === episodeIds.length &&
      onFirstPage.every(episode => episode.type === 'Episode')) return null;
  const detail = first.complete === true ? first : await collectAniDbDetail({
    anidbId: first.anidbId, loadPage: args => args.page === 1 ? first : loadPage(args),
  });
  if (!safeDetail(detail)) return { state: 'held', reason: 'detail_unavailable' };
  const episodes = new Map(detail.episodes.map(row => [row.id, row]));
  for (const id of selected) {
    const episode = episodes.get(id);
    if (!['Episode', 'Special'].includes(episode?.type)) return { state: 'held', reason: 'target_missing' };
    const check = episode.type === 'Special' ? checkEpisode(episodes, id, detail, today) :
      checkDatedFilmRelease(detail, episode, today);
    if (check?.state === 'held') return check;
  }
  return null;
}

export async function checkStoryExtraRelease(input) {
  const checks = await readStoryExtraReleaseChecks(input);
  let restricted = false;
  for (const result of checks.values()) {
    if (result.state === 'held') return result;
    restricted ||= result.restricted;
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
      const entries = detail.episodes.filter(episode =>
        episode.type === (ownSeason ? 'Special' : 'Episode'));
      // AniDB can list a full film alongside the numbered entries of its
      // split edition. One component does not satisfy a selected film.
      const episodes = entries.filter(episode => !movieComponent(detail, episode));
      return Promise.all(episodes.map(async episode => {
        const available = await recentlyAvailable({ anidbId: detail.anidbId, episodeId: episode.id });
        const plan = available ? null : planStoryExtraRelease(detail, episode, currentDate);
        return { anidbId: detail.anidbId, episodeId: episode.id, kind,
          title: detail.title.trim(), label: storyLabel(detail, episode, ownSeason), relation,
          ...(!ownSeason && kind === 'special' ? { format: detail.format } : {}),
          restricted: detail.restricted,
          availability: available ? 'available' : plan.availability === 'upcoming' ? 'upcoming' : 'unconfirmed',
          airDate: plan?.availability === 'upcoming' ? new Date(plan.eligibleAfterMs).toISOString().slice(0, 10) :
            exactDate(episode.airDate) ? episode.airDate : null };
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
      edges.every(row => isSideStoryRelation(row.relation)) &&
      (selectedIds === null || selectedIds.includes(id))).map(([id]) => id);
    let relatedIncomplete = related.incomplete === true;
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
        const options = await collect(detail, kind, 'SideStory');
        if (detail.kind === 'movie' && !options.length) relatedIncomplete = true;
        return options;
      }));
      options.push(...rows.flat());
    }
    return { state: 'extras', anidbId, options, details, relatedIncomplete };
  };
}
