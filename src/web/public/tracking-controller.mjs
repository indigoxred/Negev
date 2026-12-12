import { trackingAction } from './airing-tracking-controls.mjs';
import { titleRoute } from './consumer-route.mjs';
import { createCatalogueReadPacer } from './search-pages.mjs';

// Owns tracking preference serialization, controls and tracked title rendering. Construction does not register event handlers.
export function createTrackingController({ api, applyAdultVisibility, byId, element, loadAiring, markAdult, message, sessionResponses, state, titleLabel = (item,options)=>element(options.tag,item.title,options.className), document = globalThis.document, displayPacer = createCatalogueReadPacer({ burst: 4 }) }) {
  const pendingDisplay = new Map();
  let trackedWindow = null;
  const spokenTitle = item => state.preferEnglish && item.englishTitle || item.title;
  let trackingPrefsPromise = null;

  let trackingSaving = false;

  let trackingPreferencesRevision = 0;

  let trackingMutationTail = Promise.resolve();

  function updateTrackControls() {
    for (const button of document.querySelectorAll('[data-track-id]')) {
      const id = Number(button.dataset.trackId);
      const known = state.searchItems?.get(id);
      if (button.dataset.trackOriginal) {
        button.dataset.trackTitle = spokenTitle({title:button.dataset.trackOriginal, englishTitle:button.dataset.trackEnglish});
      } else if (known?.title) button.dataset.trackTitle = spokenTitle(known);
      button.textContent = trackingAction(state.airingPreferences, id);
      button.disabled = !state.airingPreferences || trackingSaving;
      button.setAttribute('aria-pressed', String(Boolean(
        state.airingPreferences?.trackedAnidbIds.includes(id))));
      button.setAttribute('aria-label', `${button.textContent}: ${button.dataset.trackTitle}`);
    }
  }

  async function ensureTrackingPreferences({ fresh = false } = {}) {
    if (!fresh && state.airingPreferences) return state.airingPreferences;
    const userId = state.user?.id;
    if (!userId) return null;
    if (trackingPrefsPromise) return trackingPrefsPromise;
    const session = sessionResponses.current();
    const revision = trackingPreferencesRevision;
    const pending = api('/api/airing/preferences').then((preferences) => {
      if (sessionResponses.isCurrent(session) && state.user?.id === userId &&
          revision === trackingPreferencesRevision) {
        state.airingPreferences = preferences;
        updateTrackControls();
      }
      return sessionResponses.isCurrent(session) ? state.airingPreferences : null;
    }).finally(() => {
      if (trackingPrefsPromise === pending) trackingPrefsPromise = null;
    });
    trackingPrefsPromise = pending;
    return trackingPrefsPromise;
  }

  async function changeTrackingPreferences(action) {
    const session = sessionResponses.current();
    trackingPreferencesRevision++;
    trackingPrefsPromise = null;
    const pending = trackingMutationTail.catch(() => {}).then(async () => {
      if (!sessionResponses.isCurrent(session) || !state.user) return false;
      const preferences = await api('/api/airing/preferences', {
        method: 'PATCH', body: JSON.stringify(action) });
      if (!sessionResponses.isCurrent(session)) return false;
      trackingPreferencesRevision++;
      state.airingPreferences = preferences;
      return true;
    });
    trackingMutationTail = pending;
    return pending;
  }

  function refreshTrackingAfterRequest() {
    trackingPreferencesRevision++;
    state.airingPreferences = null;
    trackingPrefsPromise = null;
    updateTrackControls();
    void ensureTrackingPreferences().then(renderTrackedTitles).catch(() => {});
  }

  function makeTrackButton(item) {
    const button = element('button', trackingAction(state.airingPreferences,
      item.anidbId), 'quiet track-toggle');
    button.type = 'button';
    button.dataset.trackId = String(item.anidbId);
    button.dataset.trackTitle = spokenTitle(item);
    button.disabled = !state.airingPreferences;
    button.setAttribute('aria-pressed', String(Boolean(
      state.airingPreferences?.trackedAnidbIds.includes(item.anidbId))));
    button.setAttribute('aria-label', `${button.textContent}: ${button.dataset.trackTitle}`);
    button.addEventListener('click', async () => {
      if (trackingSaving) return;
      const session = sessionResponses.current();
      const current = state.airingPreferences;
      if (!current) return;
      const action = current.trackedAnidbIds.includes(item.anidbId) ? 'untrack' : 'track';
      trackingSaving = true;
      updateTrackControls();
      try {
        if (!await changeTrackingPreferences({ action, anidbId: item.anidbId })) return;
        updateTrackControls();
        renderTrackedTitles();
        if (state.routePage === 'airing' && current.mode === 'custom') void loadAiring();
      } catch (error) { if (sessionResponses.isCurrent(session)) message(error.message, true); }
      finally { if (sessionResponses.isCurrent(session)) { trackingSaving = false; updateTrackControls(); } }
    });
    if (!state.airingPreferences) void ensureTrackingPreferences().catch(() => {
      button.textContent = 'Tracking unavailable';
      button.disabled = true;
    });
    return button;
  }

  function trackedCard(card, item, { hideUnknown = false } = {}) {
    const wrapper = markAdult(element('div', undefined, 'tracked-title'), item,
      { hideUnknown });
    // The wrapper owns visibility and identity so a card counts only once.
    delete card.dataset.anidbId;
    delete card.dataset.adult;
    delete card.dataset.chineseProduction;
    card.hidden = false;
    wrapper.append(card);
    return wrapper;
  }

  function trackedDisplay(id, current, session) {
    const key = `${session}:${id}`;
    let job = pendingDisplay.get(key);
    if (job) {
      job.consumers.add(current);
      return job.promise;
    }
    job = { consumers: new Set([current]) };
    pendingDisplay.set(key, job);
    const visible = () => [...job.consumers].some(check => check());
    job.promise = displayPacer.run(signal =>
      api(`/api/catalogue/${id}/display`, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }), visible)
      .catch(error => {
        if (error?.status === 429) displayPacer.defer(error.retryAfter);
        throw error;
      }).finally(() => { if (pendingDisplay.get(key) === job) pendingDisplay.delete(key); });
    return job.promise;
  }

  function renderTrackedTitles({ reopened = false } = {}) {
    const list = byId('tracked-titles-list');
    const panel = byId('tracked-titles');
    if (!list || !panel || !state.airingPreferences) return;
    const ids = state.airingPreferences.trackedAnidbIds;
    byId('tracked-count').textContent = `(${ids.length})`;
    const userId = state.user?.id, session = sessionResponses.current();
    const sameViewer = trackedWindow?.session === session && trackedWindow.userId === userId;
    const viewKey = JSON.stringify([ids, state.preferEnglish, state.showChinese, state.showAdult,
      state.user?.adultAllowed, panel.open]);
    if (!reopened && sameViewer && trackedWindow.viewKey === viewKey && trackedWindow.first === list.children[0] &&
        trackedWindow.count === list.children.length) return;
    const retainedCount = sameViewer ? trackedWindow.shown : 0;
    list.replaceChildren();
    if (!ids.length) {
      list.append(element('p', 'No titles tracked yet. Search or browse, then choose Track this title.', 'muted'));
      trackedWindow = { session, userId, viewKey, shown: 0, first: list.children[0], count: 1 };
      return;
    }
    let shown = 0;
    const appendPage = (count = 20) => {
      const end = Math.min(shown + count, ids.length);
      for (const id of ids.slice(shown, end)) {
        const known = state.searchItems.get(id);
        const title = known?.title && !/^Anime \d+$/.test(known.title)
          ? known.title : `AniDB ${id}`;
        const item = { ...known, anidbId: id, title };
        const row = markAdult(element('div', undefined, 'tracked-list-row'), item);
        let link = titleLabel(item,{tag:'a',className:'text-link'});
        link.href = titleRoute(id);
        row.append(link, makeTrackButton(item));
        list.append(row);
        const metadataComplete = title !== `AniDB ${id}` &&
          (typeof known?.englishTitle === 'string' || known?.englishTitle === null && known.englishTitleChecked === true) &&
          typeof known?.chineseProduction === 'boolean';
        if (!metadataComplete && panel.open) {
          const visible = () => sessionResponses.isCurrent(session) && state.user?.id === userId &&
            row.isConnected && panel.open;
          const retry = element('button', 'Retry title details', 'text-link');
          retry.type = 'button';
          retry.hidden = true;
          const hydrate = async () => {
            retry.hidden = true;
            try {
              const display = await trackedDisplay(id, visible, session);
              if (!visible()) return;
              if (display?.state !== 'display') throw new Error('Title details unavailable');
              const facts = Object.fromEntries(Object.entries(display).filter(([,value])=>value!==undefined));
              const hydrated = { ...state.searchItems.get(id), ...facts, anidbId:id,
                ...(display.englishTitle === null || typeof display.englishTitle === 'string' ? { englishTitleChecked: true } : {}),
                ...(typeof display.restricted==='boolean'?{adult:display.restricted}:{}) };
              const label = titleLabel(hydrated,{tag:'a',className:'text-link'});
              label.href = titleRoute(id);
              const focused = document.activeElement === link;
              link.replaceWith(label);
              link = label;
              row.querySelector('[data-track-id]').dataset.trackTitle = spokenTitle(hydrated);
              state.searchItems.set(id, hydrated);
              markAdult(row, hydrated);
              applyAdultVisibility();
              if (focused && !row.hidden) label.focus({ preventScroll: true });
              updateTrackControls();
            } catch {
              if (visible()) retry.hidden = false;
            }
          };
          retry.addEventListener('click', hydrate);
          row.append(retry);
          void hydrate();
        }
      }
      shown = end;
      if (shown < ids.length) {
        const more = element('button', 'Show more tracked titles', 'quiet');
        more.type = 'button';
        more.addEventListener('click', () => { more.remove(); appendPage(); });
        list.append(more);
      }
      trackedWindow = { session, userId, viewKey, shown, first: list.children[0], count: list.children.length };
    };
    appendPage(Math.max(retainedCount, 20));
  }

  const handleViewModeChange = async (event) => {
    const select = event.currentTarget;
    const session = sessionResponses.current();
    const previous = state.airingPreferences;
    if (!previous) return;
    const mode = select.value;
    select.disabled = true;
    try {
      if (!await changeTrackingPreferences({ action: 'mode', mode })) return;
      renderTrackedTitles();
      updateTrackControls();
      state.airingLoaded = false;
      void loadAiring();
    } catch (error) {
      if (!sessionResponses.isCurrent(session)) return;
      select.value = previous.mode;
      byId('airing-season-state').textContent = error.message;
    } finally { if (sessionResponses.isCurrent(session)) select.disabled = false; }
  };
  function resetTracking() {
    trackingPrefsPromise = null;
    trackedWindow = null;
    displayPacer.cancelSuperseded?.();
    pendingDisplay.clear();
    trackingPreferencesRevision++;
    trackingMutationTail = Promise.resolve();
    trackingSaving = false;
    const panel = byId('tracked-titles');
    if (panel) panel.open = false;
    byId('tracked-titles-list')?.replaceChildren();
    const count = byId('tracked-count');
    if (count) count.textContent = '';
  }

  return { updateTrackControls, ensureTrackingPreferences, changeTrackingPreferences,
    refreshTrackingAfterRequest, makeTrackButton, trackedCard, renderTrackedTitles,
    handleViewModeChange, resetTracking };
}
