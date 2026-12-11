import { parsePartialDate } from '../catalogue/infer-release-state.mjs';

// A title-wide positive count may include Specials. Only intersecting exact
// episode IDs with the complete regular-episode catalogue can count a season.
export function countVerifiedRegularEpisodes({ regularIds, verifiedIds }) {
  if (!Array.isArray(regularIds) || !(verifiedIds instanceof Set) ||
      regularIds.some((id) => !Number.isSafeInteger(id) || id < 1)) return null;
  return { verified: regularIds.filter((id) => verifiedIds.has(id)).length,
    total: regularIds.length };
}

export function summarizeRegularEpisodeGaps(episodes, verifiedIds, asOf) {
  if (!episodes) return null;
  const missing = episodes.filter(episode => !verifiedIds.has(episode.id));
  if (!missing.length || missing.length === episodes.length) return null;
  const counts = new Map();
  for (const { number } of episodes) counts.set(number, (counts.get(number) ?? 0) + 1);
  const numbers = rows => {
    if (rows.length > 12) return null;
    const values = rows.map(row => row.number);
    return values.every(number => Number.isSafeInteger(number) && number > 0 && counts.get(number) === 1)
      ? values.sort((a, b) => a - b) : null;
  };
  const all = numbers(missing);
  const aired = numbers(missing.filter(episode => {
    const date = parsePartialDate(episode.airDate, true);
    return date !== null && date.first <= asOf;
  }));
  return all?.length || aired?.length ? { all, aired } : null;
}
