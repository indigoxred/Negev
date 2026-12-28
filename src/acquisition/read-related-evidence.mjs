import { createReadDeadline } from './read-deadline.mjs';

// Shoko can lack relation metadata for an unowned title while the AniDB
// archive already has it. Accept only resolved AniDB titles in that fallback;
// a numeric placeholder cannot protect against a neighboring installment.
export async function readRelatedEvidence({ anidbId, readLocal, readArchive,
  aliasesForId } = {}) {
  if (!Number.isSafeInteger(anidbId) || anidbId < 1 ||
      typeof readLocal !== 'function' || typeof readArchive !== 'function' ||
      (aliasesForId !== undefined && typeof aliasesForId !== 'function')) {
    throw new TypeError('Invalid relation evidence reader');
  }
  const withAliases = (result) => {
    if (!aliasesForId || result.state !== 'related_titles') return result;
    if (!Array.isArray(result.items)) return { state: 'unavailable' };
    try {
      const items = result.items.map(item => {
        const aliases = aliasesForId(item.anidbId);
        if (!Array.isArray(aliases)) throw new TypeError('Invalid related-title aliases');
        return { ...item, aliases: [...new Set(aliases.filter(alias =>
          typeof alias === 'string' && alias !== item.title &&
          alias.length >= 2 && alias.length <= 120 &&
          !/[\x00-\x1f\x7f]/.test(alias)))].slice(0, 20) };
      });
      return { ...result, items };
    } catch { return { state: 'unavailable' }; }
  };
  let local;
  try { local = await readLocal(); } catch { local = { state: 'unavailable' }; }
  if (local?.state === 'related_titles' && local.anidbId === anidbId) {
    return withAliases(local);
  }
  const missing = local?.state === 'busy' ? {state:'busy'} : {state:'unavailable'};
  let archive;
  try { archive = await readArchive(); } catch { return missing; }
  if (archive?.state !== 'related_titles' || archive.anidbId !== anidbId ||
      !Array.isArray(archive.items) || archive.items.length > 50 ||
      archive.items.some((item) =>
        !Number.isSafeInteger(item?.anidbId) || item.anidbId < 1 ||
        typeof item.title !== 'string' || !item.title.trim() ||
        item.title === `AniDB ${item.anidbId}`)) {
    return missing;
  }
  return withAliases(archive);
}

const installmentDirection = (item) => {
  const relation = item?.relation?.toLowerCase?.();
  return relation === 'prequel' || relation === 'sequel' ? relation : null;
};

// Optional negative evidence only. Keep direct relations intact for season
// coordinates and story extras. Walk the public archive rather than adding
// Shoko calls, and share recent archive reads among preview, add and start.
export function createIndirectInstallmentReader({ readArchive, now = Date.now } = {}) {
  if (typeof readArchive !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid installment archive reader');
  }
  const cached = new Map();
  const pending = new Map();
  function read(anidbId) {
    const entry = cached.get(anidbId);
    if (entry && now() < entry.until) return entry.result;
    if (pending.has(anidbId)) return pending.get(anidbId);
    if (pending.size >= 3) return null;
    const job = Promise.resolve().then(() => readArchive({ anidbId })).catch(() => null)
      .then((value) => {
        const result = value?.state === 'related_titles' && value.anidbId === anidbId &&
          Array.isArray(value.items) && value.items.length <= 50 ? value.items : null;
        cached.delete(anidbId);
        cached.set(anidbId, { result, until: now() + (result ? 60 * 60_000 : 60_000) });
        if (cached.size > 256) cached.delete(cached.keys().next().value);
        return result;
      }).finally(() => pending.delete(anidbId));
    pending.set(anidbId, job);
    return job;
  }
  return async (direct) => {
    if (direct?.state !== 'related_titles' || !Array.isArray(direct.items)) return direct;
    const known = new Set([direct.anidbId, ...direct.items.map(item => item.anidbId)]);
    const queue = direct.items.flatMap(item => {
      const direction = installmentDirection(item);
      return direction ? [{ anidbId: item.anidbId, direction, previous: direct.anidbId }] : [];
    });
    if (!queue.length) return direct;
    const budget = createReadDeadline(3_000);
    const indirectInstallments = [];
    for (let index = 0; index < queue.length && index < 8 && !budget.expired; index++) {
      const { anidbId, direction, previous, title: confirmedTitle } = queue[index];
      if (!Number.isSafeInteger(anidbId) || anidbId < 1) continue;
      const rows = await budget.read(() => read(anidbId));
      const reverse = direction === 'prequel' ? 'sequel' : 'prequel';
      if (!rows?.some(item => item?.anidbId === previous && installmentDirection(item) === reverse)) continue;
      if (confirmedTitle) indirectInstallments.push({ anidbId, title: confirmedTitle });
      for (const item of rows) {
        const { anidbId: id, title } = item ?? {};
        if (installmentDirection(item) !== direction || !Number.isSafeInteger(id) || id < 1 || known.has(id) ||
            typeof title !== 'string' || title.length > 120 || !title.trim() || title === `AniDB ${id}`) continue;
        known.add(id);
        queue.push({ anidbId: id, title, direction, previous: anidbId });
      }
    }
    return indirectInstallments.length ? { ...direct, indirectInstallments } : direct;
  };
}
