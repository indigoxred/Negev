import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { localPath } from './known-card-availability.mjs';

const id = n => Number.isSafeInteger(n) && n > 0;
const check = ok => { if (!ok) throw Error('Invalid reviewed episode identities'); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unknown = Object.freeze({ state: 'unknown' });

// Operator-controlled sidecar. No request, provider response or catalogue title
// can create a review. Invalid documents must not fall back to disputed labels.
export function readIdentityReviews(dbPath) {
  const path = dbPath + '.identities.json';
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  check(stat.isFile() && stat.size <= 512_000);
  const {version, editions, sha256} = JSON.parse(readFileSync(path, 'utf8'));
  check(version === 1 && Array.isArray(editions) && editions.length > 0 && digest(editions) === sha256);
  return editions;
}

export function reviewedIdentities({ editions, witness, index, trusted, sections }) {
  const titles = new Map();
  check(editions.length <= 32);
  for (const {anidbId, evidence, sources, episodes} of editions) {
    check(id(anidbId) && !titles.has(anidbId) && typeof evidence === 'string' && evidence.trim().length >= 12);
    const stamps = new Set(), files = new Map(), stories = new Set(), targets = new Map(), numbers = new Set(), keys = new Set();
    check(Array.isArray(sources) && sources.length > 0 && sources.length <= 128);
    for (const source of sources) {
      const {file, anime, registered, library, rating, part, media, path, stamp, segments} = source;
      check([file, anime, registered, library, rating, part, media].every(id) && !files.has(file) &&
        !keys.has(rating) && typeof path === 'string' && path.startsWith('/') &&
        /^\d+:\d+:\d+:\d+$/.test(stamp) && Array.isArray(segments) && segments.length && segments.length <= 8);
      segments.forEach(label => check(typeof label === 'string' && label.trim() && label.length <= 160));
      check(!stamps.has(stamp) && (source.alternate === undefined || typeof source.alternate === 'boolean'));
      stamps.add(stamp);
      keys.add(rating);
      files.set(file, source);
    }
    check(Array.isArray(episodes) && episodes.length && episodes.length <= 128);
    for (const {episodeId, number, count, parts} of episodes) {
      check(id(episodeId) && id(number) && !targets.has(episodeId) && !numbers.has(number) &&
        Array.isArray(parts) && parts.length === count && id(count) && count <= 8);
      numbers.add(number);
      const references = parts.map(([file, segment]) => {
        const source = files.get(file), key = file + '/' + segment;
        check(source && id(segment) && segment <= source.segments.length && !stories.has(key));
        stories.add(key);
        return {source, label: source.segments[segment - 1]};
      });
      check(new Set(references.map(r=>r.source.library)).size === 1);
      targets.set(episodeId, {number, references});
    }
    for (const source of sources) {
      check(source.segments.every((_, i) => stories.has(source.file + '/' + (i+1))));
      // A disputed regular registration must itself have an explicit disposition.
      if (source.anime === anidbId && !source.alternate) check(targets.has(source.registered));
    }
    titles.set(anidbId, targets);
  }

  function resolve({anidbId, episodeId}, roster) {
    const target = titles.get(anidbId)?.get(episodeId);
    if (!target) return null;
    if (!trusted()) return unknown;
    const edition = roster ?? index(anidbId);
    const matches = edition?.regularEpisodes?.filter(row=>row.id===episodeId || Number(row.number)===target.number);
    if (matches?.length!==1 || matches[0].id!==episodeId || Number(matches[0].number)!==target.number) return unknown;
    const {references} = target;
    const results = [];
    for (const {source} of references) {
      if (!sections.has(source.library)) return unknown;
      if (source.alternate && !index(source.anime)?.alternateIds?.includes(source.registered)) return unknown;
      results.push(witness(source));
    }
    if (results.every(r=>r.state==='absent')) return {state:'absent'};
    if (!results.every(r=>r.state==='available')) return unknown;
    const direct = results.every(r=>r.unique);
    return { state:'available', presentation:'alternate_card',
      verifiedAtMs:Math.min(...results.map(r=>r.verifiedAtMs)),
      sourceTitles:[...new Set(references.map(r=>r.source.anime))],
      destinations:direct ? [{libraryId:references[0].source.library,
        keys:references.map(r=>r.source.rating)}] : [],
      labels:references.map(r=>r.label), grouped:references.some(r=>r.source.segments.length>1) };
  }

  function project(anidbId, ids, entries, results) {
    const targets = titles.get(anidbId);
    if (!targets) return ids;
    const roster = index(anidbId);
    for (const episodeId of targets.keys()) {
      const result = resolve({anidbId,episodeId}, roster);
      results?.set(episodeId,result);
      ids.delete(episodeId);
      entries?.delete(episodeId);
      if (result.state !== 'available') continue;
      ids.add(episodeId);
      if (result.destinations.length) entries?.set(episodeId,result.destinations.map(d=>[d.libraryId,...d.keys]));
    }
    return ids;
  }
  return { resolve, project, titles };
}

// Join the exact current provider proof, registration and Plex version. The
// review supplies only the interpretation, never the original positive proof.
export function createReviewedWitness({db, plex, now, lifetime}) {
  const read = db.prepare(`SELECT f.verified_ms, h.paths_json, c.identity_signature, p.plex_path, p.candidate_key
    FROM file_availability_proofs f JOIN shoko_inventory_files s USING(file_id)
    JOIN shoko_inventory_pairs e USING(file_id,anidb_id,episode_id)
    JOIN shoko_inventory_file_hints h ON h.file_id=s.file_id AND h.updated=s.updated
    JOIN plex_card_observations c USING(library_id,rating_key)
    JOIN plex_part_candidates p USING(library_id,rating_key,part_id)
    WHERE f.anidb_id=? AND f.episode_id=? AND f.file_id=? AND f.library_id=? AND f.rating_key=?
    AND f.part_id=? AND f.components_json IS NULL AND s.state='linked' AND c.kind='episode'
    AND h.size=p.file_size AND f.verified_ms>? AND f.verified_ms<=?`);
  const retired = db.prepare(`SELECT 1 FROM shoko_inventory_files s WHERE s.file_id=? AND s.state='unverified'
    AND NOT EXISTS(SELECT 1 FROM plex_part_candidates WHERE part_id=? OR candidate_key=?)
    AND NOT EXISTS(SELECT 1 FROM file_availability_proofs WHERE file_id=? OR (anidb_id=? AND episode_id=?))
    AND NOT EXISTS(SELECT 1 FROM shoko_inventory_pairs WHERE file_id=?)`);
  return source => {
    const {file, anime, registered, library, rating, part, media, path, stamp} = source;
    const physical = localPath(path, plex.shokoMount);
    if (!physical) return unknown;
    const at = now(), key = stamp.split(':').slice(0,3).join(':');
    try {
      const row = read.get(anime,registered,file,library,rating,part,at-lifetime,at);
      if (!row) {
        if (retired.get(file,part,key,file,anime,registered,file) &&
            realpathSync(dirname(physical))===dirname(physical)) {
          try { lstatSync(physical); } catch (error) { if (error.code==='ENOENT') return {state:'absent'}; }
        }
        return unknown;
      }
      if (row.candidate_key!==key || !JSON.parse(row.paths_json).includes(path)) return unknown;
      const [kind, parts] = JSON.parse(row.identity_signature);
      if (kind!=='episode' || !parts.some(p=>p[0]===part && p[2]===row.plex_path && p[6]===key &&
          !(p[9]>1) && p[10]===media && p[11]===false)) return unknown;
      const mapped = plex.plexMounts.map(m=>localPath(row.plex_path,m)).filter(Boolean);
      if (mapped.length!==1 || realpathSync(physical)!==physical) return unknown;
      const matches = st => st.isFile() && [st.dev,st.ino,st.size,st.mtimeNs].join(':')===stamp;
      if (!matches(lstatSync(physical,{bigint:true})) || !matches(statSync(mapped[0],{bigint:true}))) return unknown;
      return {state:'available',unique:parts.length===1,verifiedAtMs:row.verified_ms};
    } catch { return unknown; }
  };
}
