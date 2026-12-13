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
    let key;
    try{
      const url=new URL(args[0]?.url??args[0]);
      key=Object.keys(origins).find(k=>origins[k]&&new URL(origins[k]).origin===url.origin);
    }catch{}
    const save=state=>{
      if(!key)return;
      reports[key]={state,at:Date.now()};
    };
    try{
      const result=await send(...args);
      save(result.ok?'responding':'degraded');
      return result;
    }catch(e){save('unavailable');throw e}
  };
  ops.providers=()=>Object.entries(origins).map(([name,url])=>{
    const last=reports[name];
    return {name,state:!url?'disabled':!last?'unknown':Date.now()-last.at>900000?'stale':last.state,at:last?.at};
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

export function operations(db){
  db.exec(`CREATE TABLE IF NOT EXISTS operational_events(
    id INTEGER PRIMARY KEY, at INTEGER, category TEXT, action TEXT, actor INTEGER, object INTEGER, outcome TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS operational_bound AFTER INSERT ON operational_events
  BEGIN DELETE FROM operational_events WHERE id<=NEW.id-1000; END;`);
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
    events(category){
      return db.prepare('SELECT * FROM operational_events WHERE (? IS NULL OR category=?) ORDER BY id DESC LIMIT 100')
        .all(category||null,category||null);
    },
    overview(){
      const count=table=>db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table)?
        db.prepare("SELECT count(*) n FROM "+table+" WHERE state='held' AND next_due_ms IS NULL AND reason<>'private_replaced'").get().n:0;
      const storage=this.storage();
      return {version:pkg.version,revision,
        database:db.prepare('SELECT count(*) n FROM users').get()?'readable':'unknown',
        providers:this.providers?.()??[],storage,worker:recoveryMetrics(),
        holds:count('start_checks')+count('pure_move_publish_checks')+count('handoff_publish_checks'),
        backup:db.prepare("SELECT at,outcome FROM operational_events WHERE category='configuration' AND action='restore_test' ORDER BY id DESC LIMIT 1").get()??null,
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
      try{return latest=await sample(config.roots)}catch{return latest=null}finally{this.pending=false}
    },
    check(id,reading){
      if(!config)return null;
      const required=commitments(db,id);
      const reason=capacity(reading,required,Date.now(),config.pure);
      latest={...reading,required,reason};
      if(reason)record('storage','waiting',null,id,reason);
      return reason;
    },
    storage(){return config?{...latest,committed:commitments(db,null)}:null}
  };
}
