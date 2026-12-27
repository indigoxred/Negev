import { assessRelease } from './release-preference.mjs';
import { searchSeason } from './trusted-release-queries.mjs';
import { releaseLanguageSuitability, releaseFacts } from '../web/public/release-choice-fields.mjs';

const key = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const coordinate = /(?:^|[ .[(\-])(?:s(\d{1,2})[ .-]*e\d{1,4}|(\d{1,2})x\d{1,3}|(?:chapter|episode|ep|e)[ .-]*\d{1,4}|-\s*\d{1,3})(?:v\d+)?(?=$|[ .)\]\-])/i;
const base = s => s.replace(/(?:[ .-]+(?:season[ .]*\d+|s\d+|\d+(?:st|nd|rd|th) season))$/i,'');
const year = /[ .([]+((?:19|20)\d{2})[)\]]?$/;

// Only selected video names from the descriptor, never a read of local media.
// Episode captions after the coordinate are not alternate show titles.
export function selectedFileConflict({ detail, aliases, releaseQueries, candidate, files, partition }) {
  const listing = assessRelease(candidate), source = releaseFacts(candidate.title).source;
  const tv = ['TV','TV Series'].includes(detail.format);
  const season = tv && searchSeason(detail,aliases,releaseQueries);
  const titles = [detail.title, ...aliases, ...(releaseQueries?.aliases?.(detail.anidbId) ?? [])];
  const names = new Set(titles.map(key));
  const stated = Number(/(?:^|[ ._-])(?:S|Season[ ._-]*)(\d{1,2})(?=E\d|$|[ ._\]-])/i.exec(candidate.title)?.[1]);
  const stems = new Set(titles.map(t => key(base(t.replace(year,'')))));
  const aired = Number((detail.airDate??detail.startDate)?.slice?.(0,4));
  for (const file of files) {
    const name = file.name.split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,5}$/i,'').replaceAll('_',' ');
    const language = releaseLanguageSuitability(name,{allowEnglishDub:candidate.selectionPolicy?.allowEnglishDub===true});
    if (!language.eligible) return language.reason;
    const quality = assessRelease({...candidate,title:name.replace(/\b(?:480|576|720|1080|2160)\b(?!p)/gi,'')});
    if (quality.resolution && listing.resolution && quality.resolution!==listing.resolution ||
        quality.reason==='outside_quality_profile') return 'outside_quality_profile';
    const fileSource = releaseFacts(name).source;
    if (source && fileSource && source!==fileSource) return 'release_title_mismatch';
    if (!tv || partition) continue;
    const match = coordinate.exec(name);
    if (!match) continue;
    const explicit = Number(match[1] ?? match[2]);
    if (explicit && (season || stated) && explicit !== (season || stated)) return 'related_installment_mismatch';
    const prefix = name.slice(0,match.index).replace(/^(?:\s*\[[^\]]+\]\s*)+/,'')
      .replace(/[\s.-]+$/,'');
    if (!prefix || names.has(key(prefix))) continue;
    const date = year.exec(prefix);
    if (date && aired && Number(date[1])!==aired && !season) return 'release_title_mismatch';
    const stem = prefix.replace(year,'').trim();
    if (!stem || names.has(key(stem)) || explicit===season && stems.has(key(stem))) continue;
    // Unknown numeric labels, codec tags and bracketed metadata are neutral.
    const plain = stem.replace(/\[[^\]]*\]/g,'').trim();
    const normalized = key(plain);
    // Short release stems and season markers often point at a prequel in
    // the catalogue. Accept abbreviations only in a consistent installment.
    if (normalized.length>=4 && [...names].some(n=>n.startsWith(normalized) ||
        (explicit && (season===explicit || stated===explicit) && n.startsWith(key(base(plain)))))) continue;
    if (season && new RegExp('(?:^|[ .-])s0?'+season+'$', 'i').test(plain) &&
        stems.has(key(base(plain)))) continue;

    if (/\p{L}{2}/u.test(plain) && !names.has(key(plain)) &&
        !/^(?:BD|WEB|DVD|\d+p|x26[45])$/i.test(plain)) return 'release_title_mismatch';
  }
  return null;
}
