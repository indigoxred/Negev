const component = /^(?:(?<edition>.+?)(?:\s+[-–—]\s+|:\s+))?(?<family>part|disc|disk|segment)\s+(?<number>[1-9]\d*)(?:\s*(?:of|\/)\s*(?<total>[1-9]\d*))?(?:(?:\s*:\s*|\s+[-–—]\s+)(?<description>\S.*))?$/iu;
const version = /\b(?:edition|cut|version|restoration)\b/iu;
const editionName = value => value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');

export function filmComponent(episode) {
  const label = typeof episode?.title === 'string' ? episode.title.trim() : '';
  const parts = component.exec(label)?.groups;
  if (!parts) return null;
  return {
    edition: [parts.edition, version.test(parts.description ?? '') ? parts.description : null]
      .filter(Boolean).map(editionName).join(' · '),
    family: parts.family.toLowerCase().replace('disk', 'disc'),
    number: Number(parts.number),
    total: parts.total === undefined ? null : Number(parts.total),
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
  // The catalogue uses the same entry type for separate films and alternate cuts.
  const titles = new Set();
  for (const episode of episodes) {
    if (typeof episode.title !== 'string') return false;
    const title = editionName(episode.title);
    const editionLabel = version.test(title) ||
      /(?:^|[\s(:–—-])(?:theatrical|extended|uncut|remastered)[)\]]?$/iu.test(title);
    const genericLabel = /^(?:(?:complete|main) (?:movie|film)$|(?:part|disc|disk|segment) )/iu.test(title);
    if (!title || filmComponent(episode) || editionLabel || genericLabel || titles.has(title)) return false;
    titles.add(title);
  }
  return true;
}

export function filmCollectionLabel(verified, total) {
  return `${verified}/${total} films available`;
}

export function filmEditionAvailable(episodes, verifiedIds, { completeList = true } = {}) {
  if (episodes.some(episode => !filmComponent(episode) && verifiedIds.has(episode.id) &&
      (episode.title?.trim() || completeList && episodes.length === 1))) return true;
  return completeList && completeFilmComponentGroups(episodes)
    .some(episodeIds => episodeIds.every(id => verifiedIds.has(id)));
}
