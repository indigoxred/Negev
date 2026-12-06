const validId = value => Number.isSafeInteger(value) && value > 0;

export function isSideStoryRelation(value) {
  return typeof value === 'string' && value.replace(/[_\s-]/g, '').toLowerCase() === 'sidestory';
}

function verifiedTitle(item) {
  return typeof item.title === 'string' && item.title.trim() &&
    item.title !== `AniDB ${item.anidbId}` && item.title.length <= 300 &&
    !/[\x00-\x1f\x7f]/.test(item.title);
}

// Provider lists may omit exact links even when a read succeeds. Combine
// positive story edges, retaining contrary roles for the same exact ID as
// evidence against offering or including that item. No franchise inference.
export function createStoryRelationReader({ readLocal, readArchive, aliasesForId }) {
  return async ({ anidbId }) => {
    if (!validId(anidbId)) throw new TypeError('Invalid AniDB story relation request');
    const sources = await Promise.allSettled([readLocal, readArchive].map(read =>
      Promise.resolve().then(() => read({ anidbId }))));
    const usable = sources.flatMap(result => {
      const value = result.status === 'fulfilled' ? result.value : null;
      if (value?.state !== 'related_titles' || value.anidbId !== anidbId ||
          !Array.isArray(value.items) || value.items.length > 50 ||
          value.items.some(row => !validId(row?.anidbId) || row.anidbId === anidbId ||
            typeof row.relation !== 'string' || !row.relation.trim() || row.relation.length > 40)) return [];
      return [value];
    });
    if (!usable.length) return { state: 'unavailable' };
    const grouped = Map.groupBy(usable.flatMap(result => result.items), row => row.anidbId);
    const items = [];
    for (const [id, rows] of grouped) {
      // Both providers put the five Slime OADs behind a Sequel edge. Only
      // this exact reviewed pair gets the story-extra role.
      const slimeOad = anidbId === 13871 && id === 14526;
      if (!rows.every(row => isSideStoryRelation(row.relation) ||
        slimeOad && row.relation.trim().toLowerCase() === 'sequel')) continue;
      const known = rows.find(verifiedTitle);
      if (!known) continue;
      const aliases = aliasesForId?.(id);
      const usableAliases = Array.isArray(aliases) && aliases.length <= 20
        ? aliases.filter(alias => typeof alias === 'string' && alias.length >= 2 &&
          alias.length <= 120 && !/[\x00-\x1f\x7f]/.test(alias) && alias !== known.title) : [];
      items.push({ anidbId: id, title: known.title, relation: 'SideStory',
        ...(usableAliases.length ? { aliases: [...new Set(usableAliases)] } : {}) });
    }
    return { state: 'related_titles', anidbId, items: items.slice(0, 50),
      incomplete: usable.length !== sources.length || items.length > 50 ||
        usable.some(result => result.incomplete === true) };
  };
}
