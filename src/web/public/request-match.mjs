import {requestHasPendingAcquisition, requestNeedsReleaseChoice} from './request-progress-text.mjs';
export function matchesRequest(item,filter){
  if(!filter)return true;
  const {query,mode,stage}=filter;
  const p=item.progress??{};
  if (stage && item.archived && stage !== 'cancelled') return false;
  if (query && /^#?\d+$/.test(query) && String(item.id) !== query.replace(/^#/,'')) return false;
  if(query&&![item.title,item.englishTitle,'#'+item.id].some(t=>t?.toLowerCase().includes(query)))return false;
  if(mode&&(item.metadataHidden||(item.releaseSelection?.mode??'auto')!==mode))return false;
  const cancelled=item.status==='cancelled';
  const ready=p.targetCount>0&&p.publicAvailability==='verified_recently'&&p.publicVerifiedTargets===p.targetCount;
  switch(stage){
    case 'paused':return !!item.monitoring?.paused;
    case 'cancelled':return cancelled;
    case 'ready':return !cancelled&&ready;
    case 'selection':return !cancelled&&requestNeedsReleaseChoice(item);
    case 'registration':return !cancelled&&p.state==='import_identity_waiting';
    case 'attention':return !cancelled&&(p.reviewRequired||p.state==='review_needed');
    case 'downloading':return !cancelled&&p.transfer?.transferState==='active';
    case 'processing':return !cancelled&&!ready&&(/private|import|identity/.test(p.state)||p.completionChecking);
    case 'pending':return requestHasPendingAcquisition(item) && !(item.monitorFuture && !item.watchClosed && (p.targetCount ?? item.episodeIds?.length) === 0);
    default:return true;
  }
}
