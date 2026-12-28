import {coverageRecorder} from './physical-coverage.mjs';
import {dirname} from 'node:path';
import {stat} from 'node:fs/promises';
import {localPath} from './known-card-availability.mjs';

// Walk the proof index in small batches. A negative stat is never authority to
// acquire. Only remove the stale witness, then let normal provider fences decide.
export function physicalRenewal({db,plex,now,invalidate,inspect=stat}){
  db.exec(`CREATE INDEX IF NOT EXISTS physical_scope ON plex_part_candidates(library_id,plex_path,candidate_key);
    CREATE TABLE IF NOT EXISTS physical_cursor(id INTEGER PRIMARY KEY,pos INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS physical_singleton(file_id INTEGER PRIMARY KEY,candidate TEXT,root TEXT,parent TEXT);
    CREATE TABLE IF NOT EXISTS physical_controls(file_id INTEGER PRIMARY KEY,after_id INTEGER);
    CREATE TABLE IF NOT EXISTS physical_pending(file_id INTEGER PRIMARY KEY,proof_row INTEGER,stamp TEXT,
      first_ms INTEGER,reason TEXT,withdrawn INTEGER,next_ms INTEGER)`);
  const coverage=coverageRecorder(db);
  let busy=false,renew;
  // Only the direct observer can re-index an exact scalar relocation and
  // preserve both witnesses in one pass. Advance its ordinary due slot,
  // without claiming work or changing evidence, leases or failure deadlines.
  function nominate(row,file){
    if(!renew && db.prepare('PRAGMA table_info(direct_availability_targets)').all().some(c=>c.name==='proof_components_json')){
      renew=db.prepare(`UPDATE direct_availability_targets SET due_ms=0,priority=1
        WHERE anidb_id=? AND episode_id=? AND state='available' AND proof_components_json IS NULL AND proof_presentation IS NULL AND proof_file_id=?
          AND proof_library_id=? AND proof_rating_key=? AND proof_part_id=?`);
    }
    return renew?.run(row.anidb_id,row.episode_id,file,row.library_id,row.rating_key,row.part_id).changes===1;
  }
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
      const at=now(),report=coverage({at,start:pos,offset,end});
      const rows=db.prepare('SELECT rowid rid,* FROM file_availability_proofs WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 32').all(pos,end);
      if(!rows.length){pos=end;offset=0;}
      let probes=0,withdrawals=0;
      const check=(path,opts)=>{probes++;return inspect(path,opts);};
      const retry=[];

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
          if(!hint&&!previous){report.record(p.file_id,'retired',true);forget.run(p.file_id);continue;}
          let returned=false;
          const paths=JSON.parse(hint?.paths_json??'[]').slice(0,2).map(path=>localPath(path,plex.shokoMount));
          if(previous)paths.push(...mounts.map(m=>localPath(previous.plex_path,m)));
          for(const local of paths){
            if(local&&probes<16&&await check(local).then(s=>s.isFile(),()=>false)){returned=true;break;}
          }
          report.record(p.file_id,returned?'backfill':'waiting',true);
          if(returned){wake.run(p.file_id);forget.run(p.file_id);}
          else db.prepare('UPDATE physical_pending SET next_ms=? WHERE file_id=?').run(at+300000,p.file_id);
          continue;
        }
        const r=find.get(p.proof_row);
        if(r&&JSON.stringify(r)===p.stamp)retry.push([r,p.file_id]);else {report.record(p.file_id,'stale',true);forget.run(p.file_id);}
      }
      const seen=new Set();
      const controls=db.prepare('SELECT after_id FROM physical_controls WHERE file_id=?');
      const clear=db.prepare('DELETE FROM physical_controls WHERE file_id=?');
      const pendingFile=db.prepare('SELECT * FROM physical_pending WHERE file_id=?');
      const partsOf=row=>row.components_json?JSON.parse(row.components_json):[{fileId:row.file_id,libraryId:row.library_id,ratingKey:row.rating_key,partId:row.part_id}];
      // A singleton needs a pre-loss witness for both the root and a
      // distinct containing directory. A bare mountpoint is never sufficient.
      const singleton=db.prepare('SELECT * FROM physical_singleton WHERE file_id=? AND candidate=?');
      // Seek within this library and mount. Repeated Plex entries and
      // hardlinks are not independent witnesses. No provider or stat reads.
      const scan=db.prepare(`SELECT plex_path,candidate_key FROM plex_part_candidates
        WHERE library_id=? AND plex_path>=? AND plex_path<? AND plex_path>?
        AND candidate_key IS NOT NULL ORDER BY plex_path`);
      const mappedPath=p=>mounts.map(m=>[m,localPath(p,m)]).filter(([,v])=>v);
      const identity=k=>k?.split(':',2).join(':');
      function peers(library,mount,c,after='',limit=1){
        const root=mount.appRoot==='/'?'':mount.appRoot;
        const found=[];
        for(const p of scan.iterate(library,root+'/',root+'0',after)){
          if(p.plex_path===c.plex_path||identity(p.candidate_key)===identity(c.candidate_key))continue;
          const paths=mappedPath(p.plex_path);
          if(paths.length!==1||paths[0][0]!==mount)continue;
          found.push(p);
          if(found.length===limit)break;
        }
        return found;
      }
      const dirKey=(s,c)=>s?.isDirectory?.()&&s.ino>0&&String(s.dev)===c.candidate_key.split(':')[0]?[s.dev,s.ino].join(':'):null;
      const verify=async(row,part,limit)=>{
          const file=part.fileId;
          const lookup=()=>candidate.get(part.libraryId??row.library_id,part.ratingKey??row.rating_key,part.partId);
          const c=lookup();
          if(!c?.candidate_key||!c.plex_path)return 'unmapped';
          const mapped=mappedPath(c.plex_path);
          if(mapped.length!==1)return mapped.length?'ambiguous':'unmapped';
          const [mount,path]=mapped[0];
          const key=JSON.stringify([file,path,c.candidate_key]);
          if(seen.has(key))return 'duplicate';
          seen.add(key);
          const previous=pendingFile.get(file);
          if(previous?.withdrawn||previous?.next_ms>at)return 'deferred';
          const library=part.libraryId??row.library_id;
          const scope=JSON.stringify([library,mount.appRoot,mount.localRoot,c.plex_path,c.candidate_key]);
          const isolated=()=>!peers(library,mount,c).length;
          const unchanged=()=>JSON.stringify(lookup())===JSON.stringify(c)&&JSON.stringify(find.get(row.rid))===JSON.stringify(row);
          let reason,refresh=false;
          try{
            const s=await check(path,{bigint:true});
            if(!s.isFile()||[s.dev,s.ino,s.size].join(':')!==c.candidate_key){
              reason='changed';
              refresh=s.isFile() && !row.components_json && row.presentation!=='alternate_card' && row.file_id===file &&
                s.size>0 && String(s.size)===c.candidate_key.split(':')[2];
            }
          }catch(error){
            if(error.code!=='ENOENT')return ['EACCES','EPERM'].includes(error.code)?'permissionDenied':'inaccessible';
            reason='missing';
          }
          if(!reason){
            const alone=isolated();
            // An intervening multi-file scope must not leave a reusable
            // singleton witness when the comparator later disappears.
            if(!alone&&singleton.get(file,scope))
              db.prepare('DELETE FROM physical_singleton WHERE file_id=?').run(file);
            if(alone&&probes+2<=limit&&dirname(path)!==mount.localRoot){
              const root=dirKey(await check(mount.localRoot,{bigint:true}).catch(()=>null),c);
              const parent=dirKey(await check(dirname(path),{bigint:true}).catch(()=>null),c);
              if(root&&parent&&root!==parent&&unchanged()&&isolated()){
                const saved=singleton.get(file,scope);
                if(saved?.root!==root||saved.parent!==parent)
                  db.prepare('INSERT OR REPLACE INTO physical_singleton VALUES(?,?,?,?)').run(file,scope,root,parent);
              }
            }
            if(!unchanged())return 'stale';
            if(previous?.proof_row===row.rid)forget.run(file);
            if(controls.get(file))clear.run(file);
            return 'verified';
          }
          const stamp=JSON.stringify(row);
          const observed=reason;
          function uncertain(){
            report.sweep.unconfirmedLoss++;
            return observed;
          }
          if(withdrawals>=1||probes+2>limit)return uncertain();
          const root=await check(mount.localRoot,{bigint:true}).catch(()=>null);
          if(!root?.isDirectory())return uncertain();
          // An empty directory cannot establish mount health. Rotate separately
          // per missing file so interleaved misses cannot trap one another.
          const cursor=controls.get(file)?.after_id;
          const after=typeof cursor==='string'&&cursor.startsWith(scope)?cursor.slice(scope.length):'';
          const comparisons=peers(library,mount,c,after,3);
          const onlyCandidate=!comparisons.length&&isolated();
          let connected=false,last='',witness;
          for(const peer of comparisons){
            if(probes>=limit)break;
            last=peer.plex_path;
            const other=localPath(peer.plex_path,mount);
            if(!other||other===path)continue;
            const stat=await check(other,{bigint:true}).catch(()=>null);
            if(stat?.isFile()&&[stat.dev,stat.ino,stat.size].join(':')===peer.candidate_key){connected=true;witness=peer;break;}
          }
          if(!connected&&onlyCandidate&&probes<limit){
            const saved=singleton.get(file,scope);
            if(saved&&saved.root===dirKey(root,c))
              connected=saved.parent===dirKey(await check(dirname(path),{bigint:true}).catch(()=>null),c);
          }
          if(!connected){
            db.prepare('INSERT OR REPLACE INTO physical_controls VALUES(?,?)').run(file,scope+last);
            // Revisit failed comparisons without requiring another full sweep.
            // This entry does not count as a confirmed miss.
            if(!previous&&(last||after))db.prepare('INSERT OR IGNORE INTO physical_pending VALUES(?,?,?,?,?,?,?)')
              .run(file,row.rid,stamp,at,'control',0,at+60000);
            return uncertain();
          }
          clear.run(file);
          let accepted=false;
          db.exec('BEGIN IMMEDIATE');
          try{
            if(unchanged()&&(witness?db.prepare('SELECT 1 FROM plex_part_candidates WHERE library_id=? AND plex_path=? AND candidate_key=?')
              .get(library,witness.plex_path,witness.candidate_key):isolated())){
              accepted=true;
              reason=JSON.stringify([reason,scope,onlyCandidate, String(root.dev),String(root.ino)]);
              const repeat=previous?.stamp===stamp&&previous.reason===reason&&previous.first_ms<at;
              if(repeat){
                invalidate(file,at);
                withdrawals++;
              }
              if(refresh && (repeat || !nominate(row,file))){
                // Nominate before withdrawal and requeue if verification
                // missed its turn. Only a fresh observer can grant proof.
                wake.run(file);
              }
              if(refresh && repeat)forget.run(file);
              else db.prepare('INSERT OR REPLACE INTO physical_pending VALUES(?,?,?,?,?,?,?)')
                .run(file,row.rid,stamp,at,reason,repeat?1:0,at+10000);
            }
            db.exec('COMMIT');
          }catch(error){db.exec('ROLLBACK');throw error;}
          return accepted?observed:'stale';
      };
      for(const [row,file] of retry){
        if(probes>=12)break;
        const part=partsOf(row).find(x=>x.fileId===file);
        report.record(file,part?await verify(row,part,16):'stale',true);
        // Inaccessible probes must rotate behind other due checks.
        db.prepare('UPDATE physical_pending SET next_ms=? WHERE file_id=? AND next_ms<=?').run(at+60000,file,at);
      }
      // Resume inside the first unfinished proof. Reserve sufficient room
      // for the mount and a control, even on the last missing component.
      let visits=0;
      sweep:for(const row of rows){
        const parts=partsOf(row);
        if(row.rid!==cursorRow||offset>=parts.length)offset=0;
        for(;offset<parts.length;offset++){
          if(probes>=30||visits++>=32)break sweep;
          report.record(parts[offset].fileId,await verify(row,parts[offset],32));
        }
        pos=row.rid;offset=0;
      }
      const current=offset?rows.find(row=>row.rid>pos)?.rid:0;
      return report.commit(pos,offset,probes,withdrawals,current);
    }finally{busy=false;}
  };
  return run;
}
