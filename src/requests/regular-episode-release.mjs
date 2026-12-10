import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { requestReleaseState } from './request-release-state.mjs';

// The enclosing schedule must be coherent even when a selected episode has an
// exact date and the caller cannot read the entire roster.
export function regularEpisodeCanRelease(detail, episode, today) {
  if (!parsePartialDate(today, true) || detail.kind !== 'series' ||
      episode?.type !== 'Episode') return false;
  const date = parsePartialDate(episode.airDate);
  const start = parsePartialDate(detail.airDate);
  const end = parsePartialDate(detail.endDate);
  if ((episode.airDate != null && !date) || (detail.airDate != null && !start) ||
      (detail.endDate != null && !end) || (end && start && end.last < start.first) ||
      (date && end && date.first > end.last) ||
      start?.first > today || date?.last > today) return false;
  if (episode.editionAlias===true) return Boolean(date && date.first===date.last);
  return Boolean(date && date.first === date.last) ||
    (detail.complete === true && requestReleaseState(detail, today) === 'completed');
}
