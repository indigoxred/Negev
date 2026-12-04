import path from 'node:path';

const validId = value => Number.isSafeInteger(value) && value > 0;
const validIds = ids => Array.isArray(ids) && ids.length <= 10 &&
  new Set(ids).size === ids.length && ids.every(validId);
const continuation = progress => ({ state: 'continuing', progress });
const none = { state: 'none' };
const unavailable = { state: 'unavailable' };
const validPath = value => typeof value === 'string' && value.length <= 4096 &&
  path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !/[\0\r\n\\]/.test(value);

export async function findMovedShokoFile({ previous, initialMatches, priorFileId,
  video, sourcePath, appRoot, canRead, readFile, findFileIds, readFileById,
  exactLink, physicallyMatches }) {
  const basename = path.posix.basename(video.name);
  const candidate = (file, allowRename = false) => {
    if (!validId(file?.ID) || !validId(file.Size) || !Array.isArray(file.Locations) ||
        file.Locations.length > 20 || !Array.isArray(file.SeriesIDs)) return undefined;
    if (file.Size !== video.size || !exactLink(file)) return null;
    if (file.Locations.some(location => typeof location?.IsAccessible !== 'boolean' ||
        (location.IsAccessible && !validPath(location.AbsolutePath)))) return undefined;
    const locations = file.Locations.filter(location => {
      const absolute = location?.AbsolutePath;
      if (!location.IsAccessible || absolute === sourcePath ||
          (!allowRename && path.posix.basename(absolute) !== basename)) return false;
      const relative = path.posix.relative(appRoot, absolute);
      return relative && relative !== '..' && !relative.startsWith('../') &&
        !path.posix.isAbsolute(relative);
    }).map(({ AbsolutePath }) => ({ AbsolutePath, IsAccessible: true }));
    return locations.length > 0 ? { ID: file.ID, Size: file.Size, Locations: locations } : null;
  };
  const decide = async (candidates, progress) => {
    const fileIds = [];
    for (const file of candidates) {
      if (!file) continue;
      const physical = await physicallyMatches(file);
      if (physical === null) return continuation(progress);
      if (physical === undefined) return unavailable;
      if (physical) fileIds.push(file.ID);
      if (fileIds.length === 2) return { state: 'ambiguous', fileIds, progress };
    }
    return fileIds.length ? { state: 'linked', fileId: fileIds[0], progress } : none;
  };

  let step = previous?.step ?? (initialMatches.length ? 'path' : 'basename');
  let pathIds = previous?.pathIds ?? [];
  const canNominate = typeof findFileIds === 'function';
  const canReadExact = typeof readFileById === 'function';
  if (step === 'path' || step === 'basename') {
    let rows = initialMatches;
    if (step === 'basename') {
      if (!canRead()) return continuation({ step });
      try { rows = await readFile({ sourcePath: `/${basename}` }); }
      catch { return unavailable; }
    }
    // A response of exactly the endpoint limit may omit competing records.
    if (!Array.isArray(rows) || rows.length >= 100 ||
        new Set(rows.map(row => row?.ID)).size !== rows.length) return unavailable;
    const candidates = rows.map(file => candidate(file));
    if (candidates.includes(undefined)) return unavailable;
    // A basename lookup cannot see another record that points to a renamed
    // hardlink. Resolve all nominated IDs through the same exact-file reads.
    if (!canNominate && !canReadExact) return decide(candidates, { step });
    pathIds = candidates.filter(Boolean).map(file => file.ID);
    step = 'episode';
  }
  if (!canNominate || !canReadExact || !validIds(pathIds)) return unavailable;
  const nominate = async () => {
    let result;
    try { result = await findFileIds(); } catch { return null; }
    const legacy = Array.isArray(result);
    const fileIds = legacy ? result : result?.fileIds;
    const fingerprint = legacy ? null : result?.fingerprint;
    if (!validIds(fileIds) || !legacy && !/^[a-f0-9]{64}$/.test(fingerprint ?? '')) return null;
    const ids = [...new Set([...fileIds, ...pathIds, ...(priorFileId === null ? [] : [priorFileId])])];
    return validIds(ids) ? { ids, fingerprint } : null;
  };
  let ids = previous?.ids;
  let fingerprint = previous?.fingerprint ?? null;
  if (step === 'episode') {
    if (!canRead()) return continuation({ step, pathIds });
    const current = await nominate();
    if (!current) return unavailable;
    ({ ids, fingerprint } = current);
    step = 'ids';
  }
  // Older confirm-only checkpoints discarded the other nominated IDs.
  if (step === 'confirm') return continuation({ step: 'episode' });
  if (step !== 'ids' || !validIds(ids)) return unavailable;
  const checkpoint = { step, ids, pathIds, fingerprint };
  const saved = previous?.step === 'ids' ? previous : null;
  const candidates = [...(saved?.candidates ?? [])];
  const refreshThrough = saved?.refreshThrough ?? candidates.length;
  const readCandidate = async fileId => {
    let file;
    try { file = await readFileById({ fileId }); } catch { return undefined; }
    return file?.ID === fileId ? candidate(file, true) : undefined;
  };
  // Preserve every exact read, including nonmatching IDs. A failed read can
  // never act as a negative. Once the set is read, fresh physical evidence is
  // required for the result. A physical cutoff refreshes the provider rows
  // on the next turn while keeping only provisional path probe progress.
  for (let index = candidates.length; index < ids.length; index++) {
    if (!canRead()) return continuation({ ...checkpoint, candidates });
    const prepared = await readCandidate(ids[index]);
    if (prepared === undefined) return unavailable;
    candidates.push(prepared);
  }
  // Records buffered while waiting for another ID may have gained or lost a
  // Shoko location. Refresh them after the full competing set has been read.
  for (let refreshed = saved?.refreshed ?? 0; refreshed < refreshThrough; refreshed++) {
    if (!canRead()) return continuation({ ...checkpoint, candidates, refreshThrough, refreshed });
    const prepared = await readCandidate(ids[refreshed]);
    if (prepared === undefined) return unavailable;
    candidates[refreshed] = prepared;
  }
  if (saved) {
    if (!canRead()) return continuation({ ...checkpoint, candidates, refreshThrough, refreshed: refreshThrough });
    const current = await nominate();
    if (!current) return unavailable;
    if (current.fingerprint !== fingerprint || current.ids.length !== ids.length ||
        !ids.every(id => current.ids.includes(id))) {
      return continuation({ ...checkpoint, ...current });
    }
  }
  return decide(candidates, checkpoint);
}
