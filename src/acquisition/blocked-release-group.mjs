import {releaseFacts} from '../web/public/release-choice-fields.mjs';
// Match the group tag, including a blocked group on a folder inside a pack.
export function hasBlockedReleaseGroup(name) {
  return typeof name === 'string' && /shincaps/i.test(name) && (/(?:^|[\\/])\s*\[\s*shincaps\s*\]/i.test(name) ||
    name.split(/[\\/]/).some(segment=>releaseFacts(segment).group?.toLowerCase()==='shincaps'));
}
