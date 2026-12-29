import {parsePartialDate} from '../catalogue/infer-release-state.mjs';
import { collectAniDbDetail } from '../catalogue/collect-detail.mjs';

// A contiguous filename run alone cannot establish a sequel offset. Walk a
// bounded, unambiguous prequel chain and count regular episodes only. AniDB
// registration is deliberately not required. Unknown ancestry is no proof.
export async function verifyAbsoluteNumberingScope({ anidbId, offset,
  readRelatedTitles, loadDetail, related, successor, family } = {}) {
  const unknown = reason => ({ state: 'unverified', ...(reason ? { reason } : {}) });
  const providerUnavailable = result => ['unavailable', 'detail_pending'].includes(result?.state) ||
    result?.state === 'held' && ['provider_unavailable', 'metadata_reader_busy',
      'detail_unavailable', 'related_title_unavailable'].includes(result.reason);
  if (!Number.isSafeInteger(anidbId) || anidbId < 1 ||
      !Number.isSafeInteger(offset) || offset < 1 || offset > 10000 ||
      typeof readRelatedTitles !== 'function' || typeof loadDetail !== 'function') return unknown();
  const dated=detail=>parsePartialDate(detail.airDate,true)&&parsePartialDate(detail.endDate,true)&&
    detail.airDate<=detail.endDate&&detail.episodes.filter(e=>e.type==='Episode').every(e=>
      parsePartialDate(e.airDate,true)&&e.airDate>=detail.airDate&&e.airDate<=detail.endDate);
  if(successor&&!dated(successor))return unknown();
  const episodeIds=new Set(successor?.episodes?.map(e=>e.id));
  const seen = new Set([anidbId]); let current = anidbId, total = 0;
  for (let depth = 0; depth <= 4; depth++) {
    let relations;
    try { relations = depth === 0 && related ? related :
      await readRelatedTitles({ anidbId: current, includeIndirect: false }); }
    catch { return unknown('provider_unavailable'); }
    if (providerUnavailable(relations)) return unknown('provider_unavailable');
    if (relations?.state !== 'related_titles' || relations.anidbId !== current ||
        !Array.isArray(relations.items) || relations.items.length > 50) return unknown();
    if(successor && relations.items.some(r=>!r?.relation||/side[ _-]?story|alternative/i.test(r.relation)))return unknown();
    const prequels = relations.items.filter(x => x.relation?.toLowerCase() === 'prequel');
    if (!prequels.length) return total === offset ? { state: 'scope_confirmed', offset,
      basis: 'regular_prequel_chain', prequelIds: [...seen].slice(1) } : unknown();
    if (depth === 4 || prequels.length !== 1) return unknown();
    const id = prequels[0].anidbId;
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) return unknown();
    let detailProviderUnavailable = false;
    const detail = await collectAniDbDetail({ anidbId: id, loadPage: async input => {
      try {
        const result = await loadDetail(input);
        if (providerUnavailable(result)) detailProviderUnavailable = true;
        return result;
      } catch { detailProviderUnavailable = true; throw Error('Prequel provider unavailable'); }
    } });
    if (detail.state !== 'details' || detail.kind !== 'series') {
      return unknown(detailProviderUnavailable || providerUnavailable(detail) ? 'provider_unavailable' : undefined);
    }
    const regular = detail.episodes.filter(x => x.type === 'Episode').sort((a,b)=>a.number-b.number);
    if (!regular.length || !regular.every((x,i)=>x.number===i+1)) return unknown();
    // Mixed-folder packs need independent, ordered broadcast rosters.
    if(successor){
      if(!family?.(detail,prequels[0])||detail.episodeCount!==regular.length||
          !['TV','TV Series'].includes(detail.format)||!dated(detail)||
          detail.endDate>=successor.airDate||regular.some(e=>e.editionAlias)||
          detail.episodes.some(e=>episodeIds.has(e.id)))return unknown();
      for(const e of detail.episodes)episodeIds.add(e.id);
      successor=detail;
    }
    total += regular.length;
    if (total > offset) return unknown();
    seen.add(id); current = id;
  }
  return unknown();
}

// A split external season is usable only when the entire default order
// joins one-to-one to complete, dated local regular rosters. A related
// title or a side story by itself never contributes an offset.
export async function broadcastScope({read,detail,current,offset,uniqueArc,prior,requested,requiredPrior=[]}){
  if(!Number.isSafeInteger(offset)||offset<1||typeof uniqueArc!=='function')return false;
  const order=await checkedOrder({read,detail,current,offset,uniqueArc,prior,requested});
  return Boolean(order) && requiredPrior.every(id=>id!==detail.anidbId &&
    order.some(row=>row.CrossReferences[0].AnidbAnimeID===id));
}
async function checkedOrder({read,detail,current,offset,uniqueArc,prior,requested}){
  const valid=n=>Number.isSafeInteger(n)&&n>0;
  const pageSize=500;
  const pages=async(path,total)=>{
    const rows=[];
    for(let page=1;page<=2;page++){
      const data=await read(path+'&pageSize='+pageSize+'&page='+page);
      if(!valid(data?.Total)||data.Total>1000||!Array.isArray(data.List)||
         data.Total!==(total??data.Total)||data.List.length!==Math.min(pageSize,data.Total-rows.length))return;
      rows.push(...data.List);
      total=data.Total;
      if(rows.length===total)return rows;
    }
  };
  const active=(row,id)=>{
    const options=row?.Ordering;
    if(row?.AlternateOrderingID!==String(id)||!Array.isArray(options))return;
    const selected=options.filter(o=>o.InUse||o.IsPreferred||o.IsDefault);
    const [o]=selected;
    if(selected.length===1&&o.InUse===true&&o.IsPreferred===true&&o.IsDefault===true&&o.OrderingID===String(id))return o;
  };
  try{
    const aid=detail.anidbId;
    if(!valid(aid)||!valid(prior)||!current.length||!requested?.length||requested.some(id=>!current.some(e=>e.id===id)))return false;
    const series=await read('Series/AniDB/'+aid+'/Series');
    const ids=series?.IDs?.TMDB?.Show;
    if(series?.IDs?.AniDB!==aid||!Array.isArray(ids)||ids.length!==1||!valid(ids[0]))return false;
    const id=ids[0],path='TMDB/Show/'+id;
    const show=await read(path+'?include=Ordering');
    if(show?.ID!==id||!active(show,id)||show.HiddenEpisodeCount!==0||!valid(show.SeasonCount)||
       !valid(show.EpisodeCount)||show.EpisodeCount>1000)return false;
    const list=await pages(path+'/Episode?include=Ordering,CrossReferences&includeHidden=true',show.EpisodeCount);
    if(!list||new Set(list.map(e=>e.ID)).size!==list.length||
       list.some(e=>e.ShowID!==id||!valid(e.ID)||e.IsHidden!==false||
         !Number.isSafeInteger(e.SeasonNumber)||e.SeasonNumber<0))return false;
    const ordered=list.filter(e=>e.SeasonNumber>0).sort((a,b)=>a.SeasonNumber-b.SeasonNumber||a.EpisodeNumber-b.EpisodeNumber);
    if(offset!==undefined ? ordered.length!==offset+current.length :
       ordered.length<=50 || ordered.length<=current.length)return false;
    const groups=new Map(),seen=new Set();
    let season=0,number=0,last=0,date='';
    for(const row of ordered){
      const order=active(row,id);
      if(!order||order.SeasonNumber!==row.SeasonNumber||order.EpisodeNumber!==row.EpisodeNumber)return false;
      if(row.SeasonNumber!==season){if(row.SeasonNumber!==++season)return false;number=0;}
      if(row.EpisodeNumber!==++number||!parsePartialDate(row.AiredAt,true)||row.AiredAt<date||
         !Array.isArray(row.CrossReferences)||row.CrossReferences.length!==1)return false;
      date=row.AiredAt;
      const [ref]=row.CrossReferences,anime=ref.AnidbAnimeID,eid=ref.AnidbEpisodeID;
      if(!valid(anime)||!valid(eid)||seen.has(eid)||ref.Index!==0||ref.TmdbShowID!==id||ref.TmdbEpisodeID!==row.ID||
         !['DateMatches','DateAndTitleMatches','DateAndTitleKindaMatches'].includes(ref.Rating))return false;
      if(!groups.has(anime))groups.set(anime,[]);
      else if(last!==anime)return false;
      groups.get(anime).push({eid,date});last=anime;seen.add(eid);
    }
    if(season!==show.SeasonCount||last!==aid||groups.size>10||[...groups.keys()].at(-2)!==prior||
       groups.get(aid).length!==current.length||list.some(e=>!e.SeasonNumber&&
       (!Array.isArray(e.CrossReferences)||e.CrossReferences.some(r=>!valid(r?.AnidbEpisodeID)||seen.has(r.AnidbEpisodeID)))))return false;
    let localDate='';
    for(const [anime,linked] of groups){
      if(anime!==aid&&uniqueArc&&!uniqueArc(anime))return false;
      const roster=await pages('Series/AniDB/'+anime+'/Episode?includeMissing=true&includeUnaired=true&includeHidden=true&type=Episode',linked.length);
      if(!roster)return false;
      roster.sort((a,b)=>a.EpisodeNumber-b.EpisodeNumber);
      for(const [i,r] of roster.entries()){
        const x=linked[i];
        if(r.AnimeID!==anime||r.Type!=='Episode'||r.ID!==x.eid||r.EpisodeNumber!==i+1||
           !parsePartialDate(r.AirDate,true)||r.AirDate<localDate||![0,86400000].includes(Date.parse(r.AirDate)-Date.parse(x.date)))return false;
        localDate=r.AirDate;
        if(anime===aid&&(current[i].id!==x.eid||current[i].airDate!==r.AirDate||requested.includes(x.eid)&&x.date!==r.AirDate))return false;
      }
    }
    return ordered;
  }catch{return false}
}

// Query evidence is separate from file evidence. Only the planner above can
// verify a folder. Derive a search coordinate from a full ordering without
// asserting that any release uses it.
export async function broadcastSearchEnd({read,detail,current,prior,requested,exactDates,priorIds}){
  const order=await checkedOrder({read,detail,current,prior,requested});
  if(order && priorIds)for(const row of order.slice(0,-current.length))priorIds.add(row.CrossReferences[0].AnidbAnimeID);
  if(order && exactDates){
    for(const [i,row] of order.slice(-current.length).entries()){
      if(current[i].airDate===row.AiredAt)exactDates.add(current[i].id);
    }
  }
  return order?.length;
}
