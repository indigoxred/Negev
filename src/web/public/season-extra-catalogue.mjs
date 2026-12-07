// Group display works without changing the AniDB title or episode used for
// requests, release checks, pack matching, and Plex evidence.
// https://frieren-anime.jp/special/dchara/index.html
const frierenMagic = Object.freeze({
  id: 'frieren-magic-episodes',
  title: 'Frieren Mini Anime · Magic Episodes',
  format: 'ONA',
  catalogueUrl: 'https://frieren-anime.jp/special/dchara/index.html',
});

const embeddedWorks = new Map([[17617, {
  work: frierenMagic,
  episodeIds: new Set([
    273428, 273429, 273430, 273622, 273963, 274604, 275800, 276568, 277399,
    277641, 278452, 279096, 294816, 296333, 297279, 298332, 299674, 300902,
    318639, 318640, 318641, 318642, 318643, 318644,
  ]),
  catalogueOnly: new Set([284828, 291316]),
}]]);

export const MAX_INDIVIDUAL_EXTRAS = 20;
export const MAX_STORY_GROUP_EXTRAS = 50;

export function isEmbeddedWorkSelection(anidbId, episodeIds) {
  const entry = embeddedWorks.get(anidbId);
  return entry !== undefined && episodeIds.length > 0 &&
    episodeIds.every(id => entry.episodeIds.has(id));
}

export function seasonExtraWorkKey(option) {
  if (option.presentation === 'catalogue_only' || option.kind === 'movie') return null;
  if (option.work) return `work:${option.anidbId}:${option.work.id}`;
  return option.relation && option.relation !== 'same_title' ? `title:${option.anidbId}` : null;
}

// Match catalogue labels only. A story with a title such as “Opening the
// Door” remains a Special, even when its first word resembles a credit.
const clipLabel = /^(?:(?:creditless|clean|textless)[ ._-]+)?(?:opening|ending|ncop|nced|op|ed|trailer|teaser|pv)(?:[ ._-]*[0-9]{1,3}[a-z]?)?$/i;

export function describeSeasonSpecial(anidbId, episode) {
  if (episode.type !== 'Special') return {};
  const catalogue = embeddedWorks.get(anidbId);
  if (catalogue?.episodeIds.has(episode.id)) return { work: catalogue.work };
  const title = episode.title?.trim();
  const clipTitle = title?.replace(/^episode[ ._-]+\d{1,3}[ ._:-]+/i, '') ?? '';
  if (catalogue?.catalogueOnly.has(episode.id) || clipLabel.test(clipTitle) ||
      /^(?:famous scene )?key animation collection$/i.test(clipTitle)) {
    return { presentation: 'catalogue_only' };
  }
  if (!title || /^(?:episode\s+)?(?:s|special\s*)\s*\d+$/i.test(title)) {
    return { presentation: 'other_special' };
  }
  return {};
}

export function embeddedSeasonWorks(anidbId, episodes) {
  const works = episodes.map(episode => describeSeasonSpecial(anidbId, episode).work).filter(Boolean);
  return [...new Set(works)];
}
