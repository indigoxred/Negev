import { canOpenSeasonRequest, seasonRequestStatus, seasonSelectionSummary, seasonSelectionScope, seasonTriggerPresentation } from './season-request-selection.mjs';
import { isSavedRequestReceipt, requestFailureMessage } from './request-feedback.mjs';
import { episodeRequestLabel } from './detail-episode-rows.mjs';
import { requestRoute } from './consumer-route.mjs';
import { createSeasonExtrasControls } from './season-extras-controller.mjs';

// These are the signed-in member's active requests. Only a complete regular
// roster can establish that another season submission has nothing to add.
function savedSeason(detail) {
  const regular = detail?.episodes?.filter(ep => ep.type === 'Episode') ?? [];
  const gaps = regular.filter(ep => ep.availability !== 'available');
  const saved = gaps.map(ep => ep.existingRequest?.requestId)
    .filter(id => Number.isSafeInteger(id) && id > 0);
  if (!saved.length) return null;
  const ids = new Set(saved);
  const [id] = ids;
  const season = detail.regularSeason;
  const listed = detail.regularEpisodeGaps?.all;
  const numbers = new Set(gaps.map(ep => ep.number));
  const covered = detail.nextPage === null && detail.monitorFuture === false &&
    !['airing','upcoming'].includes(detail.releaseState) &&
    regular.length === season?.total && regular.length - gaps.length === season.verified &&
    !(detail.episodeCount > regular.length) && saved.length === gaps.length &&
    regular.every(ep => Number.isSafeInteger(ep.id) && ep.id > 0 &&
      Number.isSafeInteger(ep.number) && ep.number > 0) &&
    (listed == null || Array.isArray(listed) && listed.length === numbers.size &&
      new Set(listed).size === numbers.size && listed.every(n => numbers.has(n))) &&
    new Set(regular.map(ep => ep.number)).size === regular.length &&
    new Set(regular.map(ep => ep.id)).size === regular.length;
  return { covered, href: ids.size === 1 ? requestRoute(id) : '#/requests',
    label: ids.size === 1 ? 'View request #' + id : 'View saved requests' };
}

// The detail view supplies live adapters for paging and related-title progress.
export function createSeriesRequestController(detailView) {
  const { data, pager, item, notReleased, panel, detailActionRow, relatedHeading, loadRelated, family, relatedDetails, isCurrentDetail, element, document, state, makeReleaseActions, titleLabel, preferredDisplayTitle, requestKeys, sessionResponses, api, refreshTrackingAfterRequest, loadRequests, openPreviewReleaseRequests, openSavedReleaseRequests } = detailView;
  const availableButton = element('button', 'Already available',
    'primary season-already-available');
  availableButton.type = 'button';
  availableButton.disabled = true;
  availableButton.hidden = true;
  const missingTrigger = element('button', 'Review missing episodes', 'primary missing-review');
  missingTrigger.type = 'button';
  missingTrigger.hidden = true;
  const reviewList = element('ul', undefined, 'episode-entries missing-review-list');
  reviewList.hidden = true;
  let reviewOnly = false;
  function showMissing(current, numbers) {
    const byNumber = new Map();
    for (const ep of pager.episodes) {
      if (ep.type !== 'Episode') continue;
      byNumber.set(ep.number, byNumber.has(ep.number) ? null : ep);
    }
    const controls = new Map([...reviewList.children].map(row=>[row.dataset.number,row]));
    for (const number of numbers) {
      const ep = byNumber.get(number);
      const membership = ep?.existingRequest;
      const text = !ep ? 'View episode details' : membership ?
        episodeRequestLabel(membership.state) : 'Outside your current request';
      const key=String(number);
      const previous=controls.get(key);
      controls.delete(key);
      const signature=JSON.stringify([ep?.id,membership?.requestId,text]);
      if(previous?.dataset.signature===signature)continue;
      const row=element('li',undefined,'episode-entry');
      row.dataset.number=key;
      row.dataset.signature=signature;
      const jump=element('button','Episode '+number+' · '+text,'text-link');
      jump.type='button';
      jump.addEventListener('click',()=>{if(isCurrentDetail())void detailView.locateMissing(number);});
      row.append(jump);
      if(membership?.requestId){
        const link=element('a','View request #'+membership.requestId,'text-link');
        link.href=requestRoute(membership.requestId);
        row.append(link);
      }
      if(previous) previous.replaceWith(row);
      else reviewList.insertBefore(row,[...reviewList.children].find(r=>Number(r.dataset.number)>number)??null);
    }
    for(const row of controls.values())row.remove();
  }
  const trigger = element('button', 'Request series', 'primary season-request-trigger');
  trigger.type = 'button';
  const extrasTrigger = element('button', 'Request extras', 'quiet season-extras-trigger');
  extrasTrigger.type = 'button';
  extrasTrigger.hidden = true;
  const monitoredButton = element('button', data.futureEpisodesPaused ? 'Future episode watch paused' : 'Future episodes already monitored',
    'primary season-already-monitored');
  monitoredButton.type = 'button';
  monitoredButton.disabled = true;
  monitoredButton.hidden = true;
  const monitoredLink = element('a', 'View in My Requests →',
    'text-link request-receipt-link');
  monitoredLink.href = '#/requests';
  monitoredLink.hidden = true;
  if (data.requestsOpen === false) panel.insertBefore(element('p',
    'Anime requests for this title are temporarily unavailable in Negev. Please try again later.',
    'muted request-preview-gate'), relatedHeading);
  if(data.futureEpisodesPaused)panel.insertBefore(element('p',requestFailureMessage({reason:data.manualPause?'watch_manually_paused':'watch_paused_elsewhere'}),'muted'),relatedHeading);
  const action = element('dialog', undefined,
    'request-action season-request-action season-request-dialog');
  detailView.openSeasonDialog = action;
  const popupHeading = element('div', undefined, 'season-request-popup-heading');
  const headingTitle = element('h2', 'Request series');
  const headingCopy = element('div', undefined, 'season-request-heading-copy');
  headingCopy.append(titleLabel({ title: data.originalTitle || data.title || item.title,
    englishTitle: data.englishTitle ?? item.englishTitle }, { tag: 'p', className: 'muted' }), headingTitle);
  headingTitle.id = 'season-request-title';
  action.setAttribute('aria-labelledby', headingTitle.id);
  const closePopup = element('button', 'Close', 'quiet season-request-close');
  closePopup.type = 'button';
  closePopup.addEventListener('click', () => action.close());
  popupHeading.append(headingCopy, closePopup);
  action.append(popupHeading);
  const instructions = element('p', '', 'muted');
  action.append(instructions);
  const chooser = element('details', undefined, 'season-request-chooser');
  chooser.open = true;
  chooser.append(element('summary', 'Choose seasons'));
  const heading = element('div', undefined, 'season-request-header');

  const selectAll = element('button', 'Select all shown', 'quiet');
  selectAll.type = 'button';
  heading.append(selectAll);
  const list = element('div', undefined, 'season-request-list');
  const moreSeasons = element('button', 'Find more seasons or installments', 'quiet');
  moreSeasons.type = 'button';
  moreSeasons.classList.add('season-lookup-retry');
  const lookupNotice = element('p', '', 'muted season-lookup-notice');
  lookupNotice.setAttribute('role', 'status');
  detailView.syncSeasonLookup = () => {
    moreSeasons.hidden = family.next() === null;
    moreSeasons.disabled = detailView.relatedLoading;
    moreSeasons.textContent = detailView.lastRelatedFailure
      ? 'Retry finding seasons' : 'Find more seasons or installments';
    const incomplete = detailView.relatedLoading || !!detailView.lastRelatedFailure || !!family.next();
    lookupNotice.textContent = detailView.relatedLoading
      ? 'Finding linked seasons. This list is not complete yet.'
      : detailView.lastRelatedFailure
        ? `Season list incomplete. Other seasons may be missing. ${detailView.lastRelatedFailure}`
        : family.next()
          ? 'More linked seasons may exist. Find more before selecting all shown.'
          : '';
    lookupNotice.classList.toggle('incomplete', incomplete);
  };
  detailView.syncSeasonLookup();
  moreSeasons.addEventListener('click', () => { void loadRelated({ batch: true }); });
  chooser.append(heading, list, lookupNotice, moreSeasons);
  const review = element('div', undefined, 'request-review');
  review.hidden = true;
  review.append(element('strong', 'Review your request'));
  const reviewSummary = element('p');
  review.append(reviewSummary);
  let releaseMode='auto_review';
  const releasePicker={value:()=>state.releaseSearch?releaseMode:'auto'};
  review.append(element('p', 'You can cancel a saved request in My Requests until processing starts.', 'muted'));
  const cancel = element('button', 'Cancel', 'quiet');
  cancel.type = 'button';
  review.append(cancel);
  const submit = element('button', 'Select seasons', 'primary');
  submit.disabled = true;
  const modeActions=makeReleaseActions(element,{
    onAuto:()=>{if(saving)return;if(!state.releaseSearch){feedback.textContent='Release search is unavailable. You can still save an automatic request.';refresh();return;}releaseMode='auto_review';reviewing=true;submit.click();},
    onManual:()=>{if(saving)return;if(!state.releaseSearch){feedback.textContent='Release search is unavailable. You can still save an automatic request.';refresh();return;}releaseMode='manual';reviewing=true;submit.click();}});
  if(modeActions)submit.hidden=true;
  const scopeHint=element('p','Select a season to continue.','request-scope-hint');scopeHint.setAttribute('role','status');
  const feedback = element('p', '', 'muted request-feedback');
  feedback.setAttribute('role', 'status');
  const receipts = new Map();
  const savedLinks = element('nav', undefined, 'saved-season-links');
  savedLinks.setAttribute('aria-label', 'Saved season requests');
  savedLinks.hidden = true;
  function showReceipts(container) {
    for (const [id, title] of receipts) {
      const link = element('a', title + ' (#' + id + ')', 'text-link');
      link.href = requestRoute(id);
      container.append(element('br'), link);
    }
  }
  const view = element('a', 'View in My Requests →',
    'text-link request-receipt-link');
  view.href = '#/requests';
  view.hidden = true;
  const extras = createSeasonExtrasControls(detailView, () => {
    reviewing = false;
    review.hidden = true;
    feedback.textContent = '';
    refresh();
  });
  const extrasSelection = element('div', undefined, 'season-extra-selection');
  const extrasCount = element('strong');
  const extrasPlan = element('p', '', 'muted');
  extrasSelection.hidden = true;
  extrasSelection.setAttribute('role', 'status');
  extrasSelection.append(extrasCount, extrasPlan);
  const footer = element('div', undefined, 'season-decision');
  const dismiss = element('button', 'Cancel', 'quiet');
  dismiss.type = 'button';
  dismiss.addEventListener('click', () => { if (!saving) action.close(); });
  scopeHint.setAttribute('aria-live', 'polite');
  const notice=element('p','','muted roster-change');
  notice.setAttribute('role','status');
  notice.hidden=true;
  footer.append(notice,scopeHint, extrasSelection, ...(modeActions ? [modeActions.element] : []), submit, dismiss);
  action.append(chooser, element('p','Auto-Pick saves your request. Manual Pick previews releases. Extras and titles awaiting details are saved before release selection.','muted'),
    extras.chooser, review, extras.manualReview, feedback, extras.receiptSlot, view, footer);
  const reviewSaved=element('button','Review saved requests','quiet');reviewSaved.type='button';reviewSaved.hidden=true;
  reviewSaved.addEventListener('click',()=>deliverReviews());
  const rows = new Map();
  const pendingReviewJobs = new Map();
  let saving = false;
  let validating=false, uncertain=false, reconfirm=false, draftGeneration=0;
  function ready(){
    if (validating || uncertain || saving) return false;
    if (!reconfirm) return true;
    reconfirm=false;
    notice.textContent='Check the updated selection, then choose your request option again to confirm.';
    notice.hidden=false;
    return false;
  }
  function guardDraft(){
    if (validating || uncertain) {
      submit.disabled=modeActions.auto.disabled=modeActions.manual.disabled=extras.confirm.disabled=true;
    }
  }
  let reviewing = false;
  let extrasOnly = false;
  function deliverReviews(){
    if(saving||!state.releaseSearch||!isCurrentDetail()||!pendingReviewJobs.size)return;
    const jobs=[...pendingReviewJobs.values()];pendingReviewJobs.clear();reviewSaved.hidden=true;action.close();void openSavedReleaseRequests(jobs,'auto');
  }
  function mainSeason(row) {
    const seen = new Set();
    while (row && row.anidbId !== item.anidbId) {
      if (row.alternative || seen.has(row.anidbId) || !row.detail || row.detail.kind !== 'series') return false;
      seen.add(row.anidbId);
      row = rows.get(row.relatedFrom ?? item.anidbId);
    }
    return !!row;
  }
  const eligible = row => !row.element.hidden && row.detail?.kind==='series' &&
    row.status?.selectable && !row.requested &&
    !(state.showChinese===false && row.detail.chineseProduction) &&
    !(state.showAdult===false && (row.detail.adult||row.detail.restricted));
  const selectedRows = () => extrasOnly ? [] : [...rows.values()].filter(row=>row.input.checked && eligible(row));
  const refresh = () => {
    const selected = selectedRows();
    const current = rows.get(item.anidbId);
    const anchor = action.open ? extrasOnly ? current : selected.length === 1 ? selected[0] : null : null;
    extras.setScope(anchor, !extrasOnly, saving);
    const selectedExtras = extras.selected();
    const useGroup = !!anchor && selectedExtras.length > 0;
    reviewSaved.hidden=!state.releaseSearch||!pendingReviewJobs.size;reviewSaved.disabled=saving;
    modeActions.element.hidden = modeActions.auto.hidden = modeActions.manual.hidden = !state.releaseSearch;
    submit.hidden = state.releaseSearch;
    headingTitle.textContent = extrasOnly ? 'Request extras' : 'Request series';
    instructions.textContent = extrasOnly ? 'Choose the extras you want for this season.' : notReleased
      ? 'Choose installments to watch for their release.' : 'Choose the installments to request. Available episodes are skipped.';
    chooser.hidden = extrasOnly;
    scopeHint.hidden = extrasOnly;
    scopeHint.textContent = selected.length > 1
      ? `${seasonSelectionScope(selected)} Select one season to include extras.` : seasonSelectionScope(selected);
    extrasSelection.hidden = !useGroup;
    if (useGroup) {
      const requests = extras.requestSelection(selectedExtras).requestCount;
      const count = `${requests} extra request${requests === 1 ? '' : 's'} · ${selectedExtras.length} episode${selectedExtras.length === 1 ? '' : 's'}`;
      extrasCount.textContent = extrasOnly ? count : `${preferredDisplayTitle(anchor)} + ${count}`;
      extrasPlan.textContent = extrasOnly ? 'Request the selected extras on their own.' :
        'Save separate requests for the season and each selected extra.';
    }
    closePopup.disabled = dismiss.disabled = saving;
    dismiss.hidden = reviewing;
    const schedule = current?.detail?.regularSchedule;
    reviewOnly = current?.futureEpisodesMonitored === true ||
      pager.episodes.some(ep=>ep.type==='Episode' && ep.existingRequest?.requestId>0);
    const airedOnly = schedule && schedule.aired < schedule.total;
    const gaps = current?.detail?.regularEpisodeGaps?.[airedOnly ? 'aired' : 'all'] ??
      (reviewOnly ? pager.episodes.filter(ep=>ep.type==='Episode' && ep.availability!=='available' &&
        (ep.existingRequest || ep.airDate && ep.airDate<=data.scheduleAsOf)).map(ep=>ep.number) : []);
    missingTrigger.hidden = !current || !gaps.length || !reviewOnly && !eligible(current);
    if(missingTrigger.hidden || !reviewOnly) reviewList.hidden=true;
    if(!reviewList.hidden)showMissing(current,gaps);
    if(reviewOnly)missingTrigger.setAttribute('aria-expanded',String(!reviewList.hidden));
    else missingTrigger.removeAttribute?.('aria-expanded');
    missingTrigger.disabled = saving;
    missingTrigger.textContent = gaps?.length === 1 ? 'Review missing episode' : 'Review missing episodes';
    const selectable = [...rows.values()].filter(row=>eligible(row)&&mainSeason(row));
    const presentation = seasonTriggerPresentation([...rows.values()],
      item.anidbId, family.next() !== null);
    const currentMonitored = rows.get(item.anidbId)?.futureEpisodesMonitored === true;
    const otherRequestable = [...rows.values()].some((row) =>
      row.anidbId !== item.anidbId && row.status?.selectable &&
      !row.futureEpisodesMonitored && !row.requested);
    monitoredButton.hidden = !currentMonitored;
    extrasTrigger.hidden = data.requestsOpen === false;
    extrasTrigger.disabled = saving;
    const watchRequestId = current?.activeWatchRequestId;
    const saved = current?.saved;
    monitoredLink.hidden = !watchRequestId && !saved;
    monitoredLink.href = watchRequestId ? requestRoute(watchRequestId) : saved?.href ?? '#/requests';
    monitoredLink.textContent = !watchRequestId && saved ? saved.label : 'View in My Requests →';
    availableButton.hidden = currentMonitored || !presentation.showAvailable;
    const siblingsOnly = currentMonitored || saved?.covered;
    trigger.hidden = siblingsOnly ? !canOpenSeasonRequest([...rows.values()].filter(row=>row.anidbId!==item.anidbId),family.next()!==null)
      : !presentation.showTrigger;
    trigger.textContent = siblingsOnly
      ? otherRequestable ? 'Request another installment' : 'Find other installments'
      : missingTrigger.hidden ? presentation.triggerText : 'Choose seasons';
    trigger.classList.toggle('primary', missingTrigger.hidden && !currentMonitored && !presentation.showAvailable);
    trigger.classList.toggle('quiet', !missingTrigger.hidden || currentMonitored || presentation.showAvailable);
    trigger.disabled = saving || (rows.size > 0 &&
      !canOpenSeasonRequest([...rows.values()], family.next() !== null));
    selectAll.disabled = saving || selectable.length === 0 || useGroup;
    selectAll.textContent = selectable.length > 0 && selectable.every((row) => row.input.checked)
      ? 'Clear selection' : [...rows.values()].some(row=>row.alternative) ? 'Select main seasons' : 'Select all shown';
    for (const row of rows.values()) {
      row.input.disabled = saving || !eligible(row) ||
        (useGroup && row !== anchor);
      if (row.input.disabled && !saving) row.input.checked = false;
    }
    submit.disabled = saving || (extrasOnly ? !useGroup : selected.length === 0) ||
      (useGroup && !extras.requestSelection(selectedExtras).valid);
    const waitingForRelease = (selected.length>0||selectedExtras.length>0) && (!useGroup || extrasOnly) && selected.every(row => row.status?.state === 'upcoming') &&
      selectedExtras.every(extra => extra.availability === 'upcoming');
    if(modeActions){modeActions.auto.disabled=submit.disabled;modeActions.manual.disabled=submit.disabled||waitingForRelease;
      modeActions.manual.title=!selected.length&&!selectedExtras.length?(extrasOnly?'Choose an extra.':'Choose a season.'):waitingForRelease?'Manual picking starts when episodes are released.':'';}
    if (!state.releaseSearch) extras.setManualReview(false);
    submit.textContent = saving ? 'Saving requests…' : extrasOnly ? 'Request selected extras' :
      useGroup ? 'Request season and extras' : reviewing ? 'Confirm request' :
      selected.length === 0 ? 'Select seasons' : selected.length > 1
        ? `Request ${selected.length} seasons` : selected[0].status.state === 'partial'
          ? 'Request episodes' : selected[0].status.state === 'watching'
            ? 'Watch future episodes' : 'Request season';
    guardDraft();
    reviewSummary.textContent = seasonSelectionSummary(selected.map(row=>({...row,title:preferredDisplayTitle(row)})));
  };
  const updateRow = (row, detail) => {
    if (detail && (row.chineseProduction || row.detail?.chineseProduction)) detail={...detail,chineseProduction:true};
    row.detail=detail;
    row.element.dataset.chineseProduction=String(detail?.chineseProduction===true);
    row.element.dataset.adult=String(detail?.adult===true||detail?.restricted===true);
    if(detail?.state==='details'){
      row.alternative ||= row.anidbId!==item.anidbId && /^(ova|ona|web|movie|tv[ -]?special|special|pilot)$/i.test(detail.format??'');
      if(state.showChinese===false&&detail.chineseProduction || state.showAdult===false&&(detail.adult||detail.restricted))row.element.hidden=true;
    }
    if(detail?.state==='details' && (detail.originalTitle || detail.title)) {
      row.title=detail.originalTitle||detail.title;
      row.englishTitle=detail.englishTitle;
      const label=titleLabel({title:row.title,englishTitle:detail.englishTitle},
        {tag:'span',className:'season-request-title'});
      row.titleElement.replaceWith(label);row.titleElement=label;
    }
    const status = row.anidbId === item.anidbId && detailView.checkingCompleteSeries
      ? { state: 'unverified', text: 'Checking complete season…', selectable: false }
      : seasonRequestStatus(detail);
    if (status === null) { row.element.remove(); rows.delete(row.anidbId); refresh(); return; }
    row.activeWatchRequestId = detail?.activeWatchRequestId ?? null;
    row.saved = savedSeason(detail);
    row.futureEpisodesMonitored = detail?.futureEpisodesPaused === true || detail?.futureEpisodesMonitored === true ||
      row.activeWatchRequestId > 0;
    const watchText = detail?.futureEpisodesPaused ? requestFailureMessage({reason:detail.manualPause?'watch_manually_paused':'watch_paused_elsewhere'}) : 'Future episodes already monitored';
    row.status = row.futureEpisodesMonitored
      ? { state: 'watching', text: watchText,
        selectable: false } : row.saved?.covered ? {...status, selectable:false} : status;
    row.statusText.textContent = row.futureEpisodesMonitored
      ? status.text+' · '+watchText : row.requested ? 'Requested' : (row.alternative?'Separate work · ':'')+status.text;
    if (row.saved && !row.requested) {
      const link = element('a', row.saved.label, 'text-link');
      link.href = row.saved.href;
      row.statusText.append(element('br'), link);
    }
    row.count.textContent = Number.isSafeInteger(detail?.regularSeason?.total) &&
      detail.regularSeason.total > 0
      ? `${detail.regularSeason.total} episode${detail.regularSeason.total === 1 ? '' : 's'}` : '';
    refresh();
  };
  const pending = [];
  let active = 0;
  const drain = () => {
    while (isCurrentDetail() && active < 3 && pending.length > 0) {
      const row = pending.shift();
      active++;
      void (async () => {
        try {
          const detail = await relatedDetails.get(row.anidbId);
          if (isCurrentDetail() && rows.get(row.anidbId) === row) {
            row.detailFailed = detail.state !== 'details';
            updateRow(row, detail);
          }
        } catch {
          if (isCurrentDetail() && rows.get(row.anidbId) === row) {
            row.detailFailed = true;
            updateRow(row, { state: 'detail_unavailable' });
          }
        } finally {
          row.loading = false;
          if (isCurrentDetail() && rows.get(row.anidbId) === row) refresh();
          active--;
          drain();
        }
      })();
    }
  };
  const loadRow = (row) => {
    if (row.loading || pending.includes(row)) return;
    row.loading = true;
    row.detailFailed = false;
    row.statusText.textContent = 'Checking episode details…';
    pending.push(row);
    drain();
  };
  const addRow = (entry) => {
    if (rows.has(entry.anidbId)) {
      const row=rows.get(entry.anidbId),cached=relatedDetails.peek(entry.anidbId);
      if(cached && !row.requested){row.detailFailed=cached.state!=='details';updateRow(row,cached);}
      return;
    }
    const row = { relatedFrom:entry.relatedFrom, chineseProduction:entry.chineseProduction, alternative: entry.anidbId!==item.anidbId && !!entry.relation && !/^(prequel|sequel)$/i.test(entry.relation), anidbId: entry.anidbId, title: entry.title, englishTitle:entry.englishTitle,
      status: null, requested: false, detailFailed: false, loading: false };
    const label = element('label', undefined, 'season-request-row');
    label.dataset.anidbId = String(entry.anidbId);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.disabled = true;
    input.addEventListener('change', () => {
      reviewing = false;
      review.hidden = true;
      extras.setManualReview(false);
      feedback.textContent = '';
      refresh();
    });
    const title = titleLabel(entry,{tag:'span',className:'season-request-title'});
    row.titleElement=title;
    const count = element('span', '', 'season-request-count');
    const statusText = element('span', 'Checking…', 'season-request-status');
    label.append(input, title, count, statusText);
    row.element = label;
    row.input = input;
    row.count = count;
    row.statusText = statusText;
    rows.set(entry.anidbId, row);
    list.append(label);
    if (entry.anidbId === item.anidbId) {
      updateRow(row, { ...data, episodes: pager.episodes,
        nextPage: pager.nextPage });
    } else if (relatedDetails.peek(row.anidbId)) {
      const detail = relatedDetails.peek(row.anidbId);
      row.detailFailed = detail.state !== 'details';
      updateRow(row, detail);
    } else if (action.open || rows.size <= 8) loadRow(row);
  };
  detailView.syncSeasonRows = () => {
    for (const entry of family.items()) addRow(entry);
    detailView.syncSeasonLookup();
    refresh();
  };
  detailView.syncSeasonRows();
  let continueCheck = null;
  detailView.refreshRequestAction = () => {
    if (pager.nextPage === null) {
      detailView.checkingCompleteSeries = false;
      if (continueCheck) continueCheck.hidden = true;
    }
    const row = rows.get(item.anidbId);
    if (row) updateRow(row, { ...data, episodes: pager.episodes,
      nextPage: pager.nextPage });
  };
  selectAll.addEventListener('click', () => {
    const selectable = [...rows.values()].filter(row=>eligible(row)&&mainSeason(row));
    const select = !selectable.every((row) => row.input.checked);
    for (const row of selectable) row.input.checked = select;
    reviewing = false;
    review.hidden = true;
    feedback.textContent = '';
    refresh();
  });
  cancel.addEventListener('click', () => {
    reviewing = false;
    review.hidden = true;
    feedback.textContent = '';
    refresh();
  });
  missingTrigger.addEventListener('click', () => {
    const current = rows.get(item.anidbId);
    if (!isCurrentDetail() || !state.user || saving || !current) return;
    if(reviewOnly){
      reviewList.hidden=!reviewList.hidden;
      refresh();
      return;
    }
    if(!eligible(current))return;
    for (const row of rows.values()) row.input.checked = row === current;
    extrasOnly = false;
    extras.clearReceipt();
    feedback.textContent = '';
    chooser.open = false;
    action.showModal();
    refresh();
  });
  trigger.addEventListener('click', () => {
    chooser.open = true;
    extrasOnly = false;
    extras.clearReceipt();
    action.showModal();
    refresh();
    for (const row of rows.values()) {
      if (row.detailFailed || !row.status) loadRow(row);
    }
    if (family.next() && !detailView.lastRelatedFailure) {
      if (detailView.relatedLoading) detailView.expandForOpenPopup = true;
      else void loadRelated({ batch: true });
    }
  });
  extrasTrigger.addEventListener('click', () => {
    if (!isCurrentDetail() || !state.user || saving) return;
    extrasOnly = true;
    extras.clearReceipt();
    feedback.textContent = '';
    view.hidden = true;
    action.showModal();
    refresh();
  });
  action.addEventListener('close', () => {
    savedLinks.replaceChildren();
    savedLinks.hidden = receipts.size < 2 || !isCurrentDetail();
    if (!savedLinks.hidden) showReceipts(savedLinks);
    draftGeneration++;
    validatedSeasons.clear();
    validating=false;
    reviewing = false;
    review.hidden = true;
    extras.setManualReview(false);
    refresh();
  });
  action.addEventListener('cancel',event=>{if(saving)event.preventDefault();});

  async function saveExtras(anchor, selectedExtras, mode) {
    if (!anchor || !state.user || !isCurrentDetail() || saving || selectedExtras.length === 0) return;
    const requesterId = state.user.id;
    const requestSession = sessionResponses.current();
    const showAdult = state.showAdult;
    const responseIsCurrent = () => sessionResponses.isCurrent(requestSession) &&
      state.user?.id === requesterId && state.showAdult === showAdult && isCurrentDetail();
    const includeSeason = !extrasOnly;
    const residualMode = mode;
    const selection = extras.requestSelection(selectedExtras);
    if (!selection.valid) return;
    const targets = selection.targets.map(({ anidbId, episodeId }) => ({ anidbId, episodeId }));
    const identities = targets.map(({ anidbId, episodeId }) => `${anidbId}_${episodeId}`).sort();
    const keyScope = { userId: requesterId, anidbId: anchor.anidbId,
      selection: `group-${Number(includeSeason)}-${mode}-${residualMode}-${identities.join('.')}` };
    saving = true;
    action.dataset.saving='true';
    feedback.textContent = 'Saving your selections…';
    refresh();
    let requestKey;
    let manualJobs = [];
    try {
      requestKey = requestKeys.pending(keyScope);
      const response = await api('/api/request-groups', { method: 'POST', body: JSON.stringify({
        anidbId: anchor.anidbId, includeSeason, extras: targets, requestKey,
        releaseMode: mode, residualMode,
      }) });
      if (!responseIsCurrent()) return;
      const group = response.group;
      if (response.state !== 'saved' || !validReceipt(group,anchor.anidbId,includeSeason,identities)) {
        throw new Error('Invalid request receipt');
      }
      requestKeys.saved(keyScope, requestKey);
      if (includeSeason && group.parentRequestId && !group.parentCancelled) {
        anchor.requested = true;
        anchor.statusText.textContent = 'Requested';
      }
      feedback.textContent = '';
      extras.savedReceipt(group);
      view.href = '#/requests';
      view.hidden = false;
      refreshTrackingAfterRequest();
      loadRequests();
      if (mode === 'manual') {
        const extraJobs = new Map((group.extras ?? [])
          .filter(extra => extra.mode === 'manual' && Number.isSafeInteger(extra.requestId) &&
            extra.status === 'manual_required')
          .map(extra => [extra.requestId, { requestId: extra.requestId, title: extra.title }]));
        if (!group.parentCancelled && group.outcome!=='cancelled' && group.parentRequestId && group.parentNeedsReleaseChoice !== false) {
          manualJobs.push({ requestId: group.parentRequestId,
            title: anchor.title, englishTitle: anchor.englishTitle });
        }
        if (group.outcome!=='cancelled') manualJobs.push(...extraJobs.values());
      }
    } catch (error) {
      if (!responseIsCurrent()) return;
      if (requestKey) requestKeys.rejected(keyScope, error, requestKey);
      feedback.textContent = requestFailureMessage(error);
    } finally {
      if (responseIsCurrent()) {
        saving = false;
        action.dataset.saving='false';
        reviewing = false;
        review.hidden = true;
        refresh();
      }
    }
    if (manualJobs.length && state.releaseSearch && responseIsCurrent()) {
      action.close();
      void openSavedReleaseRequests(manualJobs, 'manual', { searchImmediately: true });
    }
  }

  extras.confirm.addEventListener('click', () => {
    if (!state.releaseSearch || !ready()) return;
    void saveExtras(extrasOnly ? rows.get(item.anidbId) : selectedRows()[0], extras.selected(), 'manual');
  });
  submit.addEventListener('click', async () => {
    if(!ready())return;
    const selected = selectedRows();
    const selectedExtras = extras.selected();
    if ((extrasOnly || selected.length === 1) && selectedExtras.length) {
      if (saving) return;
      if (state.releaseSearch && releaseMode === 'manual') {
        extras.setManualReview(true);
        extras.confirm.focus();
      } else await saveExtras(extrasOnly ? rows.get(item.anidbId) : selected[0], selectedExtras, 'auto');
      return;
    }
    if (saving || selected.length === 0) return;
    if (selected.length > 20) {
      feedback.textContent = 'Choose up to 20 seasons at a time.';
      return;
    }
    if (!reviewing) {
      reviewing = true;
      review.hidden = false;
      feedback.textContent = 'Review the selected seasons, then confirm.';
      refresh();
      return;
    }
    const submittedMode=state.releaseSearch?releaseMode:'auto';
    if(submittedMode==='manual'){
      reviewing=false;review.hidden=true;action.close();
      const requesterId = state.user.id;
      await openPreviewReleaseRequests(selected.map(row => {
        const scope = { userId: requesterId, anidbId: row.anidbId };
        const requestKey = requestKeys.pending(scope);
        return { title: row.title, englishTitle: row.englishTitle,
          body: { anidbId: row.anidbId, scope: 'installment', requestKey, expectedKind: 'series' },
          saved: () => {
            requestKeys.saved(scope, requestKey);
            if (!isCurrentDetail() || state.user?.id !== requesterId) return;
            row.requested = true;
            row.statusText.textContent = 'Requested';
            refresh();
          } };
      }));
      return;
    }
    saving = true;
    action.dataset.saving='true';
    refresh();
    const saved = [];


    const failed = [];
    let unconfirmed=0;
    let alreadyMonitored = 0;
    let closedByPilot = 0;
    const requesterId = state.user.id;
    const requestSession = sessionResponses.current();
    const responseIsCurrent = () => sessionResponses.isCurrent(requestSession) &&
      state.user?.id === requesterId && isCurrentDetail();
    try {
      const submittedSeasons = selected.map((row) => ({
        anidbId: row.anidbId,
        ...(submittedMode==='auto'?{}:{releaseMode:submittedMode}),
        requestKey: requestKeys.pending({ userId: requesterId, anidbId: row.anidbId }),
      }));
      const submittedKeys = new Map(submittedSeasons.map(season =>
        [season.anidbId, season.requestKey]));
      const send = body => api('/api/requests/seasons', {method:'POST',body:JSON.stringify(body)});
      const returnedSeasons=new Map();
      const collect=(result,seasons)=>{
        for(const {anidbId} of seasons){
          const matches=Array.isArray(result?.items)?result.items.filter(item=>item?.anidbId===anidbId):[];
          if(matches.length!==1)continue;
          const [item]=matches;
          if(!Number.isInteger(item.status) || item.status<200 || (item.status>=500 && !['provider_unavailable','detail_unavailable'].includes(item.result?.reason)) ||
              item.result?.reason==='request_receipt_unconfirmed' ||
              (item.status<300 && !isSavedRequestReceipt(item.result??{})))continue;
          returnedSeasons.set(anidbId,item);
        }
      };
      try{collect(await send({seasons:submittedSeasons}),submittedSeasons);}
      catch(error){if(error?.status && error.status<500)throw error;}
      if (!responseIsCurrent()) return;
      const missing=submittedSeasons.filter(entry=>!returnedSeasons.has(entry.anidbId));
      if(missing.length){
        // An unknown acknowledgement must never replay an intake or review.
        // The server reads only receipts under the original user, mode and keys.
        try{collect(await send({seasons:missing,confirmOnly:true}),missing);}
        catch{ /* Unconfirmed keys remain available for an explicit retry. */ }
        if(!responseIsCurrent())return;
      }
      for (const row of selected) {
        const itemResult = returnedSeasons.get(row.anidbId);
        const payload = itemResult?.result ?? {};
        const successfulStatus = itemResult?.status >= 200 && itemResult.status < 300;
        if (!itemResult || successfulStatus && !isSavedRequestReceipt(payload)) {
          unconfirmed++;
          row.statusText.textContent = requestFailureMessage({ reason: 'request_receipt_unconfirmed' });
          failed.push(row.title);
          continue;
        }
        requestKeys.rejected({ userId: requesterId, anidbId: row.anidbId },
          payload, submittedKeys.get(row.anidbId));
        if (successfulStatus) {
          if (Number.isSafeInteger(payload.requestId) && payload.requestId > 0) {
            receipts.set(payload.requestId, row.title);
          }
          requestKeys.saved({ userId: requesterId, anidbId: row.anidbId },
            submittedKeys.get(row.anidbId));
          row.requested = true;
          if (payload.reason === 'watch_already_completed') {
            row.statusText.textContent = 'Watch already finished';
          } else if (payload.reason === 'already_monitored') {
            alreadyMonitored++;
            row.activeWatchRequestId = payload.requestId;
            row.status = { state: 'watching',
              text: 'Future episodes already monitored', selectable: false };
            row.statusText.textContent = 'Future episodes already monitored';
          } else {
            row.statusText.textContent = payload.state === 'pending'
              ? 'Queued for details' : 'Requested';
            const reviewDue = payload.autoReviewPending === true ||
              payload.autoReviewPending === undefined && payload.created !== false;
            if(submittedMode==='auto_review'&&reviewDue&&payload.targetIds?.length!==0&&Number.isSafeInteger(payload.requestId))pendingReviewJobs.set(payload.requestId,{requestId:payload.requestId,title:row.title,englishTitle:row.englishTitle});
            saved.push(Number.isSafeInteger(payload.requestId)
              ? `#${payload.requestId}` : row.title);
          }
        } else if (payload.reason === 'already_available') {
          row.status = { state: 'available', text: 'Already available', selectable: false };
          row.statusText.textContent = 'Already available';
        } else if (payload.reason === 'already_monitored_elsewhere') {
          row.futureEpisodesMonitored = true;
          row.status = { state: 'watching',
            text: 'Future episodes already monitored', selectable: false };
          row.statusText.textContent = 'Future episodes already monitored';
          alreadyMonitored++;
        } else if (['watch_manually_paused','watch_paused_elsewhere'].includes(payload.reason)) {
          row.statusText.textContent = requestFailureMessage(payload);
          failed.push(row.title);
        } else if (payload.reason === 'title_not_in_cutover') {
          row.status = { state: 'closed', text: 'Requests not open yet', selectable: false };
          row.statusText.textContent = requestFailureMessage(payload);
          closedByPilot++;
          failed.push(row.title);
        } else {
          row.statusText.textContent = payload.error ?? payload.reason ?? 'Could not save';
          failed.push(row.title);
        }
      }
      if (saved.length) refreshTrackingAfterRequest();
    } catch (error) {
      if (!responseIsCurrent()) return;
      for (const row of selected) {
        row.statusText.textContent = requestFailureMessage(error);
        failed.push(row.title);
      }
    }
    saving = false;
    action.dataset.saving='false';
    reviewing = false;
    review.hidden = true;
    feedback.textContent = unconfirmed
      ? (saved.length?saved.join(', ')+' · ':'')+requestFailureMessage({reason:'request_receipt_unconfirmed'})
      : saved.length
      ? `${saved.length} season${saved.length === 1 ? '' : 's'} requested · ${saved.join(', ')}${failed.length ? ` · ${failed.length} could not be saved; retry those seasons` : ''}`
      : alreadyMonitored && !failed.length
        ? 'Future episodes are already monitored. View the existing request under My Requests.'
      : failed.length && closedByPilot === failed.length
        ? 'Anime requests for these titles are temporarily unavailable in Negev. Please try again later.'
        : failed.length ? `${failed.length} season${failed.length === 1 ? '' : 's'} could not be saved. Retry or open My Requests.`
        : 'Selected seasons are already available.';
    view.hidden = !receipts.size && !saved.length;
    view.href = receipts.size === 1 ? requestRoute(receipts.keys().next().value) : '#/requests';
    if (receipts.size > 1) showReceipts(feedback);
    refresh();
    if (saved.length) loadRequests();
    if(!failed.length)deliverReviews();
  });
  if (detailView.checkingCompleteSeries && detailView.loadNextEpisodePage) {
    continueCheck = element('button', 'Continue availability check', 'quiet');
    continueCheck.hidden = true;
    continueCheck.type = 'button';
    panel.insertBefore(continueCheck, relatedHeading);
    const checkPages = async () => {
      continueCheck.hidden = true;
      for (let page = 0; page < 20 && pager.nextPage !== null; page++) {
        if (!isCurrentDetail()) return;
        if (!await detailView.loadNextEpisodePage(false)) {
          if (!isCurrentDetail()) return;
          feedback.textContent = 'The season check could not finish. Try again.';
          continueCheck.hidden = false;
          return;
        }
      }
      if (!isCurrentDetail()) return;
      if (pager.nextPage !== null) {
        feedback.textContent = 'More episodes remain to check.';
        continueCheck.hidden = false;
        return;
      }
      detailView.checkingCompleteSeries = false;
      const row = rows.get(item.anidbId);
      if (row) updateRow(row, { ...data, episodes: pager.episodes,
        nextPage: pager.nextPage });
      feedback.textContent = '';
    };
    continueCheck.addEventListener('click', () => { void checkPages(); });
    void checkPages();
  }
  panel.insertBefore(detailActionRow(availableButton, missingTrigger, trigger,
    monitoredButton, monitoredLink, extrasTrigger, reviewSaved), relatedHeading);
  panel.insertBefore(savedLinks,relatedHeading);
  panel.insertBefore(reviewList,relatedHeading);
  panel.append(action);
  // Keep the actual controls mounted. A response can never click submit,
  // and an unresolved identity or scope change cannot approve a request.
  const validatedSeasons=new Map();
  function selectedTitles(){
    return [...new Set([...selectedRows(),...extras.selected()].map(entry=>entry.anidbId))];
  }
  async function reconcileOpen(detail, read, current, revisions=new Map()) {
    if (!action.open || saving) return false;
    const generation=++draftGeneration;
    const live=()=>generation===draftGeneration && action.open && !saving &&
      isCurrentDetail() && current();
    validating=true;
    uncertain=true;
    guardDraft();
    try {
      if (detail.kind!=='series' || detail.requestsOpen===false || detail.anidbId!==item.anidbId ||
          state.showChinese===false && detail.chineseProduction ||
          state.showAdult===false && (detail.adult || detail.restricted)) throw Error('Title unavailable');
      const extrasChanged=await extras.revalidate(read,live);
      if(!live())return true;
      const row=rows.get(item.anidbId);
      if(!row)throw Error('Season unavailable');
      // Snapshot field order is immaterial. Keep every value, including gap lists.
      const fields=value=>value && typeof value==='object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value;
      const scope=d=>JSON.stringify([d.releaseState,fields(d.regularSeason),fields(d.regularEpisodeGaps),
        d.episodes?.filter(e=>e.type==='Episode').map(e=>[e.id,e.number,e.availability,e.requestEligible]).sort((a,b)=>a[0]-b[0])]);
      // Refresh selected related seasons in bounded groups. Hold submission
      // until each current revision has been checked for this dialog.
      const pending=selectedRows().filter(r=>r!==row && revisions.has(r.anidbId) &&
        (!validatedSeasons.has(r.anidbId) || validatedSeasons.get(r.anidbId)!==revisions.get(r.anidbId)));
      let relatedChanged=false;
      for(const target of pending.slice(0,2)){
        const latest=await read('/api/catalogue/'+target.anidbId);
        if(!live())return true;
        if(latest?.state!=='details'||latest.anidbId!==target.anidbId||latest.kind!=='series'||
            latest.restricted!==target.detail.restricted)throw Error('Season unavailable');
        if(!selectedRows().includes(target))continue;
        relatedChanged ||= scope(latest)!==scope(target.detail);
        updateRow(target,latest);
        relatedChanged ||= !eligible(target);
        validatedSeasons.set(target.anidbId,revisions.get(target.anidbId));
      }
      const selected=selectedRows().includes(row);
      const seasonChanged=selected && scope(row.detail)!==scope(detail);
      const keepExtras=selected && extras.selected().length && (!seasonRequestStatus(detail)?.selectable ||
        savedSeason(detail)?.covered || detail.futureEpisodesPaused || detail.futureEpisodesMonitored || detail.activeWatchRequestId>0);
      if (keepExtras) { extrasOnly=true; extras.keepExtrasOnly(); }
      updateRow(row,detail);
      uncertain=pending.length>2;
      if (relatedChanged || extrasChanged || seasonChanged || selected && !eligible(row)) {
        reconfirm=true;
        reviewing=false;
        review.hidden=true;
        extras.setManualReview(false);
        notice.hidden=false;
        notice.textContent=extrasChanged ?
          'The extras changed. Unavailable or remapped selections were cleared. Review the remaining choices.' :
          keepExtras ? 'The season is no longer requestable. Review the remaining extras.' :
          'The season’s episodes changed. Review the updated selection before confirming.';
      } else if (uncertain) {
        notice.hidden=false;
        notice.textContent='Checking the remaining selected seasons before saving.';
      } else if (!reconfirm) notice.hidden=true;
    } catch {
      if(live()){
        notice.hidden=false;
        notice.textContent='The episode list changed. Waiting to verify your choices before saving.';
      }
    } finally {
      if(generation===draftGeneration && isCurrentDetail()){
        validating=false;
        refresh();
      }
    }
    return true;
  }
  return {refreshCapabilities:refresh, selectedTitles, reconcileOpen, open:()=>action.open, verified:()=>!uncertain};
}

function validReceipt(group,root,includeSeason,identities) {
  const validId=id=>Number.isSafeInteger(id)&&id>0;
  if (!validId(group?.id) || group.anidbId!==root || !Array.isArray(group.extras) ||
      group.extras.length!==identities.length || typeof group.parentNeedsReleaseChoice!=='boolean' ||
      (group.parentRequestId!=null && (!includeSeason || !validId(group.parentRequestId))) ||
      (group.parentNeedsReleaseChoice && !group.parentRequestId)) return false;
  const remaining=new Set(identities);
  const statuses=['manual_required','queued','cancelled','available','upcoming','pending_verification','in_progress','awaiting_release_details'];
  for(const extra of group.extras){
    if (!validId(extra?.anidbId) || !validId(extra.episodeId) ||
        !remaining.delete(`${extra.anidbId}_${extra.episodeId}`) ||
        !statuses.includes(extra.status) || !['auto','manual'].includes(extra.mode) ||
        (extra.requestId!=null && !validId(extra.requestId)) ||
        (['manual_required','queued'].includes(extra.status) && !validId(extra.requestId)) ||
        (extra.status==='manual_required' && extra.mode!=='manual')) return false;
  }
  return remaining.size===0;
}
