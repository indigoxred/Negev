import {reviewedRecap} from '../catalogue/reviewed-recaps.mjs';
import {coverageDetails,readSources,readRequests} from './reconciliation-evidence.mjs';
import {DatabaseSync} from 'node:sqlite';
import {filmEditionAvailable,hasDistinctFilmTitles} from './public/film-editions.mjs';

const coord=(a,id)=>a+':'+id;
const byKey=rows=>new Map(rows.map(x=>[coord(x.a,x.id),x]));
export function classifyMedia({anidbId,episode:e,review,present,request,registered,observed,asOf,edition,companion}){
  if(review?.state==='unknown')return 'identity';
  if(present)return 'verified';
  const classification=reviewedRecap(anidbId,e);
  if(classification)return classification;
  if(!e.airDate||e.airDate.length!==10)return 'undated';
  if(e.airDate>asOf)return 'future';
  if(/\b(recap|summary (?:episode|\d+)|recapitulation)\b/i.test(e.title??''))return 'recap';
  if(/^(?:unaired|cancelled|unaired episode)$/i.test(e.title??''))return 'unaired';
  if(!request?.nativeWait && request?.registration)return 'registration';
  if(!request?.nativeWait && request?.processing)return 'processing';
  if(review?.state==='absent')return 'withdrawn';
  if(edition||companion)return 'edition';
  if(registered?.coverage?.partial)return 'partial';
  if(registered?.coverage?.overlap)return 'conflict';
  if(registered?.provisional&&!registered.linked)return 'provisional';
  if(registered?.parts>0)return 'unverified';
  if(registered)return 'registered';
  if(request?.nativeWait)return 'registration';
  if(observed?.state==='checking'||observed?.priority)return 'checking';
  if(request?.scanning)return 'checking';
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
  const {q='',category='action',kind='',scope='attention',status='',sort='gaps',episode='',page='1',expand='',offset='0'}=params;
  for(const s of Object.values(params))if(typeof s!=='string'||s.length>128)throw Error('Invalid query');
  const matches=[],counts={};
  let unknownNumbers=0;
  for(const group of snapshot.groups){
    if(scope==='library'&&!group.library||scope==='outside'&&group.library||kind&&kind!==group.kind||
      status==='watching'&&!group.watching||status==='paused'&&!group.paused||
      q&&!group.title.toLowerCase().includes(q.trim().toLowerCase())&&Number(q)!==group.id)continue;
    const selected=[];
    for(const row of group.rows){
      if(scope==='attention'&&!group.library&&!row.request&&!row.watchOnly&&!['identity','withdrawn'].includes(row.category))continue;
      if(status==='requested'&&!row.request||status==='unrequested'&&row.request)continue;
      if(episode&&row.number!==Number(episode)){
        if(row.unlisted&&!row.watchOnly&&!row.number)unknownNumbers++;
        continue;
      }
      counts[row.category]=(counts[row.category]??0)+1;
      if(category==='action'?row.action:category==='reviewed'?row.reviewed:category==='combined'?row.combined:category==='all'||row.category===category)selected.push(row);
    }
    if(!selected.length)continue;
    const {rows,...rest}=group;
    const start=Math.min(Math.max(0,Number(offset)|0),25*Math.floor((selected.length-1)/25));
    matches.push({...rest,count:selected.length,range:ranges(selected.map(x=>x.number).filter(Number.isInteger)).slice(0,170),
      ...(Number(expand)===group.id?{details:selected.slice(start,start+25),offset:start}:{})});
  }
  const ratio=x=>x.verified/Math.max(x.total,1);
  matches.sort((a,b)=>(sort==='small'?a.count-b.count:sort==='least'?ratio(a)-ratio(b):sort==='count'?b.count-a.count:sort==='recent'?b.last-a.last:
    sort==='gaps'?ratio(b)-ratio(a):0)||a.title.localeCompare(b.title)||a.id-b.id);
  const pages=Math.max(1,Math.ceil(matches.length/15)),current=Math.min(pages,Math.max(1,Number(page)|0));
  return {unknownNumbers,at:snapshot.at,warning:snapshot.warning,queue:snapshot.queue,counts,page:current,pages,total:matches.length,
    episodes:matches.reduce((s,x)=>s+x.count,0),items:matches.slice((current-1)*15,current*15)};
}

// A short-lived admin snapshot of existing evidence. Never contact providers,
// enqueue work or walk the library when paging through the report.
export function createMediaReconciliation({dbPath,now,today,projectedEvidence,libraryCardIndex,
  resolveReview,reviewTitles=new Map(),title,warning,ready,lifetime}){
  let cache;
  function build(){
    const at=now(),asOf=today(),groups=[];
    const db=new DatabaseSync(dbPath,{readOnly:true,timeout:1000});
    try{
      db.exec('BEGIN');
      const all=sql=>db.prepare(sql).all();
      const schema=new Set(all("SELECT name FROM sqlite_master WHERE type='table'").map(r=>r.name));
      const complete=['acquisition_request_checks','acquisition_target_claims'].every(name=>schema.has(name));
      const {requests,watches,titles}=readRequests(db,complete);
      if(schema.has('acquisition_candidate_decisions')){
        const blocked=new Set(all(`SELECT request_id FROM acquisition_candidate_decisions
          WHERE stage='inspection' GROUP BY request_id
          HAVING min(outcome='release_title_mismatch')=1`).map(x=>x.request_id));
        for(const related of requests.values())for(const r of related)
          if(r.searching&&r.reason==='no_safe_release'&&blocked.has(r.request))r.unverifiedTitles=true;
      }
      const supports=readSources(db,at,lifetime);
      const evidence=new Map(projectedEvidence().map(r=>[r.anidbId,r]));
      const observations=byKey(all('SELECT anidb_id a,episode_id id,state,verified_ms verified,priority,due_ms due,observed_ms observed FROM direct_availability_targets'));
      const positive=byKey(all('SELECT anidb_id a,episode_id id,max(verified_ms) verified,max(components_json IS NOT NULL) multi FROM file_availability_proofs GROUP BY anidb_id,episode_id'));
      const registrations=byKey(all(`SELECT p.anidb_id a,p.episode_id id,count(distinct p.file_id) files,
        count(distinct f.part_id) parts,max(s.observed_ms) seen,
        max(s.state='provisional') provisional, max(s.state='linked') linked
        FROM shoko_inventory_pairs p JOIN shoko_inventory_files s USING(file_id) LEFT JOIN file_availability_proofs f
        ON p.file_id=f.file_id AND p.anidb_id=f.anidb_id AND p.episode_id=f.episode_id GROUP BY p.anidb_id,p.episode_id`));
      if(schema.has('shoko_file_metadata_signatures')){
        const ranges=new Map();
        const observations=schema.has('observed_intervals')?all(`SELECT json_object('ranges',json(o.ranges)) data FROM observed_intervals o
          JOIN shoko_inventory_files f ON f.file_id=o.file_id AND f.updated=o.updated AND f.observed_ms=o.observed_ms
          WHERE f.state='linked' AND NOT EXISTS(SELECT 1 FROM shoko_file_metadata_signatures m WHERE m.file_id=o.file_id AND m.classification_json IS NOT NULL)`):[];
        for(const row of observations.concat(all(`SELECT m.classification_json data FROM shoko_file_metadata_signatures m
          JOIN shoko_inventory_files f USING(file_id) WHERE f.state='linked' AND m.classification_json IS NOT NULL`))){
          for(const [a,id,start,end] of JSON.parse(row.data).ranges??[]){
            const key=coord(a,id);
            if(!ranges.has(key))ranges.set(key,[]);
            ranges.get(key).push([start,end]);
          }
        }
        for(const [key,v] of ranges)if(registrations.has(key)&&registrations.get(key).files===v.length)
          registrations.get(key).coverage=coverageDetails(v);
      }
      const queue={routine:0,priority:0,expiry:0,unknown:0};
      for(const [key,o] of observations){
        if(o.due>at)continue;
        const until=(positive.get(key)?.verified??0)+lifetime;
        if(o.priority)queue.priority++;
        else if(until>at+86400000)queue.routine++;
        else if(until>at)queue.expiry++;
        else queue.unknown++;
      }
      const roster=new Map(all('SELECT anidb_id id,observed_ms observed FROM library_episode_indexes').map(x=>[x.id,x.observed]));
      for(const id of new Set([...roster.keys(),...titles.keys(),...reviewTitles.keys(),...evidence.keys()])){
        const observed=roster.get(id),saved=titles.get(id),watch=[...(watches.get(id)??[])];
        const index=libraryCardIndex(id)??{kind:saved?.kind};
        const item=evidence.get(id),yes=new Set(JSON.parse(item?.ids??'[]'));
        const rows=[],regular=index.regularEpisodes??[],film=index.kind==='movie'&&regular.length>1&&!hasDistinctFilmTitles(regular);
        const edition=film&&filmEditionAvailable(regular,yes);
        const alternateCount=index.alternateIds?.filter(n=>yes.has(n)).length??0;
        // A single alternate on a long series says nothing about its other gaps.
        const companion=alternateCount>0&&(regular.length===1||!regular.some(e=>yes.has(e.id)));
        const verified=regular.filter(e=>yes.has(e.id)).length;
        const ids=new Set(regular.map(e=>e.id));
        const entries=[...regular,...(index.specialEpisodes??[]),
          ...(index.supplementalIds??[]).filter(id=>!ids.has(id)).map(id=>({id,type:'Supplement'})),
          ...(index.alternateIds??[]).filter(id=>!ids.has(id)).map(id=>({id,type:'Other'}))];
        const known=new Set(entries.map(e=>e.id));
        const extra=new Set([...(saved?.ids??[]),...yes,...(reviewTitles.get(id)?.keys()??[])]);
        for(const n of extra)if(!known.has(n))entries.push({id:n,unlisted:true});
        if(!entries.length&&watch.length)entries.push({id:null,watchOnly:true,unlisted:true});
        for(const e of entries){
          const key=coord(id,e.id),review=resolveReview({anidbId:id,episodeId:e.id});
          const related=requests.get(key)??[],request=related.find(x=>x.registration)??related.find(x=>x.processing)??related.find(x=>x.searching)??related[0],registered=registrations.get(key),o=observations.get(key),proof=positive.get(key);
          const special=e.type==='Special',present=yes.has(e.id);
          const sources=present?(review?.sources??[...(supports.get(key)?.values()??[])]):[];
          const category=e.watchOnly?'watch':review?.state==='unknown'?'identity':review?.state==='absent'?'withdrawn':e.unlisted&&!present?
            request?.registration?'registration':request?.processing?'processing':request?.scanning?'checking':request?.searching?'search':'roster':special?'special':e.type==='Supplement'?'supplement':e.type==='Other'?'alternate':classifyMedia({anidbId:id,episode:e,review,present,request,registered,observed:o,asOf,edition,companion});
          const action=(!present&&!!request&&!['future','recap','unaired'].includes(category))||!['watch','future','undated','recap','unaired','verified','edition','special','supplement','alternate'].includes(category);
          rows.push({id:e.id,number:e.number,name:e.title?.slice(0,160),category,action,present,
            reviewed:review?.reason??review?.state,shokoAt:registered?.seen??null,alternates:alternateCount,
            versions:review?.destinations?.length??0,requestCheck:request?.checked??null,
            sources:sources.slice(0,16),requests:related,unlisted:e.unlisted,watchOnly:e.watchOnly,
            files:new Set(sources.map(s=>s.file)).size,priorParts:new Set(sources.map(s=>[s.library,s.rating,s.part].join(':'))).size,
            linked:registered?.files??0,coverage:present||review?undefined:registered?.coverage,
            last:review?.verifiedAtMs??proof?.verified??null,observed:o?.observed??null,
            state:o?.state??null,request:request?.request??null,retry:request?.identification??request?.retry??null,
            due:o?.due??null,combined:review?!!review.grouped||sources.length>1:!!proof?.multi});
        }
        groups.push({id,title:saved?.title||title(id)||'AniDB '+id,kind:index.kind,library:!!item,verified,total:regular.length||null,incomplete:entries.some(e=>e.unlisted),watch,
          last:item?.lastVerifiedMs??0,observed,watching:watch.some(([,p])=>!p),paused:watch.some(([,p])=>!!p),rows});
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
