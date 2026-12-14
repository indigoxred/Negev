import { makeReleaseActions } from './release-dialog.mjs';
import { requestFailureMessage, savedRequestMessage } from './request-feedback.mjs';
import { filmEntryRequestState, installmentRequestState } from './season-availability-presentation.mjs';
import { completeFilmComponentGroups, hasDistinctFilmTitles, playableFilmEdition } from './film-editions.mjs';
import { requestRoute } from './consumer-route.mjs';

export function createInstallmentRequestControls(view) {
  const { api, currentAcquisitionNotice, data, detailActionRow, earlyRequest, element, isCurrentDetail, item, loadRequests, message, openPreviewReleaseRequests, openSavedReleaseRequests, pager, panel, refreshTrackingAfterRequest, related, relatedHeading, requestKeys, state } = view;
  const requestAction = element('section', undefined, 'request-action');
  requestAction.append(element('h2', 'Request this installment'));
  panel.insertBefore(requestAction, relatedHeading);
  const requestStatus = element('p', '', 'muted request-feedback');
  requestStatus.setAttribute('role', 'status');
  const viewRequest = element('a', 'View in My Requests →',
    'text-link request-receipt-link');
  viewRequest.href = '#/requests';
  viewRequest.hidden = true;
  const requestLabel = () => view.filmChoiceSelect?.value ? 'Request selected film'
    : playableFilmEdition(pager.episodes, pager.nextPage).length ? 'Other versions and parts' : 'Request film';
  const button = element('button', requestLabel(), 'primary');
  const filmEntries = () => pager.episodes.filter((episode) => episode.type === 'Episode');
  const initialEntries = filmEntries();
  const singleEdition = initialEntries.length === 1 || completeFilmComponentGroups(initialEntries)
    .some(ids => ids.length === initialEntries.length);
  const needsFilmChoice = !singleEdition || pager.nextPage !== null;
  if (needsFilmChoice) requestAction.append(element('p', 'Choose one main film entry.', 'muted'));
  const stateFor = selectedId => filmEntryRequestState({
    episodes: pager.episodes, nextPage: pager.nextPage, requestsOpen: data.requestsOpen,
    selectedId,
  });
  const filmEntryState = () => {
    if (needsFilmChoice) return stateFor(Number(view.filmChoiceSelect?.value));
    if (data.requestsOpen === false) return 'requests_closed';
    if (initialEntries.length === 1) return stateFor(initialEntries[0].id);
    return installmentRequestState({ kind: 'movie', episodes: pager.episodes, nextPage: pager.nextPage });
  };
  const allAvailable = () => needsFilmChoice
    ? pager.nextPage === null && filmEntries().length > 0 &&
      filmEntries().every(episode => episode.availability === 'available')
    : filmEntryState() === 'already_available';
  let requestSaving = false;
  let requestSaved = false;
  let pendingReview=null;
  const reviewSaved=element('button','Review saved request','quiet');reviewSaved.type='button';reviewSaved.hidden=true;
  function deliverReview(){
    if(!isCurrentDetail()||!state.releaseSearch||!pendingReview||requestSaving)return;
    const job=pendingReview;pendingReview=null;reviewSaved.hidden=true;void openSavedReleaseRequests([job],'auto');
  }
  reviewSaved.addEventListener('click',deliverReview);requestAction.append(reviewSaved);
  let reviewingRequest = earlyRequest?.dataset.reviewing === 'true';
  const requestReview = element('div', undefined, 'request-review');
  requestReview.hidden = !reviewingRequest;
  requestReview.append(element('strong', 'Review your request'));
  const reviewSummary = element('p', `${data.title || item.title} · one film entry`);
  requestReview.append(reviewSummary);
  let filmReleaseMode='auto_review';
  const filmReleasePicker={value:()=>state.releaseSearch?filmReleaseMode:'auto'};
  const filmPopup=element('dialog',undefined,'season-request-dialog release-request-submenu');
  let filmActions=null,filmClose=null;
  const filmFeedback=element('p','','muted');filmFeedback.setAttribute('role','status');
  const automaticRequest=element('button','Save automatic request','primary');
  automaticRequest.type='button';
  automaticRequest.addEventListener('click',()=>{filmReleaseMode='auto';reviewingRequest=true;button.click();});
  if(filmPopup){
    filmPopup.setAttribute('aria-label','Request Movie');
    related.openSeasonDialog=filmPopup;
    const heading=element('div',undefined,'season-request-popup-heading');
    const close=element('button','Cancel','quiet');filmClose=close;close.addEventListener('click',()=>{if(!requestSaving)filmPopup.close();});
    heading.append(element('h2','Request Movie'),close);
    filmPopup.append(heading,element('p',data.title||item.title));
    filmActions=makeReleaseActions(element,{
      onAuto:()=>{if(requestSaving)return;if(!state.releaseSearch){filmFeedback.textContent='Release search is unavailable. You can still save an automatic request.';return;}filmReleaseMode='auto_review';reviewingRequest=true;button.click();},
      onManual:()=>{if(requestSaving)return;if(!state.releaseSearch){filmFeedback.textContent='Release search is unavailable. You can still save an automatic request.';return;}filmReleaseMode='manual';reviewingRequest=true;button.click();}});
    filmPopup.append(filmActions.element,automaticRequest,filmFeedback);requestAction.append(filmPopup);
    filmPopup.addEventListener('cancel',event=>{if(requestSaving)event.preventDefault();});
    filmPopup.addEventListener('close',()=>{reviewingRequest=false;requestReview.hidden=true;if(!requestSaved){requestStatus.textContent='';view.refreshRequestAction();}});
  }
  requestReview.append(element('p',
    'You can cancel the saved request until Negev starts processing a release. Cancellation does not remove files.',
    'muted'));
  const cancelReview = element('button', 'Cancel', 'quiet');
  cancelReview.type = 'button';
  cancelReview.addEventListener('click', () => {
    reviewingRequest = false;
    requestReview.hidden = true;
    requestStatus.textContent = '';
    view.refreshRequestAction();
  });
  requestReview.append(cancelReview);
  const filmOptionIds = new Set();
  const choiceStatus = element('p', '', 'muted');
  choiceStatus.setAttribute('role', 'status');
  const syncChoices = () => {
    if (!view.filmChoiceSelect) return;
    for (const episode of filmEntries()) {
      if (filmOptionIds.has(episode.id)) continue;
      const option = element('option', episode.title || `Film entry ${episode.number}`);
      if (episode.requestEligible === false && episode.availability !== 'available') {
        option.textContent += episode.releaseHold === 'selected_extra_not_released' ? ' · Upcoming' : ' · Release date unknown';
      }
      option.value = String(episode.id);
      view.filmChoiceSelect.append(option);
      filmOptionIds.add(episode.id);
    }
  };
  view.refreshRequestAction = () => {
    if (requestSaving || requestSaved) return;
    syncChoices();
    const blocked = allAvailable();
    const filmState = filmEntryState();
    const filmBlocked = filmState === 'requests_closed' || filmState === 'no_entries';
    button.disabled = blocked || filmBlocked || (!needsFilmChoice && ['date_unknown','upcoming'].includes(filmState));
    const cannotSave = filmState !== 'requestable';
    if(filmActions){filmActions.auto.disabled=cannotSave;filmActions.manual.disabled=cannotSave;}
    automaticRequest.disabled = cannotSave;
    choiceStatus.textContent = filmState === 'upcoming' ? 'This film has not been released yet.'
      : filmState === 'date_unknown' ? 'Requests open when the release date is confirmed.'
      : !needsFilmChoice ? '' : filmState === 'already_available'
      ? 'This film entry is already playable in Plex.'
      : filmState === 'entry_unavailable' ? 'Choose one main film entry.' : '';
    choiceStatus.hidden = choiceStatus.textContent === '';
    button.textContent = !needsFilmChoice && filmState==='date_unknown' ? 'Release date unknown'
      : !needsFilmChoice && filmState==='upcoming' ? 'Film not yet released' : blocked ? 'Already available' : filmState === 'requests_closed'
      ? 'Requests not open' : filmState === 'no_entries' ? 'Film entry unavailable' :
      reviewingRequest ? 'Confirm request' : requestLabel();
    if (blocked) requestStatus.textContent = 'This installment is already verified in Negev’s Library.';
    else if (requestStatus.textContent === 'This installment is already verified in Negev’s Library.') {
      requestStatus.textContent = '';
    }
  };
  let filmChoice;
  if (needsFilmChoice) {
    filmChoice = element('div', undefined, 'film-request-choice');
    filmChoice.hidden = true;
    const collection = pager.nextPage === null && hasDistinctFilmTitles(initialEntries);
    const label = element('label', collection ? 'Choose a film' : 'Choose the film version or part');
    view.filmChoiceSelect = element('select');
    if (view.filmChoiceSelect.dataset) view.filmChoiceSelect.dataset.entryPicker='edition';
    view.filmChoiceSelect.addEventListener('change', () => {
      reviewingRequest = false;
      requestReview.hidden = true;
      requestStatus.textContent = '';
      filmFeedback.textContent = '';
      view.refreshRequestAction();
    });
    const placeholder = element('option', 'Select a main film entry');
    placeholder.value = '';
    view.filmChoiceSelect.append(placeholder);
    label.append(view.filmChoiceSelect);
    filmChoice.append(label, choiceStatus);
    if (pager.nextPage !== null) filmChoice.append(element('p',
      'More film entries may be listed under Film entries and extras below.', 'muted'));
    if(filmPopup)filmPopup.insertBefore(filmChoice,filmActions.element);else requestAction.append(filmChoice);
  }
  view.refreshRequestAction();
  button.addEventListener('click', async () => {
    if (allAvailable() || requestSaving || requestSaved || !isCurrentDetail()) return;
    const filmState = filmEntryState();
    if (['requests_closed', 'no_entries'].includes(filmState)) return;
    if((state.releaseSearch||needsFilmChoice)&&filmPopup&&!filmPopup.open){
      if(filmChoice)filmChoice.hidden=false;
      filmPopup.showModal();return;
    }
    if (filmState !== 'requestable') {
      const feedback = filmState === 'already_available' ? 'This film entry is already playable in Plex.' :
        'Choose one main film entry.';
      if (filmPopup?.open) filmFeedback.textContent = feedback;
      else requestStatus.textContent = feedback;
      view.filmChoiceSelect?.focus();
      return;
    }
    if (!reviewingRequest) {
      if (needsFilmChoice) {
        const selectedFilm = pager.episodes.find((episode) =>
          String(episode.id) === view.filmChoiceSelect.value);
        reviewSummary.textContent = `${data.title || item.title} · ` +
          `main film entry ${selectedFilm?.number ?? '?'}${selectedFilm?.title ? ` · ${selectedFilm.title}` : ''}`;
      }
      reviewingRequest = true;
      requestReview.hidden = false;
      button.textContent = 'Confirm request';
      requestStatus.textContent = 'Review this installment, then confirm.';
      return;
    }
    const submittedMode=state.releaseSearch?filmReleaseMode:'auto';
    if(submittedMode==='manual'){
      const selectedFilmId=needsFilmChoice?Number(view.filmChoiceSelect.value):null;
      const keyScope={userId:state.user.id,anidbId:item.anidbId,
        ...(selectedFilmId?{selection:'film-entry-'+selectedFilmId}:{})};
      const requestKey = requestKeys.pending(keyScope);
      filmPopup?.close();
      await openPreviewReleaseRequests([{title:data.title||item.title,englishTitle:data.englishTitle||item.englishTitle,
        body:{anidbId:item.anidbId,scope:selectedFilmId?'episodes':'installment',
          ...(selectedFilmId?{episodeIds:[selectedFilmId]}:{}),requestKey},
        saved:result=>{requestKeys.saved(keyScope, requestKey);if(!isCurrentDetail())return;requestSaved=true;reviewingRequest=false;requestReview.hidden=true;
          button.textContent='Requested';button.disabled=true;requestStatus.textContent=savedRequestMessage(result);
          if(Number.isSafeInteger(result.requestId)&&result.requestId>0)viewRequest.href=requestRoute(result.requestId);
          viewRequest.hidden=false;}}]);
      return;
    }
    requestSaving = true;
    if (requestAction.dataset) requestAction.dataset.saving='true';
    if(filmActions){filmActions.auto.disabled=true;filmActions.manual.disabled=true;filmClose.disabled=true;filmFeedback.textContent='Saving request…';}
    if (view.filmChoiceSelect) view.filmChoiceSelect.disabled = true;
    button.disabled = true;
    button.textContent = 'Saving request…';
    requestStatus.textContent = 'Saving your request…';
    const selectedFilmId = needsFilmChoice ? Number(view.filmChoiceSelect.value) : null;
    const scope = { userId: state.user.id, anidbId: item.anidbId,
      ...(selectedFilmId ? { selection: `film-entry-${selectedFilmId}` } : {}) };
    try {
      const requestKey = requestKeys.pending(scope);
      const saved = await api('/api/requests', { method: 'POST', body: JSON.stringify({
        anidbId: item.anidbId,
        scope: selectedFilmId ? 'episodes' : 'installment',
        ...(selectedFilmId ? { episodeIds: [selectedFilmId] } : {}), requestKey,
        ...(submittedMode==='auto'?{}:{releaseMode:submittedMode}),
      }) });
      requestKeys.saved(scope, requestKey);
      if (!isCurrentDetail()) return;
      refreshTrackingAfterRequest();
      requestSaved = true;
      reviewingRequest = false;
      requestReview.hidden = true;
      button.textContent = 'Requested';
      requestStatus.textContent = savedRequestMessage(saved);
      filmPopup?.close();
      const reviewDue = saved.autoReviewPending === true ||
        saved.autoReviewPending === undefined && saved.created !== false;
      if(submittedMode==='auto_review'&&reviewDue&&saved.targetIds?.length!==0&&Number.isSafeInteger(saved.requestId))pendingReview={requestId:saved.requestId,title:data.title||item.title,englishTitle:data.englishTitle||item.englishTitle};
      if (Number.isSafeInteger(saved.requestId) && saved.requestId > 0) {
        viewRequest.href = requestRoute(saved.requestId);
      }
      viewRequest.hidden = false;
      message(saved.state === 'pending'
        ? 'Request saved. Follow it under My Requests.'
        : `Request #${saved.requestId} saved. ${currentAcquisitionNotice()}`);
      loadRequests();
      requestSaving=false;
      if (requestAction.dataset) delete requestAction.dataset.saving;
      deliverReview();reviewSaved.hidden=!state.releaseSearch||!pendingReview;
    } catch (error) {
      const feedback = requestFailureMessage(error);
      filmFeedback.textContent=feedback;if(filmClose)filmClose.disabled=false;
      requestStatus.textContent = feedback;
      message(feedback, true);
      requestSaving = false;
      if (requestAction.dataset) delete requestAction.dataset.saving;
      if (view.filmChoiceSelect) view.filmChoiceSelect.disabled = false;
      view.refreshRequestAction();
    }
  });
  requestAction.append(requestReview, detailActionRow(button), requestStatus, viewRequest);
  const refreshCapabilities=()=>{
    reviewSaved.hidden=!state.releaseSearch||!pendingReview;reviewSaved.disabled=requestSaving;
    filmActions.element.hidden=filmActions.auto.hidden=filmActions.manual.hidden=!state.releaseSearch;
    automaticRequest.hidden=state.releaseSearch;
    if(!state.releaseSearch&&filmPopup.open)filmFeedback.textContent='Release search is unavailable. You can still save an automatic request.';
    view.refreshRequestAction();
  };
  refreshCapabilities();
  return {refreshCapabilities};
}
