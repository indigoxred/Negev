import { playableFilmEdition } from './film-editions.mjs';
import { filmEntryRequestState } from './season-availability-presentation.mjs';
import { episodeScheduleLabel } from './episode-schedule.mjs';
import { createEpisodeRows } from './detail-episode-rows.mjs';
import { requestFailureMessage, savedRequestMessage } from './request-feedback.mjs';
import { displayTitlePunctuation } from './title-preference.mjs';
import { describeSeasonSpecial } from './season-extra-catalogue.mjs';

export function createDetailEpisodeControls(view) {
  const { api, currentAcquisitionNotice, data, element, isCurrentDetail, item, loadRequests, message, notReleased, pager, panel, relatedHeading, refreshAvailabilitySummary, requestKeys, state, Event = globalThis.Event } = view;
  // One explicit check at a time: a pending or incomplete public observation
  // is Unknown, never a claim that an episode is missing.
  if ((pager.episodes.length > 0 || pager.nextPage !== null) &&
      (!notReleased || data.kind === 'series' &&
        (pager.nextPage !== null || pager.episodes.some(episode => episode.type === 'Special')))) {
    const series = data.kind === 'series';
    const canCheck = state?.user?.role === 'admin';
    const check = element('div', undefined, 'availability-check');
    const label = element('label', 'Film entry');
    const select = element('select');
    const episodeGroup = element('optgroup');
    episodeGroup.label = data.kind === 'movie' ? 'Film entries' : 'Episodes';
    const specialGroup = element('optgroup');
    specialGroup.label = 'Season extras';
    const supplemental = element('details', undefined, 'episode-supplemental');
    supplemental.append(element('summary', 'Credits and previews'));
    const supplementalSelect = element('select');
    if (select.dataset) select.dataset.entryPicker='main';
    if (supplementalSelect.dataset) supplementalSelect.dataset.entryPicker='credits';
    const supplementalGroups = new Map();
    const chooseFilmEntry = data.kind === 'movie' && data.total > 1;
    if (chooseFilmEntry) {
      const placeholder = element('option', 'Choose one film entry');
      placeholder.value = '';
      select.append(placeholder);
    }
    const scheduleLabel = episode => series
      ? episodeScheduleLabel(episode, data.scheduleAsOf ?? data.regularSchedule?.asOf) : '';
    const entryLabel = (episode) => {
      const special = episode.type === 'Special';
      const primary = episode.type === 'Episode' || special;
      const title = displayTitlePunctuation(episode.title?.trim());
      const fallback = special ? `Special S${episode.number}` :
        data.kind === 'movie' && episode.type === 'Episode' ? `Film entry ${episode.number}` : `${episode.type} ${episode.number}`;
      const generic = !title || title.toLowerCase() === `episode ${episode.number}` ||
        special && /^(?:episode\s+)?s\s*0*\d+$/i.test(title);
      return primary ? `${fallback}${generic ? '' : ` · ${title}`}` : generic ? fallback : title;
    };
    const availabilityLabel = episode => episode.availabilityRefreshFailed
      ? episode.availability === 'available' ? 'Last seen playable' : 'Current Plex result unavailable'
      : episode.availabilityNote === 'identity_pending' ? 'Episode identity pending verification'
      : episode.availabilityNote === 'reviewed_order' ? (episode.directLink ? 'Playable in Plex under a different listing' : 'Playable in Plex · select the correct version manually')
      : episode.availabilityNote === 'grouped_stories' ? 'Playable across separate Plex entries'
      : episode.availability === 'available' ?
        episode.availabilityNote === 'alternate_card'
          ? 'Playable in Plex; episode card not linked to this episode'
          : 'Playable in Plex' :
        episode.availability === 'previously_available'
          ? 'Previously playable'
          : data.kind === 'movie' && episode.type === 'Episode'
            ? 'No verified Plex match for this entry' : episode.type==='Episode' && !episode.existingRequest && scheduleLabel(episode).startsWith('Aired') ? 'No verified Plex match' : '';
    const optionText = episode =>
      [entryLabel(episode), scheduleLabel(episode), availabilityLabel(episode)].filter(Boolean).join(' · ');
    const checkAvailability = async (episode, result, render) => {
      const revision = view.beginExplicitEvidence?.();
      const current = () => isCurrentDetail() && (view.isEvidenceCurrent?.(revision) ?? true);
      result.textContent = 'Checking the public library…';
      try {
        const status = await api(`/api/catalogue/${item.anidbId}/episodes/${episode.id}/availability?kind=${data.kind}`);
        if (!current()) return;
        const refreshed = await view.refreshEpisodeEvidence?.(episode, revision);
        if (!current()) return;
        const refreshFailed = typeof view.refreshEpisodeEvidence === 'function' && !refreshed;
        if (!refreshed && !refreshFailed && status.state === 'available') {
          episode.availability = status.state;
          episode.availabilityNote = status.presentation === 'alternate_card' ? 'alternate_card' : undefined;
        }
        episode.availabilityRefreshFailed = refreshFailed;
        if (refreshed || refreshFailed || status.state === 'available') {
          render();
          refreshAvailabilitySummary();
          view.refreshRequestAction();
          view.refreshSelectedRequestAction();
        }
        result.textContent = refreshFailed
          ? 'Could not refresh Plex availability. Try the check again.'
          : episode.availability === 'available' ?
          episode.availabilityNote === 'alternate_card'
            ? 'Playable in Plex; episode card not linked to this entry'
            : 'Playable in Plex' : 'No current Plex match for this entry.';
      } catch {
        if (current()) result.textContent = 'Availability check is temporarily unavailable';
      } finally { view.endExplicitEvidence?.(revision); }
    };
    const saveEpisode = async (episode, selection, description) => {
      if (!isCurrentDetail() || !state.user) return;
      const confirmRequest = view.confirmRequest ?? globalThis.confirm?.bind(globalThis);
      if (confirmRequest) {
        const label = [item.title ?? data.title, description, episode.title].filter(Boolean).join(' · ');
        if (!confirmRequest(label+'\n\nRequest only this entry with Auto-Pick? No other episodes or future seasons will be requested.')) return;
        if (!isCurrentDetail() || !state.user || episode.availability==='available') return;
      }
      const scope = { userId: state.user.id, anidbId: item.anidbId, selection };
      try {
        const requestKey = requestKeys.pending(scope);
        const saved = await api('/api/requests', { method: 'POST',
          body: JSON.stringify({ anidbId: item.anidbId, scope: 'episodes',
            episodeIds: [episode.id], requestKey }) });
        requestKeys.saved(scope, requestKey);
        if (!isCurrentDetail()) return;
        const releaseDate = Number.isSafeInteger(saved.eligibleAfterMs) &&
          saved.eligibleAfterMs > (Date.parse(data.scheduleAsOf) || Date.now())
          ? new Date(saved.eligibleAfterMs).toISOString().slice(0, 10) : null;
        message(saved.manualChoiceRequired ? `Already covered by request #${saved.requestId}. Open that request to finish Manual Pick.` : Number.isSafeInteger(saved.requestId)
          ? `Request #${saved.requestId} saved for ${description}. ${releaseDate
            ? `Waiting for release on ${releaseDate}.` : currentAcquisitionNotice()}`
          : savedRequestMessage(saved));
        loadRequests();
        return saved.requestId;
      } catch (error) { if (isCurrentDetail()) message(requestFailureMessage(error), true); }
    };
    function plexChoice(getEpisode, caption = 'Plex links'){
      const host=element('span',undefined,'plex-choice');
      const button=element('button',caption,'quiet');
      const output=element('span');output.setAttribute('role','status');
      button.type='button';
      let revision=0;
      button.onclick=async()=>{
        const episode=getEpisode(),v=++revision;
        if(!isCurrentDetail()||episode?.availability!=='available')return;
        button.disabled=true;output.textContent='Finding verified entries…';
        try{
          const data=await api('/api/catalogue/'+item.anidbId+'/play/'+episode.id);
          if(v!==revision||!isCurrentDetail()||getEpisode()!==episode)return;
          output.replaceChildren();
          if(data.labels)output.append(element('span',data.grouped
            ? 'These stories are grouped differently in Plex. Each link opens a full entry. Seek to the named story if it starts later.'
            : 'Plex may show a different episode number or title.'));
          data.destinations.forEach((set,i)=>set.forEach((href,j)=>{
            const label=data.labels?.[j] ?? ((data.destinations.length>1?'Version '+(i+1)+' · ':'')+(set.length>1?'Part '+(j+1):'Open in Plex'));
            const link=element('a',label,'text-link');link.href=href;link.target='_blank';link.rel='noopener noreferrer';
            output.append(link);
          }));
        }catch{if(v===revision&&isCurrentDetail())output.textContent='No current direct link. Refresh this title.'}
        finally{if(v===revision)button.disabled=false}
      };
      host.append(button,output);
      host.update=()=>{revision++;host.hidden=getEpisode()?.availability!=='available'||getEpisode()?.directLink===false;output.textContent='';button.disabled=false};
      host.update();
      return host;
    }
    const seriesRows = series ? createEpisodeRows({ element, plexChoice, entryLabel, scheduleLabel,
      availabilityLabel, checkAvailability, saveEpisode, isCurrentDetail, canCheck,
      requestEligible: episode => !['airing', 'upcoming'].includes(data.releaseState) ||
        scheduleLabel(episode).startsWith('Aired'),
      canSave: typeof data.restricted === 'boolean' && data.requestsOpen !== false }) : null;
    const optionsByEpisode = new Map();
    const filmLead = series ? null : element('div',undefined,'playable-alternatives');
    function updateFilmLead() {
      if (!filmLead) return;
      const chosen = playableFilmEdition(pager.episodes, pager.nextPage);
      filmLead.hidden = !chosen.length;
      filmLead.replaceChildren();
      chosen.forEach((entry,i) => {
        const part = chosen.length > 1 ? ' part ' + (i+1) : '';
        filmLead.append(entry.directLink === true
          ? plexChoice(() => pager.episodes.find(e => e.id === entry.id && e.directLink === true),
            'Find' + part + ' in Plex')
          : element('span', 'Playable in Plex' + part + ' (direct link unavailable)', 'muted'));
      });
    }
    view.refreshEpisodeRows = () => {
      updateFilmLead();
      seriesRows?.refresh();
      for (const [episode, option] of optionsByEpisode) option.textContent = optionText(episode);
    };
    const alternatives = element('section',undefined,'playable-alternatives');
    alternatives.append(element('h3','Other playable entries'));
    alternatives.hidden = true;
    const appendOptions = (episodes, page = data) => {
      for (const episode of episodes) {
        const airedRegular = series && episode.type === 'Episode' &&
          page.releaseState !== 'upcoming' && scheduleLabel(episode).startsWith('Aired');
        if (notReleased && episode.type !== 'Special' && !airedRegular) continue;
        const classification = series ? describeSeasonSpecial(item.anidbId, episode) : {};
        if (classification.work) continue;
        const promotional = classification.presentation === 'catalogue_only';
        if (seriesRows && !promotional && (episode.type === 'Episode' || episode.type === 'Special')) {
          seriesRows.append(episode, classification.presentation === 'other_special');
          continue;
        }
        if (episode.type==='Other' && episode.availability==='available' && episode.directLink &&
            !/\b(?:trailer|preview|commercial|opening|ending|promo|credits?)\b/i.test(episode.title??'')) {
          const entry = element('div',undefined,'playable-alternate');
          entry.append(element('span',episode.title || 'Other entry '+episode.number),plexChoice(()=>episode));
          alternatives.append(entry);
          alternatives.hidden=false;
          continue;
        }
        const option = element('option', optionText(episode));
        option.value = String(episode.id);
        optionsByEpisode.set(episode, option);
        if (episode.type === 'Episode') {
          if (!episodeGroup.parentNode) select.insertBefore(episodeGroup, specialGroup.parentNode ? specialGroup : null);
          episodeGroup.append(option);
        } else if (episode.type === 'Special' && !promotional) {
          if (!specialGroup.parentNode) select.append(specialGroup);
          specialGroup.append(option);
        } else {
          const type = promotional ? 'Promotional material' : ({ Credit: 'Credits', Credits: 'Credits', Trailer: 'Trailers and previews',
            Parody: 'Parodies', Other: 'Other entries' })[episode.type] ?? 'Other entries';
          if (!supplementalGroups.has(type)) {
            const group = element('optgroup');
            group.label = type;
            supplementalGroups.set(type, group);
            supplementalSelect.append(group);
          }
          supplementalGroups.get(type).append(option);
        }
      }
      seriesRows?.finishPage();
    };
    appendOptions(pager.episodes);
    label.append(select);
    function buildAvailabilityCheck(picker, buttonLabel) {
      const button = element('button', buttonLabel, 'quiet');
      const result = element('p', '', 'muted episode-check-result');
      result.setAttribute('role', 'status');
      button.disabled = !picker.value;
      picker.addEventListener('change', () => {
        result.textContent = '';
        button.disabled = !picker.value;
      });
      button.addEventListener('click', async () => {
        const episode = pager.episodes.find(entry => String(entry.id) === picker.value);
        if (!episode || picker.disabled || !isCurrentDetail()) return;
        const option = [...picker.options].find(entry => entry.value === String(episode.id));
        button.disabled = true;
        picker.disabled = true;
        try {
          await checkAvailability(episode, result, () => { option.textContent = optionText(episode);filmLinks?.update(); updateFilmLead(); });
        } finally {
          button.disabled = !picker.value;
          picker.disabled = false;
        }
      });
      return { button, result };
    }
    const primaryCheck = buildAvailabilityCheck(select, 'Check selected film entry');
    const actions = element('div', undefined, 'episode-check-actions');
    if (canCheck) actions.append(primaryCheck.button);
    let filmLinks;
    if(!series){
      const links=filmLinks=plexChoice(()=>pager.episodes.find(e=>String(e.id)===select.value));
      select.addEventListener('change',links.update);
    }
    check.append(label, actions, primaryCheck.result);
    if (chooseFilmEntry && typeof data.restricted === 'boolean') {
      const requestSelected = element('button', 'Request selected film entry');
      let requesting = false;
      const selectedFilmState = () => filmEntryRequestState({
        episodes: pager.episodes, nextPage: pager.nextPage,
        selectedId: Number(select.value), requestsOpen: data.requestsOpen,
      });
      const updateSelection = () => {
        const status = selectedFilmState();
        requestSelected.textContent = status === 'upcoming' ? 'Film not yet released'
          : status === 'date_unknown' ? 'Release date unknown' : 'Request selected film entry';
        requestSelected.disabled = requesting ||
          selectedFilmState() !== 'requestable';
      };
      view.refreshSelectedRequestAction = updateSelection;
      select.addEventListener('change', updateSelection);
      updateSelection();
      requestSelected.addEventListener('click', async () => {
        const episode = pager.episodes.find((entry) => String(entry.id) === select.value);
        if (requesting || selectedFilmState() !== 'requestable' ||
            episode?.type !== 'Episode') return;
        requesting = true;
        if (requestSelected.dataset) requestSelected.dataset.saving='true';
        updateSelection();
        try {
          await saveEpisode(episode, `film-entry-${episode.id}`, `film entry ${episode.number}`);
        } finally { requesting = false; if (requestSelected.dataset) requestSelected.dataset.saving='false'; updateSelection(); }
      });
      actions.append(requestSelected);
    }
    if(filmLinks)actions.append(filmLinks);
    const advanced = element(series ? 'section' : 'details', undefined, 'episode-tools');
    const supplementalCheck = element('div', undefined, 'availability-check');
    const supplementalLabel = element('label', 'Credit or preview');
    supplementalLabel.append(supplementalSelect);
    const extraCheck = buildAvailabilityCheck(supplementalSelect, 'Check selected entry');
    supplementalCheck.append(supplementalLabel);
    if (canCheck) supplementalCheck.append(extraCheck.button, extraCheck.result);
    supplemental.append(supplementalCheck);
    const syncGroups = () => {
      check.hidden = !episodeGroup.parentNode && !specialGroup.parentNode;
      supplemental.hidden = supplementalGroups.size === 0;
    };
    syncGroups();
    if (seriesRows && Array.isArray(data.episodeDirectory)) {
      const form = element('form',undefined,'episode-paging');
      const input = element('input');
      input.type='number';input.min='1';input.required=true;
      input.placeholder='Episode number';
      input.setAttribute('aria-label','Episode number');
      const go=element('button','Find episode','quiet');go.type='submit';
      const output=element('div');
      output.setAttribute('aria-live','polite');
      let search=0;
      const locateEpisode=async number=>{
        const token=++search;
        input.value=String(number);
        output.replaceChildren();
        const candidates=data.episodeDirectory.filter(entry=>entry[0]===number);
        if(candidates.length!==1){output.textContent='No unique episode with that number.';return;}
        const [,id,page]=candidates[0];
        let row=seriesRows.locate(id);
        if(!row){
          output.textContent='Finding episode…';
          try{
            const response=await api('/api/catalogue/'+item.anidbId+'?page='+page);
            if(!isCurrentDetail()||token!==search)return;
            const episode=response.episodes?.find(ep=>ep.id===id&&ep.number===number&&ep.type==='Episode');
            if(response.anidbId!==item.anidbId || response.page!==page || !episode) throw Error();
            const result=createEpisodeRows({element,plexChoice,entryLabel,scheduleLabel,
              availabilityLabel,checkAvailability,saveEpisode,isCurrentDetail,canCheck,
              canSave:typeof data.restricted==='boolean'&&data.requestsOpen!==false,
              requestEligible:ep=>!['airing','upcoming'].includes(data.releaseState)||scheduleLabel(ep).startsWith('Aired')});
            result.append(episode);result.finishPage();
            output.replaceChildren(result.sections[0]);
            row=result.locate(id);
          }catch{if(isCurrentDetail()&&token===search)output.textContent='Episode unavailable. Refresh the title and try again.';return;}
        }
        row.tabIndex=-1;row.focus();row.scrollIntoView({block:'center'});
      };
      view.locateEpisode=locateEpisode;
      form.addEventListener('submit',event=>{event.preventDefault();void locateEpisode(Number(input.value))});
      form.append(input,go);
      advanced.append(form,output);
    }
    if (seriesRows) advanced.append(...seriesRows.sections, supplemental);
    else advanced.append(element('summary', 'Film entries and extras'), check, supplemental);
    panel.insertBefore(alternatives, relatedHeading ?? null);
    if (filmLead) {
      updateFilmLead();
      panel.insertBefore(filmLead, relatedHeading ?? null);
    }
    panel.insertBefore(advanced, relatedHeading ?? null);
    if (pager.nextPage !== null) {
      const more = element('button', 'Show more episodes');
      view.loadNextEpisodePage = async (notifyError = true) => {
        if (pager.nextPage === null || more.disabled) return false;
        more.disabled = true;
        try {
          const page = await api(`/api/catalogue/${item.anidbId}?page=${pager.nextPage}`);
          if (!isCurrentDetail()) return false;
          const added = pager.append(page);
          if (added.state !== 'appended') throw new Error('Episode list changed; select the title again');
          const hadSelection = !!select.value;
          const hadSupplementalSelection = !!supplementalSelect.value;
          appendOptions(added.episodes, page);
          updateFilmLead();
          syncGroups();
          if (!hadSelection && select.value) select.dispatchEvent(new Event('change'));
          if (!hadSupplementalSelection && supplementalSelect.value) supplementalSelect.dispatchEvent(new Event('change'));
          refreshAvailabilitySummary();
          view.refreshRequestAction();
          if (pager.nextPage === null) more.remove();
          else more.disabled = false;
          return true;
        } catch (error) {
          if (notifyError && isCurrentDetail()) message(error.message, true);
          more.disabled = false;
          return false;
        }
      };
      more.addEventListener('click', () => { void view.loadNextEpisodePage(); });
      advanced.append(more);
    }
  }

}
