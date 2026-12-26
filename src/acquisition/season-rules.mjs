import { parsePartialDate } from '../catalogue/infer-release-state.mjs';

export function seasonRules(request,detail,state,today) {
  if(state!=='completed'||request.kind!=='series'||request.linkedExtraWork||
     !['TV','TV Series'].includes(detail.format))return null;
  const rows=detail.episodes.filter(e=>e.type==='Episode');
  if(!request.episodeIds.every(id=>rows.some(e=>e.id===id))||
     (detail.episodeCount??rows.length)<2)return null;
  const end=parsePartialDate(detail.endDate)?.last ??
    (rows.length===detail.episodeCount && rows.every(e=>parsePartialDate(e.airDate,true))
      ? rows.map(e=>e.airDate).sort().at(-1):null);
  const cutoff=String(Number(today.slice(0,4))-3)+today.slice(4);
  return {older:!!end&&end<cutoff};
}
