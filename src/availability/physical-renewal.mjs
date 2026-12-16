import {dirname} from 'node:path';
import {stat} from 'node:fs/promises';
import {localPath} from './known-card-availability.mjs';

// Walk the proof index in small batches. A negative stat is never authority to
// acquire. Only remove the stale witness, then let normal provider fences decide.
export function physicalRenewal({db,plex,now,invalidate,inspect=stat}){
  db.exec(`CREATE TABLE IF NOT EXISTS physical_cursor(id INTEGER PRIMARY KEY,pos INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS physical_singleton(file_id INTEGER PRIMARY KEY,candidate TEXT,root TEXT,parent TEXT);
    CREATE TABLE IF NOT EXISTS physical_controls(file_id INTEGER PRIMARY KEY,after_id INTEGER);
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

      // Pin the end of each pass. Appends cannot outrun the verifier.
      const cursor=id=>db.prepare('SELECT pos FROM physical_cursor WHERE id=?').get(id)?.pos??0;
      const cursorRow=cursor(5);
      let pos=cursor(1),offset=cursor(3),end=cursor(4);
      if(!end||pos>=end){
        if(end){pos=0;offset=0;}
        end=db.prepare('SELECT max(rowid) n FROM file_availability_proofs').get().n??0;
      }
      const rows=db.prepare('SELECT rowid rid,* FROM file_availability_proofs WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 32').all(pos,end);
      if(!rows.length){pos=end;offset=0;}
      let probes=0,withdrawals=0;
      const check=(path,opts)=>{probes++;return inspect(path,opts);};
      const retry=[];
      const at=now();
      const candidate=db.prepare('SELECT candidate_key,plex_path FROM plex_part_candidates WHERE library_id=? AND rating_key=? AND part_id=?');
      const pending=db.prepare('SELECT * FROM physical_pending WHERE next_ms<=? ORDER BY next_ms,file_id LIMIT 4').all(at);
      const find=db.prepare('SELECT rowid rid,* FROM file_availability_proofs WHERE rowid=?');
      const wake=db.prepare('INSERT OR IGNORE INTO file_backfill_priority(file_id) VALUES(?)');
      const forget=db.prepare('DELETE FROM physical_pending WHERE file_id=?');
      for(const p of pending){
        if(probes>=12)break;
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
            if(local&&probes<16&&await check(local).then(s=>s.isFile(),()=>false)){returned=true;break;}
          }
          if(returned){wake.run(p.file_id);forget.run(p.file_id);}
          else db.prepare('UPDATE physical_pending SET next_ms=? WHERE file_id=?').run(at+300000,p.file_id);
          continue;
        }
        const r=find.get(p.proof_row);
        if(r&&JSON.stringify(r)===p.stamp)retry.push([r,p.file_id]);else forget.run(p.file_id);
      }
      const seen=new Set();
      const controls=db.prepare('SELECT after_id FROM physical_controls WHERE file_id=?');
      const clear=db.prepare('DELETE FROM physical_controls WHERE file_id=?');
      const pendingFile=db.prepare('SELECT * FROM physical_pending WHERE file_id=?');
      const partsOf=row=>row.components_json?JSON.parse(row.components_json):[{fileId:row.file_id,libraryId:row.library_id,ratingKey:row.rating_key,partId:row.part_id}];
      // A singleton needs a pre-loss witness for both the root and a
      // distinct containing directory. A bare mountpoint is never sufficient.
      const singleton=db.prepare('SELECT * FROM physical_singleton WHERE file_id=? AND candidate=?');
      const onlyCandidate=db.prepare('SELECT 1 FROM plex_part_candidates LIMIT 1 OFFSET 1').get()===undefined;
      const dirKey=(s,c)=>s?.isDirectory?.()&&s.ino>0&&String(s.dev)===c.candidate_key.split(':')[0]?[s.dev,s.ino].join(':'):null;
      const verify=async(row,part,limit)=>{
          const file=part.fileId;
          if(seen.has(file))return;
          const lookup=()=>candidate.get(part.libraryId??row.library_id,part.ratingKey??row.rating_key,part.partId);
          const c=lookup();
          if(!c?.candidate_key||!c.plex_path)return;
          const mapped=mounts.map(m=>[m,localPath(c.plex_path,m)]).filter(([,p])=>p);
          if(mapped.length!==1)return;
          const [mount,path]=mapped[0];
          seen.add(file);
          const previous=pendingFile.get(file);
          if(previous?.withdrawn||previous?.next_ms>at)return;
          let reason;
          try{
            const s=await check(path,{bigint:true});
            if(!s.isFile()||[s.dev,s.ino,s.size].join(':')!==c.candidate_key)reason='changed';
          }catch(error){reason=error.code==='ENOENT'?'missing':'inaccessible';}
          if(!reason){
            if(onlyCandidate&&probes+2<=limit&&dirname(path)!==mount.localRoot){
              const root=dirKey(await check(mount.localRoot,{bigint:true}).catch(()=>null),c);
              const parent=dirKey(await check(dirname(path),{bigint:true}).catch(()=>null),c);
              if(root&&parent&&root!==parent){
                const saved=singleton.get(file,c.candidate_key);
                if(saved?.root!==root||saved.parent!==parent)
                  db.prepare('INSERT OR REPLACE INTO physical_singleton VALUES(?,?,?,?)').run(file,c.candidate_key,root,parent);
              }
            }
            if(previous)forget.run(file);
            if(controls.get(file))clear.run(file);
            return;
          }
          if(reason==='inaccessible')return;
          const stamp=JSON.stringify(row);
          if(withdrawals>=1)return;
          if(probes+2>limit)return;
          const root=await check(mount.localRoot,{bigint:true}).catch(()=>null);
          if(!root?.isDirectory())return;
          // An empty directory cannot establish mount health. Rotate separately
          // per missing file so interleaved misses cannot trap one another.
          const after=controls.get(file)?.after_id??0;
          const peers=db.prepare(`SELECT rowid rid,plex_path,candidate_key FROM plex_part_candidates
            WHERE rowid>? AND library_id=? AND candidate_key<>? AND substr(plex_path,1,?)=?
            ORDER BY rowid LIMIT 3`).all(after,part.libraryId??row.library_id,c.candidate_key,mount.appRoot.length+1,mount.appRoot+'/');
          let connected=false,last=0;
          for(const peer of peers){
            if(probes>=limit)break;
            last=peer.rid;
            const other=localPath(peer.plex_path,mount);
            if(!other||other===path)continue;
            const stat=await check(other,{bigint:true}).catch(()=>null);
            if(stat?.isFile()&&[stat.dev,stat.ino,stat.size].join(':')===peer.candidate_key){connected=true;break;}
          }
          if(!connected&&onlyCandidate&&probes<limit){
            const saved=singleton.get(file,c.candidate_key);
            if(saved&&saved.root===dirKey(root,c))
              connected=saved.parent===dirKey(await check(dirname(path),{bigint:true}).catch(()=>null),c);
          }
          if(!connected){
            db.prepare('INSERT OR REPLACE INTO physical_controls VALUES(?,?)').run(file,last);
            // Revisit failed comparisons without requiring another full sweep.
            // This entry does not count as a confirmed miss.
            if(!previous&&last)db.prepare('INSERT OR IGNORE INTO physical_pending VALUES(?,?,?,?,?,?,?)')
              .run(file,row.rid,stamp,at,'control',0,at+60000);
            return;
          }
          clear.run(file);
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
      };
      for(const [row,file] of retry){
        if(probes>=12)break;
        const part=partsOf(row).find(x=>x.fileId===file);
        if(part)await verify(row,part,16);
        // Inaccessible probes must rotate behind other due checks.
        db.prepare('UPDATE physical_pending SET next_ms=? WHERE file_id=? AND next_ms<=?').run(at+60000,file,at);
      }
      // Resume inside the first unfinished proof. Reserve sufficient room
      // for the mount and a control, even on the last missing component.
      sweep:for(const row of rows){
        const parts=partsOf(row);
        if(row.rid!==cursorRow||offset>=parts.length)offset=0;
        for(;offset<parts.length;offset++){
          if(probes>=30)break sweep;
          await verify(row,parts[offset],32);
        }
        pos=row.rid;offset=0;
      }
      const current=offset?rows.find(row=>row.rid>pos)?.rid:0;
      db.prepare('INSERT OR REPLACE INTO physical_cursor VALUES(1,?),(3,?),(4,?),(5,?)').run(pos,offset,end,current??0);
      return {probes,withdrawals};
    }finally{busy=false;}
  };
  return run;
}
