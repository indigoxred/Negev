import {shortFeedEpisode,feedCoordinates} from './release-wake.mjs';
import {matchesSubscription} from './preferred-release.mjs';
import {currentRequestCompletionSql} from '../requests/request-check-scope.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { retrievalSeason, trustedReleaseQueries } from './trusted-release-queries.mjs';

const hashGuid = (guid) => createHash('sha256').update(guid).digest('hex');
const normalized = (value) => value.normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// The catalogue can put a part after the season, and the provider's four
// query slots can omit that alias. Only the local feed needs this comparison.
const splitSeason = /\b(?:s(?:eason)?\s*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)\s*p(?:art)?\s*(\d{1,2})(?=e\d|\b)/gi;
function feedScope(title,names,coordinate,terms){
  const aliases=[title,...names].filter(a=>typeof a==='string');
  const fallback=()=>({season:retrievalSeason(title,names),terms});
  if(!aliases.some(a=>/(?:\d|season)[ ._-]*p(?:art)?[ ._-]*\d/i.test(a)))return fallback();
  const stated=new Set(),parts=new Set(),stems=[];
  for(const name of aliases){
    const key=normalized(name.replace(/\s+\((?:19|20)\d{2}\)$/,''));
    const tail=[...key.matchAll(splitSeason)].find(m=>m.index>0 && m.index+m[0].length===key.length);
    if(tail){
      stated.add(Number(tail[1]??tail[2]));
      parts.add(Number(tail[3]));
      stems.push(key.slice(0,tail.index).trim());
    }else{
      const season=retrievalSeason(name,[]);
      if(season)stated.add(season);
    }
  }
  if(!parts.size || stated.size!==1 || stated.has(0) || parts.has(0))return fallback();
  const [season]=stated;
  const markers=[...normalized(coordinate.label).matchAll(splitSeason)];
  if(markers.some(m=>Number(m[1]??m[2])!==season || parts.size===1 && !parts.has(Number(m[3]))))return null;
  // Never turn a shortened romanized name into an unqualified search term.
  if(parts.size===1 && markers.length)terms=[...terms,...stems.filter(s=>s.length>=6)];
  return {season,terms,requireFullStem:coordinate.season===undefined};
}
const matchesTitle = (title, release, aliases, season, requireFullStem) => {
  const target = normalized(title);
  if(target.length<6)return shortFeedEpisode(release,title,season)!==undefined;
  const label=release.replace(/^(?:\s*\[[^\]]+\]\s*)+/u,'');
  const full=' '+normalized(label)+' ', at=full.indexOf(' '+target+' ');
  if (at<0 || /\b(?:ova|oad|ncop|nced|special|pv|trailer|recap)(?:\d+)?(?:v\d+)?\b/i.test(full.slice(at+target.length+1))) return false;
  // A release may also carry a translated title in parentheses or after
  // a separator. Don't match an isolated word inside a different stem.
  // Cutting a translated title at a colon can make an unnumbered side
  // story look like the watched season. Keep explicit episode forms intact.
  const stems=[label,...label.split(/[|({\[！]/u)];
  if(!requireFullStem)stems.push(...label.split(/[|({\[,:：！]/u));
  for(const stem of stems){
    const value=normalized(stem);
    if(value!==target && !value.startsWith(target+' '))continue;
    const rest=value.slice(target.length).trim();
    // A trusted bare alias may name a sequel. Only compare explicit season
    // declarations, never a year, part, cour or a standalone episode number.
    if(season){
      const stated=/^(s\d{1,2}(?=e\d|\b)|season ?\d{1,2}\b|\d{1,2}(?:st|nd|rd|th) season\b)/i.exec(rest);
      const n=stated && retrievalSeason(title+' '+stated[1],[]);
      if(n && n!==season)continue;
    }
    if(!rest || /^(?:\d|s\d|e(?:p(?:isode)?)? ?\d|season \d|part \d|cour \d|batch\b|complete\b|end\b|finale\b|web\b|bd\b|blu ?ray\b)/i.test(rest))return true;
    // Trusted queries may be shortened. A longer stem with joined words
    // must itself agree with the same catalogue alias.
    const compact=value.split(/\s+(?=s\d+e\d+|\d+\b)/i)[0].replaceAll(' ','');
    if(aliases.some(a=>typeof a==='string'&&normalized(a).replaceAll(' ','').startsWith(compact)))return true;
  }
  return false;
};

// Matching descriptors enter ordinary selection. Feed evidence alone cannot start
// a torrent, change an import, or revive a suspended/cancelled request.
export function openReleaseFeedLedger(dbPath, { providerScope = "default", aliasesForId = () => [], onWake = () => {} } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' ||
      typeof aliasesForId !== 'function' || typeof onWake !== 'function') {
    throw new TypeError('Durable feed ledger path required');
  }
  const providerKey=hashGuid(String(providerScope));
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS rss_feed_state (
      indexer_id INTEGER PRIMARY KEY CHECK(indexer_id>0),
      last_success_ms INTEGER NOT NULL CHECK(last_success_ms>=0)) STRICT;
      CREATE TABLE IF NOT EXISTS rss_retry_deadlines (
        provider TEXT NOT NULL,indexer_id INTEGER NOT NULL CHECK(indexer_id>0),
        observed_ms INTEGER NOT NULL,until_ms INTEGER NOT NULL,
        PRIMARY KEY(provider,indexer_id),
        CHECK(until_ms>observed_ms AND until_ms-observed_ms<=86400000)) STRICT;
      CREATE TABLE IF NOT EXISTS rss_seen (
      indexer_id INTEGER NOT NULL CHECK(indexer_id>0),
      guid_hash TEXT NOT NULL CHECK(length(guid_hash)=64),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      PRIMARY KEY(indexer_id,guid_hash)) STRICT;
      CREATE INDEX IF NOT EXISTS rss_seen_age ON rss_seen(indexer_id,observed_ms);`);
    db.exec(`CREATE TABLE IF NOT EXISTS rss_release_wakes (
      request_id INTEGER NOT NULL REFERENCES requests(id), indexer_id INTEGER NOT NULL,
      guid_hash TEXT NOT NULL, title TEXT NOT NULL, published_ms INTEGER,
      observed_ms INTEGER NOT NULL, acquisition_due_changed INTEGER NOT NULL,
      PRIMARY KEY(request_id,indexer_id,guid_hash)) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS rss_watch_timing (
      request_id INTEGER PRIMARY KEY REFERENCES requests(id),
      next_metadata_ms INTEGER NOT NULL CHECK(next_metadata_ms>=0),
      feed_interval_ms INTEGER NOT NULL CHECK(feed_interval_ms>0),
      rush_until_ms INTEGER NOT NULL DEFAULT 0 CHECK(rush_until_ms>=0)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS rss_watch_pages (
      id INTEGER PRIMARY KEY,indexer_id INTEGER NOT NULL,guid_hash TEXT NOT NULL,
      title TEXT NOT NULL,published_ms INTEGER,observed_ms INTEGER NOT NULL,
      after_request_id INTEGER NOT NULL DEFAULT 0,through_request_id INTEGER NOT NULL,
      UNIQUE(indexer_id,guid_hash)) STRICT`);
    for(const table of ['rss_release_wakes','rss_watch_pages']){
      if (!db.prepare('PRAGMA table_info('+table+')').all().some(c=>c.name==='candidate_json'))
        db.exec('ALTER TABLE '+table+' ADD COLUMN candidate_json TEXT');
    }
  } catch (error) { db.close(); throw error; }
  const has=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const pause=has('request_monitoring')?'AND NOT EXISTS (SELECT 1 FROM request_monitoring m WHERE m.request_id=r.id AND m.paused=1)':'';
  const scoped=has('targets') && db.prepare('PRAGMA table_info(acquisition_request_checks)').all().some(x=>x.name==='scan_targets_json');
  const eligible=scoped?`(r.watch_closed=0 OR (EXISTS(SELECT 1 FROM request_targets WHERE request_id=r.id)
    AND NOT EXISTS(SELECT 1 FROM acquisition_request_checks c WHERE c.request_id=r.id AND ${currentRequestCompletionSql})))`:'r.watch_closed=0';
  const control=db.prepare('PRAGMA table_info(requests)').all().some(c=>c.name==='release_control')?'r.release_control':'NULL';
  const state = db.prepare('SELECT last_success_ms FROM rss_feed_state WHERE indexer_id=?');
  const insertState = db.prepare(`INSERT INTO rss_feed_state VALUES (?,?)
    ON CONFLICT(indexer_id) DO UPDATE SET last_success_ms=excluded.last_success_ms`);
  const insertSeen = db.prepare('INSERT OR IGNORE INTO rss_seen VALUES (?,?,?)');
  const watches = db.prepare(`SELECT r.id,r.title,r.anidb_id AS anidbId,${control} AS control FROM requests r
    LEFT JOIN acquisition_request_suspensions s ON s.request_id=r.id
    WHERE r.id>? AND r.id<=? AND r.status='held' AND r.cancelled_ms IS NULL AND
      r.monitor_future=1 AND ${eligible} ${pause} AND s.request_id IS NULL AND
      r.title IS NOT NULL
    ORDER BY r.id LIMIT 500`);
  const interval = db.prepare(`SELECT MIN(CASE WHEN wt.rush_until_ms>? THEN 3600000
      ELSE COALESCE(wt.feed_interval_ms,3600000) END) AS interval_ms
    FROM requests r LEFT JOIN rss_watch_timing wt ON wt.request_id=r.id
    LEFT JOIN acquisition_request_suspensions s ON s.request_id=r.id
    WHERE r.status='held' AND r.cancelled_ms IS NULL AND
      r.monitor_future=1 AND ${eligible} ${pause} AND s.request_id IS NULL`);
  const rush = db.prepare(`INSERT INTO rss_watch_timing
    (request_id,next_metadata_ms,feed_interval_ms,rush_until_ms)
    VALUES (?,?,3600000,?) ON CONFLICT(request_id) DO UPDATE SET
      next_metadata_ms=MIN(next_metadata_ms,excluded.next_metadata_ms),
      rush_until_ms=MAX(rush_until_ms,excluded.rush_until_ms)`);
  const wake = db.prepare(`UPDATE acquisition_request_checks
    SET next_due_ms=? WHERE request_id=? AND state='held' AND
      reason IN ('no_release_candidates','no_safe_release','request_fully_available','shoko_metadata_missing','preferred_group_wait') AND next_due_ms>?`);
  const prune = db.prepare('DELETE FROM rss_seen WHERE indexer_id=? AND observed_ms<?');
  const cap = db.prepare(`DELETE FROM rss_seen WHERE indexer_id=? AND guid_hash NOT IN
    (SELECT guid_hash FROM rss_seen WHERE indexer_id=?
      ORDER BY observed_ms DESC LIMIT 2000)`);
  // Each drain matches one durable release against at most 500 request rows.
  // Keep the release until every pre-existing eligible watch has been visited.
  const processPage = () => {
    const job = db.prepare('SELECT * FROM rss_watch_pages ORDER BY id LIMIT 1').get();
    if (!job) return { woken: new Map(), pending: false };
    const active = watches.all(job.after_request_id, job.through_request_id);
    const woken = new Map();
    for (const request of active) {
      let aliases=[];
      try { aliases=aliasesForId(request.anidbId); } catch { /* Exact-ID aliases optional. */ }
      const terms=trustedReleaseQueries(request.title,Array.isArray(aliases)?aliases:[]);
      const names=Array.isArray(aliases)?aliases.slice(0,10):[];
      const coordinate=feedCoordinates(job.title);
      const scope=feedScope(request.title,names,coordinate,terms);
      if (!scope || coordinate.season===0 || scope.season && coordinate.season && coordinate.season!==scope.season) continue;
      if (!scope.terms.some(term=>matchesTitle(term,coordinate.label,names,scope.season,scope.requireFullStem))) continue;
      const saved=JSON.parse(request.control??'null');
      if (saved?.phase==='selecting' && saved.mode==='manual' ||
          !matchesSubscription(job,saved?.preference)) continue;
      const timing=rush.run(request.id,job.observed_ms,job.observed_ms+24*60*60_000);
      const queue=wake.run(job.observed_ms,request.id,job.observed_ms);
      db.prepare('INSERT OR IGNORE INTO rss_release_wakes VALUES(?,?,?,?,?,?,?,?)')
        .run(request.id,job.indexer_id,job.guid_hash,job.title,job.published_ms,job.observed_ms,queue.changes,job.candidate_json);
      if(timing.changes===1 || queue.changes===1)woken.set(request.id,[job.title]);
    }
    if(active.length===500)db.prepare('UPDATE rss_watch_pages SET after_request_id=? WHERE id=?').run(active.at(-1).id,job.id);
    else db.prepare('DELETE FROM rss_watch_pages WHERE id=?').run(job.id);
    return {woken,pending:Boolean(db.prepare('SELECT 1 FROM rss_watch_pages LIMIT 1').get())};
  };
  const notify = woken => {
    for(const [id,releaseTitles] of woken) {
      try { Promise.resolve(onWake(id,{releaseTitles})).catch(()=>{}); } catch { /* Durable deadline remains. */ }
    }
  };

  return {
    retryUntil(indexerId,nowMs){
      const row=db.prepare('SELECT until_ms,observed_ms FROM rss_retry_deadlines WHERE provider=? AND indexer_id=?').get(providerKey,indexerId);
      if(!row || row.until_ms<=nowMs)return 0;
      // A reversed clock must not turn a short delay into an unbounded wait.
      return Math.min(row.until_ms,nowMs+(row.until_ms-row.observed_ms));
    },
    rememberRetry(indexerId,nowMs,delayMs){
      db.prepare('DELETE FROM rss_retry_deadlines WHERE until_ms<=?').run(nowMs);
      db.prepare('INSERT OR REPLACE INTO rss_retry_deadlines VALUES (?,?,?,?)').run(providerKey,indexerId,nowMs,nowMs+delayMs);
    },
    getPollIntervalMs({ nowMs = Date.now() } = {}) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new TypeError('Invalid feed clock');
      }
      return interval.get(nowMs).interval_ms ?? null;
    },
    accept({ indexerId, items, nowMs } = {}) {
      if (!Number.isSafeInteger(indexerId) || indexerId < 1 ||
          !Number.isSafeInteger(nowMs) || nowMs < 0 ||
          !Array.isArray(items) || items.length > 1_000 ||
          items.some((item) => item?.indexerId !== indexerId ||
            typeof item.guid !== 'string' || !item.guid || item.guid.length > 3_400 ||
            typeof item.title !== 'string' || !item.title || item.title.length > 500 ||
            (item.publishedMs !== null &&
              (!Number.isSafeInteger(item.publishedMs) || item.publishedMs < 0)))) {
        throw new TypeError('Invalid release feed page');
      }
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true;
        const seeded = Boolean(state.get(indexerId));
        let newItems = 0;
        for (const item of items) {
          const guidHash=hashGuid(item.guid);
          if(insertSeen.run(indexerId,guidHash,nowMs).changes===0 || !seeded)continue;
          newItems++;
          db.prepare(`INSERT OR IGNORE INTO rss_watch_pages
            (indexer_id,guid_hash,title,published_ms,observed_ms,candidate_json,through_request_id)
            VALUES (?,?,?,?,?,?,COALESCE((SELECT MAX(id) FROM requests),0))`)
            .run(indexerId,guidHash,item.title,item.publishedMs,nowMs,
              item.proxyDescriptor?.version===1 && Number.isSafeInteger(item.size) && item.size>0 &&
              Number.isSafeInteger(item.seeders) && item.seeders>=3
                ? JSON.stringify({size:item.size,seeders:item.seeders,proxyDescriptor:item.proxyDescriptor}) : null);
        }
        const page=processPage();
        insertState.run(indexerId, nowMs);
        prune.run(indexerId, Math.max(0, nowMs - 14 * 24 * 60 * 60_000));
        cap.run(indexerId, indexerId);
        db.prepare('DELETE FROM rss_release_wakes WHERE observed_ms<?').run(Math.max(0,nowMs-30*86400000));
        db.exec('COMMIT'); begun = false;
        notify(page.woken);
        return { state: seeded ? 'processed' : 'seeded', newItems,
          wokenRequests: page.woken.size };
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      }
    },
    hasPendingWatches() { return Boolean(db.prepare('SELECT 1 FROM rss_watch_pages LIMIT 1').get()); },
    drainPendingWatches() {
      let page;
      db.exec('BEGIN IMMEDIATE');
      try { page=processPage();db.exec('COMMIT'); }
      catch(error){db.exec('ROLLBACK');throw error;}
      notify(page.woken);
      return {state:'processed',wokenRequests:page.woken.size,pending:page.pending};
    },
    close() { db.close(); },
  };
}
