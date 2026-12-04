import { filmEditionAvailable, isFilmComponent } from './film-editions.mjs';

export function summarizeSeasonAvailability({ kind, episodes, nextPage }) {
  if (kind !== 'series' || !Array.isArray(episodes)) return null;
  const regular = episodes.filter((episode) => episode.type === 'Episode');
  return { verified: regular.filter((episode) =>
    episode.availability === 'available').length,
  total: regular.length, completeList: nextPage === null };
}

export function seasonAvailabilityText(season, schedule) {
  const valid = Number.isSafeInteger(season?.total) &&
    Number.isSafeInteger(season?.verified) &&
    Number.isSafeInteger(schedule?.total) && schedule.total === season.total &&
    Number.isSafeInteger(schedule.aired) &&
    Number.isSafeInteger(schedule.upcoming) &&
    Number.isSafeInteger(schedule.undated) &&
    schedule.aired + schedule.upcoming + schedule.undated === season.total &&
    Number.isSafeInteger(schedule.verifiedAired) &&
    schedule.verifiedAired >= 0 && schedule.verifiedAired <= schedule.aired;
  if (!valid || schedule.upcoming === 0 && schedule.undated === 0) {
    return `${season.verified} of ${season.total} regular episodes verified playable in Plex. Specials are separate.`;
  }
  if (schedule.aired === 0 && schedule.upcoming === 0) {
    return `${season.verified} of ${season.total} listed regular episodes verified playable in Plex. Air dates are not confirmed; these entries are not classified as upcoming or missing. Specials are separate.`;
  }
  const portions = [
    `${schedule.verifiedAired} of ${schedule.aired} aired regular episodes verified playable in Plex.`,
    ...(schedule.upcoming ? [`${schedule.upcoming} upcoming episode${schedule.upcoming === 1 ? ' is' : 's are'} scheduled; ${schedule.upcoming === 1 ? 'it is' : 'they are'} not missing downloads.`] : []),
    ...(schedule.undated ? [`${schedule.undated} listed episode${schedule.undated === 1 ? ' has' : 's have'} no confirmed air date.`] : []),
    'Specials are separate.',
  ];
  return portions.join(' ');
}

export function titleAvailabilitySummary({ kind, episodes, nextPage,
  regularSeason, regularSchedule, monitorFuture = false, verifiedTitleItems = 0 }) {
  const pageCount = episodes.filter((episode) =>
    episode.availability === 'available').length;
  const titleHasProof = verifiedTitleItems > 0 || pageCount > 0;
  if (kind === 'movie') {
    const film = summarizeFilmAvailability({ kind, episodes, nextPage });
    const otherEntries = film.total > film.verified
      ? 'Some other film entries have no verified Plex match.' : 'Other editions and extras are separate.';
    if (film.available) return {
      text: `Already available · ${film.verified} verified main film entr${film.verified === 1 ? 'y' : 'ies'} playable in Plex. ${otherEntries}`,
      available: true, state: 'available' };
    if (film.verified > 0) return {
      text: 'Some film parts playable · No complete edition has a verified Plex match.',
      available: false, state: 'partial' };
    if (titleHasProof) return {
      text: 'No verified film match on this page · Other items for this title are playable in Plex.',
      available: false, state: 'unverified' };
    if (film.total > 0) return {
      text: film.completeList
        ? 'No verified film match · Negev has no playback match for a main film entry in Plex.'
        : 'No verified film match on this page · More film entries remain to load.',
      available: false, state: 'unverified' };
  }
  if (kind === 'series') {
    const validFull = Number.isSafeInteger(regularSeason?.total) &&
      Number.isSafeInteger(regularSeason?.verified) &&
      regularSeason.total > 0 && regularSeason.verified >= 0 &&
      regularSeason.verified <= regularSeason.total;
    const season = validFull ? regularSeason :
      summarizeSeasonAvailability({ kind, episodes, nextPage });
    if (season?.total > 0) {
      const completeCount = validFull || season.completeList;
      const airedComplete = regularSchedule?.total === season.total &&
        regularSchedule.upcoming > 0 && regularSchedule.aired > 0 &&
        regularSchedule.verifiedAired === regularSchedule.aired;
      const notAired = completeCount && season.verified === 0 &&
        regularSchedule?.total === season.total && regularSchedule.aired === 0 &&
        regularSchedule.upcoming === season.total;
      const label = notAired ? 'No episodes aired yet' : !completeCount ? season.verified > 0
        ? 'Partially verified' : 'No verified episode match on this page'
        : airedComplete ? 'Available so far'
          : season.verified === season.total ? monitorFuture
            ? 'Available so far' : 'Already available'
            : season.verified > 0 ? 'Partially available' : 'No verified episode match';
      const missingCount = completeCount && season.verified > 0 &&
        season.verified < season.total && !regularSchedule?.upcoming
        ? ` ${season.total - season.verified} episode${season.total - season.verified === 1 ? ' has' : 's have'} no verified Plex match.` : '';
      const description = completeCount
        ? seasonAvailabilityText(season, regularSchedule).replace(
          / Specials are separate\.$/, `${missingCount} Specials are separate.`)
        : `${season.verified} regular episodes on this page verified playable in Plex. More episodes remain to load.`;
      return {
        text: `${label} · ${description}`,
        available: season.verified > 0,
        state: season.verified === 0 ? 'unverified' :
          label === 'Already available' || label === 'Available so far'
            ? 'available' : 'partial' };
    }
    if (titleHasProof) return {
      text: 'No verified regular episode match · Other items for this title are playable in Plex.',
      available: false, state: 'unverified' };
  }
  return { text: 'No verified Plex match · Negev has no saved playback match for this title.',
    available: false, state: 'unverified' };
}

export function summarizeFilmAvailability({ kind, episodes, nextPage }) {
  if (kind !== 'movie' || !Array.isArray(episodes)) return null;
  const main = episodes.filter((episode) => episode.type === 'Episode');
  const verified = main.filter((episode) =>
    episode.availability === 'available').length;
  const available = main.some(isFilmComponent)
    ? filmEditionAvailable(main.map((episode, id) => ({ ...episode, id })),
      new Set(main.flatMap((episode, id) => episode.availability === 'available' ? [id] : [])))
    : verified > 0;
  return { verified, total: main.length,
    completeList: nextPage === null, available };
}

export function installmentRequestState({ kind, episodes, nextPage,
  monitorFuture = false, regularSeason = null }) {
  if (kind === 'movie') return summarizeFilmAvailability({ kind, episodes, nextPage })?.available
    ? 'already_available' : 'requestable';
  if (monitorFuture === true) return 'requestable';
  if (kind === 'series' && Number.isSafeInteger(regularSeason?.total) &&
      regularSeason.total > 0 &&
      regularSeason.verified === regularSeason.total) return 'already_available';
  const season = summarizeSeasonAvailability({ kind, episodes, nextPage });
  return season?.completeList && season.total > 0 && season.verified === season.total
    ? 'already_available' : 'requestable';
}

export function filmEntryRequestState({ episodes, nextPage, selectedId }) {
  if (installmentRequestState({ kind: 'movie', episodes, nextPage }) ===
      'already_available') return 'already_available';
  const selected = episodes?.find((episode) => episode.id === selectedId);
  return selected?.type === 'Episode' && selected.availability !== 'available'
    ? 'requestable' : 'entry_unavailable';
}
