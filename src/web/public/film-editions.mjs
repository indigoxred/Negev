const component = /^(?:(?<edition>.+?)(?:\s+[-–—]\s+|:\s+))?(?<family>part|disc|disk|segment)\s+(?<number>[1-9]\d*)(?:\s*(?:of|\/)\s*(?<total>[1-9]\d*))?(?:(?:\s*:\s*|\s+[-–—]\s+)(?<description>\S.*))?$/iu;
const version = /\b(?:edition|cut|version|restoration)\b/iu;
const editionName = value => value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
const isEditionName = title => version.test(title) ||
  /(?:^|[\s(:–—-])(?:theatrical|extended|uncut|remastered)[)\]]?$/iu.test(title);
const generic = /^(?:(?:complete|main) (?:movie|film)$|(?:part|disc|disk|segment) )/iu;

// AniDB sometimes calls independently released films Parts 1, 2, etc.
// Require the complete sequence, a distinct named film and independently
// dated release at each coordinate before treating the labels as films.
export function numberedFilmCollection(episodes) {
  if (episodes.length < 2) return false;
  const titles = new Set();
  let previousDate = '';
  const ordered = [...episodes].sort((a, b) => a.number - b.number);
  for (let i = 0; i < ordered.length; i++) {
    const { number, title, airDate } = ordered[i];
    const part = typeof title === 'string' ? component.exec(title.trim())?.groups : null;
    if (number !== i + 1 || part?.family.toLowerCase() !== 'part' ||
        Number(part.number) !== number || part.total !== undefined ||
        part.edition !== undefined || typeof part.description !== 'string') return false;
    const name = editionName(part.description);
    if (!name || generic.test(name) || isEditionName(name) || titles.has(name)) return false;
    if (typeof airDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(airDate) ||
        airDate <= previousDate) return false;
    const date = Date.parse(`${airDate}T00:00:00Z`);
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== airDate) return false;
    titles.add(name);
    previousDate = airDate;
  }
  return true;
}

export function filmComponent(episode) {
  const label = typeof episode?.title === 'string' ? episode.title.trim() : '';
  const parts = component.exec(label)?.groups;
  if (!parts) return null;
  return {
    edition: [parts.edition, isEditionName(parts.description ?? '') ? parts.description : null]
      .filter(Boolean).map(editionName).join(' · '),
    family: parts.family.toLowerCase().replace('disk', 'disc'),
    number: Number(parts.number),
    total: parts.total === undefined ? null : Number(parts.total),
    description: parts.description ?? null,
  };
}

export function completeFilmComponentGroups(episodes) {
  const groups = new Map();
  for (const episode of episodes) {
    const part = filmComponent(episode);
    if (!part) continue;
    const { edition, family, number, total: count } = part;
    if (!Number.isSafeInteger(count) || count < 2 || count > 20 || number > count) continue;
    const key = JSON.stringify([edition, family, count]);
    const group = groups.get(key)?.entries ?? new Map();
    if (!groups.has(key)) groups.set(key, { count, entries: group });
    const ids = group.get(number) ?? [];
    group.set(number, [...ids, episode.id]);
  }
  return [...groups.values()].filter(({ count, entries }) => entries.size === count &&
    [...entries.values()].every(ids => ids.length === 1))
    .map(({ entries }) => [...entries].sort(([a], [b]) => a - b).map(([, ids]) => ids[0]));
}

export function hasDistinctFilmTitles(episodes) {
  if (episodes.length < 2) return false;
  if (numberedFilmCollection(episodes)) return true;
  // The catalogue uses the same entry type for separate films and alternate cuts.
  const titles = new Set();
  for (const episode of episodes) {
    if (typeof episode.title !== 'string') return false;
    const title = editionName(episode.title);
    if (!title || filmComponent(episode) || isEditionName(title) || generic.test(title) ||
        titles.has(title)) return false;
    titles.add(title);
  }
  return true;
}

export function filmCollectionLabel(verified, total) {
  return `${verified}/${total} films available`;
}

export function filmEditionAvailable(episodes, verifiedIds, { completeList = true } = {}) {
  if (completeList && numberedFilmCollection(episodes)) {
    return episodes.some(episode => verifiedIds.has(episode.id));
  }
  if (episodes.some(episode => !filmComponent(episode) && verifiedIds.has(episode.id) &&
      (episode.title?.trim() || completeList && episodes.length === 1))) return true;
  return completeList && completeFilmComponentGroups(episodes)
    .some(episodeIds => episodeIds.every(id => verifiedIds.has(id)));
}

// Only promote a complete presentation. Collections retain per-film actions.
export function playableFilmEdition(episodes, nextPage) {
  if (nextPage !== null) return [];
  const entries = episodes.filter(e => e.type === 'Episode');
  if (hasDistinctFilmTitles(entries)) return [];
  const verified = e => e.availability === 'available';
  const singles = entries.filter(e => verified(e) && !filmComponent(e) &&
    (e.title?.trim() || entries.length === 1));
  const byId = new Map(entries.map(e => [e.id,e]));
  const sets = completeFilmComponentGroups(entries)
    .map(ids => ids.map(id => byId.get(id))).filter(group => group.every(verified));
  const choices = [...singles.map(e => [e]), ...sets];
  return choices.find(group => group.every(e => e.directLink === true)) ?? choices[0] ?? [];
}
