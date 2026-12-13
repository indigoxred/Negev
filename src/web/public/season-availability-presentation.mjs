import { filmCollectionLabel, filmEditionAvailable, hasDistinctFilmTitles } from './film-editions.mjs';

export function summarizeSeasonAvailability({ kind, episodes, nextPage, episodeCount }) {
  if (kind !== 'series' || !Array.isArray(episodes)) return null;
  const regular = episodes.filter((episode) => episode.type === 'Episode');
  return { verified: regular.filter((episode) =>
    episode.availability === 'available').length,
  total: regular.length, completeList: nextPage === null && !incompleteRegularRoster(episodeCount, regular.length) };
}

export function incompleteRegularRoster(episodeCount, listed) {
  return Number.isSafeInteger(episodeCount) && episodeCount > listed;
}

function validSchedule(season, schedule) {
  const valid = Number.isSafeInteger(season?.total) &&
    Number.isSafeInteger(season?.verified) &&
    Number.isSafeInteger(schedule?.total) && schedule.total === season.total &&
    Number.isSafeInteger(schedule.aired) &&
    Number.isSafeInteger(schedule.upcoming) &&
    Number.isSafeInteger(schedule.undated) &&
    schedule.aired + schedule.upcoming + schedule.undated === season.total &&
    Number.isSafeInteger(schedule.verifiedAired) &&
    schedule.verifiedAired >= 0 && schedule.verifiedAired <= schedule.aired;
  return valid && schedule.aired >= 0 && schedule.upcoming >= 0 && schedule.undated >= 0 &&
    schedule.verifiedAired <= season.verified;
}

export function episodeCoverage(season, schedule) {
  if (!Number.isSafeInteger(season?.total) || !Number.isSafeInteger(season?.verified) ||
      season.verified < 0 || season.verified > season.total || season.total <= 0) return null;
  if (validSchedule(season, schedule) && schedule.aired > 0 && schedule.aired < season.total) {
    return { verified: schedule.verifiedAired, total: schedule.aired, aired: true };
  }
  return { verified: season.verified, total: season.total, aired: false };
}

export function seasonAvailabilityText(season, schedule) {
  if (!validSchedule(season, schedule) || schedule.upcoming === 0 && schedule.undated === 0) {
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
  regularSeason, regularSchedule, episodeCount, monitorFuture = false, verifiedTitleItems = 0 }) {
  const pageCount = episodes.filter((episode) =>
    episode.availability === 'available').length;
  const alternate=episodes.find(episode=>episode.type==='Other' && episode.availability==='available');
  const titleHasProof = verifiedTitleItems > 0 || pageCount > 0;
  if (kind === 'movie') {
    const film = summarizeFilmAvailability({ kind, episodes, nextPage });
    const waiting = episodes.filter(e=>e.type==='Episode' && e.requestEligible === false &&
      e.availability !== 'available');
    if (film.collection && waiting.length) {
      const released = film.total - waiting.length;
      const upcoming = waiting.filter(e=>e.releaseHold==='selected_extra_not_released').length;
      const note = [upcoming && upcoming+' upcoming', waiting.length > upcoming &&
        (waiting.length-upcoming)+' without a confirmed date'].filter(Boolean).join(' · ');
      return {text: (released ? `${film.verified}/${released} released films available` : 'No released films') +
        ' · ' + note, available:film.verified>0, state:film.verified===released&&released?'available':'partial'};
    }
    if (film.collection && film.verified > 0) return {
      text: `${filmCollectionLabel(film.verified, film.total)} · Verified playable in Plex.`,
      available: true, state: film.verified === film.total ? 'available' : 'partial' };
    const otherEntries = film.total > film.verified
      ? 'Some other film entries have no verified Plex match.' : 'Other editions and extras are separate.';
    if (film.available) return {
      text: `Already available · ${film.verified} verified main film entr${film.verified === 1 ? 'y' : 'ies'} playable in Plex. ${otherEntries}`,
      available: true, state: 'available' };
    if (film.verified > 0) return {
      text: 'Some film parts playable · No complete edition has a verified Plex match.',
      available: false, state: 'partial' };
    if (alternate) return {
      text: 'Alternate entry playable in Plex · No verified match for the main film.',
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
      regularSeason.total > 0 && !incompleteRegularRoster(episodeCount, regularSeason.total) && regularSeason.verified >= 0 &&
      regularSeason.verified <= regularSeason.total;
    const season = validFull ? regularSeason :
      summarizeSeasonAvailability({ kind, episodes, nextPage, episodeCount });
    if (season?.total > 0) {
      if (season.verified===0 && alternate) return {
        text:'Alternate entry playable in Plex · No verified match for regular episodes.',
        available:false,state:'partial' };
      const completeCount = validFull || season.completeList;
      const airedComplete = regularSchedule?.total === season.total &&
        (regularSchedule.upcoming > 0 || monitorFuture && regularSchedule.undated > 0) && regularSchedule.aired > 0 &&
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
        season.verified < season.total && !regularSchedule?.upcoming && !regularSchedule?.undated
        ? ` ${season.total - season.verified} episode${season.total - season.verified === 1 ? ' has' : 's have'} no verified Plex match.` : '';
      const incomplete = nextPage === null && incompleteRegularRoster(episodeCount, season.total);
      const description = incomplete && episodeCoverage(season, regularSchedule)?.aired
        ? seasonAvailabilityText(season, regularSchedule) + ' The catalogue lists '+season.total+' of '+episodeCount+' expected episodes.'
        : incomplete
        ? season.verified+' of '+season.total+' listed episodes playable. The catalogue lists '+episodeCount+' expected episodes.'
        : completeCount
        ? seasonAvailabilityText(season, regularSchedule).replace(
          / Specials are separate\.$/, `${missingCount} Specials are separate.`)
        : `${season.verified} regular episodes on this page verified playable in Plex. More episodes remain to load.`;
      return {
        text: `${incomplete ? 'Episode list incomplete' : label} · ${description}`,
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
  const available = filmEditionAvailable(main.map((episode, id) => ({ ...episode, id })),
    new Set(main.flatMap((episode, id) => episode.availability === 'available' ? [id] : [])),
    { completeList: nextPage === null });
  return { verified, total: main.length,
    completeList: nextPage === null, available,
    ...(nextPage === null && hasDistinctFilmTitles(main) ? { collection: true } : {}) };
}

export function installmentRequestState({ kind, episodes, nextPage,
  monitorFuture = false, regularSeason = null, episodeCount }) {
  if (kind === 'movie') return summarizeFilmAvailability({ kind, episodes, nextPage })?.available
    ? 'already_available' : 'requestable';
  if (monitorFuture === true) return 'requestable';
  if (kind === 'series' && Number.isSafeInteger(regularSeason?.total) &&
      regularSeason.total > 0 && !incompleteRegularRoster(episodeCount, regularSeason.total) &&
      regularSeason.verified === regularSeason.total) return 'already_available';
  const season = summarizeSeasonAvailability({ kind, episodes, nextPage, episodeCount });
  return season?.completeList && season.total > 0 && season.verified === season.total
    ? 'already_available' : 'requestable';
}

export function filmEntryRequestState({ episodes, nextPage, selectedId, requestsOpen }) {
  if (requestsOpen === false) return 'requests_closed';
  if (nextPage === null && !episodes?.some(episode => episode.type === 'Episode')) return 'no_entries';
  const selected = episodes?.find((episode) => episode.id === selectedId);
  if (selected?.type !== 'Episode') return 'entry_unavailable';
  if (selected.availability === 'available') return 'already_available';
  if (selected.requestEligible === false) return selected.releaseHold === 'selected_extra_not_released'
    ? 'upcoming' : 'date_unknown';
  return 'requestable';
}

// A complete, independently numbered recap sequence is a display breakdown.
// It never removes a regular target or supplies playback evidence.
export function recapBreakdown(episodes, total) {
  const rows = episodes.filter(e=>e.type==='Episode').sort((a,b)=>a.number-b.number);
  if (rows.length!==total || rows.some((e,i)=>e.number!==i+1)) return null;
  const recaps = rows.filter(e=>/^(?:Summary|Recap) [1-9]\d*$/i.test(e.title));
  if (recaps.length<2 || recaps.length*2>=total || recaps.some((ep,i)=>
    Number(ep.title.split(' ')[1])!==i+1 || ep.number<=1 ||
    (i>0 && ep.number<=recaps[i-1].number+1))) return null;
  const count = entries=>entries.filter(e=>e.availability==='available').length;
  return {story:total-recaps.length, storyVerified:count(rows)-count(recaps),
    recap:recaps.length,recapVerified:count(recaps),numbers:recaps.map(e=>e.number)};
}
