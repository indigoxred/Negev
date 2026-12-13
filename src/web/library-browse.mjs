// Sort only verified titles. Re-verification time is never an addition date.
export function libraryBrowse({evidence, formats, coverage, title, afterAnidbId, limit, sort, filter}) {
  const rows = evidence.map(row=>({...row,title:title(row.anidbId),format:formats.get(row.anidbId)}));
  const compare = new Intl.Collator('en',{numeric:true,sensitivity:'base'});
  if (sort!=='id') rows.sort((a,b)=>
    (sort==='recent' ? (b.addedMs??0)-(a.addedMs??0) : 0) ||
    compare.compare(a.title,b.title) || a.anidbId-b.anidbId);
  let start=0;
  if (afterAnidbId) {
    start=rows.findIndex(row=>row.anidbId===afterAnidbId)+1;
    if (!start) throw Error('Library changed during pagination');
  }
  const items=[];
  for (const row of rows.slice(start)) {
    const {anidbId,format,ids,lastVerifiedMs,addedMs}=row;
    const type=format?.type;
    if ((filter==='ova'||filter==='ona') && type!==filter.toUpperCase()) continue;
    if (filter==='airing' && !['ONGOING','RELEASING'].includes(format?.releaseStatus)) continue;
    const verifiedIds=new Set(JSON.parse(ids));
    const c=coverage(anidbId,verifiedIds);
    if (filter==='film' && c?.kind!=='movie' || filter==='series' && c?.kind!=='series') continue;
    if (filter==='complete'||filter==='partial') {
      if(!c?.total)continue;
      const complete=c.kind==='movie' && !c.filmCollection ? c.filmAvailable :
        c.verified===c.total && !(c.declaredTotal>c.total) && !c.legacyRoster;
      if ((filter==='complete')!==Boolean(complete))continue;
    }
    if (items.length===limit) return {items,nextAfterAnidbId:items.at(-1).anidbId};
    items.push({anidbId,verifiedEpisodeCount:verifiedIds.size,lastVerifiedMs,addedMs,regularCoverage:c});
  }
  return {items,nextAfterAnidbId:null};
}
