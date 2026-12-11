// Match the group tag, including a blocked group on a folder inside a pack.
export function hasBlockedReleaseGroup(name) {
  return typeof name === 'string' && /(?:^|[\\/])\s*\[\s*shincaps\s*\]/i.test(name);
}
