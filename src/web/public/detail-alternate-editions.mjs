import { requestFailureMessage, savedRequestMessage } from './request-feedback.mjs';

export function createAlternateEditionRequests({data,state,element,isCurrentDetail,requestKeys,api,
  openPreviewReleaseRequests,loadRequests}) {
  const editions=data.alternateEditions;
  if (!Array.isArray(editions) || editions.length===0) return null;
  const section=element('details',undefined,'request-action');
  const label=element('label','Edition');
  const select=element('select');
  label.append(select);
  const blank=element('option','Choose an edition');
  blank.value='';
  select.append(blank);
  for (const [i,edition] of editions.entries()) {
    const option=element('option',edition.label+' · '+edition.verified+'/'+edition.episodeIds.length+' playable');
    option.value=String(i);
    select.append(option);
  }
  const actions=element('div',undefined,'release-mode-actions');
  const auto=element('button','Auto-Pick');
  const manual=element('button','Manual Pick');
  auto.type=manual.type='button';
  actions.append(auto,manual);
  const feedback=element('p','','request-feedback');
  feedback.setAttribute('role','status');
  const selected=()=>select.value==='' ? null : editions[Number(select.value)];
  let saving=false;
  const saved=new Set();
  const refresh=()=>{
    const edition=selected();
    const closed=!state.user || data.requestsOpen===false;
    select.disabled=saving;
    auto.disabled=manual.disabled=closed || saving || !edition ||
      edition.verified===edition.episodeIds.length || saved.has(edition);
    manual.hidden=!state.releaseSearch;
  };
  const save=async mode=>{
    if (auto.disabled || !isCurrentDetail() || mode==='manual' && !state.releaseSearch) return;
    const edition=selected();
    const userId=state.user.id;
    const selection='series-edition-'+edition.episodeIds.join('-');
    const keyScope={userId,anidbId:data.anidbId,selection};
    const requestKey=requestKeys.pending(keyScope);
    const current=()=>isCurrentDetail() && state.user?.id===userId;
    const body={anidbId:data.anidbId,scope:'episodes',episodeIds:edition.episodeIds,requestKey};
    const finish=result=>{
      requestKeys.saved(keyScope,requestKey);
      if (!current()) return;
      saved.add(edition);
      feedback.textContent=savedRequestMessage(result);
      loadRequests();
      refresh();
    };
    saving=true;
    refresh();
    try {
      if (mode==='manual') await openPreviewReleaseRequests([{title:data.title,
        englishTitle:data.englishTitle,body,saved:finish}]);
      else finish(await api('/api/requests',{method:'POST',body:JSON.stringify(body)}));
    } catch (error) {
      if (current()) {
        requestKeys.rejected(keyScope,error,requestKey);
        feedback.textContent=requestFailureMessage(error);
      }
    } finally {
      saving=false;
      if (current()) refresh();
    }
  };
  select.addEventListener('change',()=>{
    feedback.textContent='';
    refresh();
  });
  auto.addEventListener('click',()=>save('auto'));
  manual.addEventListener('click',()=>save('manual'));
  section.append(element('summary','Alternate editions'),label,actions,feedback);
  refresh();
  return {element:section,refresh};
}
