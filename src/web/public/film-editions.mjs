const component = /^(?:part|disc|disk|segment)\s+([1-9]\d*)(?:\s*(?:of|\/)\s*([1-9]\d*))?$/i;

export const isFilmComponent = episode => component.test(episode?.title?.trim() ?? '');

export function filmEditionAvailable(episodes, verifiedIds) {
  const groups = new Map();
  for (const episode of episodes) {
    const title = episode.title?.trim() ?? '';
    const part = component.exec(title);
    if (!part) {
      if (verifiedIds.has(episode.id) && (episodes.length === 1 || title)) return true;
      continue;
    }
    const count = Number(part[2]);
    const number = Number(part[1]);
    if (!Number.isSafeInteger(count) || count < 2 || count > 20 || number > count) continue;
    const group = groups.get(count) ?? new Map();
    if (!groups.has(count)) groups.set(count, group);
    const ids = group.get(number) ?? [];
    group.set(number, [...ids, episode.id]);
  }
  return [...groups].some(([count, group]) => group.size === count &&
    [...group.values()].every(ids => ids.length === 1 && verifiedIds.has(ids[0])));
}
