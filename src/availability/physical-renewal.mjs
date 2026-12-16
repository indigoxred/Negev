import {stat} from 'node:fs/promises';
import {localPath} from './known-card-availability.mjs';

// Walk the proof index in small batches. A negative stat is never authority to
// acquire. Only remove the stale witness, then let normal provider fences decide.
export function physicalRenewal({db,plex,now,invalidate,inspect=stat}){
  db.exec(`CREATE TABLE IF NOT EXISTS physical_cursor(id INTEGER PRIMARY KEY,pos INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS physical_pending(file_id INTEGER PRIMARY KEY,proof_row INTEGER,stamp TEXT,
      first_ms INTEGER,reason TEXT,withdrawn INTEGER,next_ms INTEGER)`);
  let busy=false;
  const run=async()=>{
    if(busy)return;
    busy=true;
    try{
      const mounts=plex.plexMounts??[plex.plexMount].filter(Boolean);
      // Once per installation nominate a bounded set of multi-story links
      // with a verified sibling but no per-episode proof. Existing low-priority
      // backfill slots supply the range evidence, never the report reader.
      if(!db.prepare('SELECT 1 FROM physical_cursor WHERE id=2').get()){
        db.exec(`INSERT OR IGNORE INTO file_backfill_priority(file_id)
          SELECT DISTINCT p.file_id FROM shoko_inventory_pairs p
          WHERE EXISTS(SELECT 1 FROM file_availability_proofs f WHERE f.file_id=p.file_id)
            AND NOT EXISTS(SELECT 1 FROM file_availability_proofs f WHERE f.file_id=p.file_id
              AND f.anidb_id=p.anidb_id AND f.episode_id=p.episode_id)
          ORDER BY p.file_id LIMIT 24;
          INSERT OR IGNORE INTO physical_cursor VALUES(2,0)`);
      }
      const pos=db.prepare('SELECT pos FROM physical_cursor WHERE id=1').get()?.pos??0;
      const read=db.prepare('SELECT rowid rid,* FROM file_availability_proofs WHERE rowid>? ORDER BY rowid LIMIT 12');
      const rows=read.all(pos);
      if(!rows.length&&pos)rows.push(...read.all(0));
      const end=rows.at(-1)?.rid??0;
      const at=now();
      const candidate=db.prepare('SELECT candidate_key,plex_path FROM plex_part_candidates WHERE library_id=? AND rating_key=? AND part_id=?');
      const pending=db.prepare('SELECT * FROM physical_pending WHERE next_ms<=? ORDER BY next_ms,file_id LIMIT 4').all(at);
      const find=db.prepare('SELECT rowid rid,* FROM file_availability_proofs WHERE rowid=?');
      const wake=db.prepare('INSERT OR IGNORE INTO file_backfill_priority(file_id) VALUES(?)');
      const forget=db.prepare('DELETE FROM physical_pending WHERE file_id=?');
      for(const p of pending){
        if(p.withdrawn){
          // The ordinary backfill does the actual verification. Do not hammer
          // a missing path or consume provider capacity for a stale mount.
          const hint=db.prepare('SELECT paths_json FROM shoko_inventory_file_hints WHERE file_id=?').get(p.file_id);
          const old=JSON.parse(p.stamp),part=JSON.parse(old.components_json??'[]').find(s=>s.fileId===p.file_id);
          const previous=candidate.get(part?.libraryId??old.library_id,part?.ratingKey??old.rating_key,part?.partId??old.part_id);
          if(!hint&&!previous){forget.run(p.file_id);continue;}
          let returned=false;
          const paths=JSON.parse(hint?.paths_json??'[]').slice(0,2).map(path=>localPath(path,plex.shokoMount));
          if(previous)paths.push(...mounts.map(m=>localPath(previous.plex_path,m)));
          for(const local of paths){
            if(local&&await inspect(local).then(s=>s.isFile(),()=>false)){returned=true;break;}
          }
          if(returned){wake.run(p.file_id);forget.run(p.file_id);}
          else db.prepare('UPDATE physical_pending SET next_ms=? WHERE file_id=?').run(at+300000,p.file_id);
          continue;
        }
        const r=find.get(p.proof_row);
        if(r&&JSON.stringify(r)===p.stamp)rows.unshift(r);else forget.run(p.file_id);
      }
      let probes=0,withdrawals=0;
      const seen=new Set();
      for(const row of rows){
        const parts=row.components_json?JSON.parse(row.components_json):[{fileId:row.file_id,libraryId:row.library_id,ratingKey:row.rating_key,partId:row.part_id}];
        for(const part of parts){
          const file=part.fileId;
          if(seen.has(file)||probes>=32)continue;
          const lookup=()=>candidate.get(part.libraryId??row.library_id,part.ratingKey??row.rating_key,part.partId);
          const c=lookup();
          if(!c?.candidate_key||!c.plex_path)continue;
          const mapped=mounts.map(m=>[m,localPath(c.plex_path,m)]).filter(([,p])=>p);
          if(mapped.length!==1)continue;
          const [mount,path]=mapped[0];
          seen.add(file);
          const previous=db.prepare('SELECT * FROM physical_pending WHERE file_id=?').get(file);
          if(previous?.withdrawn||previous?.next_ms>at)continue;
          let reason;
          try{
            probes++;
            const s=await inspect(path,{bigint:true});
            if(!s.isFile()||[s.dev,s.ino,s.size].join(':')!==c.candidate_key)reason='changed';
          }catch(error){reason=error.code==='ENOENT'?'missing':'inaccessible';}
          if(!reason){if(previous)forget.run(file);continue;}
          if(reason==='inaccessible')continue;
          const stamp=JSON.stringify(row);
          if(withdrawals>=1)continue;
          const root=await inspect(mount.localRoot,{bigint:true}).catch(()=>null);
          if(!root?.isDirectory())continue;
          // If the mount has other indexed files require a surviving control.
          // An empty mountpoint or a missing share cannot clear a whole library.
          const peers=db.prepare(`SELECT plex_path,candidate_key FROM plex_part_candidates
            WHERE library_id=? AND candidate_key<>? AND substr(plex_path,1,?)=? LIMIT 3`)
            .all(part.libraryId??row.library_id,c.candidate_key,mount.appRoot.length+1,mount.appRoot+'/');
          let connected=!peers.length;
          for(const peer of peers){
            const other=localPath(peer.plex_path,mount);
            if(!other)continue;
            probes++;
            const check=await inspect(other,{bigint:true}).catch(()=>null);
            if(check?.isFile()&&[check.dev,check.ino,check.size].join(':')===peer.candidate_key){connected=true;break;}
          }
          if(!connected)continue;
          db.exec('BEGIN IMMEDIATE');
          try{
            if(JSON.stringify(find.get(row.rid))===stamp&&JSON.stringify(lookup())===JSON.stringify(c)){
              const repeat=previous?.stamp===stamp&&previous.reason===reason&&previous.first_ms<at;
              if(repeat){
                invalidate(file,at);
                withdrawals++;
              }
              db.prepare('INSERT OR REPLACE INTO physical_pending VALUES(?,?,?,?,?,?,?)')
                .run(file,row.rid,stamp,at,reason,repeat?1:0,at+10000);
            }
            db.exec('COMMIT');
          }catch(error){db.exec('ROLLBACK');throw error;}
        }
      }
      if(end!==pos)db.prepare('INSERT OR REPLACE INTO physical_cursor VALUES(1,?)').run(end);
      return {probes,withdrawals};
    }finally{busy=false;}
  };
  return run;
}
