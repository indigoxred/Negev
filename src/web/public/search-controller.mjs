import { createSearchPager } from './search-pages.mjs';
import { createAdultSearchVerifier } from './adult-search-visibility.mjs';
import { hideChineseProduction } from './chinese-visibility.mjs';
import { parseConsumerRoute, searchRoute, librarySearchRoute } from './consumer-route.mjs';

// Owns search requests, response classification and session-scoped metadata hydration. Construction does not register event handlers.
export function createSearchController({
  verifier,
  api,
  applyAdultVisibility,
  byId,
  element,
  message,
  restoreRoutePosition,
  searchResultCard,
  sessionResponses,
  state,
  document = globalThis.document,
  location = globalThis.location
}) {
  let classificationToken = 0;
  const searchWindows = new Map();

  const adultSearchVerifier = verifier ?? createAdultSearchVerifier({ readDisplay: (id) =>
    api(`/api/catalogue/${id}/display`, { cache: 'no-store',
      signal: AbortSignal.timeout(30_000) }) });

  async function classifySearchCards(searchToken) {
    const pass = ++classificationToken;
    if (state.showAdult || !state.user) return;
    const userId = state.user.id;
    const session = sessionResponses.current();
    const route = location.hash;
    const current = () => pass === classificationToken && !state.showAdult && state.searchToken === searchToken &&
      state.user?.id === userId && sessionResponses.isCurrent(session) && location.hash === route;
    const ids = [...document.querySelectorAll('#results [data-anidb-id], #library-search-results [data-anidb-id]')]
      .filter((node) => node.dataset.adult === 'unknown' &&
        !hideChineseProduction(state.showChinese, node.dataset.chineseProduction === 'true'))
      .map((node) => Number(node.dataset.anidbId));
    await adultSearchVerifier.verify(ids, (id, adult, display) => {
      if (!current()) return;
      const item = state.searchItems.get(id);
      const entry = item && { ...item, ...(!item.title ? display : {}),
        ...(typeof display?.englishTitle==='string'&&display.englishTitle.trim()?{englishTitle:display.englishTitle}:{}),adult };
      if (entry) state.searchItems.set(id, entry);
      for (const node of document.querySelectorAll('#results [data-anidb-id], #library-search-results [data-anidb-id]')) {
        if (Number(node.dataset.anidbId) === id) {
          if ((!item?.title && entry?.title)||
              (entry?.englishTitle!==item?.englishTitle)) {
            const focused = document.activeElement === node || node.contains?.(document.activeElement);
            const replacement = searchResultCard(entry,
              Boolean(node.closest('#library-search-results')));
            node.replaceWith(replacement);
            if (focused) replacement.focus({ preventScroll: true });
            continue;
          }
          node.dataset.adult = String(adult);
          if (adult && !node.querySelector('.adult-label')) {
            node.querySelector('.result-copy')?.append(
              element('span', '18+', 'badge partial adult-label'));
          }
        }
      }
      applyAdultVisibility();
    }, { current, session,
      refreshMetadata: ids.some(id => !state.searchItems.get(id)?.title) });
  }

  function submitInlineSearch(inputId, destination) {
    const input = byId(inputId);
    const query = input.value.trim();
    if (query.length < 2) {
      input.focus();
      return;
    }
    byId('query').value = query;
    if (destination === 'discover' && parseConsumerRoute(location.hash).page === 'airing') {
      location.hash = searchRoute(query);
    }
    byId('search-form').requestSubmit();
  }

  async function loadSearch(query, inLibrary, { refreshWindow = false, originId } = {}) {
    state.lastSearchQuery = `${inLibrary ? 'library' : 'discover'}:${query}`;
    const route = inLibrary ? librarySearchRoute(query) : searchRoute(query);
    if (location.hash !== route) location.hash = route;
    const token = ++state.searchToken;
    const session = sessionResponses.current();
    const current = () => token === state.searchToken && sessionResponses.isCurrent(session) &&
      location.hash === route;
    const results = byId(inLibrary ? 'library-search-results' : 'results');
    const previous = searchWindows.get(inLibrary);
    const preserveResults = previous?.session === session && previous.query === query &&
      results.dataset.query === query && results.dataset.complete === 'true';
    results.dataset.query = query;
    byId(inLibrary ? 'library-search-section' : 'search-results-section').hidden = false;
    if (inLibrary) {
      byId('library-browse').hidden = true;
      byId('search-all-catalogue').href = searchRoute(query);
    } else byId('search-verified-library').href = librarySearchRoute(query);
    if (preserveResults) {
      if (previous.more) previous.more.disabled = true;
      restoreRoutePosition();
    } else {
      searchWindows.delete(inLibrary);
      results.dataset.complete = 'false';
      results.replaceChildren(element('p', 'Searching…', 'muted'));
    }
    const readPage = (page = 1) => api(`/api/catalogue/search?q=${encodeURIComponent(query)}${page === 1 ? '' : `&page=${page}`}`);
    const appendItems = (items) => {
      for (const item of items) {
        const known = state.searchItems.get(item.anidbId);
        const entry = { ...item, adult: item.title ? item.adult ?? known?.adult : undefined };
        state.searchItems.set(item.anidbId, entry);
        results.append(searchResultCard(entry, inLibrary));
      }
      void classifySearchCards(token);
    };
    const addMore = (resultWindow) => {
      if (resultWindow.pager.nextPage === null) return;
      const button = element('button', 'Show more results');
      resultWindow.more = button;
      button.type = 'button';
      button.addEventListener('click', async () => {
        if (!current()) return;
        button.disabled = true;
        try {
          const page = await readPage(resultWindow.pager.nextPage);
          if (!current()) return;
          const appended = resultWindow.pager.append(page);
          if (appended.state !== 'appended') {
            button.textContent = 'Results changed. Search again.';
            return;
          }
          button.remove();
          resultWindow.pages++;
          appendItems(appended.items);
          restoreRoutePosition();
          addMore(resultWindow);
        } catch {
          if (current()) {
            button.disabled = false;
            message('More results are unavailable right now.', true);
          }
        }
      });
      results.append(button);
    };
    try {
      const data = await readPage();
      if (!current()) return;
      const pager = createSearchPager(data);
      const resultWindow = { session, query, pager, pages: 1, more: null };
      // Keep the previous cards and cursor together until every requested page
      // is valid in the refreshed search. Never mix two catalogue snapshots.
      const pageCount = refreshWindow && preserveResults ? previous.pages : 1;
      const followOrigin = refreshWindow && preserveResults &&
        previous.pager.items.some(item => item.anidbId === originId);
      const lastPage = pageCount + (followOrigin ? 2 : 0);
      let originFound = data.items.some(item => item.anidbId === originId);
      while (pager.nextPage !== null && pager.nextPage <= 1000 && resultWindow.pages < lastPage &&
          (resultWindow.pages < pageCount || !originFound)) {
        const page = await readPage(pager.nextPage);
        if (!current()) return;
        if (pager.append(page).state !== 'appended') throw new Error('Search results changed. Try again.');
        originFound ||= page.items.some(item => item.anidbId === originId);
        resultWindow.pages++;
      }
      if (followOrigin && !originFound && pager.nextPage !== null) {
        throw new Error('Could not finish refreshing the saved search.');
      }
      results.replaceChildren();
      if (data.catalogueStale) results.append(element('p',
        'AniDB title list may be out of date. Check the title details before requesting.', 'muted'));
      if (data.catalogueCacheWriteFailed) results.append(element('p',
        'The title list could not be saved. Some titles may be missing after a restart if AniDB is offline.', 'muted'));
      const items = pager.items;
      if (items.length === 0) results.append(element('p', pager.nextPage === null
        ? 'No matching anime titles found. Try another name or browse the catalogue.'
        : 'The first results are hidden for your account. Show more to keep looking.', 'muted'));
      appendItems(items);
      results.dataset.complete = 'true';
      searchWindows.set(inLibrary, resultWindow);
      addMore(resultWindow);
      restoreRoutePosition();
      message(`${data.total} catalogue result${data.total === 1 ? '' : 's'}.`);
    } catch (error) {
      if (!current()) return;
      if (preserveResults) {
        previous.more?.remove();
        addMore(previous);
        results.querySelector('.search-refresh-error')?.remove();
        results.prepend(element('p',
          'Could not refresh these saved results. Search again to retry.', 'muted search-refresh-error'));
        restoreRoutePosition();
      } else results.replaceChildren(element('p', 'Search is unavailable right now.', 'muted'));
      message(error.message, true);
    }
  }
  const handleSearchSubmit = (event) => {
    event.preventDefault();
    const query = byId('query').value.trim();
    if (query.length >= 2) return loadSearch(query, parseConsumerRoute(location.hash).page === 'library');
  };
  return { classifySearchCards, submitInlineSearch, handleSearchSubmit,
    refreshReturnedSearch: (query, page, originId) =>
      loadSearch(query, page === 'library', { refreshWindow: true, originId }),
    invalidate() { classificationToken++; } };
}
