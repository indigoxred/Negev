import {needsProgressReview, requestHasPendingAcquisition, requestNeedsReleaseChoice} from './request-progress-text.mjs';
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
    case 'registration':return !cancelled&&!ready&&(p.awaitingLibrary===true||['import_identity_waiting','identifying','identification_review'].includes(p.state));
    case 'attention':return !cancelled&&!ready&&(p.reviewRequired||needsProgressReview(p));
    case 'downloading':return !cancelled&&p.transfer?.transferState==='active';
    case 'processing':return !cancelled&&!ready&&(/private|import|identif|identity/.test(p.state)||p.completionChecking||p.awaitingLibrary===true);
    case 'pending':return requestHasPendingAcquisition(item);
    default:return true;
  }
}
