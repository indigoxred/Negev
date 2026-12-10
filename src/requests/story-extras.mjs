import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';
import { numberedSpecialWorks } from '../catalogue/numbered-special-works.mjs';
import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { isSideStoryRelation } from '../catalogue/story-relations.mjs';
import { filmComponent } from '../web/public/film-editions.mjs';
import { describeSeasonSpecial } from '../web/public/season-extra-catalogue.mjs';
import { planRequest } from './plan-request.mjs';
import { requestReleaseState } from './request-release-state.mjs';
import { regularEpisodeCanRelease } from './regular-episode-release.mjs';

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
function movieComponent(detail, episode) {
  if (detail.kind !== 'movie' || episode.type !== 'Episode') return false;
  const part = filmComponent(episode);
  return part !== null && (part.total !== null || detail.complete !== true ||
    detail.episodes.filter(entry => entry.type === 'Episode').length > 1);
}

function releaseTiming(detail, episode, today) {
  const episodeDate = parsePartialDate(episode.airDate);
  if (episode.airDate && !episodeDate) return null;
  const film = detail.kind === 'movie' && episode.type === 'Episode';
  const datedFilm = film && episodeDate;
  const titleStart = parsePartialDate(detail.airDate, !datedFilm);
  if (film && !datedFilm && (!titleStart || detail.complete !== true ||
      detail.episodes.filter(entry => entry.type === 'Episode').length !== 1)) return null;
  let earliestSafeDay = titleStart?.last;
  // Use the exact edition date to resolve an enclosing title period. A date
  // outside that partial period provides contradictory catalogue evidence.
  if (datedFilm && titleStart && titleStart.first !== titleStart.last) {
    if (episodeDate.first < titleStart.first || episodeDate.last > titleStart.last) return null;
    earliestSafeDay = episodeDate.last;
  }
  if (datedFilm) {
    const end = parsePartialDate(detail.endDate);
    if (!titleStart || (detail.endDate != null && (!end || end.last < titleStart.first))) return null;
  }
  const scheduled = [episodeDate?.last, earliestSafeDay].filter(Boolean).sort().at(-1);
  return { datedFilm: Boolean(datedFilm), due: scheduled > today ? scheduled : null, scheduled };
}

export function storyExtraReleaseDate(detail, episode, today) {
  return releaseTiming(detail, episode, today)?.due ?? null;
}

export function planStoryExtraRelease(detail, episode, today) {
  const timing = releaseTiming(detail, episode, today);
  if (!timing) return unavailable();
  const { datedFilm, due } = timing;
  const effectiveDay = due ?? today;
  const releaseState = datedFilm ? 'completed' : requestReleaseState(detail, effectiveDay);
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

async function readSelectedReleaseDetail({ anidbId, episodeIds, loadPage, readEpisode, first,
  allowFullWalk = true }) {
  const page = first ?? await loadPage({ anidbId, page: 1 });
  if (page?.state === 'busy') return { state: 'busy' };
  if (page?.state !== 'details' || page.anidbId !== anidbId || page.page !== 1 ||
      typeof page.restricted !== 'boolean' || !usableTitle(page.title) ||
      !Number.isSafeInteger(page.total) || !Array.isArray(page.episodes) || page.episodes.length > page.total ||
      ![null, 2].includes(page.nextPage) || (page.nextPage === null) !== (page.episodes.length === page.total) ||
      page.complete !== (page.nextPage === null) ||
      new Set(page.episodes.map(row => row.id)).size !== page.episodes.length) return null;
  const episodes = new Map(page.episodes.map(row => [row.id, row]));
  const missing = [...new Set(episodeIds)].filter(id => !episodes.has(id));
  const hasEnoughEvidence = () => page.complete === true || episodeIds.every(id => {
    const entry = episodes.get(id);
    if (entry?.type !== 'Episode') return true;
    // Completion can supply a missing regular episode date only once the
    // full roster has been compared with AniDB's stated episode count.
    return page.kind === 'series'
      ? entry.airDate != null && (!parsePartialDate(entry.airDate) || exactDate(entry.airDate))
      : Boolean(entry.airDate);
  });
  if (page.complete === true || missing.length === 0 && hasEnoughEvidence()) return { detail: page, episodes };
  // Exact reads save the whole-title walk for narrow selections. A missing
  // exact response can still be resolved through the bounded historical path.
  if (readEpisode && missing.length > 0 && missing.length <= 8) {
    for (const episodeId of missing) {
      const row = await readEpisode({ anidbId, episodeId });
      if (row?.state === 'busy') return { state: 'busy' };
      if (row === null || row === undefined) break;
      if (row.id !== episodeId || !Number.isSafeInteger(row.number) || row.number < 1 ||
          typeof row.type !== 'string' || typeof row.title !== 'string') return null;
      episodes.set(episodeId, row);
    }
    if (missing.every(id => episodes.has(id)) && hasEnoughEvidence()) return { detail: page, episodes };
  }
  if (!allowFullWalk) return null;
  const detail = await collectAniDbDetail({ anidbId,
    loadPage: args => args.page === 1 ? page : loadPage(args) });
  if (detail.state === 'busy') return detail;
  return safeDetail(detail) ? { detail, episodes: new Map(detail.episodes.map(row => [row.id, row])) } : null;
}

// A roster larger than the full catalogue walk can still establish one
// explicit regular episode. Do not present this projection as a full season.
export async function readLargeExactEpisode({ anidbId, episodeId, first, readEpisode }) {
  if (first?.kind !== 'series' || first.total <= 2_000 || first.complete !== false) return null;
  const selection = await readSelectedReleaseDetail({ anidbId, episodeIds: [episodeId], first,
    readEpisode, allowFullWalk: false });
  const episode = selection?.episodes?.get(episodeId);
  if (episode?.type !== 'Episode' || !exactDate(episode.airDate)) return null;
  return { ...first, episodes: [episode], exactEpisodeId: episodeId };
}

export async function readStoryExtraReleaseChecks({ targets, loadPage, readEpisode, today }) {
  const byTitle = Map.groupBy(targets, target => target.anidbId);
  const checked = new Map();
  for (const [anidbId, rows] of byTitle) {
    const selection = await readSelectedReleaseDetail({ anidbId, episodeIds: rows.map(row => row.episodeId),
      loadPage, readEpisode });
    for (const { episodeId } of rows) {
      checked.set(episodeId, selection?.state === 'busy'
        ? { state: 'held', reason: 'metadata_reader_busy' }
        : checkEpisode(selection?.episodes, episodeId, selection?.detail, today));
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
  const timing = releaseTiming(detail, episode, today);
  const release = timing?.datedFilm ? 'completed' : requestReleaseState(detail, timing?.due ?? today);
  if (!timing || !['airing', 'completed'].includes(release))
    return { state: 'held', reason: 'selected_extra_release_unknown' };
  if (timing.due) return { state: 'held', reason: 'selected_extra_not_released' };
  if (episode.type === 'Episode' && release === 'airing' && !parsePartialDate(episode.airDate, true))
    return { state: 'held', reason: 'selected_extra_release_unknown' };
  return { state: 'authorized', restricted: detail.restricted };
}

export function checkDatedFilmRelease(detail, episode, today) {
  if (detail.kind !== 'movie' || episode?.type !== 'Episode') return null;
  const timing = releaseTiming(detail, episode, today);
  if (!timing) return { state: 'held', reason: 'selected_extra_release_unknown' };
  if (timing.due) return { state: 'held', reason: 'selected_extra_not_released' };
  if (timing.datedFilm) return { state: 'authorized', restricted: detail.restricted };
  if (!episode.airDate && detail.complete === true &&
      detail.episodes.filter(entry => entry.type === 'Episode').length === 1 &&
      requestReleaseState(detail, today) === 'completed') {
    return { state: 'authorized', restricted: detail.restricted };
  }
  return { state: 'held', reason: 'selected_extra_release_unknown' };
}

export async function checkDirectStoryRelease({ detail: first, episodeIds, loadPage, readEpisode, today }) {
  const selection = await readSelectedReleaseDetail({
    anidbId: first.anidbId, first, episodeIds, loadPage, readEpisode,
  });
  if (selection?.state === 'busy') return { state: 'held', reason: 'metadata_reader_busy' };
  if (!selection) return { state: 'held', reason: 'detail_unavailable' };
  const { detail, episodes } = selection;
  for (const id of episodeIds) {
    const episode = episodes.get(id);
    if (!['Episode', 'Special'].includes(episode?.type)) return { state: 'held', reason: 'target_missing' };
    if (episode.type === 'Episode' && detail.kind === 'series') {
      if (!regularEpisodeCanRelease(detail, episode, today)) {
        return { state: 'held', reason: 'episode_not_aired' };
      }
      continue;
    }
    const check = episode.type === 'Special' ? checkEpisode(episodes, id, detail, today) : checkDatedFilmRelease(detail, episode, today);
    if (check?.state === 'held') return check;
  }
  return null;
}

export async function readRequestedReleaseDate({ anidbId, episodeIds, loadPage, readEpisode, today,
  nowMs = Date.parse(today) }) {
  const selection = await readSelectedReleaseDetail({ anidbId, episodeIds, loadPage, readEpisode });
  if (!selection?.detail) return null;
  const { detail, episodes } = selection;
  let later = null;
  for (const id of episodeIds) {
    const row = episodes.get(id);
    if (!['Episode', 'Special'].includes(row?.type)) return null;
    if (row.type === 'Episode' && detail.kind === 'series') {
      const date = parsePartialDate(row.airDate);
      if ((row.airDate != null && !date) ||
          (date?.first !== date?.last || !date) &&
          (detail.complete !== true || requestReleaseState(detail, today) !== 'completed')) return null;
      if (date && (!later || date.last > later)) later = date.last;
      continue;
    }
    if (!parsePartialDate(row.airDate)) return null;
    const timing = releaseTiming(detail, row, today);
    const check = row.type === 'Special' ? checkPlannedRelease(detail, row, today)
      : checkDatedFilmRelease(detail, row, today);
    if (!timing || !check || (check.state === 'held' && check.reason !== 'selected_extra_not_released')) return null;
    if (timing.scheduled && (!later || timing.scheduled > later)) later = timing.scheduled;
  }
  const latest = later === null ? null : Date.parse(later);
  return { restricted: detail.restricted, eligibleAfterMs: latest !== null && latest > nowMs ? latest : null };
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

export function createStoryExtrasReader({ loadPage, readRelations, today, recentlyAvailable, recentlyAvailableIds }) {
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
      if (!episodes.length) return [];
      const verifiedIds = recentlyAvailableIds ? await recentlyAvailableIds(detail.anidbId) : null;
      const classifications = new Map(ownSeason ? episodes.map(episode =>
        [episode.id, describeSeasonSpecial(detail.anidbId, episode)]) : []);
      const numberedWorks = ownSeason && detail.kind === 'series' ? numberedSpecialWorks(episodes) : new Map();
      return Promise.all(episodes.map(async episode => {
        const available = verifiedIds ? verifiedIds.has(episode.id)
          : await recentlyAvailable({ anidbId: detail.anidbId, episodeId: episode.id });
        const plan = available ? null : planStoryExtraRelease(detail, episode, currentDate);
        const classification = classifications.get(episode.id);
        const work = !classification?.work && !classification?.presentation && numberedWorks.get(episode.id);
        return { anidbId: detail.anidbId, episodeId: episode.id, kind,
          title: detail.title.trim(), label: storyLabel(detail, episode, ownSeason), relation,
          ...classification, ...(work ? { work } : {}),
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
    // Shoko's installed metadata reader has one slot. Starting unrelated
    // fallbacks together makes the later ones collide on every retry.
    for (const id of sideStories) {
      if (!await mayRead(id)) continue;
      const detail = await load(id);
      if (!safeDetail(detail)) {
        relatedIncomplete = true;
        continue;
      }
      if (detail.restricted && !allowRestricted) continue;
      const kind = formats.get(detail.format);
      if (!kind) continue;
      details.set(id, detail);
      const entries = await collect(detail, kind, 'SideStory');
      if (detail.kind === 'movie' && !entries.length) relatedIncomplete = true;
      options.push(...entries);
    }
    return { state: 'extras', anidbId, options, details, relatedIncomplete };
  };
}
