import {lstat, realpath} from 'node:fs/promises';
import {dirname} from 'node:path';
import {localPath, validMount} from './known-card-availability.mjs';

// A dangling link, vanished parent, unreadable directory or replaced mount
// is never a missing leaf. Keep both directory identities in the comparison.
export async function missingLeaf(remote, mount) {
  if (!validMount(mount)) return null;
  const file = localPath(remote, mount);
  if (!file || file === mount.localRoot || dirname(file) === mount.localRoot) return null;
  const directories = async () => {
    const ids = [];
    for (const dir of [mount.localRoot, dirname(file)]) {
      if (await realpath(dir) !== dir) return null;
      const s = await lstat(dir, {bigint:true});
      if (!s.isDirectory()) return null;
      ids.push(String(s.dev), String(s.ino));
    }
    return ids[0] === ids[2] ? JSON.stringify(ids) : null;
  };
  try {
    const before = await directories();
    if (!before) return null;
    try { await lstat(file); return null; }
    catch (error) { if (error.code !== 'ENOENT') return null; }
    return await directories() === before ? before : null;
  } catch { return null; }
}

// Search nomination only. Publication, Add and Start cannot consume this as
// an absence receipt. They require a separate current replacement observation.
export async function historicalLeaf(files, target, prior, mount) {
  if (files.length !== 1 || prior?.length !== 1) return null;
  const [f] = files;
  const loc = f?.Locations?.[0], ref = f?.Release?.CrossReferences?.[0];
  if (!Number.isSafeInteger(f?.ID) || f.ID < 1 || f.ID !== prior[0] ||
      f.IsIgnored !== false || !Number.isSafeInteger(f.Size) || f.Size < 1 ||
      typeof f.Updated !== 'string' || !Number.isFinite(Date.parse(f.Updated)) ||
      !Array.isArray(f.Locations) || f.Locations.length !== 1 || loc?.FileID !== f.ID ||
      loc.IsAccessible !== false || !Number.isSafeInteger(loc.ManagedFolderID) || loc.ManagedFolderID < 1 ||
      !Array.isArray(f.Release?.CrossReferences) || f.Release.CrossReferences.length !== 1 ||
      ref?.AnidbAnimeID !== target.anidbId || ref.AnidbEpisodeID !== target.episodeId) return null;
  const anchor = await missingLeaf(loc.AbsolutePath, mount);
  return anchor && {id:f.ID, size:f.Size, path:loc.AbsolutePath, folder:loc.ManagedFolderID,
    updated:f.Updated, anchor};
}
