import { restoreRegistrations } from '../acquisition/publication-registration.mjs';
import { validRegisteredEd2k } from '../acquisition/registered-single-release.mjs';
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
  const titles = new Map(), registrations = new Map(), reserved = new Set();
  const singleStory = new Map();
  function independent({anidbId,episodeId},file,key){
    return titles.get(anidbId)?.has(episodeId) && id(file) && typeof key==='string' &&
      !reserved.has(file) && !reserved.has(key);
  }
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
      reserved.add(file);reserved.add(stamp.split(':').slice(0,3).join(':'));
      stamps.add(stamp);
      keys.add(rating);
      files.set(file, source);
      if(source.anime===anidbId&&!source.alternate){
        const key=anidbId+':'+source.registered;
        const group=registrations.get(key)??[];
        group.push(source);registrations.set(key,group);
      }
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
      const source = references[0].source;
      if (references.length === 1 && source.segments.length === 1 && !source.alternate) {
        singleStory.set(source, {anidbId, episodeId, number});
      }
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
    if (matches?.length!==1 || matches[0].id!==episodeId || Number(matches[0].number)!==target.number)
      return {state:'unknown',reason:'roster_changed'};
    const {references} = target;
    const results = [];
    for (const {source} of references) {
      if (!sections.has(source.library)) return unknown;
      if (source.alternate && !index(source.anime)?.alternateIds?.includes(source.registered)) return unknown;
      // A one-story review can converge to a direct provider match. Never
      // reinterpret a multi-story component or accept a new physical copy.
      let result = witness(source);
      if (result.state !== 'available' && references.length === 1 &&
          source.segments.length === 1 && !source.alternate &&
          (source.anime !== anidbId || source.registered !== episodeId)) {
        const direct = witness.corrected?.(source,anidbId,episodeId);
        if (direct?.state === 'available') result = direct;
      }
      results.push(result);
    }
    if (!results.every(r=>r.state==='available')) {
      const replacement=witness.replacement?.(anidbId,episodeId,sections,independent);
      if(replacement)return replacement;
      if (results.every(r=>r.state==='absent')) {
        const allowed = survivingRegistrations({anidbId,episodeId}, edition);
        return allowed ? {state:'absent'} : unknown;
      }
      const why=results.find(r=>r.reason);
      if(why)return {state:'unknown',reason:why.reason};
    }
    if (!results.every(r=>r.state==='available')) return unknown;
    const direct = results.every(r=>r.unique);
    return { state:'available', presentation:'alternate_card',
      verifiedAtMs:Math.min(...results.map(r=>r.verifiedAtMs)),
      sources:references.map(({source:s},i)=>({file:s.file,anime:results[i].corrected ? anidbId : s.anime,registered:results[i].corrected ? episodeId : s.registered,
        library:s.library,part:results[i].part??s.part,rating:results[i].rating??s.rating})),
      sourceTitles:[...new Set(references.map((r,i)=>results[i].corrected ? anidbId : r.source.anime))],
      destinations:direct ? [{libraryId:references[0].source.library,
        keys:references.map((r,i)=>results[i].rating??r.source.rating)}] : [],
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
  // Only an exact surviving reviewed file can be excluded from the raw
  // registration. Re-evaluate its witness before each acquisition fence.
  function survivingRegistrations(target, edition){
    const candidates=registrations.get(target.anidbId+':'+target.episodeId)??[];
    const allowed=[];
    for(const source of candidates){
      const result=witness(source);
      if(result.state==='absent')continue;
      if (result.state !== 'available') {
        // A native reassociation releases its former registration. Verify
        // the reviewed destination and the same unique physical source,
        // never a different copy or an unverified move. No exclusion is
        // emitted: a stale live response must still block acquisition.
        const current = singleStory.get(source);
        if (!current || current.episodeId === target.episodeId || !sections.has(source.library)) return null;
        const rows = edition?.regularEpisodes?.filter(row=>row.id===current.episodeId ||
          Number(row.number)===current.number);
        if (rows?.length !== 1 || rows[0].id !== current.episodeId ||
            Number(rows[0].number) !== current.number ||
            !witness.corrected?.(source,current.anidbId,current.episodeId)?.unique) return null;
        continue;
      }
      if (!result.unique || !sections.has(source.library) ||
          witness.exactRegistration?.(source) === false) return null;
      allowed.push({file:source.file,path:result.path??source.path,rating:result.rating??source.rating,
        library:source.library,part:result.part??source.part,size:Number(source.stamp.split(':')[2])});
    }
    return witness.hasOtherFiles?.(target,allowed) ? null : allowed;
  }
  function exclusions(target) {
    if (resolve(target)?.state !== 'absent') return null;
    return survivingRegistrations(target,index(target.anidbId));
  }
  return { resolve, project, titles, exclusions, independent };
}

// Join the exact current provider proof, registration and Plex version. The
// review supplies only the interpretation, never the original positive proof.
export function createReviewedWitness({db, plex, now, lifetime}) {
  const read = db.prepare(`SELECT f.verified_ms, h.paths_json, c.identity_signature, p.plex_path, p.candidate_key, f.rating_key, f.part_id
    FROM file_availability_proofs f JOIN shoko_inventory_files s USING(file_id)
    JOIN shoko_inventory_pairs e USING(file_id,anidb_id,episode_id)
    JOIN shoko_inventory_file_hints h ON h.file_id=s.file_id AND h.updated=s.updated
    JOIN plex_card_observations c USING(library_id,rating_key)
    JOIN plex_part_candidates p USING(library_id,rating_key,part_id)
    WHERE f.anidb_id=? AND f.episode_id=? AND f.file_id=? AND f.library_id=?
    AND f.components_json IS NULL AND s.state='linked' AND c.kind='episode'
    AND h.size=p.file_size AND f.verified_ms>? AND f.verified_ms<=? LIMIT 2`);
  const retired = db.prepare(`SELECT 1 FROM shoko_inventory_files s WHERE s.file_id=? AND s.state='unverified'
    AND NOT EXISTS(SELECT 1 FROM plex_part_candidates WHERE part_id=? OR candidate_key=?)
    AND NOT EXISTS(SELECT 1 FROM file_availability_proofs WHERE file_id=?)
    AND NOT EXISTS(SELECT 1 FROM file_availability_proofs f,json_each(f.components_json) c
      WHERE f.components_json IS NOT NULL AND json_extract(c.value,'$.fileId')=?)
    AND NOT EXISTS(SELECT 1 FROM shoko_inventory_pairs WHERE file_id=?)`);
  const verify = source => {
    const {file, anime, registered, library, rating, part, media, path, stamp} = source;
    const physical = localPath(path, plex.shokoMount);
    if (!physical) return unknown;
    const at = now(), key = stamp.split(':').slice(0,3).join(':');
    try {
      const rows=read.all(anime,registered,file,library,at-lifetime,at);
      if(rows.length>1)return unknown;
      const row=rows[0];
      if (!row) {
        if (retired.get(file,part,key,file,file,file) &&
            realpathSync(dirname(physical))===dirname(physical)) {
          try { lstatSync(physical); } catch (error) { if (error.code==='ENOENT') return {state:'absent'}; }
        }
        return unknown;
      }
      if (row.candidate_key!==key) return {state:'unknown',reason:'physical_change'};
      const paths=JSON.parse(row.paths_json);
      if(!Array.isArray(paths)||paths.length>20)return unknown;
      const same=paths.map(p=>[p,localPath(p,plex.shokoMount)]).filter(([,candidate])=>{
        if(!candidate)return false;
        try{
          const st=lstatSync(candidate,{bigint:true});
          return st.isFile()&&realpathSync(candidate)===candidate&&[st.dev,st.ino,st.size,st.mtimeNs].join(':')===stamp;
        }catch{return false;}
      });
      if(same.length!==1)return {state:'unknown',reason:'location_change'};
      const [livePath,livePhysical]=same[0];
      const [kind, parts] = JSON.parse(row.identity_signature);
      if (kind!=='episode' || !parts.some(p=>p[0]===row.part_id && p[2]===row.plex_path && p[6]===key &&
          !(p[9]>1) && id(p[10]) && p[11]===false)) return unknown;
      const mapped = plex.plexMounts.map(m=>localPath(row.plex_path,m)).filter(Boolean);
      if (mapped.length!==1) return unknown;
      const matches = st => st.isFile() && [st.dev,st.ino,st.size,st.mtimeNs].join(':')===stamp;
      if (!matches(lstatSync(livePhysical,{bigint:true})) || !matches(statSync(mapped[0],{bigint:true}))) return unknown;
      return {state:'available',unique:parts.length===1,verifiedAtMs:row.verified_ms,rating:row.rating_key,part:row.part_id,path:livePath};
    } catch { return unknown; }
  };

  const pairs = db.prepare('SELECT anidb_id,episode_id FROM shoko_inventory_pairs WHERE file_id=? LIMIT 2');
  // Retirement is a property of the old physical file. An unrelated proof
  // on its former label cannot keep it alive. Guard the actual requested
  // coordinate separately, allowing only independently verified exclusions.
  const others = db.prepare(`SELECT file_id FROM shoko_inventory_pairs WHERE anidb_id=? AND episode_id=?
    UNION SELECT file_id FROM file_availability_proofs WHERE anidb_id=? AND episode_id=? LIMIT 129`);
  verify.hasOtherFiles = ({anidbId,episodeId},allowed) =>
    others.all(anidbId,episodeId,anidbId,episodeId).some(row=>!allowed.some(x=>x.file===row.file_id));
  verify.exactRegistration = ({file,anime,registered}) => {
    const rows = pairs.all(file);
    return rows.length === 1 && rows[0].anidb_id === anime && rows[0].episode_id === registered;
  };
  verify.corrected = (source,anime,registered) => {
    if (!verify.exactRegistration({...source,anime,registered})) return unknown;
    const current = verify({...source,anime,registered});
    return current.unique ? {...current,corrected:true} : unknown;
  };

  // A fresh, independently registered publication can stand on its own.
  // Never apply the original correction or its story labels to that copy.
  let publications, registration;
  verify.replacement=(anime,registered,sections,independent)=>{
    try{
      if(!publications){
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='shoko_rescan_files'").get())return;
        if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='pure_move_registrations'").get())
          registration=db.prepare('SELECT manifest_digest,registrations_json FROM pure_move_registrations WHERE attempt_id=?');
        publications=db.prepare(`SELECT p.attempt_id,p.torrent_hash,f.file_id,f.library_id,f.rating_key,f.part_id,h.paths_json,p.manifest_json,p.manifest_digest,
          l.file_name FROM file_availability_proofs f JOIN shoko_rescan_files l USING(file_id)
          JOIN pure_move_intents p USING(attempt_id) JOIN acquisition_attempts a ON a.id=p.attempt_id
          JOIN requests r ON r.id=a.request_id JOIN shoko_inventory_file_hints h USING(file_id)
          WHERE f.anidb_id=? AND f.episode_id=? AND r.anidb_id=f.anidb_id AND f.verified_ms>?
          AND p.torrent_hash=a.torrent_hash AND l.status='linked' AND p.status='published_observed' AND f.components_json IS NULL LIMIT 8`);
      }
      const rows=publications.all(anime,registered,now()-lifetime);
      if(rows.length>=8)return;
      let accepted;
      for(const r of rows){
        const manifest=JSON.parse(r.manifest_json);
        if(manifest.attemptId!==r.attempt_id||manifest.torrentHash!==r.torrent_hash||!sections.has(r.library_id)||digest(manifest)!==r.manifest_digest)continue;
        restoreRegistrations(manifest,r.manifest_json,registration?.get(r.attempt_id));
        const file=manifest.files.find(f=>f.name===r.file_name&&f.scope!=='bonus'&&
          f.episodeIds?.length===1&&f.episodeIds[0]===registered&&validRegisteredEd2k(f.registeredEd2k));
        if(!file)continue;
        const key=[file.dev,file.ino,file.size].join(':');
        if(!independent({anidbId:anime,episodeId:registered},r.file_id,key))continue;
        const paths=JSON.parse(r.paths_json);
        if(paths.length!==1)continue;
        const proof=verify({file:r.file_id,anime,registered,library:r.library_id,rating:r.rating_key,
          part:r.part_id,path:paths[0],stamp:key+':'+file.mtimeNs});
        if(proof.state!=='available'||!proof.unique)continue;
        if(accepted)return unknown;
        accepted={sources:[{file:r.file_id,part:proof.part,anime,registered,library:r.library_id,rating:proof.rating}],state:'available',verifiedAtMs:proof.verifiedAtMs,
          sourceTitles:[anime],destinations:[{libraryId:r.library_id,keys:[proof.rating]}],independent:true};
      }
      return accepted;
    }catch{ return unknown; }
  };
  return verify;
}
