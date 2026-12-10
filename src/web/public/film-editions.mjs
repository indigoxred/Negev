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

export function filmEditionAvailable(episodes, verifiedIds, { completeList = true } = {}) {
  if (episodes.some(episode => !filmComponent(episode) && verifiedIds.has(episode.id) &&
      (episode.title?.trim() || completeList && episodes.length === 1))) return true;
  return completeList && completeFilmComponentGroups(episodes)
    .some(episodeIds => episodeIds.every(id => verifiedIds.has(id)));
}
