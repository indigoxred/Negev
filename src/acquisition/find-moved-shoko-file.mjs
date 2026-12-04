import path from 'node:path';

const validId = value => Number.isSafeInteger(value) && value > 0;
const continuation = progress => ({ state: 'continuing', progress });
const none = { state: 'none' };
const unavailable = { state: 'unavailable' };
const ambiguous = (first, second) => ({ state: 'ambiguous', fileIds: [first, second] });

// A continuation carries only the lookup strategy and IDs. The final
// candidate must still link to the exact episodes and mounted file.
export async function findMovedShokoFile({ previous, initialMatches, priorFileId,
  video, sourcePath, appRoot, canRead, readFile, findFileIds, readFileById,
  exactLink, physicallyMatches }) {
  const basename = path.posix.basename(video.name);
  const match = async (file, allowRename = false) => {
    if (!validId(file?.ID) || file.Size !== video.size ||
        !Array.isArray(file.Locations) || file.Locations.length > 20 ||
        !exactLink(file)) return false;
    const locations = file.Locations.filter(location => {
      const absolute = location?.AbsolutePath;
      if (typeof absolute !== 'string' || path.posix.normalize(absolute) !== absolute ||
          location.IsAccessible !== true || absolute === sourcePath ||
          (!allowRename && path.posix.basename(absolute) !== basename)) return false;
      const relative = path.posix.relative(appRoot, absolute);
      return relative && relative !== '..' && !relative.startsWith('../') &&
        !path.posix.isAbsolute(relative);
    });
    return locations.length > 0 && await physicallyMatches({ ...file, Locations: locations });
  };
  const readId = async (fileId) => {
    let file;
    try { file = await readFileById({ fileId }); } catch { return unavailable; }
    if (file?.ID !== fileId) return unavailable;
    const physical = await match(file, true);
    if (physical === null) return { state: 'probe_cutoff' };
    return physical ? { state: 'linked', fileId } : none;
  };

  let step = previous?.step ?? (initialMatches.length ? 'path' : 'basename');
  if (step === 'path' || step === 'basename') {
    let candidates = initialMatches;
    if (step === 'basename') {
      if (!canRead()) return continuation({ step });
      try { candidates = await readFile({ sourcePath: `/${basename}` }); }
      catch { return unavailable; }
      if (!Array.isArray(candidates) || candidates.length > 100) return unavailable;
    }
    let fileId = null;
    for (const candidate of candidates) {
      const physical = await match(candidate);
      if (physical === null) return continuation({ step });
      if (!physical) continue;
      if (fileId !== null) return ambiguous(fileId, candidate.ID);
      fileId = candidate.ID;
    }
    if (fileId !== null) return { state: 'linked', fileId };
    step = 'episode';
  }
  if (typeof readFileById !== 'function') return none;
  let ids = previous?.ids ?? [];
  if (step === 'episode') {
    if (priorFileId !== null) {
      ids = [priorFileId];
    } else {
      if (typeof findFileIds !== 'function') return none;
      if (!canRead()) return continuation({ step });
      try { ids = await findFileIds(); } catch { return unavailable; }
    }
    if (!Array.isArray(ids) || ids.length > 10 || new Set(ids).size !== ids.length ||
        ids.some(id => !validId(id))) return unavailable;
    step = 'ids';
  }
  if (step === 'confirm') {
    if (!canRead()) return continuation(previous);
    const result = await readId(previous.fileId);
    return result.state === 'probe_cutoff' ? continuation(previous) : result;
  }
  if (step !== 'ids') return unavailable;

  let fileId = previous?.fileId ?? null;
  let confirmedThisTurn = false;
  for (let offset = previous?.offset ?? 0; offset < ids.length; offset++) {
    if (!canRead()) return continuation({ step, ids, offset, fileId });
    const candidate = await readId(ids[offset]);
    if (candidate.state === 'none') continue;
    // Revisit competing IDs on the new turn. Their location checkpoints
    // advance the probes, but their old physical misses cannot prove uniqueness.
    if (candidate.state === 'probe_cutoff') return continuation({ step, ids });
    if (candidate.state !== 'linked') return candidate;
    if (fileId !== null) return ambiguous(fileId, candidate.fileId);
    fileId = candidate.fileId;
    confirmedThisTurn = true;
  }
  if (fileId === null) return none;
  if (confirmedThisTurn) return { state: 'linked', fileId };
  if (!canRead()) return continuation({ step: 'confirm', fileId });
  const result = await readId(fileId);
  return result.state === 'probe_cutoff' ? continuation({ step: 'confirm', fileId }) : result;
}
