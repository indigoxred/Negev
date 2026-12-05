import { inferReleaseState, parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { hasStatedRegularEpisodes } from '../catalogue/stated-episode-count.mjs';

// Title and request views use the same inference for future-episode watches.
export function requestReleaseState(detail, currentDate) {
  const release = inferReleaseState({ ...detail, today: currentDate });
  if (!['airing', 'upcoming', 'completed'].includes(release.state)) return release.state;
  if (detail.kind !== 'series' || release.state !== 'completed' || hasStatedRegularEpisodes(detail)) return release.state;
  // A page is only a slice. Its size cannot override a known historical end.
  // When a full read actually proves entries are missing, keep watching for them.
  return parsePartialDate(detail.endDate) && !(detail.complete === true && detail.episodeCount > 0)
    ? 'completed' : 'airing';
}
