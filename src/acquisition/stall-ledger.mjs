import { LIVE_ATTEMPTS } from './live-attempts.mjs';
import {hasReservationPackBinding} from './unsent-reservation.mjs';

const minute=60000;
const sameTargets=(a,b)=>a.length===b.length&&a.every(id=>b.includes(id));

export function installStalls(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS stall_recovery(
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id),
    request_id INTEGER NOT NULL, episode_ids TEXT NOT NULL,
    signature TEXT NOT NULL, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL,
    samples INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('watch','manual','stopping','replaced')),
    successor INTEGER UNIQUE REFERENCES acquisition_attempts(id), stop_ms INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS stall_confirmed_idle(
    attempt_id INTEGER PRIMARY KEY REFERENCES stall_recovery(attempt_id) ON DELETE CASCADE,
    peers INTEGER NOT NULL CHECK(peers>0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS stall_wake(
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    first_ms INTEGER NOT NULL, threshold_ms INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS stall_timing(
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    elapsed_ms INTEGER NOT NULL, last_valid_ms INTEGER, interruption TEXT, reset TEXT,
    idle_peers INTEGER, interrupted_ms INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS stall_idle_windows(
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK(state IN ('watch','manual')),
    episode_ids TEXT NOT NULL, signature TEXT NOT NULL, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, samples INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS stall_retry(
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_attempts(id) ON DELETE CASCADE,
    first_ms INTEGER NOT NULL, wake_ms INTEGER NOT NULL, retries INTEGER NOT NULL
  ) STRICT`);
}

function wakeRecovery(db,id,start,threshold,ms){
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_request_checks'").get())return;
  const last=db.prepare('SELECT coalesce(r.wake_ms,0) wake_ms,coalesce(r.retries,0) retries FROM stall_wake LEFT JOIN stall_retry r USING(attempt_id,first_ms) WHERE attempt_id=? AND first_ms=? AND threshold_ms>=?').get(id,start,threshold);
  if(last && threshold<60*minute)return;
  // Retry a later transient result only. Never revive a claimed queue row.
  const retry=last ? Math.min(5,last.retries+1) : 0;
  const delay=last ? Math.min(15,2**last.retries)*minute : 0;
  const wake=db.prepare(`UPDATE acquisition_request_checks SET next_due_ms=?
    WHERE request_id=(SELECT request_id FROM acquisition_attempts WHERE id=?)
    AND state='held' AND reason IN ('transfer_in_progress','stall_predecessor_changed','stall_import_unverified')
    AND next_due_ms>? AND (?=0 OR (checked_ms>? AND checked_ms<=?))`)
    .run(ms,id,ms,retry,last?.wake_ms??0,ms-delay);
  if(wake.changes===1){
    db.prepare('INSERT OR REPLACE INTO stall_wake VALUES(?,?,?)').run(id,start,threshold);
    db.prepare('INSERT OR REPLACE INTO stall_retry VALUES(?,?,?,?)').run(id,start,ms,retry);
  }
}

// Called inside the exact completion pass transaction, never a UI telemetry read.
export function recordEmpty(db,id,ms,sample,reason='missing_sample',progress=false) {
  const prior=db.prepare('SELECT * FROM stall_recovery WHERE attempt_id=?').get(id);
  if(prior?.state==='replaced')return;
  if(prior?.state==='stopping' && (!sample || sample.state==='stoppedDL')){
    // A stop receipt can arrive after the submission turn. Advance only the
    // next evaluation, never the stop or claim transfer. Both are rechecked.
    if(sample && !progress && !sample.observeOnly && sample.signature===prior.signature &&
       prior.stop_ms!==null && ms>prior.stop_ms &&
       db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_request_checks'").get()){
      const wake=db.prepare(`UPDATE acquisition_request_checks SET next_due_ms=?
        WHERE request_id=? AND state='held' AND reason='stall_predecessor_changed'
        AND checked_ms>=? AND checked_ms<=? AND next_due_ms>?
        AND NOT EXISTS(SELECT 1 FROM stall_retry WHERE attempt_id=? AND wake_ms>=?)`)
        .run(ms,prior.request_id,prior.stop_ms,ms,ms,id,prior.stop_ms);
      if(wake.changes)db.prepare('INSERT OR REPLACE INTO stall_retry VALUES(?,?,?,?)').run(id,prior.first_ms,ms,1);
    }
    return;
  }
  // A changing population can carry time, never permission to stop.
  if(prior)db.prepare('DELETE FROM stall_confirmed_idle WHERE attempt_id=?').run(id);
  const idle=prior?null:db.prepare('SELECT * FROM stall_idle_windows WHERE attempt_id=?').get(id);
  if(idle)db.prepare('DELETE FROM stall_idle_windows WHERE attempt_id=?').run(id);
  const last=prior??idle;
  if(!last && sample?.state!=='stalledDL')return;
  const clock=db.prepare('SELECT * FROM stall_timing WHERE attempt_id=?').get(id);
  const timing=db.prepare('INSERT OR REPLACE INTO stall_timing VALUES(?,?,?,?,?,?,?)');
  if(sample?.state!=='stalledDL'||!/^[0-9a-f]{64}$/.test(sample.signature)){
    if(prior)db.prepare('DELETE FROM stall_recovery WHERE attempt_id=?').run(id);
    const reset=progress || ['manifest_changed','torrent_identity_changed','handoff_prepared'].includes(reason);
    if(!reset && last && last.state!=='stopping'){
      db.prepare('INSERT INTO stall_idle_windows VALUES(?,?,?,?,?,?,?)')
        .run(id,last.state,last.episode_ids,last.signature,last.first_ms,last.last_ms,last.samples);
    }
    timing.run(id,reset?0:clock?.elapsed_ms??0,last?.last_ms??null,reset?null:reason,
      reset?(progress?'transfer_progress':reason):clock?.reset??null,null,ms);
    return;
  }
  const ids=db.prepare('SELECT json_group_array(episode_id ORDER BY episode_id) ids FROM acquisition_target_claims WHERE attempt_id=? AND active=1').get(id).ids;
  const continuous=last && ids===last.episode_ids && last.signature===sample.signature &&
    ms>=last.last_ms && last.state!=='stopping';
  const start=continuous?last.first_ms:ms, count=continuous?last.samples+1:1;
  const state=continuous && last.state==='manual'?'manual':'watch';
  // Do not backfill a pre-upgrade span or count time across a lost observation.
  const gap=continuous?ms-last.last_ms:0;
  const elapsed=continuous && clock ? clock.elapsed_ms+
    (!clock.interruption && gap<=5*minute ? gap:0) : 0;
  const peers=sample.stableIdlePeers??0;
  timing.run(id,elapsed,ms,null,last&&!continuous?'identity_or_selection_changed':
    clock?.interruption?'resumed_after_'+clock.interruption:gap>5*minute?'observation_gap':clock?.reset??null,
    peers,gap>5*minute?ms:clock?.interrupted_ms??null);
  const confirmed=sample.observeOnly && peers>0 && continuous &&
    !clock?.interruption && clock?.idle_peers===peers && gap<=5*minute && elapsed>=5*minute;
  if(sample.observeOnly && !confirmed){
    if(prior)db.prepare('DELETE FROM stall_recovery WHERE attempt_id=?').run(id);
    db.prepare('INSERT INTO stall_idle_windows VALUES(?,?,?,?,?,?,?)').run(id,state,ids,sample.signature,start,ms,count);
    return;
  }
  if(continuous && prior){
    db.prepare('UPDATE stall_recovery SET last_ms=?,samples=samples+1 WHERE attempt_id=?').run(ms,id);
  } else db.prepare(`INSERT OR REPLACE INTO stall_recovery
    SELECT a.id,a.request_id,json_group_array(c.episode_id ORDER BY c.episode_id),?,?,?,?,?,NULL,NULL
    FROM acquisition_attempts a JOIN acquisition_target_claims c ON c.attempt_id=a.id
    WHERE a.id=? AND c.active=1 GROUP BY a.id`).run(sample.signature,start,ms,count,state,id);
  // A request check during peer churn cannot search. Remember only actual
  // wake-ups. Give each threshold one opportunity once evidence is stable.
  const threshold=elapsed>=60*minute?60*minute:30*minute;
  if(state==='watch' && elapsed>=threshold)wakeRecovery(db,id,start,threshold,ms);
  if(confirmed)db.prepare("INSERT INTO stall_confirmed_idle VALUES(?,?)").run(id,sample.stableIdlePeers);
}

export function stallLedger(db,{transact,hasTable,selection,canPark}) {
  installStalls(db);
  const rowById=db.prepare(`SELECT s.attempt_id attemptId,s.request_id requestId,s.episode_ids,
    (SELECT peers FROM stall_confirmed_idle WHERE attempt_id=s.attempt_id) idlePeers,
    (SELECT elapsed_ms FROM stall_timing WHERE attempt_id=s.attempt_id) elapsedMs,s.signature,s.state,a.torrent_hash hash,s.first_ms,s.last_ms,s.samples,s.stop_ms
    FROM stall_recovery s JOIN acquisition_attempts a ON s.attempt_id=a.id WHERE s.attempt_id=?`);
  const live=db.prepare(`SELECT a.* FROM ${LIVE_ATTEMPTS} a JOIN acquisition_starts s ON s.attempt_id=a.id
    AND s.torrent_hash=a.torrent_hash WHERE a.id=? AND a.torrent_hash=a.expected_hash
    AND a.status='torrent_observed' AND NOT EXISTS(SELECT 1 FROM acquisition_request_suspensions WHERE request_id=a.request_id)`);
  const claimed=db.prepare(`SELECT episode_id, active FROM acquisition_target_claims WHERE attempt_id=?`);
  const has=(table,id)=>hasTable(table)&&!!db.prepare('SELECT 1 FROM '+table+' WHERE attempt_id=?').get(id);
  const read=id=>{
    const row=rowById.get(id);
    return row?{...row,episodeIds:JSON.parse(row.episode_ids)}:null;
  };

  // An unsent successor may itself have been superseded. Follow the exact
  // targets, including through a later reservation of the same episode.
  const previous=db.prepare(`SELECT DISTINCT s.attempt_id FROM acquisition_target_claims current
    JOIN acquisition_target_claims old ON old.anidb_id=current.anidb_id AND old.episode_id=current.episode_id
    JOIN stall_recovery s ON s.attempt_id=old.attempt_id AND s.state='replaced'
    WHERE current.attempt_id=? AND old.attempt_id<current.attempt_id LIMIT 5`);
  function parents(id){
    const rows=previous.all(id);
    if(rows.length>4)throw Error('Too many parked predecessors');
    return rows.map(p=>read(p.attempt_id));
  }
  function eligible(id,ms){
    const checks = hasTable('native_completion_checks') ? 'native_completion_checks' : 'pure_move_completion_checks';
    const r=read(id);
    if(!r || r.state==='replaced' || !live.get(id) || !hasTable(checks) ||
       r.state==='watch' && (r.samples<2 || !(r.elapsedMs>=30*minute)) ||
       ms<r.last_ms || (r.state!=='stopping'&&ms-r.last_ms>5*minute))return null;
    const c=db.prepare('SELECT * FROM '+checks+' WHERE attempt_id=?').get(id);
    if(c?.state!=='held'||c.reason!=='incomplete'||c.progress_bp!==0 ||
       !Number.isSafeInteger(c.checked_ms)||ms<c.checked_ms||ms-c.checked_ms>5*minute ||
       (c.transfer_state!=='stalled' && !(r.state==='stopping'&&c.transfer_state==='paused')))return null;
    const ids=claimed.all(id);
    if(ids.some(x=>!x.active)||!sameTargets(ids.map(x=>x.episode_id),r.episodeIds)||
       !selection(id)||hasReservationPackBinding(db,id)||
       ['pure_move_intents','handoff_intents','shoko_rescan_files','acquisition_retained_packs',
        'acquisition_bonus_files','acquisition_selection_excluded_targets','completion_checks',
        'acquisition_media_retirement_intents'].some(name=>has(name,id)))return null;
    const spent=previous.all(id).length>0;
    return {...r,probing:r.state==='watch' && r.elapsedMs<60*minute,automaticSpent:spent};
  }
  function current(row,ms,inspection=false){
    const r=eligible(row.attemptId,ms);
    return r && !(r.state==='watch' && ((!inspection && r.probing)||r.automaticSpent)) && row.requestId===r.requestId && row.signature===r.signature &&
      row.idlePeers===r.idlePeers && row.hash===r.hash && r.first_ms===row.first_ms && sameTargets(row.episodeIds,r.episodeIds) ? r:null;
  }
  return {
    live:id=>live.get(id),eligible,current,
    finish(row,id){
      if(db.prepare("UPDATE stall_recovery SET state='replaced',successor=? WHERE attempt_id=? AND state='stopping'").run(id,row.attemptId).changes!==1)
        throw Error('Stall ownership changed');
    },
    api:{
      parkedPredecessors:parents,
      stallChoiceCurrent(id,firstMs) {
        const r=read(id);
        if(!r)return !!db.prepare("SELECT 1 FROM stall_idle_windows WHERE attempt_id=? AND first_ms=? AND state='manual'").get(id,firstMs);
        return r.first_ms===firstMs && ['manual','stopping'].includes(r.state);
      },
      beginStallStop(row,ms,alternative){
        return transact(()=>{
          const r=current(row,ms);
          if(!r||!canPark(r,alternative,ms)||r.state!==row.state||r.state==='stopping'||parents(r.attemptId).length>=4)return false;
          return db.prepare("UPDATE stall_recovery SET state='stopping',stop_ms=? WHERE attempt_id=?").run(ms,r.attemptId).changes===1;
        });
      },
      offerStallChoice(row,ms){
        return transact(()=>{
          const r=eligible(row.attemptId,ms);
          return !!r && !r.probing && r.signature===row.signature && r.first_ms===row.first_ms && r.requestId===row.requestId && r.state==='watch' && db.prepare("UPDATE stall_recovery SET state='manual' WHERE attempt_id=?").run(r.attemptId).changes===1;
        });
      },
    }
  };
}
