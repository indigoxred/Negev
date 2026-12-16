import { numberedSpecialWorks } from '../catalogue/numbered-special-works.mjs';

const withoutCatalogueYear = title => typeof title === 'string' ? title.replace(/\s+\((?:19|20)\d{2}\)$/, '') : null;

// Only the current AniDB detail and same-ID title source may supply these
// search terms. A browser-provided release query is never trusted directly.
export function trustedReleaseQueries(title, aliases = []) {
  const queries = [];
  const seen = new Set();
  const maxQueries = 4;
  for (const value of [title, withoutCatalogueYear(title),
    ...(Array.isArray(aliases) ? aliases.slice(0, 10) : [])]) {
    if (typeof value !== 'string') continue;
    const full = value.trim();
    // AniDB can give a unique main title followed by a long subtitle. Use
    // that named main title when the full title cannot fit Prowlarr's query
    // limit. Independent title, episode, and file checks still gate a grab.
    const long = full.length > 120;
    const main = long ? full.split(/[:：]/u, 1)[0].trim() : full;
    const query = !long || (main !== full && main.length >= 16 &&
      main.split(/\s+/u).length >= 3) ? main : null;
    if (query !== null && ([...query].length < 2 || query.length > 120 ||
        /[\x00-\x1f\x7f]/.test(query))) continue;
    // Prowlarr treats punctuation in a long AniDB main title literally for
    // some indexers. Search its distinctive leading words as a second same-ID
    // retrieval hint; torrent files still need exact identity validation.
    const words = long ? (query ?? full).match(/[\p{L}\p{N}]+/gu) ?? [] : [];
    const plainPrefix = words.slice(0, 3).join(' ');
    for (const candidate of [...(query ? [query] : []),
      ...(words.length >= 4 && plainPrefix.length >= 16 &&
        plainPrefix.length <= 120 ? [plainPrefix] : [])]) {
      const key = candidate.toLocaleLowerCase('en');
      if (seen.has(key)) continue;
      seen.add(key);
      queries.push(candidate);
      if (queries.length === maxQueries) return queries;
    }
  }
  // Long official names can fit the provider limit while differing from
  // indexer spelling in later words. Reuse only spare slots for retrieval;
  // these prefixes never become trustedIdentityTitles or bypass exact preview.
  for (const value of [title, ...(Array.isArray(aliases) ? aliases.slice(0, 10) : [])]) {
    if (queries.length === maxQueries) break;
    if (typeof value !== 'string' || value.length < 60) continue;
    const words = value.match(/[\p{L}\p{N}]+/gu) ?? [];
    const prefix = words.slice(0, 3).join(' ');
    const key = prefix.toLocaleLowerCase('en');
    if (words.length < 8 || prefix.length < 16 || prefix.length > 120 || seen.has(key)) continue;
    queries.push(prefix);
    seen.add(key);
  }
  // Reuse spare query slots only after retaining the existing same-ID names.
  for (const query of [...queries]) {
    const neutral=query.replace(/[:：]/gu,' ').replace(/\s+/gu,' ').trim();
    const key=neutral.toLocaleLowerCase('en');
    if(neutral!==query&&!seen.has(key)) {
      queries.push(neutral);seen.add(key);
      if(queries.length===maxQueries)break;
    }
  }
  return queries;
}

// Search prefixes retrieve candidates; they are not evidence that a release
// belongs to the AniDB title. Only the main title or same-ID official names
// may establish the provisional file-planning identity.
// Retrieval only. Removing a catalogue cour qualifier never establishes identity.
export function courHints(title,aliases) {
  const suffix=/\s+\((?:19|20)\d{2} [1-4] Cour\)$/iu;
  return trustedReleaseQueries(title,aliases).filter(q=>suffix.test(q))
    .map(q=>q.replace(suffix,'')).filter(q=>q.length>=12 && /\S+\s+\S+/u.test(q)).slice(0,2);
}

export function trustedPackQueries(title, aliases = []) {
  const queries = trustedReleaseQueries(title, aliases);
  const batches = queries.map(query => `${query} batch`)
    .filter(query => query.length <= 120);
  // A bare installment number can be swallowed by fuzzy indexer searches.
  // Spell it out for retrieval while preserving the original identity names.
  const canonical = queries[0] === title ? title : '';
  const numbered = /^(.+[^\s]) ([2-9]|[1-9]\d)$/u.exec(canonical);
  const base = withoutCatalogueYear(canonical);
  if (base && !/\d|\b(?:season|part|volume|episode|final)\b/iu.test(base)) {
    // First-season labels are retrieval hints even when the catalogue has
    // no season suffix. Keep these outside trustedIdentityTitles.
    const names = [...new Set(trustedIdentityTitles(title, aliases)
      .map(withoutCatalogueYear).filter(name => name && !/\d|\b(?:season|part|volume|episode|final)\b/iu.test(name)))];
    const first = names.slice(0, 2).flatMap(name => [`${name} Season 1`, `${name} S01`])
      .filter(query => query.length <= 120);
    return [...first, ...batches];
  }
  if (!numbered || !/\p{L}/u.test(numbered[1]) ||
      /\b(?:season|part|volume|episode)$/iu.test(numbered[1])) return batches;
  const precise = `${numbered[1]} Season ${numbered[2]}`;
  return precise.length <= 120 && !queries.includes(precise) ? [precise, ...batches] : batches;
}

// These phrases retrieve candidates. They do not establish file identity.
export function trustedExtraRetrievalQueries(detail, request, aliases) {
  const [title] = trustedIdentityTitles(detail.title, aliases);
  if (!title || detail.kind !== 'series') return [];
  const { episodeIds } = request;
  const special = episodeIds.length === 1 && detail.episodes.find(episode =>
    episode.id === episodeIds[0] && episode.type === 'Special');
  const base = title.replace(/\s+\((?:19|20)\d{2}\)$/, '').split(/[:：]/u, 1)[0].trim();
  const meaningfulName = special && typeof special.title === 'string' &&
    !/^(?:episode|special|ova|ona)\s*\w{0,5}$/iu.test(special.title.trim());
  let work;
  if (request.linkedExtraWork === true && detail.complete === true && episodeIds.length > 1) {
    const works = numberedSpecialWorks(detail.episodes);
    const first = works.get(episodeIds[0]);
    if (first && episodeIds.every(id => works.get(id) === first)) work = first;
  }
  const formatHints = ['OVA', 'OAD'].includes(detail.format) ? ['OVA', 'OAD'] :
    detail.format === 'ONA' || detail.format === 'Web' && request.linkedExtraWork === true ? ['ONA'] : [];
  const hints = special ? [
    ...(meaningfulName ? [`${base} ${special.title.trim()}`] : []),
    `${base} Special`, `${base} Picture Drama`, `${base} SP${String(special.number).padStart(2, '0')}`,
  ] : work ? [`${base} ${work.title.split(/[:：]/u).at(-1).trim()}`, `${work.title} ${work.format}`] :
    formatHints.filter(format => !base.toUpperCase().match(/[A-Z]+/g)?.includes(format))
    .map(format => `${base} ${format}`);
  return [...new Set(hints)].filter(query => base.length >= 2 && query.length <= 120 &&
    !/[\x00-\x1f\x7f]/.test(query));
}

export function trustedIdentityTitles(title, aliases = []) {
  const source = [title, typeof title === 'string' ?
    title.replace(/\s+\((?:19|20)\d{2}\)$/, '') : null,
  ...(Array.isArray(aliases) ? aliases.slice(0, 10) : [])];
  const names = new Set();
  for (const value of source) {
    if (typeof value !== 'string') continue;
    const full = value.trim();
    const name = full.length > 120 ? full.split(/[:：]/u, 1)[0].trim() : full;
    if ([...name].length >= 2 && name.length <= 120 &&
        !/[\x00-\x1f\x7f]/.test(name)) names.add(name);
  }
  return trustedReleaseQueries(title, aliases).filter((query) => names.has(query));
}

// A missing-episode search is derived only from the current same-ID title
// source and an AniDB episode number. Preserve it through preflight and
// submission so a broad title page cannot make an older hit disappear.
export function trustedTargetedQuery(title, aliases, episodeNumber) {
  return trustedTargetedQueries(title, aliases, episodeNumber)[0] ?? null;
}

export function singleLetterTitle(title) {
  const value = typeof title === 'string' ? title.trim() : '';
  return /^\p{L}$/u.test(value) ? value : null;
}

export function trustedSingleLetterTitle(title, aliases) {
  const short = singleLetterTitle(title);
  return short && Array.isArray(aliases) && !aliases.some(value =>
    typeof value === 'string' && [...value.trim()].length > 1) ? short : null;
}

export function trustedTargetedQueries(title, aliases, episodeNumber) {
  if (!Number.isSafeInteger(episodeNumber) || episodeNumber < 1 ||
      episodeNumber > 9_999) return [];
  const suffix = ` ${String(episodeNumber).padStart(2, '0')}`;
  const queries = trustedReleaseQueries(title, aliases);
  const short = trustedSingleLetterTitle(title, aliases);
  return (short && !queries.length ? [short] : queries).map((query) => `${query}${suffix}`)
    .filter((query) => query.length <= 120).slice(0, 4);
}

export function trustedResidualEpisodeQuery(title, aliases, episodeNumber) {
  const targeted = trustedTargetedQueries(withoutCatalogueYear(title), aliases, episodeNumber)
    .find(query => query.length <= 116);
  return targeted && !trustedSingleLetterTitle(title, aliases) ? `${targeted} DVD` : null;
}
