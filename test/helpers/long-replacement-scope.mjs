import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlexItemParts } from '../../src/availability/plex-item-parts.mjs';
import { openPlexReplacementChecks } from '../../src/availability/plex-replacement-checks.mjs';
import { createPlexReplacementObserver } from '../../src/availability/plex-replacement-observer.mjs';

// Exercise the installed reader's roster, exact provider reads, persisted
// witnesses and physical files against a separate long Plex show's entries.
export async function longReplacementScope({ dbPath, root, now, targetEpisodeId, count = 166, splitDirectories = false, trailingMountSlash = false, atMountRoot = false }) {
  const localRoot = path.join(root, 'long-show');
  await mkdir(localRoot);
  const libraryId = 102, size = 123;
  const ed2k = 'A'.repeat(32);
  const relPath = number => splitDirectories ? `edition-${number}/${number}.mkv` : `${number}.mkv`;
  const physicalPath = number => path.join(localRoot, relPath(number));
  const shokoDir = atMountRoot ? '/shoko' : '/shoko/long-show';
  const cards = Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    return { ratingKey: String(number), type: 'episode',
      guid: `tv.plex.agents.custom.shoko://episode/e${number + 200}`,
      grandparentGuid: 'tv.plex.agents.custom.shoko://show/21', Guid: [],
      Media: [{ id: number, Part: [{ id: number, file: `/plex/${relPath(number)}`, size,
        accessible: 1, exists: 1 }] }] };
  });
  await Promise.all(cards.map(async ({ ratingKey }) => {
    const file = physicalPath(ratingKey);
    if (splitDirectories) await mkdir(path.dirname(file));
    await writeFile(file, Buffer.alloc(size));
  }));
  let survivingAlternate = false, bindingOffset = 0, bindingNumber, unrelated = false;
  let cleared = false;
  let plexUnavailable = false, plexExactUnavailable = false, shokoUnavailable = false;
  const reads = [];
  const searches = [];
  let replaceDuringRefresh = null;
  let checks, observe;
  const readOnlyFetch = async url => {
    if (url.pathname === '/library/sections/102/all') {
      if (plexUnavailable) return new Response(null, { status: 503 });
      const rows = survivingAlternate ? [{ ...cards[0], guid: 'local://1' }, ...cards.slice(1)] : [...cards];
      if (cleared) rows.shift();
      if (unrelated) rows.unshift({ ...cards[0], ratingKey: '10000',
        guid: 'tv.plex.agents.custom.shoko://episode/e8888',
        grandparentGuid: 'tv.plex.agents.custom.shoko://show/99' });
      return Response.json({ MediaContainer: { librarySectionID: libraryId, librarySectionUUID: 'long-show',
        offset: 0, size: rows.length, totalSize: rows.length, Metadata: rows } });
    }
    const tail = url.pathname.split('/').at(-1);
    if (url.pathname.startsWith('/library/metadata/')) {
      if (plexExactUnavailable) return new Response(null, { status: 503 });
      const keys = tail.split(',').map(Number);
      return Response.json({ MediaContainer: { librarySectionID: libraryId,
        size: keys.length, Metadata: keys.map(key => cards[key - 1]) } });
    }
    if (!url.pathname.startsWith('/api/v3/File/')) throw Error('Unexpected provider read');
    if (shokoUnavailable) return new Response(null, { status: 503 });
    if (tail === 'Search') {
      const query = url.searchParams.get('query');
      if (!query.startsWith('/shoko/long-show/') ||
          url.searchParams.get('fuzzy') !== 'false' ||
          url.searchParams.get('include') !== 'XRefs,ReleaseInfo,AbsolutePaths') throw Error('Unscoped bulk read');
      searches.push(query);
      if (replaceDuringRefresh !== null) {
        const file = physicalPath(replaceDuringRefresh);
        replaceDuringRefresh = null;
        await unlink(file);
        await writeFile(file, Buffer.alloc(size, 1));
      }
      const files = cards.map(card => fileFor(Number(card.ratingKey)))
        .filter(file => file.Locations[0].AbsolutePath.startsWith(query));
      return Response.json({ Total: files.length, List: files });
    }
    reads.push(Number(tail));
    return Response.json(fileFor(Number(tail)));
  };
  const fileFor = number => {
    const offset = bindingNumber === undefined || bindingNumber === number ? bindingOffset : 0;
    const episode = survivingAlternate && number === (cleared ? 2 : 1) ? targetEpisodeId : 3000 + number + offset;
    return { ID: number, Updated: '2026-11-01T00:00:00Z', Size: size,
      IsIgnored: false, Hashes: [{ Type: 'ED2K', Value: ed2k }],
      SeriesIDs: [{ SeriesID: { ID: 21, AniDB: 42 }, EpisodeIDs: [{ ID: number + 200, AniDB: episode }] }],
      Release: { ID: `anidb://${ed2k}+${size}`, ProviderName: 'AniDB',
        ReleaseURI: `https://anidb.net/file/${500 + number}`, FileSize: size,
        IsCorrupted: false, Hashes: [{ Type: 'ED2K', Value: ed2k }],
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episode, PercentageStart: 0, PercentageEnd: 100 }] },
      Locations: [{ FileID: number, IsAccessible: true, AbsolutePath: `${shokoDir}/${relPath(number)}` }] };
  };
  const reopen = () => {
    checks?.close();
    checks = openPlexReplacementChecks(dbPath);
    observe = createPlexReplacementObserver({ plexBaseUrl: 'http://plex.invalid/', plexToken: 'test',
      shokoBaseUrl: 'http://shoko.invalid/', shokoApiKey: 'test', now, fetchImpl: readOnlyFetch, checks,
      shokoMount: { appRoot: trailingMountSlash ? '/shoko/' : '/shoko',
        localRoot: atMountRoot ? localRoot : root }, plexMounts: [{ appRoot: '/plex', localRoot }],
      readCard: (card, fetchImpl) => readPlexItemParts({ ...card, baseUrl: 'http://plex.invalid/',
        token: 'test', fetchImpl, checkFiles: true }),
    });
  };
  reopen();
  return {
    read: (identity, options) => observe({ identity, ...options, sections: [libraryId],
      generation: 1, isCurrent: () => true, nominateFiles: ({ partId }) => [partId] }),
    async removeFirst() {
      await unlink(physicalPath(1));
      Object.assign(cards[0].Media[0].Part[0], {exists:0,accessible:0});
    },
    async restoreFirst() { await writeFile(physicalPath(1),Buffer.alloc(size)); },
    survivingAlternate: present => { survivingAlternate = present; },
    clearFirstCard: () => { cleared = true; },
    setShow: id => { for (const card of cards) card.grandparentGuid = 'tv.plex.agents.custom.shoko://show/' + id; },
    changeBinding: (offset, number) => { bindingOffset = offset; bindingNumber = number; },
    addUnrelatedCard: () => { unrelated = true; },
    setOutages: ({ plex = false, plexExact = false, shoko = false }) => {
      plexUnavailable = plex;
      plexExactUnavailable = plexExact;
      shokoUnavailable = shoko;
    },
    changePhysicalFileDuringRefresh: number => { replaceDuringRefresh = number; },
    reads, searches,
    reopen,
    close: () => checks.close(),
  };
}
