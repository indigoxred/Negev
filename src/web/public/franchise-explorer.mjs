const validId = (id) => Number.isSafeInteger(id) && id > 0;
const relationGroups = [
  ['prequel', 'Prequels'], ['sequel', 'Sequels'],
  ['mainstory', 'Main stories'], ['sidestory', 'Side stories'],
  ['alternative', 'Alternatives'], ['alternativeversion', 'Alternate versions'],
];

// Relations found through another installment describe that hop, not a direct
// relationship to the title being viewed. Keep those cards in a separate group.
export function groupFranchiseItems(items, rootId) {
  if (!Array.isArray(items) || !validId(rootId)) {
    throw new TypeError('Invalid franchise group input');
  }
  const direct = new Map(relationGroups.map(([key]) => [key, []]));
  const other = [];
  const indirect = [];
  for (const item of items) {
    if (item?.anidbId === rootId) continue;
    if (item?.relatedFrom !== rootId) { indirect.push(item); continue; }
    const key = item.relation?.replace(/[_\s-]/g, '').toLowerCase();
    (direct.get(key) ?? other).push(item);
  }
  return [
    ...relationGroups.filter(([key]) => direct.get(key).length > 0)
      .map(([key, heading]) => ({ heading, items: direct.get(key) })),
    ...(other.length ? [{ heading: 'Other relations', items: other }] : []),
    ...(indirect.length ? [{ heading: 'More linked titles', items: indirect }] : []),
  ];
}

// A bounded, opt-in walk of Shoko's verified outgoing relations. The result
// never claims that the AniDB franchise is complete or joins request targets.
export function createFranchiseExplorer(seed, maxItems = 50) {
  if (!validId(seed?.anidbId) || typeof seed.title !== 'string' ||
      !seed.title.trim() || !Number.isSafeInteger(maxItems) ||
      maxItems < 1 || maxItems > 50) throw new TypeError('Invalid franchise seed');
  const members = new Map([[seed.anidbId, { anidbId: seed.anidbId,
    title: seed.title.trim(), relation: null }]]);
  const expanded = new Set();
  const deferred = new Set();
  let limited = false;
  return {
    items: () => [...members.values()],
    limited: () => limited,
    next() {
      if (limited) return null;
      const candidates = [...members.values()].filter(item => !expanded.has(item.anidbId));
      return candidates.find(item => !deferred.has(item.anidbId)) ??
        members.get([...deferred][0]) ?? null;
    },
    status: () => ({ state: expanded.size === 0 ? 'not_checked' :
      members.size === 1 ? 'no_cached_links' : 'linked_installments',
    linkedInstallments: members.size - 1 }),
    skip(anidbId) {
      if (!validId(anidbId) || !members.has(anidbId) || expanded.has(anidbId)) {
        throw new TypeError('Invalid franchise installment');
      }
      deferred.delete(anidbId);
      expanded.add(anidbId);
    },
    add(result, { bounded = false } = {}) {
      if (result?.state !== 'related_titles' ||
          result.completeness !== 'unproven' ||
          !members.has(result.anidbId) || expanded.has(result.anidbId) ||
          (result.incomplete !== undefined && typeof result.incomplete !== 'boolean') ||
          !Array.isArray(result.items) || result.items.length > 50) {
        throw new TypeError('Invalid franchise relations');
      }
      const seen = new Set();
      for (const item of result.items) {
        if (!validId(item?.anidbId) || item.anidbId === result.anidbId ||
            seen.has(item.anidbId) || typeof item.title !== 'string' ||
            !item.title.trim() || typeof item.relation !== 'string' ||
            !item.relation.trim() ||
            (item.libraryPresence !== undefined &&
              (!['in_library', 'unknown'].includes(item.libraryPresence?.state) ||
                !Number.isSafeInteger(item.libraryPresence.verifiedEpisodeCount) ||
                item.libraryPresence.verifiedEpisodeCount < 0 ||
                item.libraryPresence.verifiedEpisodeCount > 10_000 ||
                (item.libraryPresence.state === 'in_library') !==
                  (item.libraryPresence.verifiedEpisodeCount > 0)))) {
          throw new TypeError('Invalid franchise installment');
        }
        seen.add(item.anidbId);
      }
      const newItems = result.items.filter((item) => !members.has(item.anidbId));
      if (!bounded && members.size + newItems.length > maxItems) {
        throw new RangeError('Franchise view reached its safety limit');
      }
      if (bounded && members.size + newItems.length >= maxItems) limited = true;
      for (const item of newItems.slice(0, maxItems - members.size)) members.set(item.anidbId, {
        anidbId: item.anidbId, title: item.title.trim(),
        relation: item.relation.trim(), relatedFrom: result.anidbId,
        ...(item.chineseProduction===true ? {chineseProduction:true} : {}),
        ...(item.libraryPresence ? { libraryPresence: item.libraryPresence } : {}) });
      deferred.delete(result.anidbId);
      if (!result.incomplete) expanded.add(result.anidbId);
      else if (!newItems.length) deferred.add(result.anidbId);
    },
  };
}

// One user action may need several one-hop reads to show a useful group of
// installments. Bound the walk so a large or cyclic franchise stays cheap.
export async function expandFranchiseBatch({ explorer, read, maxReads = 8,
  minNewItems = 8, shouldContinue = () => true } = {}) {
  if (typeof explorer?.next !== 'function' ||
      typeof explorer?.items !== 'function' ||
      typeof explorer?.add !== 'function' ||
      typeof explorer?.skip !== 'function' || typeof read !== 'function' ||
      typeof shouldContinue !== 'function' ||
      !Number.isSafeInteger(maxReads) || maxReads < 1 || maxReads > 12 ||
      !Number.isSafeInteger(minNewItems) || minNewItems < 1 || minNewItems > 49) {
    throw new TypeError('Invalid franchise expansion');
  }
  const before = explorer.items().length;
  let reads = 0;
  let failures = 0;
  while (reads < maxReads && explorer.items().length - before < minNewItems &&
      shouldContinue()) {
    const next = explorer.next();
    if (!next) break;
    reads++;
    let response;
    try { response = await read(next.anidbId); }
    catch (error) {
      // Only a definite missing response can rule out this branch. Access,
      // throttling, server, and transport failures leave it retryable.
      if (![404, 410].includes(error?.status)) {
        return { state: error?.status === 429 ? 'rate_limited' :
          'temporarily_unavailable', reads,
          added: explorer.items().length - before,
          failures: failures + 1, hasMore: true };
      }
      if (next.anidbId === explorer.items()[0].anidbId) {
        return { state: 'root_unavailable', reads, added: 0,
          failures: 1, hasMore: true };
      }
      explorer.skip(next.anidbId);
      failures++;
      continue;
    }
    if (!shouldContinue()) return { state:'cancelled',reads,
      added:explorer.items().length-before,failures,hasMore:true };
    if (response?.state === 'unavailable') {
      return { state: 'temporarily_unavailable', reads,
        added: explorer.items().length - before,
        failures: failures + 1, hasMore: true };
    }
    try {
      explorer.add(response, { bounded: true });
      if (response.incomplete) return { state: 'temporarily_unavailable',
        reads, added: explorer.items().length - before,
        failures: failures + 1, hasMore: true };
    }
    catch {
      if (next.anidbId === explorer.items()[0].anidbId) {
        return { state: 'root_unavailable', reads, added: 0,
          failures: 1, hasMore: true };
      }
      explorer.skip(next.anidbId);
      failures++;
    }
  }
  return { state: shouldContinue() ? 'expanded' : 'cancelled',
    reads, added: explorer.items().length - before, failures,
    hasMore: explorer.next() !== null };
}

// Share one detail read per related installment while a title page is open.
// A large franchise can have many cards, but only three reads run at once.
export function createRelatedDetailCache({ read, maxConcurrent = 3,
  maxEntries = 50, shouldContinue = () => true } = {}) {
  if (typeof read !== 'function' || !Number.isSafeInteger(maxConcurrent) ||
      maxConcurrent < 1 || maxConcurrent > 3 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      maxEntries > 50) throw new TypeError('Invalid related detail cache');
  const results = new Map();
  const pending = new Map();
  const queue = [];
  let active = 0;
  const drain = () => {
    while (active < maxConcurrent && queue.length) {
      const { id, resolve } = queue.shift();
      active++;
      Promise.resolve().then(() => shouldContinue() ? read(id) : null).catch(() =>
        ({ state: 'detail_unavailable', anidbId: id })).then((detail) => {
        const safe = detail?.anidbId === id &&
          ['details', 'detail_pending'].includes(detail.state)
          ? detail : { state: 'detail_unavailable', anidbId: id };
        results.delete(id);
        results.set(id, safe);
        if (results.size > maxEntries) results.delete(results.keys().next().value);
        pending.delete(id);
        resolve(safe);
      }).finally(() => { active--; drain(); });
    }
  };
  return {
    peek: (id) => results.get(id) ?? null,
    get(id) {
      if (!validId(id)) throw new TypeError('Invalid AniDB ID');
      if (pending.has(id)) return pending.get(id);
      const cached = results.get(id);
      if (cached && cached.state === 'details') {
        results.delete(id);
        results.set(id, cached);
        return Promise.resolve(cached);
      }
      if (pending.size >= maxEntries) return Promise.resolve(
        { state: 'detail_unavailable', anidbId: id });
      const promise = new Promise((resolve) => queue.push({ id, resolve }));
      pending.set(id, promise);
      drain();
      return promise;
    },
  };
}
