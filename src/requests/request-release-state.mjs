import { inferReleaseState } from '../catalogue/infer-release-state.mjs';
import { hasStatedRegularEpisodes } from '../catalogue/stated-episode-count.mjs';

// Title and request views use the same inference for future-episode watches.
export function requestReleaseState(detail, currentDate) {
  const release = inferReleaseState({ ...detail, today: currentDate });
  if (!['airing', 'upcoming', 'completed'].includes(release.state)) return release.state;
  return detail.kind === 'series' && release.state === 'completed' &&
    !hasStatedRegularEpisodes(detail) ? 'airing' : release.state;
}
