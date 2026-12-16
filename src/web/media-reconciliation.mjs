import {DatabaseSync} from 'node:sqlite';
import {filmEditionAvailable,hasDistinctFilmTitles} from './public/film-editions.mjs';

const coord=(a,id)=>a+':'+id;
const byKey=rows=>new Map(rows.map(x=>[coord(x.a,x.id),x]));
export function classifyMedia({episode:e,review,present,request,registered,observed,asOf,edition,companion}){
  if(review?.state==='unknown')return 'identity';
  if(present)return 'verified';
  if(!e.airDate||e.airDate.length!==10)return 'undated';
  if(e.airDate>asOf)return 'future';
  if(/\b(recap|summary (?:episode|\d+)|recapitulation)\b/i.test(e.title??''))return 'recap';
  if(/^(?:unaired|cancelled|unaired episode)$/i.test(e.title??''))return 'unaired';
  if(request?.registration)return 'registration';
  if(request?.processing)return 'processing';
  if(review?.state==='absent')return 'withdrawn';
  if(edition||companion)return 'edition';
  if(registered?.provisional&&!registered.linked)return 'provisional';
  if(registered?.parts>0)return 'unverified';
  if(registered)return 'registered';
  if(observed?.state==='checking'||observed?.priority)return 'checking';
  if(request?.searching)return 'search';
  if(observed?.verified)return 'stale';
  return 'gap';
}
export function ranges(numbers){
  const groups=[];
  for(const n of [...new Set(numbers)].sort((a,b)=>a-b)){
    const last=groups.at(-1);
    if(last&&last[1]===n-1)last[1]=n;else groups.push([n,n]);
  }
  return groups.map(([a,b])=>a===b?String(a):a+'–'+b).join(', ');
}
export function mediaPage(snapshot,params={}){
  const {q='',category='action',kind='',scope='library',status='',sort='gaps',episode='',page='1',expand='',offset='0'}=params;
  for(const s of Object.values(params))if(typeof s!=='string'||s.length>128)throw Error('Invalid query');
  const matches=[],counts={};
  for(const group of snapshot.groups){
    if(scope==='library'&&!group.library||scope==='outside'&&group.library||kind&&kind!==group.kind||
      status==='watching'&&!group.watching||status==='paused'&&!group.paused||
      q&&!group.title.toLowerCase().includes(q.trim().toLowerCase())&&Number(q)!==group.id)continue;
    const selected=[];
    for(const row of group.rows){
      if(episode&&row.number!==Number(episode)||status==='requested'&&!row.request||status==='unrequested'&&row.request)continue;
      counts[row.category]=(counts[row.category]??0)+1;
      if(category==='action'?row.action:category==='reviewed'?row.reviewed:category==='combined'?row.combined:category==='all'||row.category===category)selected.push(row);
    }
    if(!selected.length)continue;
    const {rows,...rest}=group;
    const start=Math.max(0,Number(offset)|0);
    matches.push({...rest,count:selected.length,range:ranges(selected.map(x=>x.number).filter(Number.isInteger)).slice(0,170),
      ...(Number(expand)===group.id?{details:selected.slice(start,start+25),offset:start}:{})});
  }
  const ratio=x=>x.verified/Math.max(x.total,1);
  matches.sort((a,b)=>(sort==='small'?a.count-b.count:sort==='least'?ratio(a)-ratio(b):sort==='count'?b.count-a.count:sort==='recent'?b.last-a.last:
    sort==='gaps'?ratio(b)-ratio(a):0)||a.title.localeCompare(b.title)||a.id-b.id);
  const pages=Math.max(1,Math.ceil(matches.length/15)),current=Math.min(pages,Math.max(1,Number(page)|0));
  return {at:snapshot.at,warning:snapshot.warning,queue:snapshot.queue,counts,page:current,pages,total:matches.length,
    episodes:matches.reduce((s,x)=>s+x.count,0),items:matches.slice((current-1)*15,current*15)};
}

// A short-lived admin snapshot of existing evidence. Never contact providers,
// enqueue work or walk the library when paging through the report.
export function createMediaReconciliation({dbPath,now,today,projectedEvidence,libraryCardIndex,
  resolveReview,title,warning,ready,lifetime}){
  let cache;
  function build(){
    const at=now(),asOf=today(),groups=[];
    const db=new DatabaseSync(dbPath,{readOnly:true,timeout:1000});
    try{
      db.exec('BEGIN');
      const all=sql=>db.prepare(sql).all();
      const schema=new Set(all("SELECT name FROM sqlite_master WHERE type='table'").map(r=>r.name));
      const complete=['acquisition_request_checks','pure_move_publish_checks','acquisition_target_claims'].every(name=>schema.has(name));
      const requests=byKey(all(!complete?`SELECT t.anidb_id a,t.episode_id id,max(r.id) request
        FROM requests r JOIN request_targets l ON l.request_id=r.id JOIN targets t ON t.id=l.target_id
        WHERE r.cancelled_ms IS NULL GROUP BY t.anidb_id,t.episode_id`:`SELECT t.anidb_id a,t.episode_id id,max(r.id) request,
        max(c.next_due_ms) retry,max(c.checked_ms) checked,
        max(c.reason in ('no_release_candidates','no_safe_release')) searching,
        max(p.detail_reason='registry_no_matching_digest') registration,
        max(p.state='held' AND p.reason!='private_replaced') processing,
        max(p.next_due_ms) identification
        FROM requests r JOIN request_targets l ON l.request_id=r.id JOIN targets t ON t.id=l.target_id
        LEFT JOIN acquisition_request_checks c ON c.request_id=r.id
        LEFT JOIN acquisition_target_claims k ON k.anidb_id=t.anidb_id AND k.episode_id=t.episode_id AND k.active=1
        LEFT JOIN pure_move_publish_checks p ON p.attempt_id=k.attempt_id
        WHERE r.cancelled_ms IS NULL AND coalesce(c.reason,'')!='request_fully_available'
        GROUP BY t.anidb_id,t.episode_id`));
      const watches=new Map(all(`SELECT anidb_id a,min(coalesce(m.paused,0)) paused FROM requests r
        LEFT JOIN request_monitoring m ON r.id=m.request_id WHERE cancelled_ms IS NULL AND monitor_future=1 AND watch_closed=0 GROUP BY anidb_id`).map(r=>[r.a,r.paused]));
      const evidence=new Map(projectedEvidence().map(r=>[r.anidbId,r]));
      const observations=byKey(all('SELECT anidb_id a,episode_id id,state,verified_ms verified,priority,due_ms due,observed_ms observed FROM direct_availability_targets'));
      const positive=byKey(all('SELECT anidb_id a,episode_id id,max(verified_ms) verified,max(components_json IS NOT NULL) multi FROM file_availability_proofs GROUP BY anidb_id,episode_id'));
      const registrations=byKey(all(`SELECT p.anidb_id a,p.episode_id id,count(distinct p.file_id) files,
        count(distinct f.part_id) parts,max(s.observed_ms) seen,
        max(s.state='provisional') provisional, max(s.state='linked') linked
        FROM shoko_inventory_pairs p JOIN shoko_inventory_files s USING(file_id) LEFT JOIN file_availability_proofs f
        ON p.file_id=f.file_id AND p.anidb_id=f.anidb_id AND p.episode_id=f.episode_id GROUP BY p.anidb_id,p.episode_id`));
      const queue={routine:0,priority:0,expiry:0,unknown:0};
      for(const [key,o] of observations){
        if(o.due>at)continue;
        const until=(positive.get(key)?.verified??0)+lifetime;
        if(o.priority)queue.priority++;
        else if(until>at+86400000)queue.routine++;
        else if(until>at)queue.expiry++;
        else queue.unknown++;
      }
      for(const {id,observed} of all('SELECT anidb_id id,observed_ms observed FROM library_episode_indexes')){
        const index=libraryCardIndex(id);
        if(!index?.regularEpisodes)continue;
        const item=evidence.get(id),yes=new Set(JSON.parse(item?.ids??'[]'));
        const rows=[],regular=index.regularEpisodes,film=index.kind==='movie'&&regular.length>1&&!hasDistinctFilmTitles(regular);
        const edition=film&&filmEditionAvailable(regular,yes);
        const alternateCount=index.alternateIds?.filter(n=>yes.has(n)).length??0;
        // A single alternate on a long series says nothing about its other gaps.
        const companion=alternateCount>0&&(regular.length===1||!regular.some(e=>yes.has(e.id)));
        const verified=regular.filter(e=>yes.has(e.id)).length;
        const ids=new Set(regular.map(e=>e.id));
        for(const e of [...regular,...(index.specialEpisodes??[]),
          ...(index.supplementalIds??[]).filter(id=>!ids.has(id)).map(id=>({id,type:'Supplement'})),
          ...(index.alternateIds??[]).filter(id=>!ids.has(id)).map(id=>({id,type:'Other'}))]){
          const key=coord(id,e.id),review=resolveReview({anidbId:id,episodeId:e.id});
          const request=requests.get(key),registered=registrations.get(key),o=observations.get(key),proof=positive.get(key);
          const special=e.type==='Special',present=yes.has(e.id);
          const category=special?'special':e.type==='Supplement'?'supplement':e.type==='Other'?'alternate':classifyMedia({episode:e,review,present,request,registered,observed:o,asOf,edition,companion});
          const action=!['future','undated','recap','unaired','verified','edition','special','supplement','alternate'].includes(category);
          rows.push({id:e.id,number:e.number,name:e.title?.slice(0,160),category,action,present,
            reviewed:review?.reason??review?.state,shokoAt:registered?.seen??null,alternates:alternateCount,
            versions:review?.destinations?.length??0,requestCheck:request?.checked??null,
            files:registered?.files??0,priorParts:registered?.parts??0,
            last:review?.verifiedAtMs??proof?.verified??null,observed:o?.observed??null,
            state:o?.state??null,request:request?.request??null,retry:request?.identification??request?.retry??null,
            due:o?.due??null,combined:!!proof?.multi});
        }
        groups.push({id,title:title(id)??'AniDB '+id,kind:index.kind,library:!!item,verified,total:regular.length,
          last:item?.lastVerifiedMs??0,observed,watching:watches.get(id)===0,paused:watches.get(id)===1,rows});
      }
      return {at,groups,queue,warning:warning()};
    }finally{db.close();}
  }
  return params=>{
    if(!ready())return null;
    if(!cache||cache.at>now()||now()-cache.at>=30000)cache=build();
    return ready()?mediaPage(cache,params):null;
  };
}
