import { continuingSearchSql, currentRequestCompletionSql, currentNativeDeliverySql } from '../requests/request-check-scope.mjs';
import {prepareCurrentFileProofRead} from '../availability/current-file-proof-read.mjs';

export function coverageDetails(intervals){
  if(!intervals?.length||intervals.some(([a,b])=>!(Number.isFinite(a)&&Number.isFinite(b)&&a>=0&&a<b&&b<=100)))return;
  const gaps=[],ranges=intervals.slice().sort(([a],[b])=>a-b);
  let end=0,overlap=false;
  for(const [a,b] of ranges){
    if(a>end)gaps.push([end,a]);
    if(a<end)overlap=true;
    end=Math.max(end,b);
  }
  if(end<100)gaps.push([end,100]);
  if(gaps.length||overlap)return {partial:!!gaps.length,ranges:ranges.slice(0,8),gaps:gaps.slice(0,8),overlap};
}

export function readSources(db,at,lifetime){
  const map=new Map();
  const rows=prepareCurrentFileProofRead(db,`SELECT anidb_id a,episode_id id,file_id file,library_id library,
    rating_key rating,part_id part,components_json parts FROM file_availability_proofs WHERE verified_ms>? AND verified_ms<=?`).all(at-lifetime,at);
  for(const {a,id,file,library,rating,part,parts} of rows){
    const key=a+':'+id;
    if(!map.has(key))map.set(key,new Map());
    const sources=map.get(key);
    for(const s of parts?JSON.parse(parts):[{fileId:file,libraryId:library,ratingKey:rating,partId:part}]){
      const item={file:s.fileId,library:s.libraryId??library,rating:s.ratingKey??rating,part:s.partId,anime:a,registered:id};
      sources.set([item.file,item.library,item.rating,item.part].join(':'),item);
    }
  }
  return map;
}

export function readRequests(db,complete){
  const modern=complete&&db.prepare('PRAGMA table_info(acquisition_request_checks)').all()
    .some(column=>column.name==='scan_targets_json');
  // Reuse the same claim snapshot as scheduling. Legacy ledgers have no
  // snapshot column and keep the original advisory display.
  const historical = complete && db.prepare("SELECT 1 FROM sqlite_master WHERE name='pure_move_publish_checks'").get();
  const native=complete && db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_completions'").get();
  const checks=modern ? `WITH checked AS MATERIALIZED (
    SELECT c.request_id,c.checked_ms,c.next_due_ms,${continuingSearchSql(db,'c')} continuing,
      CASE WHEN c.reason='request_fully_available' AND NOT ${currentRequestCompletionSql}
        THEN NULL ELSE c.reason END AS reason
    FROM acquisition_request_checks c JOIN requests r ON r.id=c.request_id WHERE r.cancelled_ms IS NULL)` : '';
  const delivered=native ? `, EXISTS(SELECT 1 FROM acquisition_target_claims c
    WHERE c.anidb_id=t.anidb_id AND c.episode_id=t.episode_id AND c.active=1
      AND ${currentNativeDeliverySql}) nativeWait` : '';
  const continuing=modern?'c.continuing':complete?continuingSearchSql(db,'c'):'0';
  const rows=db.prepare(`${checks} SELECT r.anidb_id a,t.episode_id id,r.id request,r.title,r.kind,r.monitor_future AND NOT r.watch_closed watching,
    coalesce(m.paused,0) paused ${complete?`, c.checked_ms checked,c.next_due_ms retry,c.reason,
      (${continuing} OR (c.request_id IS NOT NULL AND c.checked_ms IS NULL AND c.reason IS NULL)) scanning,
      NOT ${continuing} AND c.reason IN ('no_release_candidates','no_safe_release') searching,
      k.attempt_id attempt,p.detail_reason='registry_no_matching_digest' AND p.state='held' AND p.reason!='private_replaced' registration,
      p.state='held' AND p.reason!='private_replaced' processing,p.next_due_ms identification${delivered}`:''}
    FROM requests r LEFT JOIN request_monitoring m ON m.request_id=r.id
    LEFT JOIN request_targets l ON l.request_id=r.id LEFT JOIN targets t ON t.id=l.target_id AND t.anidb_id=r.anidb_id
    ${complete?`LEFT JOIN ${modern?'checked':'acquisition_request_checks'} c ON c.request_id=r.id
      LEFT JOIN acquisition_target_claims k ON k.anidb_id=t.anidb_id AND k.episode_id=t.episode_id AND k.active=1
      AND EXISTS(SELECT 1 FROM acquisition_attempts x WHERE x.id=k.attempt_id AND x.request_id=r.id)
      LEFT JOIN ${historical ? "pure_move_publish_checks" : "(SELECT NULL attempt_id,NULL detail_reason,NULL state,NULL reason,NULL next_due_ms WHERE 0)"} p ON p.attempt_id=k.attempt_id`:''}
    WHERE r.cancelled_ms IS NULL ORDER BY r.id DESC`).all();
  const requests=new Map(),watches=new Map(),titles=new Map();
  for(const {a,id,title,kind,...r} of rows){
    if(r.nativeWait && r.reason!=='request_fully_available'){
      // A request-wide retry may belong to another gap. It is never an
      // identification deadline for this completed target.
      Object.assign(r,{registration:1,processing:1,scanning:0,searching:0,
        reason:'awaiting_availability_evidence',retry:null,checked:null,identification:null});
    }
    if(r.watching){
      if(!watches.has(a))watches.set(a,new Map());
      watches.get(a).set(r.request,r.paused);
    }
    if(r.reason==='request_fully_available'&&!r.watching)continue;
    if(!titles.has(a))titles.set(a,{title,kind,ids:new Set()});
    if(!id||r.reason==='request_fully_available')continue;
    titles.get(a).ids.add(id);
    const key=a+':'+id;
    if(!requests.has(key))requests.set(key,[]);
    requests.get(key).push(r);
  }
  return {requests,watches,titles};
}
