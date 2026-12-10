import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlexItemParts } from '../../src/availability/plex-item-parts.mjs';
import { openPlexReplacementChecks } from '../../src/availability/plex-replacement-checks.mjs';
import { createPlexReplacementObserver } from '../../src/availability/plex-replacement-observer.mjs';

// Exercise the installed reader's roster, exact provider reads, persisted
// witnesses and physical files against a separate long Plex show's entries.
export async function longReplacementScope({ dbPath, root, now, targetEpisodeId, count = 166 }) {
  const localRoot = path.join(root, 'long-show');
  await mkdir(localRoot);
  const libraryId = 102, size = 123;
  const ed2k = 'A'.repeat(32);
  const cards = Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    return { ratingKey: String(number), type: 'episode',
      guid: `tv.plex.agents.custom.shoko://episode/e${number + 200}`,
      grandparentGuid: 'tv.plex.agents.custom.shoko://show/21', Guid: [],
      Media: [{ id: number, Part: [{ id: number, file: `/plex/${number}.mkv`, size,
        accessible: 1, exists: 1 }] }] };
  });
  await Promise.all(cards.map(({ ratingKey }) => writeFile(path.join(localRoot, `${ratingKey}.mkv`),
    Buffer.alloc(size))));
  let survivingAlternate = false, bindingOffset = 0, unrelated = false;
  let plexUnavailable = false, shokoUnavailable = false;
  const reads = [];
  let checks, observe;
  const readOnlyFetch = async url => {
    if (url.pathname === '/library/sections/102/all') {
      if (plexUnavailable) return new Response(null, { status: 503 });
      const rows = survivingAlternate ? [{ ...cards[0], guid: 'local://1' }, ...cards.slice(1)] : [...cards];
      if (unrelated) rows.unshift({ ...cards[0], ratingKey: '10000',
        guid: 'tv.plex.agents.custom.shoko://episode/e8888',
        grandparentGuid: 'tv.plex.agents.custom.shoko://show/99' });
      return Response.json({ MediaContainer: { librarySectionID: libraryId, librarySectionUUID: 'long-show',
        offset: 0, size: rows.length, totalSize: rows.length, Metadata: rows } });
    }
    const number = Number(url.pathname.split('/').at(-1));
    if (url.pathname.startsWith('/library/metadata/')) return Response.json({ MediaContainer: {
      librarySectionID: libraryId, size: 1, Metadata: [cards[number - 1]],
    } });
    if (!url.pathname.startsWith('/api/v3/File/')) throw Error('Unexpected provider read');
    if (shokoUnavailable) return new Response(null, { status: 503 });
    reads.push(number);
    const episode = survivingAlternate && number === 1 ? targetEpisodeId : 3000 + number + bindingOffset;
    return Response.json({ ID: number, Updated: '2026-11-01T00:00:00Z', Size: size,
      IsIgnored: false, Hashes: [{ Type: 'ED2K', Value: ed2k }],
      SeriesIDs: [{ SeriesID: { ID: 21, AniDB: 42 }, EpisodeIDs: [{ ID: number + 200, AniDB: episode }] }],
      Release: { ID: `anidb://${ed2k}+${size}`, ProviderName: 'AniDB',
        ReleaseURI: `https://anidb.net/file/${500 + number}`, FileSize: size,
        IsCorrupted: false, Hashes: [{ Type: 'ED2K', Value: ed2k }],
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: episode, PercentageStart: 0, PercentageEnd: 100 }] },
      Locations: [{ FileID: number, IsAccessible: true, AbsolutePath: `/shoko/${number}.mkv` }] });
  };
  const reopen = () => {
    checks?.close();
    checks = openPlexReplacementChecks(dbPath);
    observe = createPlexReplacementObserver({ plexBaseUrl: 'http://plex.invalid/', plexToken: 'test',
      shokoBaseUrl: 'http://shoko.invalid/', shokoApiKey: 'test', now, fetchImpl: readOnlyFetch, checks,
      shokoMount: { appRoot: '/shoko', localRoot }, plexMounts: [{ appRoot: '/plex', localRoot }],
      readCard: (card, fetchImpl) => readPlexItemParts({ ...card, baseUrl: 'http://plex.invalid/',
        token: 'test', fetchImpl, checkFiles: true }),
    });
  };
  reopen();
  return {
    read: (identity, options) => observe({ identity, ...options, sections: [libraryId],
      generation: 1, isCurrent: () => true, nominateFiles: ({ partId }) => [partId] }),
    survivingAlternate: present => { survivingAlternate = present; },
    changeBinding: offset => { bindingOffset = offset; },
    addUnrelatedCard: () => { unrelated = true; },
    setOutages: ({ plex = false, shoko = false }) => { plexUnavailable = plex; shokoUnavailable = shoko; },
    reads,
    reopen,
    close: () => checks.close(),
  };
}
