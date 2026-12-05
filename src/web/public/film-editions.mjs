const component = /^(part|disc|disk|segment)\s+([1-9]\d*)(?:\s*(?:of|\/)\s*([1-9]\d*))?$/i;

export const isFilmComponent = episode => component.test(episode?.title?.trim() ?? '');

export function filmEditionAvailable(episodes, verifiedIds, { completeList = true } = {}) {
  const groups = new Map();
  for (const episode of episodes) {
    const title = episode.title?.trim() ?? '';
    const part = component.exec(title);
    if (!part) {
      if (verifiedIds.has(episode.id) && (title || completeList && episodes.length === 1)) return true;
      continue;
    }
    const count = Number(part[3]);
    const number = Number(part[2]);
    if (!Number.isSafeInteger(count) || count < 2 || count > 20 || number > count) continue;
    const family = part[1].toLowerCase().replace('disk', 'disc');
    const key = family + ':' + count;
    const { entries: group } = groups.get(key) ?? { entries: new Map() };
    if (!groups.has(key)) groups.set(key, { count, entries: group });
    const ids = group.get(number) ?? [];
    group.set(number, [...ids, episode.id]);
  }
  return [...groups.values()].some(({ count, entries: group }) => group.size === count &&
    [...group.values()].every(ids => ids.length === 1 && verifiedIds.has(ids[0])));
}
