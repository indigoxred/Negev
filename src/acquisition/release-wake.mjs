import { setTimeout as sleep } from 'node:timers/promises';

function conflictingTail(tail){
  tail=tail.replaceAll('_',' ');
  return /^\.\d/.test(tail) ||
    /\b\d{1,2}[x×]\d{1,3}\b|\b\d+(?:st|nd|rd|th)[ ._-]+(?:season|cour|part)\b/i.test(tail) ||
    /\b(?:ncop|nced|op|ed|pv|sp|ova|oad|special|preview|trailer|recap|batch|complete|pack)(?:\d+)?(?:v\d+)?\b/i.test(tail);
}
// Only a complete short show stem followed by one explicit episode can
// supply a hint. The caller matching a watch also compares the exact stem.
const stemKey=text=>text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu,' ').trim();
// Normalize explicit coordinates only. Keep a stated zero distinct from
// an absent season, and leave dimensions and checksum metadata alone.
function compactSplitEpisodes(label) {
  return label.replace(/\b(?:s(?:eason)?[ .-]*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)[ .-]*p(?:art)?[ .-]*(\d{1,2})\s+[-–]\s+(?=\d)/gi,
    (_,season,ordinal,part)=>'S'+(season??ordinal)+'P'+part+'E');
}
export function feedCoordinates(release){
  const label=release.replaceAll('_',' ').replace(/\[[a-f0-9]{8}\]/gi,' ')
    .replace(/\[s(\d{1,2})\]\s*[-–]\s*(?=\d)/ig,'S$1E')
    .replace(/\b(s\d{1,2})\.(?=e\d)/ig,'$1')
    .replace(/\b(\d{1,2})[x×](\d{1,3})(?=(?:v\d+)?\b)/gi,'S$1E$2');
  const seasons=[...label.matchAll(/\b(?:s(?:eason)?[ .-]*(\d{1,2})(?=(?:e(?:p(?:isode)?)?|p(?:art)?|cour)\d|\b)|(\d+)(?:st|nd|rd|th)\s+season\b)/gi)]
    .map(m=>Number(m[1]??m[2]));
  // A classified movie tag is outside weekly TV coverage. Keep literal
  // words such as "Movie" in an ordinary series name or episode title.
  const movie=/[\[(]\s*(?:(?:bd|web|dvd)[ .-]+)?(?:movie|film)(?:[ .-]*\d{1,2})?(?:[ .-]+(?:v\d{1,2}|\d{3,4}p|bd|web|dvd))*\s*[\])]/i.test(label.replace(/^\s*\[[^\]]+\]\s*/, ''));
  // A second compact coordinate in brackets can be invisible to the
  // episode delimiter check. Never hydrate from competing split labels.
  const compact=compactSplitEpisodes(label);
  if (/\bs\d{1,2}p(?:art)?\d{1,2}e\d/i.test(compact)) {
    if (/\[\s*sp\d{1,3}(?:v\d+)?\s*\]/i.test(compact.replace(/^\s*\[[^\]]+\]\s*/,'')))return {label,season:0};
    const episodes = new Set([...compact.matchAll(/\bs\d{1,2}(?:p(?:art)?\d{1,2})?e(\d{1,4})(?:v\d+)?\b/gi)]
      .map(m=>Number(m[1])));
    if(episodes.size>1)return {label,season:0};
  }
  return {label,season:movie || new Set(seasons).size>1?0:seasons[0]};
}
export function shortFeedEpisode(release,expected,season){
  const clean=release.normalize('NFKC').trim().replace(/\[[a-f0-9]{8}\]|\[(?:19|20)\d{2}-\d{2}-\d{2}\]/gi,' ');
  const fields=clean.replaceAll('_',' ').replace(/\(s(\d{1,2})\)\s*[-–]\s*(?=\d)/ig,'S$1E');
  const name=fields.replace(/[.-](?=s\d{1,2}e\d)/gi,' ').replace(/(s\d{1,2}e\d{1,4}(?:v\d+)?)\.(?=\d{3,4}p\b)/gi,'$1 ').replace(/^(?:\[[^\]]{1,80}\]\s*)+/u,'');
  const split=/^(.{1,80}?)\s+(?:[-–—]\s+|s\d{1,2}e|e(?:p(?:isode)?)?[ ._-]*)?(0*[1-9]\d{0,3})(?:v\d+)?(?=$|\s|[.\[(])/iu.exec(name);
  if(!split || conflictingTail(name.slice(split[0].length)) ||
     /^(?:480|576|720|1080|1440|2160|4320)$/.test(split[2]) &&
     !/(?:[-–—]\s+|e(?:p(?:isode)?)?[ ._-]*)\d+$/i.test(split[0]))return;
  const declared=/\bs(\d{1,2})e\d/i.exec(split[0]);
  if(declared && expected!==undefined && +declared[1]!== (season??1))return;
  const stem=stemKey(split[1]);
  if(!stem || stem.length>=6 || expected!==undefined && stem!==stemKey(expected) ||
     /^(?:19|20)\d{2}$/.test(split[2]))return;
  const rest=fields.slice(0,fields.length-name.length)+' '+name.slice(split[0].length);
  if(/^\s*[-–—~+&,/]\s*\d/.test(name.slice(split[0].length)) ||
     /\b(?:s(?:eason)?|part|cour|e(?:p(?:isode)?)?)[ ._-]*\d|\b\d{1,2}x\d/i.test(rest) ||
     conflictingTail(rest))return;
  return Number(split[2]);
}

// Episode coordinates here only request metadata; they never establish file identity.
export function observedReleaseEpisodes(titles = []) {
  if (!Array.isArray(titles) || titles.length > 32) return [];
  const numbers = new Set();
  for (const title of titles) {
    if (typeof title !== 'string' || title.length > 500 ||
        /\b(?:batch|complete|pack|special|ova|oad|recap)\b/i.test(title)) continue;
    // A date in metadata is not an episode range. Keep the episode delimiter
    // after an installment marker while removing only the qualifier number.
    const {label:raw,season}=feedCoordinates(title);
    if(season===0)continue;
    const clean=compactSplitEpisodes(raw).replace(/\[(?:19|20)\d{2}-\d{2}-\d{2}\]/g,' ');
    const short=shortFeedEpisode(clean);
    if(short!==undefined){numbers.add(short);continue}
    const label=clean.replace(/\b(?:s(?:eason)?|part|cour)[ ._-]*\d{1,2}(?=\s+[-–]\s+)/gi,' ');
    if(/\d(?:v\d+)?\s*[-–~+&,/]\s*(?:s\d+)?(?:ep?)?\d/i.test(label))continue;
    const matches=[...label.matchAll(/(?:\bS\d{1,2}(?:P(?:art)?\d{1,2})?E|\s[-–]\s)(0*[1-9]\d{0,3})(?:v\d+)?(?=\s|$|[.\[(])/gi)];
    if(matches.length!==1 || conflictingTail(label.slice(matches[0].index+matches[0][0].length)))continue;
    const rest=label.replace(matches[0][0],' ');
    if(/\b(?:s\d+)?(?:ep?|episode)[ ._-]*\d/i.test(rest))continue;
    numbers.add(Number(matches[0][1]));
  }
  return [...numbers].slice(0,32);
}

// A feed notification adds no request and selects no torrent. The durable RSS
// and acquisition deadlines remain authoritative if this process restarts.
export function createReleaseWake({ wakeRequest, pollWatch,
  pause = (ms, signal) => sleep(ms, undefined, {signal}) } = {}) {
  if (typeof wakeRequest !== 'function' || typeof pollWatch !== 'function' || typeof pause !== 'function') {
    throw new TypeError('Invalid release wake providers');
  }
  const pending = new Map();
  const notices = new Map();
  const merge = (state, notification) => {
    const titles = Array.isArray(notification?.releaseTitles) ? notification.releaseTitles.slice(0,32) : [];
    for (const title of titles) {
      const number = observedReleaseEpisodes([title])[0];
      if (number !== undefined && !state.titles.has(number) && state.titles.size < 32) {
        state.titles.set(number,title); state.revision++;
      }
    }
  };
  const abort = new AbortController();
  let closed = false;
  const wake = (requestId, notification = {}) => {
    if (!Number.isSafeInteger(requestId) || requestId < 1) {
      throw new TypeError('Invalid release watch');
    }
    if (closed) return Promise.resolve();
    if (pending.has(requestId)) {
      merge(notices.get(requestId), notification);
      return pending.get(requestId);
    }
    wakeRequest(requestId);
    if (pending.size >= 32) return Promise.resolve();
    const notice = {titles:new Map(),revision:0};
    merge(notice, notification);
    notices.set(requestId,notice);
    const work = (async () => {
      let metadataRetries = 0;
      // At most32 new coordinates plus the initial read and two metadata retries.
      for (let pass = 0; pass < 35 && !closed; pass++) {
        const revision = notice.revision;
        let result;
        try { result = await pollWatch(requestId, {releaseTitles:[...notice.titles.values()]}); }
        catch { /* Acquisition still checks its independently recorded targets. */ }
        finally {
          // A paused or cancelled watch can vanish during a retry delay.
          // Its previously acquired targets retain the normal queue schedule.
          if (!closed && result?.results?.length !== 0 &&
              !result?.results?.some(row=>row.reason==='watch_paused')) wakeRequest(requestId);
        }
        if (notice.revision !== revision) continue;
        if (metadataRetries >= 2 || !result?.results?.some(row => row.reason === 'episode_metadata_pending')) break;
        metadataRetries++;
        try { await pause(60_000, abort.signal); } catch { break; }
      }
    })().finally(() => {pending.delete(requestId);notices.delete(requestId);});
    pending.set(requestId, work);
    return work;
  };
  wake.close = async () => {
    closed = true;
    abort.abort();
    await Promise.allSettled([...pending.values()]);
  };
  return wake;
}
