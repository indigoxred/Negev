// AniDB's pipe-delimited .dat dump uses numeric title types. These are not
// the string-valued types in its XML title dump.
const TITLE_TYPES = new Map([
  ['1', 'main'], ['2', 'synonym'], ['3', 'short'], ['4', 'official'],
  ['5', 'kana'], ['6', 'card'],
]);

// Pure parser for a candidate AniDB pipe-delimited title dump. The caller
// must verify the downloaded format and freshness before using this index.
function prepareRows(text, { maxBytes = 32_000_000,
  maxLines = 500_000 } = {}) {
  if (typeof text !== 'string' || !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isSafeInteger(maxLines) || maxLines < 1 ||
      Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new TypeError('Invalid AniDB title dump');
  }
  const rows = text.split(/\r?\n/);
  if (rows.length > maxLines + 1) throw new TypeError('Invalid AniDB title dump');
  return rows;
}

function addRow(byId, row) {
  if (!row || row.startsWith('#')) return;
  const first = row.indexOf('|');
  const second = row.indexOf('|', first + 1);
  const third = row.indexOf('|', second + 1);
  if (first < 1 || second < 0 || third < 0) throw new TypeError('Invalid AniDB title row');
  const rawId = row.slice(0, first);
  const type = TITLE_TYPES.get(row.slice(first + 1, second));
  const language = row.slice(second + 1, third);
  // One live official-title row contains an embedded tab. Treat that separator
  // as a space for search while still rejecting other control characters.
  const title = row.slice(third + 1).replace(/\t+/g, ' ').trim();
  const id = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(id) ||
      !type || !/^[a-z0-9-]{2,16}$/i.test(language) ||
      !title || title.length > 500 || /[\u0000-\u001f]/.test(title)) {
    throw new TypeError('Invalid AniDB title row');
  }
  let entry = byId.get(id);
  if (!entry) {
    entry = { anidbId: id, title: null, aliases: new Set(),
      englishOfficial: new Set(), englishSynonyms: new Set(),
      romanizedSynonyms: new Set() };
    byId.set(id, entry);
  }
  if (type === 'main') {
    if (entry.title && entry.title !== title) throw new TypeError('Conflicting AniDB main title');
    entry.title = title;
  }
  if (type === 'official' && language.toLowerCase() === 'en') {
    entry.englishOfficial.add(title);
  }
  if (type === 'synonym' && language.toLowerCase() === 'en') {
    entry.englishSynonyms.add(title);
  }
  if (type === 'synonym' && language.toLowerCase() === 'x-jat') {
    entry.romanizedSynonyms.add(title);
  }
  entry.aliases.add(title.toLocaleLowerCase('en'));
}

function finishIndex(byId) {
  if (byId.size === 0 || [...byId.values()].some((entry) => !entry.title)) {
    throw new TypeError('Incomplete AniDB title dump');
  }
  for (const entry of byId.values()) {
    const romanized = [...entry.romanizedSynonyms]
      .filter((title) => title.length >= 16 && title.length <= 120 &&
        (title.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 3)
      .sort((left, right) => left.length - right.length ||
        left.localeCompare(right));
    entry.releaseQueries = [...new Set([entry.title,
      ...romanized.slice(0, 2), ...entry.englishOfficial,
      ...[...entry.englishSynonyms].filter(title => title.length >= 8 && title.length <= 120 &&
        (title.match(/\p{L}{2,}/gu) ?? []).length >= 2 &&
        (!entry.englishOfficial.size || [...entry.englishOfficial].some(official=>title.length<official.length)))])].slice(0, 4);
    // AniDB often lists the translated name as an English synonym rather
    // than an official title. Prefer a descriptive synonym over an abbreviated
    // one for display, without changing release search or anime identity.
    entry.englishTitle = entry.englishOfficial.values().next().value ??
      [...entry.englishSynonyms].filter((title) => title !== entry.title)
        .sort((a, b) => b.length - a.length || a.localeCompare(b))[0] ?? null;
    delete entry.englishOfficial;
    delete entry.englishSynonyms;
    delete entry.romanizedSynonyms;
  }
  return byId;
}

export function parseAniDbTitleDump(text, options) {
  const rows = prepareRows(text, options);
  const byId = new Map();
  for (const row of rows) addRow(byId, row);
  return finishIndex(byId);
}

// Parse the same bounded dump in small batches so a catalogue refresh does
// not monopolize the web event loop. The completed map is published only
// after every row and every main-title requirement has passed validation.
export async function parseAniDbTitleDumpAsync(text, options) {
  const rows = prepareRows(text, options);
  const byId = new Map();
  for (let index = 0; index < rows.length; index++) {
    addRow(byId, rows[index]);
    if ((index + 1) % 2_048 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return finishIndex(byId);
}

export function searchAniDbTitleIndex(index, { query, page = 1,
  pageSize = 20, allowedIds } = {}) {
  const term = typeof query === 'string' ? query.trim() : '';
  if (!(index instanceof Map) || term.length < 1 || term.length > 120 ||
      !Number.isSafeInteger(page) || page < 1 || page > 1000 ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) {
    return { state: 'invalid_query' };
  }
  const needle = term.toLocaleLowerCase('en');
  const words = needle.match(/[\p{L}\p{N}]+/gu) ?? [];
  const joinedNeedle = words.join('');
  // Require whole token boundaries while allowing separators between letters.
  // The interpolated parts are solely letters and numbers from the query.
  const separator = '[^\\p{L}\\p{N}]';
  const canJoin = joinedNeedle.length >= 4;
  const joinedPattern = canJoin ? new RegExp(
    '(?:^|' + separator + ')' + [...joinedNeedle].join(separator + '*') +
    '(?=$|' + separator + ')', 'u') : null;
  const matches = [];
  for (const entry of index.values()) {
    if(allowedIds&&!allowedIds.has(entry.anidbId))continue;
    let rank = Infinity;
    for (const alias of entry.aliases) {
      if (alias === needle) { rank = 0; break; }
      if (term.length === 1) continue;
      const prefix = alias.startsWith(needle);
      const literal = prefix || alias.includes(needle);
      if (literal) rank = Math.min(rank, prefix ? 1 : 2);
      if (words.length <= 1 && !joinedPattern) continue;
      const tokens = !literal && words.length > 1 ? alias.match(/[\p{L}\p{N}]+/gu) ?? [] : null;
      // Allocate longer prefixes first so short prefixes cannot steal their only match.
      const remaining = tokens?.slice();
      if (tokens && [...words].sort((a,b) => b.length-a.length).every(word => {
        const at = remaining.findIndex(token => token.startsWith(word));
        if (at < 0) return false;
        remaining.splice(at,1);
        return true;
      })) {
        let cursor = 0;
        const ordered = words.every((word) => {
          const next = tokens.findIndex((token, index) =>
            index >= cursor && token.startsWith(word));
          if (next < 0) return false;
          cursor = next + 1;
          return true;
        });
        rank = Math.min(rank, ordered
          ? tokens[0].startsWith(words[0]) ? 3 : 4 : 5);
      }
      const joined = joinedPattern?.exec(alias);
      if (joined) {
        const exact = alias.replace(/[^\p{L}\p{N}]+/gu, '') === joinedNeedle;
        const joinedPrefix = !/[\p{L}\p{N}]/u.test(alias.slice(0, joined.index));
        rank = Math.min(rank, exact ? 0.5 : joinedPrefix ? 6 : 7);
      }
    }
    if (rank < Infinity) matches.push({ entry, rank });
  }
  matches.sort((a, b) => a.rank - b.rank ||
    a.entry.title.localeCompare(b.entry.title) || a.entry.anidbId - b.entry.anidbId);
  return { state: 'results', total: matches.length, page,
    items: matches.slice((page - 1) * pageSize, page * pageSize)
      .map(({ entry }) => ({ anidbId: entry.anidbId,
        title: entry.title, detailState: 'pending', requestable: false })) };
}
