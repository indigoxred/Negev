const component = /^(?:(?<edition>.+?)(?:\s+[-–—]\s+|:\s+))?(?<family>part|disc|disk|segment)\s+(?<number>[1-9]\d*)(?:\s*(?:of|\/)\s*(?<total>[1-9]\d*))?(?:\s*:\s*\S.*|\s+[-–—]\s+\S.*)?$/iu;

export function filmComponent(episode) {
  const label = typeof episode?.title === 'string' ? episode.title.trim() : '';
  const parts = component.exec(label)?.groups;
  if (!parts) return null;
  return {
    edition: parts.edition?.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en') ?? '',
    family: parts.family.toLowerCase().replace('disk', 'disc'),
    number: Number(parts.number),
    total: parts.total === undefined ? null : Number(parts.total),
  };
}

export function filmEditionAvailable(episodes, verifiedIds, { completeList = true } = {}) {
  const groups = new Map();
  for (const episode of episodes) {
    const title = episode.title?.trim() ?? '';
    const part = filmComponent(episode);
    if (!part) {
      if (verifiedIds.has(episode.id) && (title || completeList && episodes.length === 1)) return true;
      continue;
    }
    if (!completeList) continue;
    const { edition, family, number, total: count } = part;
    if (!Number.isSafeInteger(count) || count < 2 || count > 20 || number > count) continue;
    const key = JSON.stringify([edition, family, count]);
    const group = groups.get(key)?.entries ?? new Map();
    if (!groups.has(key)) groups.set(key, { count, entries: group });
    const ids = group.get(number) ?? [];
    group.set(number, [...ids, episode.id]);
  }
  return [...groups.values()].some(({ count, entries: group }) => group.size === count &&
    [...group.values()].every(ids => ids.length === 1 && verifiedIds.has(ids[0])));
}
