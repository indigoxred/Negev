import { requestPresentation, requestNeedsReleaseChoice, requestHasPendingAcquisition,
  requestCanEditReleasePreference, requestCanAutoPickFutureEpisodes } from './request-progress-text.mjs';
import { preparationPresentation, requestFailureMessage } from './request-feedback.mjs';
import { watchingNextAirLabel } from './episode-schedule.mjs';
import { titleRoute, requestRoute } from './consumer-route.mjs';
import { renderSeasonExtrasReceipt } from './season-extras-receipt.mjs';

export { matchesRequest } from './request-match.mjs';

const requestDateFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
});

// Owns request lists, preparation history and request status rendering. Construction does not register event handlers.
export function createRequestController({ api, byId, element, message, posterImage, preferredDisplayTitle, releaseDialog, requestResponses, restoreRoutePosition, sessionResponses, state, titleLabel, storage, document = globalThis.document, window = globalThis.window }) {
  const historyPreferences=new Map();
  const watchPages = { key: null, loaded: false, oldestId: null, read: null };
  const historyPages = { key: null, loaded: false, oldestId: null, read: null };
  const preparationPages = { key: null, loaded: false, oldestId: null, read: null };
  const extrasPages = { key: null, loaded: false, oldestId: null, read: null, nextBeforeId: null };
  const preferenceKey=(owner,group)=>`negev.history.${owner}.${group}`;
  function historyOpen(owner,group){
    const key=preferenceKey(owner,group);
    if(historyPreferences.has(key))return historyPreferences.get(key);
    try{return (storage??globalThis.localStorage)?.getItem(key)!=='closed';}catch{return true;}
  }
  function requestTimestamp(createdMs) {
    const date = Number.isSafeInteger(createdMs) && createdMs >= 0 ? new Date(createdMs) : null;
    if (!date || !Number.isFinite(date.getTime())) {
      return element('small', 'Request date unavailable', 'request-date muted');
    }
    const time = element('time', `Requested ${requestDateFormat.format(date)}`, 'request-date muted');
    time.dateTime = date.toISOString();
    return time;
  }
  function requestArtwork(item){
    const frame=element('span',undefined,'request-art poster-frame');
    if(item.metadataHidden)frame.append(element('span','Artwork hidden','muted'));
    else frame.append(posterImage(item));return frame;
  }
  function expandedRequestDetails(list) {
    return new Map([...list.querySelectorAll('.request-row[data-request-id]')]
      .map(row => [row.dataset.requestId,
        new Set([...row.querySelectorAll('details[open]')].map(details => details.className))]));
  }

  function restoreRequestFocus(list, active) {
    const requestId = active?.closest?.('.request-row')?.dataset.requestId;
    const group = active?.closest?.('.request-group')?.dataset.requestGroup;
    if (!requestId && !group) return;
    const container = requestId ? list.querySelector(`.request-row[data-request-id="${requestId}"]`)
      : list.querySelector(`.request-group[data-request-group="${group}"]`);
    const matching = [...container?.querySelectorAll('a, button, summary, select') ?? []].find(node =>
      node.tagName === active.tagName && node.className === active.className &&
      node.getAttribute('href') === active.getAttribute('href') &&
      (node.tagName === 'SUMMARY' ? node.parentElement.className === active.parentElement.className
        : node.textContent === active.textContent));
    (matching ?? byId('main-content'))?.focus({ preventScroll: true });
  }

  async function readPages(url, suffix, through, isCurrent, beforeId = null) {
    const items = new Map();
    let previousCursor = beforeId;
    let nextBeforeId = null;
    do {
      const page = await api(url + suffix);
      if (!isCurrent()) return null;
      for (const item of page.items) items.set(item.id, item);
      nextBeforeId = page.nextBeforeId;
      if (nextBeforeId != null && previousCursor !== null && nextBeforeId >= previousCursor) {
        throw new Error('Request page could not advance.');
      }
      if (nextBeforeId == null || through == null || nextBeforeId <= through) break;
      previousCursor = nextBeforeId;
      suffix = `${url.includes('?') ? '&' : '?'}beforeId=${nextBeforeId}`;
    } while (true);
    const rows = [...items.values()];
    if (through !== null) {
      const window = rows.filter(item => item.id >= through);
      // A new head row can push the retained boundary into the next page.
      // Leave the untouched tail behind the user's Show older control.
      if (window.length < rows.length) {
        return { items: window, nextBeforeId: through };
      }
    }
    return { items: rows, nextBeforeId };
  }

  function rememberPage(retained, items, append, through = null) {
    if (!append) retained.oldestId = through;
    for (const { id } of items) {
      if (retained.oldestId === null || id < retained.oldestId) retained.oldestId = id;
    }
    retained.loaded = true;
  }

  function updatePlexLink(actions,item,prior){
    actions.querySelector('.request-plex-link')?.remove();
    if(item.metadataHidden||item.status==='cancelled')return;
    const ids=[...new Set(item.directIds ?? item.playableIds??[])].filter(id=>item.episodeIds?.includes(id));
    if(!ids.length){
      if (item.playableIds?.length) actions.append(element('small','Verified in Plex · direct link unavailable','muted'));
      return;
    }
    const labelsKey = JSON.stringify(ids.map(id=>[id,item.episodeLabels?.[id]]));
    if (item.linkRevision && prior?.dataset.linkRevision === item.linkRevision &&
        prior.negevLabels === labelsKey) {
      actions.append(prior);
      return;
    }
    const epoch=sessionResponses.current();
    const host=element('div',undefined,'request-plex-link');
    const output=element('div');output.setAttribute('aria-live','polite');
    const saved = Number(prior?.querySelector('select')?.value);
    let id=ids.includes(saved)?saved:ids[0],revision=0;
    host.negevLabels = labelsKey;
    host.dataset.linkRevision = item.linkRevision ?? '';
    if(ids.length>1){
      const select=element('select');select.setAttribute('aria-label','Playable episodes for request #'+item.id);
      for(const key of ids){
        const option=element('option',item.episodeLabels?.[key]??'AniDB episode '+key);
        option.value=String(key);select.append(option);
      }
      select.value = String(id);
      select.addEventListener('change',()=>{id=Number(select.value);revision++;output.replaceChildren();button.disabled=false});
      host.append(select);
    }
    const button=element('button','Find in Plex','quiet');button.type='button';
    button.addEventListener('click',async()=>{
      if(!ids.includes(id)||!sessionResponses.isCurrent(epoch))return;
      const seq=++revision,valid=()=>revision===seq&&sessionResponses.isCurrent(epoch);
      button.disabled=true;output.textContent='Finding verified entries…';
      try{
        const data=await api('/api/catalogue/'+item.anidbId+'/play/'+id);
        if(!valid())return;
        output.replaceChildren();
        if(!data.destinations?.length||data.destinations.some(set=>!Array.isArray(set)||!set.length))throw Error();
        if(data.labels)output.append(element('span',data.grouped
          ? 'These stories are grouped differently in Plex. Each link opens a full entry. Seek to the named story if it starts later.'
          : 'Plex may show a different episode number or title.'));
        data.destinations.forEach((set,i)=>set.forEach((href,j)=>{
          const label=data.labels?.[j] ?? ((data.destinations.length>1?'Version '+(i+1)+' · ':'')+(set.length>1?'Part '+(j+1):'Open in Plex'));
          const link=element('a',label,'text-link');
          link.href=href;link.target='_blank';link.rel='noopener noreferrer';output.append(link);
        }));
      }catch{if(valid())output.textContent='No current Plex link. Refresh requests.'}
      finally{if(valid())button.disabled=false}
    });
    host.append(button,output);actions.append(host);
  }

  async function loadRequestView(view, append = false, silent = false) {
    if (!state.user) return;
    const session = sessionResponses.current();
    const responseEpoch = requestResponses[view];
    const userId = state.user?.id;
    const scope = state.requestScope;
    const watching = view === 'watching';
    const focused = state.focusedRequestId;
    const filter=focused?null:state.requestFilter;
    const key = `${session}:${userId}:${scope}:${focused ?? ''}:${JSON.stringify(filter)}`;
    const retained = watching ? watchPages : historyPages;
    const sameWindow = retained.key === key && retained.visit === state.requestVisit;
    const resume = !focused && !sameWindow && state.requestReturn && state.requestReturn.scope === scope
      ? state.requestReturn[view] : null;
    // A new visit changes the pagination boundary. Keep the same member's
    // existing view visible until its replacement arrives.
    const loaded = retained.key === key && retained.loaded;
    const inFlight = retained.read !== null && responseEpoch.isCurrent(retained.read);
    if (sameWindow && inFlight && append) {
      if (!retained.appending && loaded) retained.appendAfterRefresh = true;
      return;
    }
    if (sameWindow && inFlight && silent) return;
    if (append && (!loaded || state.nextBeforeId[view] == null)) return;
    const listRequest = responseEpoch.invalidate();
    if (!sameWindow) {
      retained.loaded = loaded;
      retained.oldestId = resume ?? null;
      retained.error = null;
      retained.appendAfterRefresh = false;
      if (!watching) state.requestHistoryExpanded = resume != null;
    }
    retained.key = key;
    retained.visit = state.requestVisit;
    retained.read = listRequest;
    retained.appending = append;
    const isCurrent = () => sessionResponses.isCurrent(session) &&
      responseEpoch.isCurrent(listRequest) && state.user?.id === userId &&
      state.requestScope === scope && state.focusedRequestId === focused;
    const list = byId(watching ? 'watch-list' : 'request-list');
    const more = byId(watching ? 'more-watches' : 'more-requests');
    if (!append && !loaded) {
      state.nextBeforeId[view] = null;
      more.hidden = true;
      if (!silent || !sameWindow) {
        list.replaceChildren(element('p', watching ? 'Loading watches…' : 'Loading requests…', 'muted'));
      }
    }
    const beforeId = append ? state.nextBeforeId[view] : null;
    const suffix = beforeId === null ? '' : `&beforeId=${beforeId}`;
    const through = !append && !focused ? resume ??
      ((watching || state.requestHistoryExpanded) ? retained.oldestId : null) : null;
    try {
      const url = `/api/requests?view=${focused || filter && !watching ? 'all' : view}&scope=${scope}`;
      const params=filter?'&limit=50&'+new URLSearchParams(filter):'';
      const page = await readPages(url+params, focused ? `&requestId=${focused}` : suffix,
        through, isCurrent, beforeId);
      if (!page || !isCurrent()) return;
      // Read at commit time: respect sections toggled while the poll was pending.
      const openDetails = loaded && !append ? expandedRequestDetails(list) : new Map();
      const expandedGroups = loaded && !watching && !append
        ? new Map([...list.querySelectorAll('details.request-group')]
          .filter(group=>!group.negevFocusForced && (!focused || group.negevFocusedRequestId===focused))
          .map(group=>[group.dataset.requestGroup,group.open])) : new Map();
      const active = loaded && !append ? document?.activeElement : null;
      const anchor = silent && loaded && !append && list.getBoundingClientRect ?
        [...list.querySelectorAll('.request-row[data-request-id]')].find(row => {
          const bounds = row.getBoundingClientRect();
          return bounds.bottom > 0 && bounds.top < window.innerHeight;
        }) : null;
      const anchorTop = anchor?.getBoundingClientRect().top;
      const priorLinks = new Map();
      if (loaded && !append) {
        for (const row of list.querySelectorAll('.request-row[data-request-id]')) {
          priorLinks.set(row.dataset.requestId,row.querySelector('.request-plex-link'));
        }
      }
      const focusedControl = active && list.contains?.(active) ? active : null;
      const loadedIds = append ? new Set([...list.querySelectorAll('.request-row[data-request-id]')]
        .map(row => Number(row.dataset.requestId))) : null;
      if (!append) {
        list.replaceChildren();
      }
      list.querySelector('.history-empty')?.remove();
      if (!watching && !list.querySelector('.request-row') && page.items.length === 0) {
        list.append(element('p', filter?(page.nextBeforeId?'No match in this page. Show older requests to continue.':'No matching requests. Check Watching, the owner selection or clear the filters.'):'No finished or one-time requests yet. Search for an anime to begin.', 'muted history-empty'));
      }
      for (const item of page.items) {
        if (loadedIds?.has(item.id)) continue;
        const row = element('div', undefined, 'request-row request-entry');
        row.dataset.requestId=String(item.id);
        row.append(requestArtwork(item));
        const heading = element('div',undefined,'request-heading');
        const targetCount = item.metadataHidden ? item.targetCount ?? item.progress?.targetCount ?? 0 : item.episodeIds.length;
        const verifiedCount = !item.metadataHidden && item.kind==='series' && targetCount &&
          Array.isArray(item.playableIds) ? new Set(item.playableIds).size : null;
        const requestedScope = verifiedCount !== null && verifiedCount > 0 && verifiedCount <= targetCount
          ? verifiedCount + '/' + targetCount + ' requested episodes playable'
          : item.kind === 'movie'
          ? targetCount === 1 ? 'Film requested' : `${targetCount} film parts requested`
          : `${targetCount} episode${targetCount === 1 ? '' : 's'} requested`;
        heading.append(titleLabel({ ...item, title: item.title ||
          `${item.kind === 'movie' ? 'Film' : 'Series'} · AniDB ${item.anidbId}` }),
          element('small', `${item.kind === 'movie' ? 'Film' : 'Series'} · ` +
            `${requestedScope} · ` +
            `${item.monitorFuture ? (item.watchClosed ? 'Future-episode watch finished' : item.monitoring?.paused?'Future downloads paused':'Watching for future episodes') : 'One-time request'}`),
          element('small', `Requested by ${item.requesterName || `User #${item.requesterId}`}`,
            'request-owner'));
        const number=element('a',`Request #${item.id}`,'text-link request-number');
        number.href=requestRoute(item.id);heading.append(number);
        heading.append(requestTimestamp(item.createdMs));
        const details = element('div', undefined, 'request-details');
        if(item.timing&&!item.metadataHidden&&item.status==='held'){
          const t=item.timing;
          details.append(element('small',t.stage+' · Last checked '+requestDateFormat.format(t.checked)+
            (t.next>Date.now()?' · Next check '+requestDateFormat.format(t.next):'')));
        }
        const actions = element('div', undefined, 'request-actions');
        if(!item.metadataHidden){
          const openTitle = element('a', item.watchClosed ? 'View title and choose missed episodes →' : 'View title →', 'text-link');
          openTitle.href = titleRoute(item.anidbId);actions.append(openTitle);
        }
        if (state.user?.role === 'admin' && !item.metadataHidden) {
          const technical = element('details', undefined, 'request-technical');
          technical.append(element('summary', 'Technical details'),
            element('small', `AniDB ${item.anidbId} · Request #${item.id}`));
          details.append(technical);
        }
        const presentation = requestItemPresentation(item);
        updatePlexLink(actions, item, priorLinks.get(String(item.id)));
        const status = element('div', undefined,
          `request-status status-${presentation.group}`);
        status.negevRequest = item;
        renderRequestStatus(status, presentation);
        row.append(heading, status, actions);
        if (state.user?.role === 'admin' && item.status === 'held' &&
            item.progress?.state === 'owner_review_pending' && item.canCancel === true) {
          for (const [action, label] of [['approve', 'Approve request'],
            ['cancel', 'Cancel request']]) {
            const control = element('button', label, action === 'approve' ? 'primary' : 'quiet');
            control.type = 'button';
            control.addEventListener('click', async () => {
              if (!window.confirm(action === 'approve'
                ? 'Approve this request and allow Negev to look for a download?'
                : 'Cancel this request? No media files will be removed.')) return;
              control.disabled = true;
              try {
                await api(`/api/admin/requests/${item.id}/review`, {
                  method: 'POST', body: JSON.stringify({ action }) });
                message(action === 'approve' ? 'Request approved for acquisition.' :
                  'Request cancelled. No media files were removed.');
                loadRequests();
              } catch (error) { message(error.message, true); control.disabled = false; }
            });
            actions.append(control);
          }
        } else if (item.status === 'held' && item.canCancel !== false &&
            (item.requesterId === state.user?.id || state.user?.role === 'admin')) {
          const cancel = element('button', 'Cancel request', 'quiet');
          cancel.type = 'button';
          cancel.addEventListener('click', async () => {
            if(!window.confirm('Cancel this request? Existing files stay in place. Airing tracking stays unchanged.'))return;
            cancel.disabled = true;
            try {
              const result = await api(`/api/requests/${item.id}/cancel`, {
                method: 'POST', body: JSON.stringify({}) });
              if (!sessionResponses.isCurrent(session) || state.user?.id !== userId) return;
              if (result?.state !== 'cancelled' || result.requestId !== item.id) {
                throw new Error('Negev could not confirm cancellation. Refresh before trying again.');
              }
              if (list.contains?.(row)) {
                const cancelled = { ...item, status: 'cancelled', releaseSelection: null, preferredWait: null };
                status.negevRequest = cancelled;
                renderRequestStatus(status, requestItemPresentation(cancelled));
                cancel.remove();
                details.replaceChildren();
                updatePlexLink(actions, cancelled, requestItemPresentation(cancelled));
                if (!watching) {
                  requestGroupRows(list, 'cancelled').append(row);
                  for (const group of list.querySelectorAll('[data-request-group]')) {
                    if (!group.querySelector('.request-row')) group.remove();
                  }
                  updateHistoryGroupCounts(list);
                }
              }
              message('Request cancelled. Existing files have not been removed.');
              loadRequests();
            } catch (error) {
              if (sessionResponses.isCurrent(session) && state.user?.id === userId) {
                message(error.message, true);
                cancel.disabled = false;
              }
            }
          });
          actions.append(cancel);
        } else if (!item.ownershipUncertain && item.status === 'held' && item.canCancel === false) {
          const cancellationInfo = element('details', undefined, 'request-cancellation-info');
          cancellationInfo.append(element('summary', 'Cancellation'), element('small',
            item.progress?.sharedTransfer ? 'This download is shared. Cancelling it would interrupt other requests.' :
              'Cancellation is unavailable once release processing starts, even before a download begins.', 'muted'));
          details.append(cancellationInfo);
        }
        if (!item.ownershipUncertain && !item.metadataHidden && item.progress?.stallWait) {
          details.append(element('small',item.progress.stallWait==='import'
            ? 'Checking for a possible import before switching releases. Negev will retry automatically.'
            : 'The current download changed during verification. Negev will check again before switching.', 'muted'));
        }
        if (!item.ownershipUncertain && !item.metadataHidden && state.releaseSearch && requestNeedsReleaseChoice(item) &&
            (state.user?.role === 'admin' || item.requesterId === state.user?.id)) {
          const tools=element('div',undefined,'release-search-actions');
          const recovery = item.releaseSelection?.mode==='auto' && item.releaseSelection.phase==='consumed';
          const choices = recovery ? [['manual',item.progress.earlyRecovery?'Try another release':'Manual Pick']] : item.releaseSelection?.reselectionRequired
            ? [['manual','Choose remaining episodes']]
            : item.releaseSelection?.mode === 'manual' && item.releaseSelection?.phase === 'consumed'
              ? [['manual','Choose another release'],['auto','Auto-Pick remaining episodes']]
              : [['auto','Auto-Pick'],['manual','Manual Pick']];
          for(const [mode,label] of choices) {
            const search=element('button',label,'quiet');
            search.addEventListener('click',()=>{void releaseDialog.open({requestId:item.id,title:preferredDisplayTitle(item)??'Anime request',mode,
              ...(recovery && item.progress.manualEpisodeIds ? {recoveryEpisodeIds:item.progress.manualEpisodeIds} : {})});});
            tools.append(search);
          }
          const releaseOptions = element('details', undefined, 'request-release-options');
          releaseOptions.append(element('summary', 'Release options'), tools);
          if (recovery) {
            const labels = item.progress.manualEpisodeIds?.map(id =>
              item.episodeLabels?.[id] || item.episodeNames?.[id] || (item.kind==='movie' ? 'Film' : 'Episode ID '+id));
            const targets = labels?.length ? labels.slice(0,4).join(', ')+(labels.length>4?' and '+(labels.length-4)+' more':'')+': ' : '';
            const why = item.progress.earlyRecovery ? 'No data received yet. You can choose another release or let Auto-Pick keep checking.' : item.progress.stalledRecovery
              ? 'No viable automatic release. The stalled download is preserved.'
              : 'Auto-Pick hasn’t found a suitable release yet.';
            const explanation=element('div',undefined,'request-recovery');
            explanation.append(element('small',targets+why+' Manual Pick applies only to these targets. Auto-Pick stays on for the rest.'));
            if (labels?.length>4) {
              const full=element('details');
              full.append(element('summary','All episodes needing a release'),element('small',labels.join(', ')));
              explanation.append(full);
            }
            row.append(explanation);
            actions.append(tools);
          } else details.append(releaseOptions);
        }
        if (!item.ownershipUncertain && !item.metadataHidden && state.releaseSearch &&
            requestCanAutoPickFutureEpisodes(item) && (state.user?.role === 'admin' || item.requesterId === state.user?.id)) {
          const future = element('div', undefined, 'request-release-actions');
          const reconfirm = item.releaseSelection?.futureOnlyReconfirmation === true;
          const auto = element('button', reconfirm ? 'Confirm future Auto-Pick' : 'Auto-Pick future episodes', 'quiet');
          auto.addEventListener('click', async () => {
            const epoch = sessionResponses.current();
            const path = `/api/requests/${item.id}/release-choice`;
            auto.disabled = true;
            try {
              const { control } = await api(`${path}?context=cached`);
              if (!sessionResponses.isCurrent(epoch)) return;
              await api(path, { method: 'POST', body: JSON.stringify({ action: 'future-auto', revision: control.revision }) });
              if (!sessionResponses.isCurrent(epoch)) return;
              message('Auto-Pick enabled for future episodes.');
              loadRequests();
            } catch (error) {
              if (sessionResponses.isCurrent(epoch)) message(requestFailureMessage(error), true);
            } finally { auto.disabled = false; }
          });
          future.append(element('small', reconfirm ? 'Future Auto-Pick needs a new start date.' :
            'Future episodes use Manual Pick.', 'muted'), auto);
          details.append(future);
        }
        if(!item.ownershipUncertain&&!item.metadataHidden&&state.releaseSearch&&requestCanEditReleasePreference(item)&&
            (state.user?.role==='admin'||item.requesterId===state.user?.id)) {
          const preference=element('div',undefined,'request-group-preference');
          const edit=element('button','Release-group preference','quiet');
          edit.addEventListener('click',()=>{void releaseDialog.open({requestId:item.id,title:preferredDisplayTitle(item)??'Anime request',preferenceOnly:true});});
          preference.append(edit);
          if(item.releasePreference?.groupHidden)preference.append(element('small','Saved group hidden by account permissions','muted'));
          else if(item.releasePreference?.group)preference.append(element('small','Preferred group: '+item.releasePreference.group,'muted'));
          details.append(preference);
        }
        if(!item.metadataHidden&&item.monitoring&&item.requesterId===state.user.id){
          const m=item.monitoring;
          details.append(element('small','This affects newly aired episodes only. Tracking, saved selections and downloads continue.'));
          const choices=m.paused?[['resume','Resume from tomorrow']]:[['pause','Pause future downloads']];
          if(m.paused||m.cutoff)choices.push(['catch-up','Include missed episodes']);
          for(const [action,label] of choices){
            const b=element('button',label,'quiet');b.type='button';
            b.onclick=async()=>{
              if(action==='catch-up'&&!window.confirm('Include all missed aired episodes under your existing release settings?'))return;
              b.disabled=true;
              try{
                await api('/api/requests/'+item.id+'/monitoring',{method:'POST',body:JSON.stringify({revision:m.revision,action})});
                if(isCurrent())loadRequests();
              }catch(e){if(isCurrent()){message(e.message,true);b.disabled=false}}
            };
            details.append(b);
          }
        }
        if(!item.metadataHidden&&item.playableIds&&item.episodeIds?.length){
          const playable=new Set(item.playableIds);
          for(const [label,ok] of [['Playable',true],['Outstanding',false]]){
            const ids=(item.displayEpisodeIds ?? item.episodeIds).filter(id=>playable.has(id)===ok);
            if(ids.length)details.append(element('small',label+' · '+ids.map(id=>{
              const name = item.episodeNames?.[id];
              return (item.episodeLabels?.[id] || 'AniDB #'+id) + (name && !ok ? ' · '+name : '');
            }).join(', ')));
          }
        }
        if (details.childElementCount) {
          const more = element('details', undefined, 'request-more');
          more.append(element('summary', 'Details & options'), details);
          row.append(more);
        }
        const expanded = openDetails?.get(String(item.id));
        if (expanded) for (const section of row.querySelectorAll('details')) {
          section.open = expanded.has(section.className);
        }
        if (watching) list.append(row);
        else {
          let group = presentation.group;
          if (item.archived) group='archived';
          else if (group==='watching') group=item.progress?.targetCount===0?'upcoming':'waiting';
          else if (group==='active' && (item.progress?.waitingForRelease ||
              item.progress?.state==='import_identity_waiting')) group='waiting';
          requestGroupRows(list,group,expandedGroups).append(row);
        }
      }
      if (focused) for(const group of list.querySelectorAll('details.request-group')) {
        group.negevFocusedRequestId=focused;
        if(!expandedGroups.has(group.dataset.requestGroup)) {
          group.negevFocusForced=true;group.negevTemporaryOpen=true;group.open=true;
        }
      }
      if (watching) {
        list.querySelector('.watch-list-state')?.remove();
        if (!list.querySelector('.request-row')) list.append(element('p', page.nextBeforeId == null
          ? filter?'No matching watches. Try Recent or clear the filters.':'No Airing shows are being watched.'
          : 'Older watches are available. Select Show more watches to view them.', 'muted watch-list-state'));
      } else updateHistoryGroupCounts(list);
      restoreRoutePosition();
      if (focusedControl) restoreRequestFocus(list, focusedControl);
      if (anchor) {
        const replacement = list.querySelector('.request-row[data-request-id="'+anchor.dataset.requestId+'"]');
        if (replacement) window.scrollBy({top:replacement.getBoundingClientRect().top-anchorTop,behavior:'instant'});
      }
      state.nextBeforeId[view] = page.nextBeforeId;
      rememberPage(retained, page.items, append, through);
      if ((append || resume) && !watching) state.requestHistoryExpanded = true;
      if (!focused) {
        if (!state.requestReturn || state.requestReturn.scope !== scope) state.requestReturn = {scope};
        state.requestReturn[view] = watching || state.requestHistoryExpanded ? retained.oldestId : null;
        if (state.requestOrigin?.restore && watching === state.requestOrigin.watching) {
          const target = [...list.querySelectorAll('.request-number')].find(a => a.getAttribute('href') === state.requestOrigin.restore);
          delete state.requestOrigin.restore;
          if (state.routePage === 'requests' && target && (!document.activeElement || document.activeElement === document.body))
            target.focus({preventScroll:true});
        }
      }
      more.hidden = state.nextBeforeId[view] === null;
      if (watching && state.requestHistoryExpanded) {
        const watched = new Set(page.items.map((item) => item.id));
        const history = byId('request-list');
        for (const status of history.querySelectorAll('.request-status')) {
          if (watched.has(status.negevRequest?.id)) {
            status.closest('.request-row')?.remove();
          }
        }
        for (const group of history.querySelectorAll('[data-request-group]')) {
          if (!group.querySelector('.request-row')) group.remove();
        }
        updateHistoryGroupCounts(history);
      }
      if (append && !watching && !silent) {
        retained.feedback = page.items.length
        ? `Loaded ${page.items.length} older request${page.items.length === 1 ? '' : 's'}. Section counts show loaded requests.`
        : 'No more older requests.';
        state.requestFeedback = retained.feedback;
        message(retained.feedback);
      }
      else if (retained.error && byId('message').textContent === retained.error) message('');
      retained.error = null;
    } catch (error) {
      if (isCurrent()) {
        if (!append && !loaded) list.replaceChildren(element('p',
          'Could not load requests. Select Refresh to try again.', 'error'));
        if (!silent) {
          retained.error = error.message;
          message(error.message, true);
        }
      }
    } finally {
      if (retained.read === listRequest) {
        retained.read = null;
        const next = retained.appendAfterRefresh;
        retained.appendAfterRefresh = false;
        if (next && isCurrent()) void loadRequestView(view, true, true);
      }
    }
  }

  const historyGroupOrder = ['attention', 'active', 'waiting', 'upcoming', 'completed', 'archived', 'cancelled'];

  const historyGroupTitles = {
    attention: 'Needs attention', active: 'Active', waiting:'Waiting for release or verification', upcoming:'Upcoming', completed: 'Completed',
    archived: 'Archived', cancelled: 'Cancelled',
  };

  function updateHistoryGroupCounts(list) {
    for (const section of list.children) {
      const category=section.dataset.requestGroup;
      if (!historyGroupOrder.includes(category)) continue;
      const heading=section.children[0];
      if (heading) heading.textContent=`${historyGroupTitles[category]} (${section.querySelectorAll('.request-row').length} loaded)`;
    }
  }

  function requestGroupRows(list, group, expandedGroups = new Map()) {
    const category = historyGroupOrder.includes(group) ? group : 'active';
    let section = [...list.children].find((child) =>
      child.dataset.requestGroup === category);
    if (!section) {
      const collapsible = ['completed','archived','cancelled'].includes(category);
      section = element(collapsible ? 'details' : 'section', undefined, 'request-group');
      section.dataset.requestGroup = category;
      if(collapsible){
        const owner=state.user?.id,session=sessionResponses.current();
        section.open=expandedGroups.has(category)?expandedGroups.get(category):historyOpen(owner,category);
        let lastOpen=section.open;
        section.addEventListener('toggle',()=>{
          if(section.open===lastOpen&&!(section.negevFocusForced&&!section.open))return;
          lastOpen=section.open;
          if(section.negevTemporaryOpen&&section.open){delete section.negevTemporaryOpen;return;}
          delete section.negevTemporaryOpen;
          delete section.negevFocusForced;
          if(!section.isConnected||state.user?.id!==owner||!sessionResponses.isCurrent(session))return;
          const key=preferenceKey(owner,category);historyPreferences.set(key,section.open);
          try{(storage??globalThis.localStorage)?.setItem(key,section.open?'open':'closed');}catch{}
        });
      }
      section.append(element(collapsible ? 'summary' : 'h3', historyGroupTitles[category]),
        element('div', undefined, 'request-group-rows'));
      const next = [...list.children].find((child) =>
        historyGroupOrder.indexOf(child.dataset.requestGroup) >
        historyGroupOrder.indexOf(category));
      list.insertBefore(section, next ?? null);
    }
    return section.lastElementChild;
  }

  function renderRequestStatus(status, presentation) {
    status.className = `request-status status-${presentation.group}`;
    let detail=presentation.detail,note=presentation.note;
    const progress = status.negevRequest?.progress;
    if (['request_interrupted','review_needed'].includes(progress?.state) && note &&
        presentation.group==='attention' && !requestNeedsReleaseChoice(status.negevRequest)) {
      detail=note; note='';
    }
    if(presentation.shortDetail && Number.isFinite(presentation.progressPercent)) detail=presentation.shortDetail;
    status.replaceChildren(element('strong', presentation.stage, 'request-stage'),element('span',detail,'request-detail'));
    const nextAir = watchingNextAirLabel(status.negevRequest);
    if (nextAir) status.append(element('span', nextAir, 'request-next-air'));
    if (Number.isFinite(presentation.progressPercent)) {
      const transfer = element('div', undefined, 'request-transfer-meter');
      const meter = element('div', undefined, 'request-transfer-progress');
      meter.setAttribute('role', 'progressbar');
      meter.setAttribute('aria-valuemin', '0');
      meter.setAttribute('aria-valuemax', '100');
      meter.setAttribute('aria-valuenow', String(presentation.progressPercent));
      meter.setAttribute('aria-label',
        `${progress?.sharedTransfer ? 'Shared download' : 'Download'} progress: ${presentation.progressPercent}%`);
      const fill = element('div', undefined, 'request-transfer-fill');
      if (progress?.transfer?.transferState==='active' && progress.transfer.speedBytesPerSecond>0) fill.classList.add('is-active');
      fill.style.width = `${presentation.progressPercent}%`;
      meter.append(fill);
      transfer.append(meter,
        element('span', `${presentation.progressPercent}%`, 'request-transfer-percent'));
      status.append(transfer);
    }
    if (progress?.comparison) status.append(element('span',progress.comparison,'request-note'));
    if (note&&note!==detail) status.append(element('span', note,
      'request-note'));
  }

  function requestItemPresentation(item) {
    if (item.archived) return {stage:'Archived request',
      detail:'The account was removed. Existing download records are kept.', group:'archived'};
    if (requestNeedsReleaseChoice(item) && item.progress?.releaseConflict === true) {
      return { stage: 'Choose another release',
        detail: 'The selected release is already in use. Open Manual Pick to choose another release.',
        group: 'attention' };
    }
    if(requestNeedsReleaseChoice(item)&&item.releaseSelection?.reselectionRequired) {
      return {stage:'Choose remaining episodes',
        detail:'An older Manual Pick needs a new choice. Open Manual Pick and select only the remaining episodes.',
        note:'Existing files, downloads and previous choice history stay protected.',group:'attention'};
    }
    if(requestNeedsReleaseChoice(item)&&item.releaseSelection?.phase==='selecting'&&item.releaseSelection.mode==='auto') {
      return {stage:'Choosing a release',detail:'Auto-Pick is comparing eligible releases.',note:'Your request is saved; you can leave this page.',group:'active'};
    }
    if(requestNeedsReleaseChoice(item)&&item.releaseSelection?.phase==='selecting'&&item.releaseSelection.mode==='manual') {
      return {stage:'Choose a release',detail:'Open Manual Pick to finish this request.',note:'Automatic grabbing is paused for this selection.',group:'active'};
    }
    if (requestNeedsReleaseChoice(item) && item.releaseSelection?.mode === 'manual' &&
        item.releaseSelection.phase === 'consumed') {
      return { stage: 'Choose remaining episodes',
        detail: 'Choose another release or enable Auto-Pick for the remaining episodes.', group: 'active' };
    }
    if(requestNeedsReleaseChoice(item)&&item.releaseSelection?.phase==='proposal') {
      return {stage:'Release choice ready',detail:'Open Auto-Pick to review the better release.',note:'The evidence-backed option is used automatically after five minutes.',group:'active'};
    }
    if(requestHasPendingAcquisition(item)&&item.preferredWait?.deadlineMs>Date.now()&&
        !['active','queued'].includes(item.progress?.transfer?.transferState)) {
      return {stage:item.preferredWait.groupHidden?'Waiting for your saved group':`Waiting for ${item.preferredWait.group}`,
        detail:`Until ${new Date(item.preferredWait.deadlineMs).toLocaleString()}`,
        note:'Another release is available. Negev will use a suitable alternative if the preferred group does not arrive.',group:'active'};
    }
    if (item.monitoring?.paused && item.status !== 'cancelled' && !requestHasPendingAcquisition(item)) {
      return {stage:'Future episodes paused', detail:'No new episodes will be added.',
        note:'Resume to watch future releases, or catch up on missed episodes.',group:'watching'};
    }
    return item.status === 'cancelled'
      ? { stage: 'Cancelled', detail: 'No further downloads or episode monitoring.',
        note: 'Existing files remain in your library.', group: 'cancelled' }
      : requestPresentation(item.progress, item.kind,
        { monitorFuture: item.monitorFuture && !item.monitoring?.paused, watchClosed: item.watchClosed, compact: true });
  }

  function refreshRequestStatusAges() {
    for (const status of document.querySelectorAll('.request-status')) {
      const item = status.negevRequest;
      if (!item?.progress?.transfer) continue;
      renderRequestStatus(status, requestItemPresentation(item));
    }
  }

  function loadRequests({ silent = false } = {}) {
    if (!state.user) return;
    const extras = byId('request-extras');
    if (extras) extras.hidden = !!state.focusedRequestId;
    if (state.focusedRequestId) {
      requestResponses.preparing.invalidate();requestResponses.watching.invalidate();
      preparationPages.key = null;watchPages.key = null;
      byId('preparing-list').replaceChildren();byId('watch-list').replaceChildren();
      void loadRequestView('history',false,silent);return;
    }
    void loadPreparations(silent);
    void loadRequestView('watching', false, silent);
    void loadRequestView('history', false, silent);
    void loadExtrasReceipts({ silent });
  }

  function clearExtrasReceipts({ close = true } = {}) {
    const section = byId('request-extras');
    if (!section) return;
    byId('request-extras-list').replaceChildren();
    byId('more-request-extras').hidden = true;
    if (close) section.open = false;
    Object.assign(extrasPages, { key: null, loaded: false, oldestId: null,
      read: null, nextBeforeId: null });
  }

  async function loadExtrasReceipts({ append = false, silent = false } = {}) {
    const section = byId('request-extras');
    const userId = state.user?.id;
    if (!section?.open || !userId || state.routePage !== 'requests' || state.focusedRequestId) return;
    const session = sessionResponses.current();
    const hideAdult = state.showAdult === false;
    const key = `${session}:${userId}:${hideAdult}`;
    const list = byId('request-extras-list');
    const more = byId('more-request-extras');
    if (extrasPages.key !== key) clearExtrasReceipts({ close: false });
    if (extrasPages.read || append && extrasPages.nextBeforeId === null ||
      silent && section.contains?.(document?.activeElement)) return;
    extrasPages.key = key;
    const read = {};
    extrasPages.read = read;
    const isCurrent = () => extrasPages.read === read && sessionResponses.isCurrent(session) &&
      state.user?.id === userId && (state.showAdult === false) === hideAdult &&
      state.routePage === 'requests' && !state.focusedRequestId && section.open;
    if (!extrasPages.loaded) list.replaceChildren(element('p', 'Loading season extras…', 'muted'));
    const beforeId = append ? extrasPages.nextBeforeId : null;
    const url = `/api/request-groups${hideAdult ? '?hideAdult=true' : ''}`;
    const suffix = beforeId === null ? '' : `${hideAdult ? '&' : '?'}beforeId=${beforeId}`;
    more.disabled = true;
    try {
      const through = append ? null : extrasPages.oldestId;
      const page = await readPages(url, suffix, through, isCurrent, beforeId);
      if (!page || !isCurrent()) return;
      if (!append) list.replaceChildren();
      if (!append && page.items.length === 0) list.append(element('p',
        'No season extras requests yet.', 'muted'));
      for (const group of page.items) list.append(renderSeasonExtrasReceipt(element, group));
      rememberPage(extrasPages, page.items, append, through);
      extrasPages.nextBeforeId = page.nextBeforeId;
      more.hidden = page.nextBeforeId == null;
      if (append && more.hidden) list.lastElementChild?.focus();
    } catch {
      if (!isCurrent() || silent) return;
      if (extrasPages.loaded) message('Season extras could not be refreshed. Try again.', true);
      else list.replaceChildren(element('p', 'Could not load season extras. Select Refresh to try again.', 'muted'));
    } finally {
      if (extrasPages.read === read) {
        extrasPages.read = null;
        more.disabled = false;
      }
    }
  }

  async function loadPreparations(silent = false, append = false) {
    if (!state.user) return;
    const session = sessionResponses.current();
    const userId = state.user?.id;
    const key = `${session}:${userId}`;
    const responseEpoch = requestResponses.preparing;
    const sameWindow = preparationPages.key === key;
    const loaded = sameWindow && preparationPages.loaded;
    const inFlight = preparationPages.read !== null && responseEpoch.isCurrent(preparationPages.read);
    if (sameWindow && inFlight && append) {
      if (!preparationPages.appending && loaded) preparationPages.appendAfterRefresh = true;
      return;
    }
    if (sameWindow && inFlight && silent) return;
    if (append && (!loaded || state.nextBeforeId.preparing == null)) return;
    if (!sameWindow) {
      preparationPages.loaded = false;
      preparationPages.oldestId = null;
      preparationPages.appendAfterRefresh = false;
    }
    const epoch = responseEpoch.invalidate();
    preparationPages.key = key;
    preparationPages.read = epoch;
    preparationPages.appending = append;
    const isCurrent = () => sessionResponses.isCurrent(session) &&
      responseEpoch.isCurrent(epoch) && state.user?.id === userId && !state.focusedRequestId;
    const list = byId('preparing-list');
    const more = byId('more-preparations');
    if (!loaded) {
      state.nextBeforeId.preparing = null;
      more.hidden = true;
    }
    const beforeId = append ? state.nextBeforeId.preparing : null;
    const suffix = beforeId === null ? '' : `?beforeId=${beforeId}`;
    const through = append ? null : preparationPages.oldestId;
    try {
      const page = await readPages('/api/request-preparations', suffix,
        through, isCurrent, beforeId);
      if (!page || !isCurrent()) return;
      if (!append) list.replaceChildren();
      let section = list.querySelector('[data-request-group="preparing"]');
      if (!section && page.items?.some((item) => item.state !== 'cancelled')) {
        section = element('section', undefined, 'request-group');
        section.dataset.requestGroup = 'preparing';
        section.append(element('h3', 'Your preparations'),
          element('div', undefined, 'request-group-rows'));
        list.append(section);
      }
      const rows = section?.lastElementChild;
      for (const item of page.items) {
        if (item.state === 'cancelled') continue;
        const row = element('div', undefined, 'request-row');
        row.append(requestArtwork(item));
        const heading = element('div');
        const presentation=preparationPresentation(item);
        heading.append(titleLabel(item),element('small',presentation.heading),
          element('small', `Requested by ${item.requesterName || 'your account'}`),
          requestTimestamp(item.createdMs ?? item.nowMs));
        if(!item.metadataHidden){
          const open = element('a', 'View title →', 'text-link');
          open.href = titleRoute(item.anidbId);heading.append(open);
        }
        if (item.state === 'pending') {
          const cancel = element('button', 'Cancel request', 'quiet');
          cancel.type = 'button';
          cancel.addEventListener('click', async () => {
            if(!window.confirm('Cancel this request? No download has started.'))return;
            cancel.disabled = true;
            try {
              await api(`/api/request-preparations/${item.id}/cancel`, {
                method: 'POST', body: '{}' });
              message('Request cancelled. No download was started.');
              loadRequests();
            } catch (error) { message(error.message, true); cancel.disabled = false; }
          });
          heading.append(cancel);
        }
        row.append(heading,element('p',presentation.body,'muted'));
        rows.append(row);
      }
      state.nextBeforeId.preparing = page.nextBeforeId;
      rememberPage(preparationPages, page.items, append, through);
      more.hidden = page.nextBeforeId === null;
    } catch {
      if (!silent && isCurrent()) {
        if (!append && !preparationPages.loaded) list.replaceChildren(element('p',
          'Could not load preparations. Select Refresh to try again.', 'muted'));
        else message(append ? 'Could not load more preparations. Select Show older preparations to try again.'
          : 'Could not refresh preparations. Select Refresh to try again.', true);
      }
    } finally {
      if (preparationPages.read === epoch) {
        preparationPages.read = null;
        const next = preparationPages.appendAfterRefresh;
        preparationPages.appendAfterRefresh = false;
        if (next && isCurrent()) void loadPreparations(false, true);
      }
    }
  }

  function refreshVisibleRequests() {
    if (!state.user || state.routePage !== 'requests') return;
    refreshRequestStatusAges();
    if (document.hidden) return;
    loadRequests({ silent: true });
  }
  return { expandedRequestDetails, loadRequestView, requestGroupRows, renderRequestStatus, requestItemPresentation, refreshRequestStatusAges, loadRequests, loadPreparations, refreshVisibleRequests, loadExtrasReceipts, clearExtrasReceipts };
}

export function createRequestVisits() {
  const saved=new Map();
  let active=null, sequence=0;
  return {
    enter(history) {
      const previous=history?.state?.negevVisit;
      if(previous && saved.has(previous)){
        active=previous;
        return structuredClone(saved.get(active));
      }
      active=++sequence;
      try { history?.replaceState({...history.state,negevVisit:active},''); } catch { active=null; }
      return null;
    },
    leave(snapshot) {
      if(active!==null){
        saved.set(active,structuredClone(snapshot));
        if(saved.size>100)saved.delete(saved.keys().next().value);
      }
      active=null;
    },
    clear(){saved.clear();active=null;}
  };
}
