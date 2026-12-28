import path from 'node:path';

const VIDEO = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.webm', '.ts']);
const BONUS_DIRECTORY = /^(?:OVAs?|OADs?|Specials?|Extras?|Films?|Movies?)$/i;

// Mirror the manifest's relative-name/video policy without importing its gate.
// The manifest still owns validation of every original input file.
function safeVideoName(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || /:/.test(name) ||
      /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      path.posix.isAbsolute(name)) return false;
  return name.split('/').every((part) => part && part !== '.' && part !== '..' &&
    !part.endsWith('.') && !part.endsWith(' ')) &&
    VIDEO.has(path.posix.extname(name).toLowerCase());
}

// In a selected-Special pack the directory is not enough to identify an
// unrequested clip. A separate opening, ending or trailer marker must be
// attached to this file, without an episode or season coordinate.
export function isStandalonePackClip(name) {
  if (labelledClip(name)) return true;
  if (!safeVideoName(name)) return false;
  const stem = path.posix.basename(name, path.posix.extname(name));
  if (/(?<![a-z0-9])(?:S\d+|E\d+|\d+x\d+)(?![a-z0-9])/i.test(stem) ||
      /[Ss]\d{1,3}[Ee]\d{1,4}/.test(stem)) return false;
  const ungrouped = stem.replace(/\[[^\]]*\]/g, ' ').trim();
  return /(?:^|[ ._-])(?:NCOP|NCED|OP|ED|PV|Trailer)(?:[ ._-]*\d+(?:v\d{1,2})?)?$/i.test(ungrouped) ||
    /^(?:clean|creditless)[ ._-]+(?:opening|ending)(?:[ ._-]*\d+)?$/i.test(ungrouped);
}

// Only explicit structural markers make a file optional. Ordinary title/group
// words and regular SxxExx episodes must survive in the main manifest.
export function isPackBonusVideo(name) {
  if (!safeVideoName(name)) return false;
  const stem = path.posix.basename(name, path.posix.extname(name));
  const ungrouped = stem.replace(/\[[^\]]*\]/g, ' ').trim();
  // Preserve bracketed regular coordinates too, before optional zero hints.
  if (/(?:^|[^a-z0-9])S0*[1-9]\d{0,2}E0*[1-9]\d{0,3}(?:v\d+)?(?=$|[^a-z0-9])/i.test(stem)) return false;
  // Zero is only an optional-file hint. The bonus planner still requires an
  // exact same-show Special prediction before importing it as a Special.
  // Conflicting regular coordinates must remain main files for the mapper to
  // reject; uncertainty must never silently discard a requested episode.
  const zeroCoordinate = /(?:^|[ ._-])S\d{1,3}E0{1,4}(?:v\d+)?(?=$|[ ._([])/i.test(ungrouped) ||
      / - (?:E)?0{1,4}(?:v\d+)?(?=$|[ ._([])/i.test(ungrouped) ||
      /(?:^|[ ._-])E0{1,4}(?:v\d+)?(?=$|[ ._([])/i.test(ungrouped) ||
      /^0{1,4}(?:v\d+)?$/i.test(ungrouped);
  if (zeroCoordinate) {
    if (/(?:^|[ ._-])(?:S\d{1,3}E|E)0*[1-9]\d{0,3}(?:v\d+)?(?=$|[ ._([])/i.test(ungrouped) ||
        /(?:^| - )0*[1-9]\d{0,3}(?:v\d+)?(?=$|[ ._([])/i.test(ungrouped)) return false;
    return true;
  }
  if (/(?:^|[^a-z0-9])S0*[1-9]\d{0,2}E\d{1,4}(?:v\d+)?(?=$|[^a-z0-9])/i.test(stem)) return false;
  if (name.split('/').slice(0, -1).some((part) => BONUS_DIRECTORY.test(part))) return true;
  // A group named [OVA] is not a marker; numeric/suffix markers outside
  // groups, or a terminal delimited marker, are deliberately conservative.
  return /(?:^|[ ._-])(?:OVA|OAD|Special|NCOP|NCED|OP|ED|PV|Trailer)[ ._-]*\d+(?:v\d+)?(?=$|[ ._-])/i.test(ungrouped) ||
    /(?:^| - )(?:NCOP|NCED|OP|ED|PV)(?:v\d+)?$/i.test(ungrouped) ||
    /(?:^| - )(?:OVA|OAD|Special|Trailer)$/i.test(ungrouped);
}




// Match metadata fields or a whole trailing label after an episode coordinate.
// Leading release groups and words inside story captions are not clip labels.
export const clipLabel = /^(?:ncop|nced|op|ed|pv|cm|sample|trailer|teaser|preview|menu|promo(?:tional)?(?:[ ._-]+video)?|(?:clean|creditless|textless)[ ._-]+(?:opening|ending|op|ed))(?:[ ._-]*\d{1,3})?(?:v\d{1,2})?$/i;
export function labelledClip(name) {
  if (!safeVideoName(name)) return false;
  const stem = path.posix.basename(name, path.posix.extname(name)).trim();
  const groups = /\[([^\]]*)\]|\(([^)]*)\)/g;
  for (const match of stem.matchAll(groups)) {
    if (match.index > 0 && clipLabel.test((match[1] ?? match[2]).trim())) return true;
  }
  const bare = stem.replace(groups, ' ').trim();
  for (const match of bare.matchAll(/(?:^|[ ._-])(?:s\d{1,3}e|e|ep)?\d{1,4}(?:v\d{1,2})?(?=[ ._-])/gi)) {
    const label = bare.slice(match.index + match[0].length).replace(/^[ ._-]+/, '');
    if (clipLabel.test(label)) return true;
  }
  return false;
}
