import { visibleCards, reconcileSlice, patchBadge } from './visible-availability.mjs';
import { createSearchPager } from './search-pages.mjs';
import { createAdultSearchVerifier } from './adult-search-visibility.mjs';
import { hideChineseProduction } from './chinese-visibility.mjs';
import { parseConsumerRoute, searchRoute, librarySearchRoute } from './consumer-route.mjs';

// Owns search requests, response classification and session-scoped metadata hydration. Construction does not register event handlers.
export function createSearchController({
  verifier,
  displayPacer,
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

  const adultSearchVerifier = verifier ?? createAdultSearchVerifier({ pacer: displayPacer, readDisplay: (id) =>
    api(`/api/catalogue/${id}/display`, { cache: 'no-store',
      signal: AbortSignal.timeout(30_000) }) });

  async function classifySearchCards(searchToken) {
    if (state.searchToken !== searchToken) return;
    const pass = ++classificationToken;
    if (state.showAdult || !state.user) return;
    const route = location.hash;
    const { page, query } = parseConsumerRoute(route);
    if (!query || state.lastSearchQuery !== `${page}:${query}`) return;
    const inLibrary = page === 'library';
    const selector = inLibrary
      ? '#view-library:not([hidden]) #library-search-section:not([hidden]) #library-search-results [data-anidb-id]'
      : '#view-discover:not([hidden]) #search-results-section:not([hidden]) #results [data-anidb-id]';
    const userId = state.user.id;
    const session = sessionResponses.current();
    const current = () => pass === classificationToken && !state.showAdult && state.searchToken === searchToken &&
      state.user?.id === userId && sessionResponses.isCurrent(session) && location.hash === route;
    const ids = [...document.querySelectorAll(selector)]
      .filter((node) => node.dataset.adult === 'unknown' &&
        !hideChineseProduction(state.showChinese, node.dataset.chineseProduction === 'true'))
      .map((node) => Number(node.dataset.anidbId));
    await adultSearchVerifier.verify(ids, (id, adult, display) => {
      if (!current()) return;
      const item = state.searchItems.get(id);
      const entry = item && { ...item, ...(!item.title ? display : {}),
        ...(typeof display?.englishTitle==='string'&&display.englishTitle.trim()?{englishTitle:display.englishTitle}:{}),adult };
      if (entry) state.searchItems.set(id, entry);
      for (const node of document.querySelectorAll(selector)) {
        if (Number(node.dataset.anidbId) === id) {
          if ((!item?.title && entry?.title)||
              (entry?.englishTitle!==item?.englishTitle)) {
            const focused = document.activeElement === node || node.contains?.(document.activeElement);
            const replacement = searchResultCard(entry, inLibrary);
            if (node.dataset.resultPage) replacement.dataset.resultPage = node.dataset.resultPage;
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

  function updateChineseSearchNotice(results) {
    const cards = [...results.querySelectorAll('[data-anidb-id]')];
    const previous = results.querySelector('.search-chinese-hidden');
    const allHidden = !state.showChinese && cards.length > 0 && cards.every(card =>
      card.dataset.chineseProduction === 'true');
    if (!allHidden) previous?.remove();
    else if (!previous) results.prepend(element('p',
      'These results are hidden by your Chinese production filter.', 'muted search-chinese-hidden'));
  }

  function submitInlineSearch(inputId, destination) {
    const input = byId(inputId);
    const query = input.value.trim();
    return navigateSearch(query, destination === 'library');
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
    const libraryOnly = Boolean(inLibrary);
    const previous = searchWindows.get(inLibrary);
    const preserveResults = previous?.session === session && previous.libraryOnly===libraryOnly && previous.query === query &&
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
    const readPage = (page = 1) => api(`/api/catalogue/search?q=${encodeURIComponent(query)}${libraryOnly?'&library=1':''}${page === 1 ? '' : `&page=${page}`}`);
    const pageByTitle = new Map();
    const remember = page => page.items.forEach(x=>pageByTitle.set(x.anidbId,page.page));
    const appendItems = (items) => {
      for (const item of items) {
        const known = state.searchItems.get(item.anidbId);
        const entry = { ...item, adult: item.title ? item.adult ?? known?.adult : undefined };
        state.searchItems.set(item.anidbId, entry);
        const node = searchResultCard(entry, inLibrary);
        if (inLibrary && node.dataset) node.dataset.resultPage = String(pageByTitle.get(item.anidbId) ?? 1);
        results.append(node);
      }
      updateChineseSearchNotice(results);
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
          resultWindow.more = null;
          resultWindow.pages++;
          if (libraryOnly) resultWindow.snapshots.set(page.page,page);
          remember(page);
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
    // Deep Back restores a recent, same-session snapshot. Explicit search always refreshes.
    if (refreshWindow && preserveResults && previous.pages > 2 &&
        Date.now() - previous.loadedAt < 60_000 && !results.querySelector('.search-refresh-error')) {
      previous.more?.remove();
      previous.addMore = addMore;
      addMore(previous);
      void classifySearchCards(token);
      restoreRoutePosition();
      message(`${previous.total} ${libraryOnly?'verified Library':'catalogue'} results.`);
      return;
    }
    try {
      const data = await readPage();
      if (!current()) return;
      const pager = createSearchPager(data);
      const resultWindow = { libraryOnly,session, query, pager, addMore, snapshots:new Map([[1,data]]), loadedAt: Date.now(), total: data.total, pages: 1, more: null };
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
        if (libraryOnly) resultWindow.snapshots.set(page.page,page);
        remember(page);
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
        : 'The first results are hidden for your account. Show more to keep looking.', 'muted search-empty'));
      appendItems(items);
      results.dataset.complete = 'true';
      resultWindow.refreshVisible = async (read, alive) => {
        if (resultWindow.more?.disabled || !libraryOnly || results.dataset.query !== query) return;
        const all = [...results.querySelectorAll('.tracked-title')];
        const visible = visibleCards(all);
        const pageNumber = Number(visible[0]?.dataset.resultPage || 1);
        const count = resultWindow.pages;
        const page = await read('/api/catalogue/search?q='+encodeURIComponent(query)+
          '&library=1&live=1&page='+pageNumber);
        if (!alive() || resultWindow !== searchWindows.get(true) ||
            resultWindow.pages !== count || resultWindow.more?.disabled ||
            page.state !== 'results' || page.page !== pageNumber || !Array.isArray(page.items)) return;
        const old = all.filter(n => Number(n.dataset.resultPage) === pageNumber);
        const before = old.at(-1)?.nextElementSibling ?? resultWindow.more;
        const tag = node => {node.dataset.resultPage = String(pageNumber); return node;};
        reconcileSlice({list:results,old,all,before,end:true,items:page.items,
          make(item) {
            state.searchItems.set(item.anidbId,item);
            return tag(searchResultCard(item,true));
          },
          patch(node,item) {
            if (!item.title) return;
            patchBadge(node,item.verifiedLibraryPresence,item);
            state.searchItems.set(item.anidbId,item);
          }});
        if (page.items.length) results.querySelector('.muted.search-empty')?.remove();
        else if (!page.total && !results.querySelector('.search-empty'))
          results.append(element('p','No matching anime titles found.','muted search-empty'));
        if (page.total !== resultWindow.total) {
          resultWindow.total = page.total;
          message(page.total+' verified Library results.');
        }
        // Keep the continuation consistent without replaying earlier reads.
        // Reject duplicate boundary IDs and changed catalogue sources as usual.
        resultWindow.snapshots.set(pageNumber,page);
        if (page.total === 0) {
          for (const node of all) node.remove();
          resultWindow.snapshots = new Map([[1,{...page,page:1}]]);
          resultWindow.pages = 1;
        }
        if (pageNumber === count || !page.total) {
          const snapshot = n => ({...resultWindow.snapshots.get(n),total:page.total});
          const next = createSearchPager(snapshot(1));
          for (let n=2; n<=resultWindow.pages; n++) {
            if (next.append(snapshot(n)).state !== 'appended') return;
          }
          resultWindow.pager = next;
          if (resultWindow.pager.nextPage === null) {
            resultWindow.more?.remove();
            resultWindow.more = null;
          } else if (!resultWindow.more) resultWindow.addMore(resultWindow);
        }
        if (page.items.some(x=>!x.title)) void classifySearchCards(state.searchToken);
      };
      searchWindows.set(inLibrary, resultWindow);
      addMore(resultWindow);
      restoreRoutePosition();
      message(`${data.total} ${libraryOnly?'verified Library':'catalogue'} result${data.total === 1 ? '' : 's'}.`);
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
  function navigateSearch(query, inLibrary) {
    const route = inLibrary ? librarySearchRoute(query) : searchRoute(query);
    if (route !== location.hash) {
      location.hash = route;
      return;
    }
    if (query) return loadSearch(query, inLibrary);
  }
  const handleSearchSubmit = (event) => {
    event.preventDefault();
    return navigateSearch(byId('query').value.trim(), parseConsumerRoute(location.hash).page === 'library');
  };
  return { refreshVisibleLibrarySearch: (...args) => searchWindows.get(true)?.refreshVisible?.(...args), classifySearchCards, submitInlineSearch, handleSearchSubmit,
    loadRoutedSearch: (query, page) => loadSearch(query, page === 'library'),
    updateChineseSearchNotices() {
      for (const id of ['results', 'library-search-results']) updateChineseSearchNotice(byId(id));
    },
    refreshReturnedSearch: (query, page, originId) =>
      loadSearch(query, page === 'library', { refreshWindow: true, originId }),
    invalidate() { classificationToken++; } };
}
