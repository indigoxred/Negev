import { requestRoute } from './consumer-route.mjs';

const labels = {
  import_identity_waiting:'Checking downloaded file', private_verification:'Verifying file',
  identifying:'Downloaded — awaiting episode identification',
  identification_review:'Downloaded — episode identification needs attention',
  import_unverified:'Waiting for Plex verification', download_unverified:'Checking download',
  waiting_peers:'Waiting for peers', download_queued:'Download queued', download_paused:'Download paused',
  verification_queued:'Queued for verification', publishing:'Publishing to library',
  downloading:'Downloading', release_preparing:'Preparing download', searching:'Searching',
  waiting_release:'Awaiting a suitable release', review_needed:'Needs review',
};
export const episodeRequestLabel = state => labels[state] ?? 'Requested';

export function createEpisodeRows({ element, plexChoice, entryLabel, scheduleLabel,
  availabilityLabel, checkAvailability, saveEpisode, isCurrentDetail, canSave, canCheck,
  requestEligible = () => true }) {
  const regular = element('section', undefined, 'episode-regular');
  const extras = element('section', undefined, 'episode-story-extras');
  const other = element('details', undefined, 'episode-other-specials');
  const regularList = element('ul', undefined, 'episode-entries');
  const extrasList = element('ul', undefined, 'episode-entries');
  const otherList = element('ul', undefined, 'episode-entries');
  regular.append(element('h3', 'Episodes'), regularList);
  extras.append(element('h3', 'Season extras'), extrasList);
  other.append(element('summary', 'Other season specials'), otherList);

  const rows = [];
  const ordered = new Map([[regularList, []], [extrasList, []], [otherList, []]]);
  const compare = (a, b) => a.number - b.number || a.id - b.id;
  let checking = false;
  let requesting = null;
  const canRequest = episode => episode.availability !== 'available' &&
    episode.requestEligible !== false &&
    (episode.type === 'Special' || (!scheduleLabel(episode).startsWith('Upcoming') && requestEligible(episode)));

  function renderRow(entry) {
    const {episode, note, request, verify,actions}=entry;
    const membership = episode.availability==='available' ? null : episode.existingRequest;
    if (membership?.requestId > 0) {
      if (!entry.receipt) {
        entry.receipt=element('a', '', 'text-link request-receipt-link');
        actions.append(entry.receipt);
      }
      entry.receipt.href=requestRoute(membership.requestId);
      const label=(membership.justSaved?'':episodeRequestLabel(membership.state)+' · ')+'View request #'+membership.requestId;
      if(entry.receipt.textContent!==label)entry.receipt.textContent=label;
      entry.receipt.hidden=false;
    } else if(entry.receipt) entry.receipt.hidden=true;
    if(episode.availability==='available'&&!entry.links&&plexChoice){
      entry.links=plexChoice(()=>episode);actions.append(entry.links);
    }
    entry.links?.update();
    const schedule = scheduleLabel(episode);
    const availability = availabilityLabel(episode) ||
      (schedule.startsWith('Upcoming') ? '' : 'No verified Plex match');
    const text = [schedule, availability].filter(Boolean).join(' · ');
    if (note.textContent !== text) note.textContent = text;
    if (verify.disabled !== checking) verify.disabled = checking;
    if (request?.parentNode) {
      const hidden = !!membership || !canRequest(episode);
      const disabled = hidden || requesting !== null;
      if (request.disabled !== disabled) request.disabled = disabled;
      // Keep the eligibility status in the row, without a dead request action.
      if (request.hidden !== hidden) request.hidden = hidden;
      const label = requesting === episode.id ? 'Saving request…' :
        episode.type !== 'Special' ? 'Request episode' :
        schedule.startsWith('Upcoming') ? 'Save Special request' : 'Request Special';
      if (request.textContent !== label) request.textContent = label;
    }
  }

  function refresh() { for (const row of rows) renderRow(row); }
  let page = 0;
  const paging = element('div', undefined, 'episode-paging');
  const previous = element('button','Previous episodes','quiet');
  const next = element('button','Next episodes','quiet');
  const indicator = element('span');
  previous.type = next.type = 'button';
  paging.append(previous,indicator,next);
  paging.hidden = true;
  regular.append(paging);
  function showPage(index) {
    const all = ordered.get(regularList);
    page = Math.min(Math.max(index,0),Math.max(0,Math.ceil(all.length/100)-1));
    const visible = all.slice(page*100,page*100+100);
    if (all.length > 100) regularList.replaceChildren(...visible.map(entry=>entry.row));
    paging.hidden = all.length <= 100;
    previous.disabled = page===0;
    next.disabled = page*100+100 >= all.length;
    indicator.textContent = `${page*100+1}–${page*100+visible.length} of ${all.length} loaded`;
  }
  previous.addEventListener('click',()=>showPage(page-1));
  next.addEventListener('click',()=>showPage(page+1));
  function locate(id) {
    const entries = ordered.get(regularList);
    const index = entries.findIndex(entry=>entry.episode.id===id);
    if(index<0)return null;
    showPage(Math.floor(index/100));
    return entries[index].row;
  }
  function finishPage() {
    showPage(Math.floor((ordered.get(regularList).length-1)/100));
    regular.hidden = regularList.children.length === 0;
    extras.hidden = extrasList.children.length === 0;
    other.hidden = otherList.children.length === 0;
  }

  function append(episode, otherSpecial = false) {
    const row = element('li', undefined, 'episode-entry');
    row.dataset.episodeId = String(episode.id);
    const title = entryLabel(episode);
    const note = element('span', '', 'muted');
    const description = element('div', undefined, 'episode-entry-description');
    description.append(element('strong', title), note);
    const verify = element('button', 'Check in Plex', 'quiet');
    verify.type = 'button';
    verify.setAttribute('aria-label', `Check in Plex · ${title}`);
    const result = element('p', '', 'muted episode-check-result');
    result.setAttribute('role', 'status');
    const actions = element('div', undefined, 'episode-check-actions');
    if (canCheck) actions.append(verify);
    verify.addEventListener('click', async () => {
      if (checking || !isCurrentDetail()) return;
      checking = true;
      refresh();
      try { await checkAvailability(episode, result, refresh); }
      finally { checking = false; refresh(); }
    });

    const special = episode.type === 'Special';
    let request;
    if (canSave) {
      request = element('button', special ? 'Request Special' : 'Request episode', 'quiet');
      request.type = 'button';
      request.setAttribute('aria-label', `Request ${title}`);
      request.addEventListener('click', async () => {
        if (requesting !== null || !request.parentNode || episode.existingRequest || !canRequest(episode) || !isCurrentDetail()) return;
        requesting = episode.id;
        row.dataset.saving='true';
        refresh();
        try {
          const requestId = await saveEpisode(episode, `episode-${episode.id}`,
            `${episode.type.toLowerCase()} ${episode.number}`);
          if (Number.isSafeInteger(requestId) && requestId > 0 && isCurrentDetail()) {
            episode.existingRequest={requestId,state:'saved',justSaved:true};
            refresh();
            actions.querySelector?.('a.request-receipt-link')?.focus?.({ preventScroll: true });
          }
        } finally { requesting = null; row.dataset.saving='false'; refresh(); }
      });
      actions.append(request);
    }
    row.append(description, actions, result);
    const list = otherSpecial ? otherList : special ? extrasList : regularList;
    const entries = ordered.get(list);
    const entry = { episode, note, request, row, verify,actions };
    renderRow(entry);
    if (entries.length === 0 || compare(entries.at(-1).episode, episode) <= 0) {
      list.append(row);
      entries.push(entry);
    } else {
      let low = 0, high = entries.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (compare(entries[middle].episode, episode) <= 0) low = middle + 1;
        else high = middle;
      }
      const before = entries[low]?.row;
      list.insertBefore(row, before?.parentNode===list ? before : null);
      entries.splice(low, 0, entry);
    }
    rows.push(entry);
  }

  return { sections: [regular, extras, other], append, finishPage, refresh, locate };
}
