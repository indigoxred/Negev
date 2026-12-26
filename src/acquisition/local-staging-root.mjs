import { opendir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const held = () => ({ state: 'held', reason: 'staging_root_unverified' });
const canonical = (value) => typeof value === 'string' &&
  path.posix.isAbsolute(value) && value !== '/' &&
  path.posix.normalize(value) === value && !/[\\\0\r\n]/.test(value);
const within = (root, child) => child === root || child.startsWith(`${root}/`);
const decode = (value) => value.replace(/\\([0-7]{3})/g,
  (_, digits) => String.fromCharCode(Number.parseInt(digits, 8)));

// A local filesystem gate for a configured shared staging volume. It proves
// Negev's own paths are present and canonical, with staging read-only here.
// qBittorrent's save path is checked separately through its Web API; Docker
// socket access is neither needed nor granted to this service.
export async function verifyLocalStagingRoot({ stagingRoot, resolve = realpath, read = readFile,
  openDir = opendir } = {}) {
  if (!canonical(stagingRoot)) return held();
  const paths = [stagingRoot];
  try {
    for (const dir of paths) {
      if (await resolve(dir) !== dir) return held();
      const d = await openDir(dir);
      await d.close();
    }
    const info = await read('/proc/self/mountinfo', 'utf8');
    if (typeof info !== 'string' || !info.length || info.length > 1000000) return held();
    const mounts = [];
    for (const line of info.trimEnd().split('\n')) {
      const halves = line.split(' - ');
      if (halves.length !== 2) return held();
      const left = halves[0].split(' ');
      const right = halves[1].split(' ');
      const point = decode(left[4] ?? '');
      if (!path.posix.isAbsolute(point) ||
          path.posix.normalize(point) !== point ||
          !['rw', 'ro'].some((mode) => left[5]?.split(',').includes(mode)) ||
          !right[0]) return held();
      mounts.push({ point, type: right[0],
        writable: left[5].split(',').includes('rw') });
    }
    const covering = mounts.filter(({ point }) =>
      point === '/' || within(point, stagingRoot)).sort((a, b) =>
      b.point.length - a.point.length)[0];
    if (!covering || covering.point === '/' || covering.writable ||
        ['overlay','tmpfs','ramfs'].includes(covering.type) ||
        mounts.some(m => m.point !== stagingRoot && within(stagingRoot,m.point))) return held();
    return { state: 'verified_staging_root' };
  } catch { return held(); }
}
