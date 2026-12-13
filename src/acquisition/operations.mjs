import {START_ATTEMPTS} from './live-attempts.mjs';
import {activeRequestOwnerSql} from './request-owner.mjs';
import {observeJsonFailure} from '../http/bounded-response.mjs';
import {readFileSync} from 'node:fs';
let revision=null;
try{
  const built=readFileSync(new URL('../../build-revision.txt',import.meta.url),'utf8');
  if(/^[a-f0-9]{40}$/.test(built))revision=built;
}catch{/* Local source checkouts have no image revision. */}
import {recoveryMetrics} from './process-shoko-rescan.mjs';
import pkg from '../../package.json' with {type:'json'};

export function observeProviders(send,origins,ops){
  const reports={};
  const fetchImpl=async(...args)=>{
    let key,path,descriptor;
    try{
      const url=new URL(args[0]?.url??args[0]);
      path=url.pathname;
      descriptor=url.searchParams.has('file')&&url.searchParams.has('link');
      key=Object.keys(origins).find(k=>origins[k]&&new URL(origins[k]).origin===url.origin);
    }catch{}
    const save=(state,reason)=>{
      if(!key)return;
      reports[key]={state,reason,at:Date.now()};
    };
    try{
      const result=await send(...args);
      const lookup=(args[1]?.method??args[0]?.method??'GET')==='GET';
      const absent=lookup && (result.status===404 || key==='Prowlarr' && result.status===410) && (
        key==='Shoko' && /^\/api\/v3\/(Episode|Series)\/AniDB\/\d+(\/Episode)?$/i.test(path) ||
        key==='Shoko' && /^\/api\/v3\/(?:File|Episode|Series|Anime)\/\d+(?:\/Files?)?$/i.test(path) ||
        key==='Plex' && /^\/library\/metadata\/\d+$/.test(path) ||
        key==='qBittorrent' && /^\/api\/v2\/torrents\/(files|properties|trackers|export)$/.test(path) ||
        key==='Prowlarr' && descriptor && /\/\d+\/download$/.test(path));
      const problem=absent?null:result.status===401||result.status===403?'authentication':
        result.status===429?'rate_limited':result.status>=500?'outage':!result.ok?'unexpected_response':null;
      save(problem?'degraded':'responding',problem);
      if(key && result.ok){
        const observation=reports[key];
        observeJsonFailure(result,()=>{
          if(reports[key]===observation)save('degraded','malformed_response');
        });
      }
      return result;
    }catch(e){save('unavailable',e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'network');throw e}
  };
  ops.providers=()=>Object.entries(origins).map(([name,url])=>{
    const last=reports[name];
    return {name,state:!url?'disabled':!last?'unknown':Date.now()-last.at>900000?'stale':last.state,reason:last?.reason,at:last?.at};
  });
  return fetchImpl;
}
import {stat,statfs,realpath,readFile} from 'node:fs/promises';

export function capacity(sample,required,now,pure){
  if(!sample || !Number.isSafeInteger(required) || required<=0 ||
     now<sample.at || now-sample.at>30000 || sample.paths.length!==3 ||
     (pure && new Set(sample.paths.map(p=>p.device)).size!==1))return 'storage_unavailable';
  for(const {free,headroom} of sample.paths){
    if(!Number.isSafeInteger(free)||!Number.isSafeInteger(headroom))return 'storage_unavailable';
    if(free-headroom<required)return 'storage_low';
  }
  return null;
}

// Count a physical selection once even with several subscribers. Charge partial
// downloads in full until handoff, since sparse files can still need allocation.
export function commitments(db,id){
  const exists=name=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const exclusions=['acquisition_releases','acquisition_retirements','pure_move_intents','handoff_intents']
    .filter(exists).map(table=>'NOT EXISTS(SELECT 1 FROM '+table+' x WHERE x.attempt_id=a.id)').join(' AND ');
  const rows=db.prepare(`SELECT a.id,s.torrent_hash,s.manifest_json,s.excluded_json
    FROM acquisition_attempts a LEFT JOIN acquisition_torrent_selections s ON s.attempt_id=a.id
    WHERE (a.status!='reserved' OR a.id=?) AND ${exclusions||'1'}`).all(id);
  const seen=new Map();
  if(id!==null&&!rows.some(r=>r.id===id))return null;
  for(const r of rows){
    const excluded=new Set(JSON.parse(r.excluded_json??'[]'));
    const files=r.manifest_json?JSON.parse(r.manifest_json):
      db.prepare('SELECT file_name AS name,file_size AS size FROM acquisition_file_plans WHERE attempt_id=?').all(r.id);
    if(!files.some(f=>!excluded.has(f.name)))return null;
    for(const f of files)if(!excluded.has(f.name)){
      const key=(r.torrent_hash??r.id)+':'+f.name;
      seen.set(key,Math.max(seen.get(key)??0,f.size));
    }
  }
  return [...seen.values()].reduce((a,b)=>a+b,0);
}

async function sample(roots){
  const at=Date.now();
  const mounts=process.platform==='linux'?(await readFile('/proc/self/mountinfo','utf8'))
    .split('\n').map(line=>line.split(' ')[4]).filter(p=>p&&p!=='/').map(p=>p.replaceAll('\\040',' ')):null;
  const paths=await Promise.all(roots.map(async root=>{
    if(await realpath(root)!==root || mounts&&!mounts.some(m=>root===m||root.startsWith(m+'/')))throw Error('mount');
    const dir=await stat(root,{bigint:true});
    if(!dir.isDirectory())throw Error('directory');
    const fs=await statfs(root,{bigint:true});
    return {device:String(dir.dev),free:Number(fs.bavail*fs.bsize),
      headroom:Math.max(2**30,Math.min(20*2**30,Number(fs.blocks*fs.bsize/100n)))};
  }));
  return {paths,at};
}

export function operations(db,readStorage=sample){
  db.exec(`CREATE TABLE IF NOT EXISTS operational_events(
    id INTEGER PRIMARY KEY, at INTEGER, category TEXT, action TEXT, actor INTEGER, object INTEGER, outcome TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS operational_bound AFTER INSERT ON operational_events
  BEGIN DELETE FROM operational_events WHERE id<=NEW.id-1000; END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS storage_waits(attempt_id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS maintenance_status(action TEXT PRIMARY KEY,at INTEGER NOT NULL,outcome TEXT NOT NULL) STRICT;
    CREATE TRIGGER IF NOT EXISTS maintenance_record AFTER INSERT ON operational_events
    WHEN NEW.category='configuration' AND NEW.action IN ('restore_test','backup_attempt','backup_success','backup_integrity','backup_failed','restore_failed')
    BEGIN INSERT INTO maintenance_status VALUES(NEW.action,NEW.at,NEW.outcome)
      ON CONFLICT(action) DO UPDATE SET at=excluded.at,outcome=excluded.outcome WHERE excluded.at>maintenance_status.at;
    END;
    CREATE TRIGGER IF NOT EXISTS daily_maintenance_record AFTER INSERT ON operational_events
    WHEN NEW.category='configuration' AND NEW.action IN ('daily_attempt','daily_integrity','daily_success','daily_failed','daily_restore_failed','daily_retention_failed')
    BEGIN INSERT INTO maintenance_status VALUES(NEW.action,NEW.at,NEW.outcome)
      ON CONFLICT(action) DO UPDATE SET at=excluded.at,outcome=excluded.outcome WHERE excluded.at>maintenance_status.at;
    END;
    INSERT OR IGNORE INTO maintenance_status SELECT action,max(at),outcome FROM operational_events
      WHERE category='configuration' AND action='restore_test' AND outcome='verified' GROUP BY action;`);
  const record=(category,action,actor,object,outcome)=>db.prepare(
    'INSERT INTO operational_events(at,category,action,actor,object,outcome) VALUES(?,?,?,?,?,?)')
    .run(Date.now(),category,action,actor,object,outcome);
  let config,latest;
  return {record,
    install(){
      for(const [table,key,column] of [['acquisition_attempts','id','status'],['acquisition_starts','attempt_id','status'],
        ['pure_move_intents','attempt_id','status'],['shoko_rescan_attempts','attempt_id','status'],
        ['pure_move_publish_checks','attempt_id','reason'],['requests','id','status']]){
        const cols=db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
        if(!cols.includes(key)||!cols.includes(column))continue;
        for(const op of ['INSERT','UPDATE'])db.exec(`CREATE TRIGGER IF NOT EXISTS audit_${table}_${op}
          AFTER ${op} ON ${table} WHEN NEW.${column} IS NOT NULL ${op==='UPDATE'?'AND OLD.'+column+' IS NOT NEW.'+column:''}
          BEGIN INSERT INTO operational_events(at,category,action,object,outcome) VALUES(
          CAST(unixepoch('subsec')*1000 AS INTEGER),'acquisition','${table}',NEW.${key},
          CASE WHEN NEW.${column} NOT GLOB '*[^a-z_0-9]*' THEN substr(NEW.${column},1,64) ELSE 'changed' END); END;`);
      }
      const build=revision??pkg.version;
      if(db.prepare("SELECT outcome FROM operational_events WHERE category='configuration' AND action='build' ORDER BY id DESC LIMIT 1").get()?.outcome!==build)
        record('configuration','build',null,null,build);
    },
    events(category,before=null){
      if(category==='backup')return db.prepare(`SELECT * FROM operational_events WHERE category='configuration'
        AND action IN ('daily_attempt','daily_integrity','daily_success','daily_failed','daily_restore_failed','daily_retention_failed','restore_test','backup_attempt','backup_success','backup_integrity','backup_failed','restore_failed')
        AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT 100`).all(before,before);
      return db.prepare('SELECT * FROM operational_events WHERE (? IS NULL OR category=?) AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT 100')
        .all(category||null,category||null,before,before);
    },
    issues(){
      const result=[];
      for(const table of ['pure_move_publish_checks','handoff_publish_checks','start_checks','acquisition_request_checks']){
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))continue;
        const intake=table==='acquisition_request_checks';
        // Journals retain old deadlines. Only surface work still admitted by its stage.
        const start=table==='start_checks';
        const source=intake?'JOIN requests r ON r.id=c.request_id':
          start?`JOIN ${START_ATTEMPTS} a ON a.id=c.attempt_id JOIN requests r ON r.id=a.request_id`:
          `JOIN acquisition_attempts a ON a.id=c.attempt_id JOIN requests r ON r.id=a.request_id
           JOIN ${table==='pure_move_publish_checks'?'pure_move_intents':'handoff_intents'} h ON h.attempt_id=a.id`;
        const scope=intake||start?`r.status='held' AND r.cancelled_ms IS NULL AND ${activeRequestOwnerSql(db,'r.id')}
          AND NOT EXISTS(SELECT 1 FROM acquisition_request_suspensions s WHERE s.request_id=r.id)
          ${start?"AND a.status IN ('dispatch_unknown','torrent_observed') AND NOT EXISTS(SELECT 1 FROM acquisition_starts x WHERE x.attempt_id=a.id)":""}`:
          "h.status IN ('moving','prepared','publish_unknown')";
        const rows=db.prepare(`SELECT r.id AS requestId,c.reason,c.next_due_ms AS due
          FROM ${table} c ${source}
          WHERE ${scope} AND c.state='held' AND c.reason IS NOT NULL
          AND c.reason NOT IN ('private_replaced','request_cancelled','request_fully_available')
          ORDER BY c.next_due_ms IS NULL DESC,c.next_due_ms LIMIT 100`).all();
        for(const r of rows){
          const kind=/storage/.test(r.reason)?'Storage':/identity_unavailable|registration/.test(r.reason)?'Registration':
            /provider|shoko|plex|indexer|downloader/.test(r.reason)?'Provider':
            table.includes('publish')?'Publication':r.due===null?'Needs review':null;
          if(kind||r.due&&r.due<Date.now()-900000)result.push({requestId:r.requestId,kind:kind??'Overdue work',due:r.due});
        }
      }
      return result;
    },
    overview(){
      const storage=this.storage();
      const issues=this.issues().filter(i=>i.kind!=='Storage'||!storage||storage.reason);
      return {version:pkg.version,revision,
        database:db.prepare('SELECT count(*) n FROM users').get()?'readable':'unknown',
        issues,providers:this.providers?.()??[],storage,worker:recoveryMetrics(),
        holds:issues.filter(i=>i.due===null).length,
        backup:db.prepare("SELECT at,outcome FROM maintenance_status WHERE action='restore_test'").get()??null,
        maintenance:Object.fromEntries(db.prepare('SELECT * FROM maintenance_status').all().map(row=>[row.action,row])),
        progress:db.prepare("SELECT at,action,outcome FROM operational_events WHERE category='acquisition' AND outcome IN ('done','published_observed','torrent_observed','prepared') ORDER BY id DESC LIMIT 1").get()??null};
    },
    configure(roots,pure){
      config={roots,pure};
      void this.sample();
      this.timer=setInterval(()=>{if(!this.pending)void this.sample()},300000);
      this.timer.unref();
    },
    async sample(){
      if(!config)return null;
      this.pending=true;
      const epoch=this.epoch=(this.epoch??0)+1;
      try{
        const reading=await readStorage(config.roots);
        if(epoch===this.epoch)latest=reading;
        return reading;
      }catch{if(epoch===this.epoch)latest=null;return null}finally{this.pending=false}
    },
    check(id,reading){
      if(!config)return null;
      const required=commitments(db,id);
      const reason=capacity(reading,required,Date.now(),config.pure);
      this.epoch=(this.epoch??0)+1;
      latest=reading;
      db.prepare(reason?'INSERT OR IGNORE INTO storage_waits VALUES(?)':'DELETE FROM storage_waits WHERE attempt_id=?').run(id);
      if(reason)record('storage','waiting',null,id,reason);
      return reason;
    },
    storage(){
      if(!config)return null;
      const committed=commitments(db,null);
      const blocked=[];
      for(const {attempt_id:id} of db.prepare('SELECT attempt_id FROM storage_waits').all()){
        const required=commitments(db,id);
        if(required===null)continue;
        const reason=capacity(latest,required,latest?.at,config.pure);
        if(reason)blocked.push({id,required,reason,requestId:db.prepare('SELECT request_id FROM acquisition_attempts WHERE id=?').get(id)?.request_id});
      }
      const reason=blocked[0]?.reason??(committed===null?'storage_unavailable':
        capacity(latest,Math.max(1,committed),latest?.at,config.pure));
      return {...latest,committed,blocked,reason};
    }
  };
}
