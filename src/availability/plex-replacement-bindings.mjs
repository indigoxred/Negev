import { createHash } from 'node:crypto';
import path from 'node:path';
import { cancelResponseBody, readBoundedJson } from '../http/bounded-response.mjs';
import { parsePlexCardParts } from './plex-item-parts.mjs';
import { replacementCardTopology } from './plex-replacement-roster.mjs';
import { localPath } from './known-card-availability.mjs';
import { normalizeShokoFileCandidate, readShokoFileCandidate } from './shoko-file-candidate.mjs';

const PLEX_BATCH_SIZE = 24;
const SHOKO_PAGE_SIZE = 250;
const SHOKO_MAX_READS = 12;
const SHOKO_PREFERRED_SCOPES = 8;
const unavailable = () => ({ state: 'unavailable' });
const ordered = values => values.map(value => JSON.stringify(value)).sort();
const validId = id => Number.isSafeInteger(id) && id > 0;
export const hasTarget = (file, identity, part) => file.pairs.some(pair =>
  pair.anidbId === identity.anidbId && pair.episodeId === identity.episodeId) &&
  !identity.reviewedExclusions?.some(x=>x.file===file.fileId&&x.size===file.size&&
    file.sourcePaths.length===1&&file.sourcePaths[0]===x.path&&part.libraryId===x.library&&
    part.ratingKey===x.rating&&part.partId===x.part&&part.cardPartCount===1);

export function replacementBinding(file) {
  return createHash('sha256').update(JSON.stringify([file.updated, file.size,
    file.anidbFileId, file.releaseEvidence, ordered(file.pairs), ordered(file.coverage ?? []),
    ordered(file.identities), [...file.sourcePaths].sort()])).digest('hex');
}

async function getJson(url, headers, fetchImpl) {
  const response = await fetchImpl(url, { method: 'GET', redirect: 'manual',
    headers: { Accept: 'application/json', ...headers } });
  if (response.status === 200) return readBoundedJson(response, 2_500_000);
  await cancelResponseBody(response);
  return null;
}

async function confirmPlexParts({ plexBaseUrl, plexToken, fetchImpl, parts, signal }) {
  for (const [libraryId, libraryParts] of Map.groupBy(parts, part => part.libraryId)) {
    const cards = Map.groupBy(libraryParts, part => part.ratingKey);
    const keys = [...cards.keys()];
    for (let index = 0; index < keys.length; index += PLEX_BATCH_SIZE) {
      if (signal.aborted) return false;
      const selected = keys.slice(index, index + PLEX_BATCH_SIZE);
      const expected = new Set(selected);
      const url = new URL(`/library/metadata/${selected.join(',')}`, plexBaseUrl);
      url.searchParams.set('checkFiles', '1');
      const body = await getJson(url, { 'X-Plex-Token': plexToken }, fetchImpl);
      const container = body?.MediaContainer;
      if (!Array.isArray(container?.Metadata) || container.Metadata.length !== expected.size ||
          Number(container.size) !== expected.size) return false;
      for (const item of container.Metadata) {
        const ratingKey = Number(item?.ratingKey);
        if (!expected.delete(ratingKey)) return false;
        const card = parsePlexCardParts({ item, containerLibraryId: container.librarySectionID,
          ratingKey, expectedType: 'episode', libraryId });
        const nominated = cards.get(ratingKey);
        if (card.state !== 'ok' || card.parts.length !== nominated.length ||
            replacementCardTopology(item) !== nominated[0].topology || !nominated.every(part =>
          card.parts.some(row => row.partId === part.partId && row.plexPath === part.plexPath &&
            row.size === part.size && row.confirmedAccessible))) return false;
      }
    }
  }
  return true;
}

function replacementDirectories(witnesses, shokoMount, mountRoot) {
  const groups = Map.groupBy(witnesses, witness => path.posix.dirname(witness.sourcePath));
  if ([...groups.keys()].some(directory => !localPath(directory, shokoMount))) return null;
  // A long cohort can span several seasons beneath the same show folder.
  // Choose the tightest shared prefixes before falling back to more reads.
  // The configured mount root itself never becomes a library-wide search.
  while (groups.size > SHOKO_PREFERRED_SCOPES) {
    const ancestors = new Map();
    for (const directory of groups.keys()) {
      for (let parent = directory; parent !== mountRoot && parent !== '/'; parent = path.posix.dirname(parent)) {
        if (!ancestors.has(parent)) ancestors.set(parent, []);
        ancestors.get(parent).push(directory);
      }
    }
    const nested = [...ancestors].filter(([, children]) => children.length > 1)
      .sort(([a, ac], [b, bc]) => b.split('/').length - a.split('/').length || bc.length - ac.length)[0];
    if (!nested) break;
    const [parent, children] = nested;
    const combined = children.flatMap(child => groups.get(child));
    for (const child of children) groups.delete(child);
    groups.set(parent, combined);
  }
  return groups;
}

async function readShokoBindings({ shokoBaseUrl, shokoApiKey, shokoMount,
  fetchImpl, witnesses, signal }) {
  const mountRoot = path.posix.resolve(shokoMount.appRoot);
  const directories = replacementDirectories(witnesses, shokoMount, mountRoot);
  if (!directories) return null;
  const files = new Map();
  let reads = 0;
  for (const [directory, expected] of directories) {
    const pending = new Set(expected.map(witness => witness.fileId).filter(id => !files.has(id)));
    if (directory === mountRoot || directories.size > 1 && pending.size === 1) {
      for (const fileId of pending) {
        if (signal.aborted || reads++ >= SHOKO_MAX_READS) return null;
        files.set(fileId, await readShokoFileCandidate({ baseUrl: shokoBaseUrl,
          apiKey: shokoApiKey, fileId, fetchImpl }));
      }
      continue;
    }
    const seen = new Set();
    let total;
    for (let page = 1; pending.size > 0; page++) {
      if (signal.aborted || reads++ >= SHOKO_MAX_READS) return null;
      const url = new URL('/api/v3/File/Search', shokoBaseUrl);
      url.search = new URLSearchParams({ query: directory + '/', fuzzy: 'false',
        include: 'XRefs,ReleaseInfo,AbsolutePaths', sortOrder: 'FileID', skipSort: 'false',
        pageSize: String(SHOKO_PAGE_SIZE), page: String(page) });
      const body = await getJson(url, { Authorization: `Bearer ${shokoApiKey}` }, fetchImpl);
      if (page === 1 && body?.Total === 0 && Array.isArray(body.List) && !body.List.length) {
        return { state: 'changed' };
      }
      const remaining = body?.Total - (page - 1) * SHOKO_PAGE_SIZE;
      if (!Number.isSafeInteger(body?.Total) || remaining < 1 ||
          total !== undefined && total !== body.Total || !Array.isArray(body.List) ||
          body.List.length !== Math.min(remaining, SHOKO_PAGE_SIZE)) return null;
      total = body.Total;
      for (const file of body.List) {
        if (!validId(file?.ID) || seen.has(file.ID)) return null;
        seen.add(file.ID);
        if (pending.delete(file.ID)) files.set(file.ID, normalizeShokoFileCandidate(file, file.ID));
      }
      if (remaining <= SHOKO_PAGE_SIZE && pending.size) return { state: 'changed' };
    }
  }
  return files;
}

// Completed checkpoints only nominate bindings. Refresh every binding from
// the providers before using the checkpoint, including a warm or restarted
// Add or Start. Directory search yields the same Shoko file model as an
// exact File read, including release cross-references, without an API burst.
export async function confirmReplacementBindings({ identity, parts, witnesses, requireNeighbor = false,
  plexBaseUrl, plexToken, shokoBaseUrl, shokoApiKey, shokoMount, fetchImpl, signal, runShoko }) {
  try {
    if (!await confirmPlexParts({ plexBaseUrl, plexToken, fetchImpl, parts, signal })) return unavailable();
    const files = await runShoko(() => readShokoBindings({ shokoBaseUrl, shokoApiKey, shokoMount,
      fetchImpl, witnesses, signal }));
    if (signal.aborted) return unavailable();
    if (files?.state === 'changed') return files;
    if (!(files instanceof Map)) return unavailable();
    let changed = false;
    let neighbor = false;
    for (const [index, witness] of witnesses.entries()) {
      const file = files.get(witness.fileId);
      if (file?.state !== 'candidate') return unavailable();
      if (file.size !== parts[index].size || !file.sourcePaths.includes(witness.sourcePath)) {
        return { state: 'changed' };
      }
      if (hasTarget(file, identity, parts[index])) return { state: 'available' };
      // Plex can clear a deleted card entirely. Require fresh, physically
      // corroborated coverage of this show instead of an empty section or
      // unrelated local entries. Never accept the old file under another key.
      if (requireNeighbor) {
        if (file.fileId === identity.missing.id) return unavailable();
        const [, show] = JSON.parse(parts[index].topology);
        if (show === 'tv.plex.agents.custom.shoko://show/' + identity.shokoSeriesId &&
            file.pairs.some(pair => pair.anidbId === identity.anidbId)) neighbor = true;
      }
      if (replacementBinding(file) !== witness.binding) changed = true;
    }
    if (requireNeighbor && !neighbor && !changed) return unavailable();
    return { state: changed ? 'changed' : 'current' };
  } catch {
    return unavailable();
  }
}
