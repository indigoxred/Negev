import { librarySpan, visibleTurns, visibleCards, reconcileSlice, patchBadge } from './visible-availability.mjs';
import { catalogueAvailability } from './card-availability.mjs';
import { observeCatalogueContinuation, createCataloguePrefetchBudget } from './search-pages.mjs';
import { parseConsumerRoute, titleRoute, seasonRoute } from './consumer-route.mjs';

const LIBRARY_WINDOW_MAX_AGE_MS = 60_000;

// Owns catalogue browse pages, filters, continuation observers and pacing budgets. Construction does not register event handlers.
export function createBrowseController({
  airingResponses,
  airingSeasonResponses,
  api,
  byId,
  element,
  ensureTrackingPreferences,
  genreSelections,
  libraryResponses,
  markAdult,
  posterImage,
  renderTrackedTitles,
  restoreRoutePosition,
  seasonalResponses,
  sessionResponses,
  state,
  titleLabel,
  trackedCard,
  document = globalThis.document,
  window = globalThis.window,
  location = globalThis.location,
  setTimeout = globalThis.setTimeout,
  now = Date.now,
  clearTimeout = globalThis.clearTimeout
}) {
  let discoverWindow=null;
  const seasonWindowKey=({year,season,after=0,kind,tag,sort='newest',status='all',featured=false})=>
    JSON.stringify([year,season,after,kind,tag,sort,status,featured]);
  const visibility=()=>JSON.stringify([state.showAdult,state.showChinese,state.preferEnglish]);
  function resumeSeasonal(choice,{fromTitle=false,titleOriginRoute=null,originId,freshNavigation=false}={}){
    const saved=discoverWindow,list=byId('season-list');
    if(!fromTitle||freshNavigation||!saved||titleOriginRoute!==saved.route||
        saved.route!==location.hash||saved.key!==seasonWindowKey(choice)||
        !sessionResponses.isCurrent(saved.session)||saved.userId!==state.user?.id||
        saved.visibility!==visibility()||
        list.children.length!==saved.count||list.querySelector('.poster-card')!==saved.first)return false;
    seasonalResponses.invalidate();
    stopBrowsePageObserver('discover');
    if(saved.nextAfter!==null)appendBrowsePageMarker('discover',list,retry=>
      loadSeasonal({...choice,after:saved.nextAfter,revision:saved.revision},0,retry));
    if (Number.isSafeInteger(originId)) {
      const card = list.querySelector(`a.poster-card[href="${titleRoute(originId)}"]`);
      const item = state.searchItems.get(originId);
      const anchor = card?.querySelector('.catalogue-card-note');
      if (item && anchor) void api(`/api/catalogue/${originId}/presence`).then(presence => {
        if (item !== state.searchItems.get(originId) || !list.contains(card) || saved.route !== location.hash || saved.visibility !== visibility() ||
            !sessionResponses.isCurrent(saved.session) || saved.userId !== state.user?.id ||
            !['in_library','unknown'].includes(presence?.state)) return;
        card.querySelector('.presence')?.remove();
        anchor.after(publicPresenceBadge(presence, item));
        const current = state.searchItems.get(originId);
        if (current) state.searchItems.set(originId, { ...current, libraryPresence: presence });
      }).catch(() => {});
    }
    restoreRoutePosition();return true;
  }
  let airingFilters = { year: 0, season: 'ALL', kind: 'all', tag: '', sort: 'popular_desc' };
  const seasonNames={WINTER:'Winter',SPRING:'Spring',SUMMER:'Summer',FALL:'Fall'};
  const upcoming=item=>['UPCOMING','NOT_YET_RELEASED','ANNOUNCED'].includes(String(item.releaseStatus??'').toUpperCase());
  const catalogueNote=(item,type=item.type||'Anime')=>[type,
    Number.isSafeInteger(item.year)&&item.year>=1900&&item.year<=2100
      ? [seasonNames[item.season],item.year].filter(Boolean).join(' '):null].filter(Boolean).join(' · ');
  function syncCatalogueYears(years,activeId,activeYear){
    if(!Array.isArray(years))return;
    const controls=['season-year','airing-year'].map(id=>({node:byId(id),value:byId(id).value===''&&id===activeId?activeYear:Number(byId(id).value||0)}));
    const offered=[...new Set([...years,...controls.map(x=>x.value)].filter(value=>Number.isSafeInteger(value)&&value>=1900&&value<=2100))].sort((a,b)=>b-a);
    for(const {node,value}of controls){
      node.replaceChildren(...[0,...offered].map(year=>{const option=element('option',year===0?'All years':String(year));option.value=String(year);return option;}));
      node.value=String(value);
    }
  }

  function discoveryCard(item, note, badge, available = false) {
    const entry = { ...item, adult: item.adult ??
      state.searchItems.get(item.anidbId)?.adult };
    const card = markAdult(element('a', undefined, 'poster-card'), entry);
    card.href = titleRoute(item.anidbId);
    const frame = element('span', 'N', 'poster-frame poster-fallback');
    const poster = posterImage(item);
    poster.addEventListener('load', () => frame.classList.add('has-poster'));
    frame.append(poster);
    const copy = element('span', undefined, 'poster-copy');
    copy.append(titleLabel(item));const period=catalogueNote(item,note);if(period)copy.append(element('small',period));
    if(upcoming(item))copy.append(element('span','Upcoming','badge unknown upcoming-label'));
    const coverage=available?catalogueAvailability({state:'in_library',
      verifiedEpisodeCount:item.verifiedEpisodeCount??item.libraryPresence?.verifiedEpisodeCount,
      regularCoverage:item.regularCoverage??item.libraryPresence?.regularCoverage},item.releaseStatus):null;
    if(badge){const label=element('span',coverage?.text??badge,`badge live-coverage ${coverage?.state==='partial'?'partial':coverage?.state==='unknown'?'unknown':available?'ready':'unknown'}`);
      copy.append(label);}
    if (item.rating) {
      const members = new Intl.NumberFormat('en', { notation: 'compact',
        maximumFractionDigits: 1 }).format(item.rating.members);
      const rating = element('small', item.rating.score === null
        ? `${members} members · Unrated`
        : `★ ${item.rating.score.toFixed(1)} · ${members} members`,
      'muted rating-line');
      rating.title = item.rating.source === 'anilist'
        ? `AniList average score · ${item.rating.members.toLocaleString()} members · checked ${new Date(item.rating.checkedMs).toLocaleDateString()}`
        : `MAL snapshot via AniMap · ${item.rating.votes.toLocaleString()} ratings · ${item.rating.members.toLocaleString()} members · checked ${new Date(item.rating.checkedMs).toLocaleDateString()}`;
      copy.append(rating);
    }
    if (item.adult) copy.append(element('span', '18+', 'badge partial'));
    card.append(frame, copy);
    state.searchItems.set(item.anidbId, entry);
    return card;
  }

  function publicPresenceBadge(presence,item={}) {
    const badge=catalogueAvailability(presence,item.releaseStatus);
    if(!badge)return document.createDocumentFragment();
    const label=element('span',badge.text,'presence '+badge.state);
    return label;
  }

  const prefetchBudgets = { library: createCataloguePrefetchBudget(), discover: createCataloguePrefetchBudget(), airing: createCataloguePrefetchBudget() };

  let libraryPageObserver = null;
  let libraryWindow = null;
  let libraryRefresh = null;

  function stopLibraryPageObserver() {
    libraryPageObserver?.disconnect();
    libraryPageObserver = null;
  }

  function leaveLibraryVisit() {
    libraryResponses.invalidate();
    libraryRefresh = null;
    stopLibraryPageObserver();
  }

  function appendLibraryPageMarker(list, observe = true, foregroundFirst = false) {
    const session = sessionResponses.current();
    let epoch = libraryResponses.current();
    const route = location.hash;
    const current = () => sessionResponses.isCurrent(session) &&
      libraryResponses.isCurrent(epoch) && location.hash === route;
    const marker = element('div', observe ? 'Loading more titles as you scroll…' : 'Refreshing saved titles…',
      'library-page-marker muted');
    marker.setAttribute('role', 'status');
    list.append(marker);
    const continuation = { marker, foreground: false,
      begin() { marker.textContent = 'Loading more titles…'; }, showError() {
      marker.replaceChildren(element('p',
        'The next page could not be loaded. Titles already shown remain available.',
        'muted'));
      const retry = element('button', 'Retry loading more titles', 'text-link');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (retry.disabled || !current()) return;
        prefetchBudgets.library.consume(window.scrollY);
        retry.disabled = true;
        marker.textContent = 'Waiting to load more titles…';
        continuation.foreground = true;
        void loadLibrary(true, continuation);
        epoch = libraryResponses.current();
      });
      marker.append(retry);
    } };
    let started = false, observer = null;
    const start = (foreground = false) => {
      if (started || !current()) return;
      continuation.foreground = foreground || foregroundFirst;
      started = true; observer?.disconnect();
      if (libraryPageObserver === observer) libraryPageObserver = null;
      marker.textContent = 'Waiting to load more titles…';
      void loadLibrary(true, continuation); epoch = libraryResponses.current();
    };
    const manual = element('button', 'Load more titles', 'text-link');
    manual.type = 'button'; manual.addEventListener('click', () => { prefetchBudgets.library.consume(window.scrollY); start(true); }); marker.append(manual);
    if (observe) {
      observer = observeCatalogueContinuation(marker, start, window.innerHeight,
        undefined, { budget: prefetchBudgets.library });
      libraryPageObserver = observer;
    }
    return start;
  }

  const browsePageObservers = { discover: null, airing: null };

  function stopBrowsePageObserver(view) {
    browsePageObservers[view]?.observer.disconnect();
    browsePageObservers[view]?.marker.remove();
    browsePageObservers[view] = null;
  }

  function appendBrowsePageMarker(view, list, loadPage) {
    const session = sessionResponses.current();
    const responses = view === 'discover' ? seasonalResponses : airingSeasonResponses;
    let epoch = responses.current();
    const route = location.hash;
    const current = () => sessionResponses.isCurrent(session) &&
      responses.isCurrent(epoch) && location.hash === route;
    stopBrowsePageObserver(view);
    const marker = element('div', 'Loading more titles as you scroll…',
      'browse-page-marker muted');
    marker.setAttribute('role', 'status');
    list.after(marker);
    const continuation = { marker, foreground: false,
      begin() { marker.textContent = 'Loading more titles…'; }, showError() {
      marker.replaceChildren(element('p',
        'The next page could not be loaded. Titles already shown remain available.',
        'muted'));
      const retry = element('button', 'Retry loading more titles', 'text-link');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (retry.disabled || !current()) return;
        prefetchBudgets[view].consume(window.scrollY);
        retry.disabled = true;
        marker.textContent = 'Waiting to load more titles…';
        continuation.foreground = true;
        void loadPage(continuation);
        epoch = responses.current();
      });
      marker.append(retry);
    }, showChanged(refresh) {
      marker.replaceChildren(element('p','The catalogue order changed. Refresh this list to continue.','muted'));
      const button=element('button','Refresh this list','text-link');button.type='button';
      button.addEventListener('click',()=>{if(current())void refresh();});marker.append(button);
    } };
    let started = false;
    const start = (foreground = false) => {
      if (started || !current()) return;
      continuation.foreground = foreground;
      started = true; observer.disconnect(); marker.textContent = 'Waiting to load more titles…';
      void loadPage(continuation); epoch = responses.current();
    };
    const manual = element('button', 'Load more titles', 'text-link');
    manual.type = 'button'; manual.addEventListener('click', () => { prefetchBudgets[view].consume(window.scrollY); start(true); }); marker.append(manual);
    const observer = observeCatalogueContinuation(marker, start, window.innerHeight,
      undefined, { budget: prefetchBudgets[view] });
    browsePageObservers[view] = { observer, marker };
  }

  const nextLibraryCards=visibleTurns();
  let libraryReading = 0;
  async function refreshVisibleLibrary(read, alive) {
    const saved = libraryWindow;
    if (!saved || libraryReading || libraryRefresh || saved.partial || !state.libraryLoaded ||
        saved.route !== location.hash || saved.userId !== state.user?.id ||
        saved.session !== sessionResponses.current()) return;
    const list = byId('library-list');
    const all = [...list.querySelectorAll('.tracked-title')];
    const visible = nextLibraryCards(visibleCards(all,window.innerHeight,Infinity),20-(saved.seekBack ?? 2));
    const start = Math.max(0, all.indexOf(visible[0]) - (saved.seekBack ?? 2));
    const after = start ? Number(all[start-1].dataset.anidbId) : 0;
    const params = new URLSearchParams({sort:saved.sort, filter:saved.filter, live:'1'});
    if (after) params.set('afterAnidbId', String(after));
    if (saved.hideAdult) params.set('hideAdult','true');
    let page;
    try { page = await read('/api/library?' + params); }
    catch (error) {
      // A sorted cursor can itself leave the Library. Seek from a nearby
      // surviving predecessor on the next turn instead of retrying it forever.
      if (alive() && start && saved.sort !== 'id' && error.status === 503)
        saved.seekBack = Math.min(18, (saved.seekBack ?? 2) + 1);
      throw error;
    }
    saved.seekBack = 2;
    if (!alive() || libraryWindow !== saved || libraryReading ||
        page.classificationStatus === 'partial' || !Array.isArray(page.items) ||
        !Object.hasOwn(page,'nextAfterAnidbId')) return;
    const marker = list.querySelector('.library-page-marker');
    const remaining = all.slice(start);
    const end = page.nextAfterAnidbId === null;
    const span = librarySpan(remaining.map(n=>Number(n.dataset.anidbId)),page.items,page.nextAfterAnidbId,saved.sort);
    const tail = span === remaining.length;
    const old = remaining.slice(0,span);
    reconcileSlice({list,old,items:page.items,all,before:remaining[span] ?? marker,
      make: item => trackedCard(discoveryCard(item,item.type || '', 'In library',true),item),
      patch(node,item) {
        patchBadge(node,{ ...item,state:'in_library' },item);
        state.searchItems.set(item.anidbId,{...state.searchItems.get(item.anidbId),...item});
      }});
    if (list.querySelector('.tracked-title')) list.querySelector('.empty-state')?.remove();
    else if (end && !list.querySelector('.empty-state')) list.append(element('p',
      'Nothing is confirmed available here yet. Try searching the catalogue.','empty-state'));
    if (tail && (end || !list.querySelector('.tracked-title') ||
        Number([...list.querySelectorAll('.tracked-title')].at(-1)?.dataset.anidbId) === page.nextAfterAnidbId)) {
      state.libraryAfter = saved.nextAfter = page.nextAfterAnidbId;
      saved.tailId = saved.nextAfter ?? page.items.at(-1)?.anidbId ?? after;
      if (end) { stopLibraryPageObserver(); marker?.remove(); }
      else if (!marker) appendLibraryPageMarker(list);
    }
  }

  async function loadLibrary(append = false, continuation = null,
    { fromTitle = false, originId, retryPages = 1, freshNavigation = false, fromSearch = false } = {}) {
    if (libraryRefresh?.current()) {
      if (append) libraryRefresh.loadMore = true;
      return;
    }
    if (!append) { stopLibraryPageObserver(); prefetchBudgets.library.reset(); }
    const route = location.hash;
    const session = sessionResponses.current();
    const userId = state.user?.id;
    const adultAllowed = state.user?.adultAllowed;
    const hideAdult = state.showAdult === false || adultAllowed === false;
    const list = byId('library-list');
    const notice=byId('library-state');
    const sort = document?.getElementById?.('library-sort')?.value || 'id';
    const filter = document?.getElementById?.('library-filter')?.value || 'all';
    const custom = sort!=='id' || filter!=='all';
    const prior = libraryWindow;
    const retained = state.libraryLoaded && prior?.session === session && prior.userId === userId &&
      prior.sort===sort && prior.filter===filter && prior.route === route && prior.hideAdult === hideAdult && prior.adultAllowed === adultAllowed
      ? prior : null;
    const previous = freshNavigation ? null : retained;
    if (append && (!previous || previous.partial || state.libraryAfter == null)) return;
    const epoch = libraryResponses.invalidate();
    libraryReading = epoch;
    const current = () => sessionResponses.isCurrent(session) &&
      libraryResponses.isCurrent(epoch) && state.user?.id === userId &&
      state.user?.adultAllowed === adultAllowed &&
      (state.showAdult === false || adultAllowed === false) === hideAdult && location.hash === route;
    const refresh = append ? null : { current, loadMore: false };
    if (refresh) libraryRefresh = refresh;
    let nextPage;
    const showRetry = (text, pages) => {
      notice.replaceChildren(element('span', text));
      const retry = element('button', 'Retry', 'quiet');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (current()) return loadLibrary(false, null, { fromTitle, originId, retryPages: pages });
      });
      notice.append(retry);
    };
    const readPage = (after) => {
      const params = new URLSearchParams();
      if (custom) {params.set('sort',sort);params.set('filter',filter);}
      if (after) params.set('afterAnidbId', String(after));
      if (hideAdult) params.set('hideAdult', 'true');
      return api(`/api/library${params.size ? `?${params}` : ''}`, {
        catalogueCurrent: current,
        catalogueForeground: !append && after === 0 || continuation?.foreground === true,
        catalogueOnStart: continuation?.begin,
      });
    };
    if (!append) {
      list.className = 'poster-grid';
      notice.textContent = retained ? 'Refreshing saved titles…' : 'Loading the library…';
      list.querySelector('.library-page-marker')?.remove();
      if (!retained || !list.querySelector('.poster-card')) list.replaceChildren();
      if (!previous) {
        state.libraryLoaded = false;
        state.libraryAfter = null;
      }
      if (previous) {
        if (fromTitle && !previous.partial && previous.nextAfter !== null) {
          state.libraryAfter = previous.nextAfter;
          appendLibraryPageMarker(list, false);
        }
        restoreRoutePosition();
      }
    }
    try {
      // An ID cursor can revalidate a saved viewport directly, even after a
      // long visit. Never walk every preceding page to find its origin.
      if (!append && fromTitle && previous?.pages > 2 && !previous.partial &&
          Number.isSafeInteger(originId) && originId > 0 && retryPages === 1) {
        const cards = [...list.querySelectorAll('.tracked-title')];
        const anchor = cards.findIndex(card => Number(card.dataset.anidbId) === originId);
        if (anchor >= 0) {
          const visible = cards.filter(card => {
            const rect = card.getBoundingClientRect();
            return rect.bottom > 0 && rect.top < window.innerHeight;
          });
          const pending = new Set(custom ? [...visible, cards[anchor]] : [cards[anchor], ...visible]);
          const age = now() - previous.firstCheckedMs;
          if (age < 0 || age >= LIBRARY_WINDOW_MAX_AGE_MS) {
            for (const card of cards) {
              const badge = card.querySelector('.presence');
              if (badge) { badge.textContent = 'Saved result · open to refresh'; badge.className = 'presence unknown'; }
            }
          }
          // Resolve the origin first. Limited visibility pages can have
          // fewer than 20 results, so only invalidate inside the read range.
          for (let reads = 0; pending.size && reads < 3; reads++) {
            const first = Number(pending.values().next().value.dataset.anidbId);
            const index = cards.indexOf(pending.values().next().value);
            const page = await readPage(custom ? Number(cards[index-1]?.dataset.anidbId ?? 0) : first - 1);
            if (!current()) return;
            if (page.classificationStatus === 'partial') throw Error('Incomplete classification');
            const live = new Map(page.items.map(item => [item.anidbId, item]));
            for (const card of [...pending]) {
              const id = Number(card.dataset.anidbId);
              if (custom ? id!==first && !live.has(id) : id < first || id > (page.nextAfterAnidbId ?? Infinity)) continue;
              pending.delete(card);
              const item = live.get(id);
              if (!item) { card.remove(); continue; }
              const focused = card.contains(document.activeElement);
              const fresh = trackedCard(discoveryCard(item, item.type || '', 'In library', true), item);
              card.replaceWith(fresh);
              if (focused) fresh.querySelector('.poster-card')?.focus({preventScroll:true});
            }
          }
          notice.textContent = pending.size ? 'Some saved titles still need refreshing.' : '';
          list.querySelector('.library-page-marker')?.remove();
          if (previous.nextAfter !== null) nextPage = appendLibraryPageMarker(list);
          restoreRoutePosition();
          return;
        }
      }
      const firstCheckedMs = append ? previous.firstCheckedMs : now();
      let after = append ? state.libraryAfter : 0;
      let page = await readPage(after);
      if (!current()) return;
      const items = [...page.items];
      let pages = 1;
      const pageCount = fromTitle && previous ? Math.max(previous.pages, retryPages) : retryPages;
      const followOrigin = !custom && !append && fromTitle && previous && Number.isSafeInteger(originId) &&
        originId <= previous.tailId;
      let tailId = page.nextAfterAnidbId ?? page.items.at(-1)?.anidbId ?? 0;
      // Library IDs are ordered. Once the cursor reaches the former origin,
      // it was either returned in the live page or is no longer eligible.
      while (page.classificationStatus !== 'partial' && page.nextAfterAnidbId !== null &&
          (pages < pageCount || followOrigin && page.nextAfterAnidbId < originId)) {
        if (sort==='id' ? page.nextAfterAnidbId <= after : page.nextAfterAnidbId===after) throw new Error('Library page could not advance.');
        after = page.nextAfterAnidbId;
        page = await readPage(after);
        if (!current()) return;
        items.push(...page.items);
        tailId = page.nextAfterAnidbId ?? page.items.at(-1)?.anidbId ?? tailId;
        pages++;
      }
      const partial = page.classificationStatus === 'partial';
      const ageMs = now() - firstCheckedMs;
      if (!append || partial && (ageMs < 0 || ageMs >= LIBRARY_WINDOW_MAX_AGE_MS)) list.replaceChildren();
      else continuation?.marker.remove();
      state.libraryLoaded = true;notice.replaceChildren();
      if(items.length)for(const empty of list.querySelectorAll('.empty-state'))empty.remove();
      const retainedIds = new Set([...list.querySelectorAll('.tracked-title')].map(n=>Number(n.dataset.anidbId)));
      for (const item of items) {
        if (retainedIds.has(item.anidbId)) continue;
        retainedIds.add(item.anidbId);
        list.append(trackedCard(discoveryCard(item,
          item.type||'',
          'In library', true), item));
      }
      state.libraryAfter = page.nextAfterAnidbId;
      libraryWindow = { session, userId, route, sort, filter, hideAdult, adultAllowed, firstCheckedMs, partial,
        pages: append ? previous.pages + 1 : pages, nextAfter: page.nextAfterAnidbId,
        tailId: append ? Math.max(previous.tailId, tailId) : tailId };
      if (partial) {
        showRetry('Some titles could not be checked against your 18+ settings. ',
          Math.max(pageCount, libraryWindow.pages));
      } else if (state.libraryAfter !== null) {
        nextPage = appendLibraryPageMarker(list, true, fromSearch && !append);
      }
      else if(!list.querySelector('.poster-card')&&!list.querySelector('.empty-state'))list.append(element('p',
        'Nothing is confirmed available here yet. Try searching the catalogue.','empty-state'));
      restoreRoutePosition();
    } catch {
      if (!current()) return;
      if (!append) {
        showRetry('The library could not be refreshed. ', retryPages);
        if (previous && !previous.partial && previous.nextAfter !== null) {
          list.querySelector('.library-page-marker')?.remove();
          state.libraryAfter = previous.nextAfter;
          nextPage = appendLibraryPageMarker(list);
        }
        restoreRoutePosition();
      } else {
        notice.replaceChildren();
        continuation?.showError();
      }
    } finally {
      if (libraryReading === epoch) libraryReading = null;
      if (refresh && libraryRefresh === refresh) {
        libraryRefresh = null;
        if (refresh.loadMore && current()) nextPage?.(true);
      }
    }
  }

  function seasonChoice(route) {
    if (route.year !== undefined && route.season) return { year: route.year,
      season: route.season, after: route.after ?? 0,
      kind: route.kind ?? 'all', tag: route.tag ?? '', sort: route.sort ?? 'newest', status:route.status??'all' };
    return { year: 0, season: 'ALL', after: 0, kind: 'all', tag: '', sort: 'score_desc', status:'released', featured:true };
  }

  function renderGenres(prefix, availableTags, selected) {
    const choices = byId(`${prefix}-tags`);
    const search = byId(`${prefix}-tag-search`);
    const more = byId(`${prefix}-tag-more`);
    let expanded = false;
    if (!filterApplyTimers[prefix]) {
      genreSelections[prefix] = new Set(selected ? selected.split(',') : []);
    }
    const featured = ['action', 'adventure', 'comedy', 'drama', 'fantasy',
      'romance', 'sci-fi', 'slice of life', 'supernatural', 'sports', 'horror',
      'mystery', 'psychological', 'mecha', 'music', 'historical', 'magic'];
    const render = () => {
      const query = search.value.trim().toLowerCase();
      const matching = query
        ? availableTags.filter((tag) => tag.includes(query))
        : [...new Set([...genreSelections[prefix],
          ...featured.filter((tag) => availableTags.includes(tag)), ...availableTags])];
      const visible = expanded ? matching : matching.slice(0, 40);
      const options = document.createDocumentFragment();
      for (const tag of visible) {
        const label = element('label', undefined, 'genre-option');
        const box = element('input');
        box.type = 'checkbox';
        box.value = tag;
        box.checked = genreSelections[prefix].has(tag);
        box.addEventListener('change', () => {
          if (box.checked) {
            if (genreSelections[prefix].size >= 5) box.checked = false;
            else genreSelections[prefix].add(tag);
          } else genreSelections[prefix].delete(tag);
          byId(`${prefix}-form`).querySelector('.genre-picker summary').textContent =
            `Genres & themes · ${genreSelections[prefix].size || 'All'}`;
          // Several quick clicks become one read (the browse API allows 12 a minute).
          scheduleFilterApply(prefix, 1_200);
        });
        label.append(box, document.createTextNode(tag));
        options.append(label);
      }
      choices.replaceChildren(options);
      more.hidden = expanded || matching.length <= 40;
      more.textContent = `Show all ${matching.length.toLocaleString()} matches`;
      byId(`${prefix}-tag-count`).textContent = matching.length > visible.length
        ? `Showing ${visible.length} of ${matching.length} matches. Search or show all; select up to five.`
        : `${matching.length} matching genres and themes. Select up to five.`;
      byId(`${prefix}-form`).querySelector('.genre-picker summary').textContent =
        `Genres & themes · ${genreSelections[prefix].size || 'All'}`;
    };
    search.value = '';
    search.oninput = () => { expanded = false; render(); };
    search.onkeydown = (event) => { if (event.key === 'Enter') event.preventDefault(); };
    more.onclick = () => { expanded = true; render(); };
    render();
  }

  function catalogueReadError(notice, list, retryLoad) {
    notice.className = 'catalogue-error';
    const copy = element('span');
    copy.append(element('strong', 'The catalogue could not be refreshed'),
      element('p', list.querySelector('.poster-card') ? 'Your previous results are still shown.' : 'Try again to load titles.', 'muted'));
    const retry = element('button', 'Retry', 'primary');
    retry.addEventListener('click', retryLoad);
    notice.replaceChildren(copy, retry);
  }

  async function loadSeasonal({ year, season, after, kind, tag, sort = 'newest', status = 'all', featured = false, revision },
    scoreRefresh = 0, continuation = null) {
    const append = continuation !== null;
    const previousWindow=discoverWindow;
    const rootAfter=append?(previousWindow?.after??0):(after??0);
    if(!append)discoverWindow=null;
    if (!append) { stopBrowsePageObserver('discover'); prefetchBudgets.discover.reset(); }
    const route = location.hash;
    const session = sessionResponses.current();
    const epoch = seasonalResponses.invalidate();
    const userId = state.user?.id;
    const list = byId('season-list');
    const notice = byId('season-state');
    const retryLoad=()=>{
      if(!sessionResponses.isCurrent(session)||!seasonalResponses.isCurrent(epoch)||
          state.user?.id!==userId||location.hash!==route)return;
      void loadSeasonal({year,season,after,kind,tag,sort,status,featured,revision});
    };
    if (!append) {
      byId('season-year').value = String(year);
      byId('season-name').value = season;
      byId('season-kind').value = kind;
      byId('season-sort').value = sort;
      byId('season-status').value=status;
      byId('discover-ranked-heading').hidden=!featured;
      notice.textContent = year === 0 && season === 'ALL'
        ? 'Loading the anime catalogue…'
        : `Loading ${season === 'ALL' ? 'all seasons' : season.toLowerCase()} ${year || 'across all years'}…`;
      notice.className = 'muted';
    }
    try {
      const params = new URLSearchParams({ year: String(year), season });
      if (after) params.set('after', String(after));
      if (after && revision) params.set('revision', revision);
      if (kind !== 'all') params.set('kind', kind);
      if (tag) params.set('tag', tag);
      if (sort !== 'newest') params.set('sort', sort);
      if(status!=='all')params.set('status',status);
      const current=()=>sessionResponses.isCurrent(session)&&seasonalResponses.isCurrent(epoch)&&state.user?.id===userId&&location.hash===route;
      const mainRead = api(`/api/seasons?${params}`, { catalogueCurrent: current,
        catalogueForeground: !append || continuation?.foreground === true,
        catalogueOnStart: continuation?.begin });
      const page=await mainRead;
      if (!sessionResponses.isCurrent(session) ||
          !seasonalResponses.isCurrent(epoch) || state.user?.id !== userId ||
          location.hash !== route) return;
      if(page.state==='changed') {
        if(continuation)continuation.showChanged(()=>loadSeasonal({year,season,kind,tag,sort,status,featured,after:0}));
        else catalogueReadError(notice,list,retryLoad);
        return;
      }
      if (page.state === 'unavailable') {
        if (append) continuation.showError();
        else catalogueReadError(notice, list,retryLoad);
        return;
      }
      syncCatalogueYears(page.availableYears,'season-year',year);
      if (append) stopBrowsePageObserver('discover');
      else { list.replaceChildren(); renderGenres('season', page.availableTags ?? [], tag); }
      if (!append) notice.textContent = page.state === 'stale'
        ? `Showing a saved catalogue from ${page.sourceDate}; source refresh is unavailable.`
        : page.state === 'partial'
          ? `Catalogue updated ${page.sourceDate}. Some title details could not be checked; try again later.`
          : page.orderState === 'anilist_score'
            ? `Highest rated · AniList. Unranked titles follow.`
            : page.orderState === 'anilist_popular'
            ? `Most popular · AniList. Unranked titles follow.`
            : page.orderState === 'anilist_stale'
            ? `Showing the last saved AniList ranking; a fresh ranking is unavailable.`
            : page.orderState === 'anilist_unavailable'
            ? `AniList ranking is unavailable; showing catalogue order.`
            : page.orderState === 'score_partial'
            ? `Catalogue updated ${page.sourceDate}. Known ${sort === 'score_desc' ? 'scores' : 'member counts'} first; titles without a rating follow while ratings fill in.`
            : page.orderState === 'score_loading'
              ? `Catalogue updated ${page.sourceDate}. Ratings are loading; showing catalogue order for now.`
              : page.orderState === 'score_unavailable'
                ? `Catalogue updated ${page.sourceDate}. Ratings are unavailable; showing catalogue order.`
              : page.scorePending ? 'Ratings updating…' : '';
      if (!append) {
        const active = byId('discover-active-filters');
        if (active) {
          active.replaceChildren();
          const labels = [year || null, season === 'ALL' ? null : season[0] + season.slice(1).toLowerCase(), kind === 'all' ? null : kind === 'movies' ? 'Movies' : 'Series', ...tag.split(',').filter(Boolean)].filter(Boolean);
          for (const label of labels) active.append(element('span', String(label), 'filter-chip'));
          if (labels.length) { const clear = element('a', 'Clear filters', 'text-link'); clear.href = seasonRoute(0, 'ALL', 0, { sort,status }); active.append(clear); }
          active.hidden = labels.length === 0;
        }
      }
      if (page.items.length === 0 && page.nextAfter === null) {
        const empty=element('p',status==='released'
          ? 'No released titles match these filters. Announced titles are hidden. '
          : 'No verified titles on this page. Search may find titles missing from the season map.','empty-state');
        if(status==='released'){
          const include=element('a','Include announced titles','text-link');
          include.href=seasonRoute(year,season,0,{kind,tag,sort,status:'all'});empty.append(include);
        }
        list.append(empty);
      }
      for (const item of page.items) {
        const button = markAdult(element('a', undefined, 'poster-card'), item);
        button.href = titleRoute(item.anidbId);
        const frame = element('span', undefined, 'poster-frame');
        frame.append(posterImage(item));
        const copy = element('span', undefined, 'poster-copy');
        copy.append(titleLabel(item),
          element('small', catalogueNote(item), 'catalogue-card-note'),
          publicPresenceBadge(item.libraryPresence,item));
        if (item.rating) {
          const members = new Intl.NumberFormat('en', { notation: 'compact',
            maximumFractionDigits: 1 }).format(item.rating.members);
          const rating = element('small', item.rating.score === null
            ? `${members} members · Unrated`
            : `★ ${item.rating.score.toFixed(1)} · ${members} members`,
          'muted rating-line');
          rating.title = item.rating.source === 'anilist'
            ? `AniList average score · ${item.rating.members.toLocaleString()} members`
            : `MAL snapshot via AniMap · ${item.rating.votes.toLocaleString()} ratings`;
          copy.append(rating);
        }
        if (item.adult) copy.append(element('span', '18+', 'badge partial'));
        if(upcoming(item))copy.append(element('span','Upcoming','badge unknown upcoming-label'));
        button.append(frame, copy);
        state.searchItems.set(item.anidbId, item);
        list.append(trackedCard(button, item));
      }
      // Retain the one currently rendered window, not a second catalogue.
      // Session, visibility and DOM identity fence every Back restoration.
      if(!append||previousWindow?.route===route)discoverWindow={route,session,userId,
        visibility:visibility(),key:seasonWindowKey({year,season,after:rootAfter,kind,tag,sort,status,featured}),
        after:rootAfter,nextAfter:page.nextAfter,revision:page.catalogueRevision,
        count:list.children.length,first:list.querySelector('.poster-card')};
      if (page.nextAfter !== null) appendBrowsePageMarker('discover', list,
        (retry) => loadSeasonal({ year, season, after: page.nextAfter,
          kind, tag, sort, status, featured, revision:page.catalogueRevision }, 0, retry));
      restoreRoutePosition();
      if (!append && page.scorePending && scoreRefresh < 2) {
        setTimeout(() => {
          if (sessionResponses.isCurrent(session) &&
              seasonalResponses.isCurrent(epoch) &&
              location.hash === seasonRoute(year, season, after,
                { kind, tag, sort, status })) {
            void loadSeasonal({ year, season, after, kind, tag, sort, status,featured },
              scoreRefresh + 1);
          }
        }, scoreRefresh === 0 ? 10_000 : 20_000);
      }
    } catch {
      if (!sessionResponses.isCurrent(session) ||
          !seasonalResponses.isCurrent(epoch) || state.user?.id !== userId ||
          location.hash !== route) return;
      if (append) continuation.showError();
      else catalogueReadError(notice, list,retryLoad);
    }
  }

  const handleSeasonSubmit = (event) => {
    event.preventDefault();
    const year = Number(byId('season-year').value);
    const season = byId('season-name').value;
    const kind = byId('season-kind').value;
    const sort = byId('season-sort').value;
    const tag = [...genreSelections.season].join(',');
    const status=byId('season-status').value||'all';
    if (!Number.isSafeInteger(year) || year !== 0 && (year < 1900 || year > 2100)) return;
    const route = seasonRoute(year, season, 0, { kind, tag, sort,status });
    if (location.hash === route) void loadSeasonal({ year, season,
      after: 0, kind, tag, sort,status });
    else {
      // A retry can move from the short Discover URL to an equivalent filter
      // URL. It still needs one fresh read when the previous read failed.
      state.seasonalRouteKey = null;
      location.hash = route;
    }
  };

  const handleSeasonSort = () =>
    byId('season-form').requestSubmit();

  function renderAiringFilterChips() {
    const active=byId('airing-active-filters');active.replaceChildren();
    const {year,season,kind,tag}=airingFilters;
    const labels=[year||null,season==='ALL'?null:season[0]+season.slice(1).toLowerCase(),kind==='all'?null:kind==='movies'?'Movies':'Series',...tag.split(',').filter(Boolean)].filter(Boolean);
    for(const label of labels)active.append(element('span',String(label),'filter-chip'));
    active.hidden=labels.length===0;
    if(labels.length){const clear=element('button','Clear filters','text-link');clear.type='button';clear.addEventListener('click',()=>{
      clearTimeout(filterApplyTimers.airing);
      delete filterApplyTimers.airing;
      genreSelections.airing = new Set();
      airingFilters={...airingFilters,year:0,season:'ALL',kind:'all',tag:''};
      void loadCurrentAiring(sessionResponses.current(),airingSeasonResponses.invalidate(),state.user?.id);
    });active.append(clear);}
  }

  let airingBrowseAfter = 0;
  let airingWindow = null;
  const airingWindowKey = preferences => JSON.stringify([airingFilters, preferences.mode,
    preferences.mode === 'custom' ? preferences.trackedAnidbIds : [], visibility(), state.user?.adultAllowed]);

  function readAiringPage({ year, season, kind, tag, sort }, after, revision, options) {
    const params = new URLSearchParams({ year: String(year), season, status: 'ongoing', sort });
    if (kind !== 'all') params.set('kind', kind);
    if (tag) params.set('tag', tag);
    if (after) params.set('after', String(after));
    if (after && revision) params.set('revision', revision);
    return api(`/api/seasons?${params}`, options);
  }

  function ongoingCard(item) {
    const available = item.libraryPresence?.state === 'in_library' &&
      item.libraryPresence.verifiedEpisodeCount > 0;
    return trackedCard(discoveryCard(item, item.type || 'Anime',
      available ? 'In library' : null, available), item);
  }

  function airingRow(item, render, key = JSON.stringify(item)) {
    const node = render(item);
    node.negevAiringItem = key;
    return node;
  }

  function updateAiringRows(list, items, render, emptyText) {
    const previous = [...list.children];
    const existing = new Map(previous.map(node => [node.negevAiringItem, node]));
    const rows = items.length ? items.map(item => {
      const key = JSON.stringify(item);
      const node = existing.get(key) ?? airingRow(item, render, key);
      existing.delete(key);
      return node;
    }) : emptyText ? [existing.get(null) ?? airingRow(null, () => element('p', emptyText, 'empty-state'), null)] : [];
    const retained = new Set(rows);
    const active = document.activeElement;
    const activeIndex = active ? previous.findIndex(row => row.contains(active)) : -1;
    for (const child of previous) if (!retained.has(child)) child.remove();
    for (const [index, row] of rows.entries()) {
      const current = list.children[index];
      if (current !== row) list.insertBefore(row, current ?? null);
    }
    if (activeIndex < 0 || document.activeElement === active ||
        document.activeElement && document.activeElement !== document.body) return;
    if (list.contains(active)) {
      active.focus({ preventScroll: true });
      return;
    }
    const titleId = previous[activeIndex].dataset.anidbId;
    let nearest, distance = Infinity;
    for (const [index, row] of rows.entries()) {
      const card = row.querySelector('.poster-card, .result');
      if (!card || card.disabled || card.closest('[hidden]')) continue;
      if (titleId && row.dataset.anidbId === titleId) {
        nearest = card;
        break;
      }
      const offset = Math.abs(index - activeIndex);
      if (offset < distance) {
        nearest = card;
        distance = offset;
      }
    }
    (nearest ?? byId('main-content'))?.focus({ preventScroll: true });
  }

  function airingOrderNotice(page, refreshScores = true) {
    return page.orderState === 'anilist_score'
      ? 'Highest rated ongoing anime first · AniList ranking. Other titles follow.'
      : page.orderState === 'anilist_popular'
      ? 'Most popular ongoing anime first · AniList ranking. Other titles follow.'
      : page.orderState === 'anilist_stale'
      ? 'Showing the last saved AniList ranking; a fresh ranking is unavailable.'
      : page.orderState === 'anilist_unavailable'
      ? 'AniList ranking is unavailable; showing ongoing titles in catalogue order.'
      : page.orderState === 'score_loading'
      ? 'Ratings are loading in the background. Showing season order until ranking is ready.' +
        (refreshScores ? ' This page refreshes automatically.' : '')
      : page.orderState === 'score_unavailable'
      ? 'Ratings are unavailable. Showing season order.'
      : page.orderState === 'score'
      ? 'Highest rated first · MAL score snapshot via AniMap. Unrated titles appear last.'
      : page.orderState === 'popularity'
      ? 'Most popular first · MAL member snapshot via AniMap.'
      : page.orderState === 'fallback'
      ? 'This week’s episode dates are unavailable; showing newest ongoing titles first.'
      : page.state === 'stale'
      ? 'Showing a saved ongoing-title list; release status may have changed.'
      : 'Titles with episodes this week appear first, followed by other ongoing titles.';
  }

  function resumeAiringContinuation(session, epoch, userId, list, page) {
    if (page.nextAfter != null) appendBrowsePageMarker('airing', list, retry =>
      loadCurrentAiring(session, epoch, userId, page.nextAfter, retry, page.catalogueRevision));
  }

  function checkAiringScope(inView, expected, allowModeRefresh) {
    if (!inView()) return false;
    if (expected === (state.airingPreferences && airingWindowKey(state.airingPreferences))) return true;
    void loadAiring({ refreshPreferences: !state.airingPreferences, allowModeRefresh });
    return false;
  }

  function showAiringRetry(notice, message, retryLoad) {
    const retry = element('button', 'Retry ongoing titles', 'quiet');
    retry.type = 'button';
    retry.addEventListener('click', () => {
      if (retry.disabled) return;
      retry.disabled = true;
      retryLoad();
    });
    notice.replaceChildren(element('span', `${message} `), retry);
  }

  async function loadCurrentAiring(session, epoch, userId, after = 0,
    continuation = null, revision, { allowModeRefresh = true, preserve = false } = {}) {
    const route = location.hash;
    const list = byId('airing-season-list');
    const notice = byId('airing-season-state');
    // Once paging starts, a first-page ranking refresh must not replace the
    // list beneath its pending continuation or its explicit refresh prompt.
    if (after > 0) airingBrowseAfter = after;
    if (after === 0) {
      if (!preserve) airingWindow = null;
      airingBrowseAfter = 0; prefetchBudgets.airing.reset();
      stopBrowsePageObserver('airing');
      if (!preserve) {
        notice.textContent = 'Loading ongoing titles…';
        list.replaceChildren();
      }
    }
    const filters = airingFilters;
    const { year, season, kind, tag, sort } = filters;
    const requestKey = state.airingPreferences && airingWindowKey(state.airingPreferences);
    const inView = () => sessionResponses.isCurrent(session) && airingSeasonResponses.isCurrent(epoch) &&
      state.user?.id === userId && location.hash === route;
    const current = () => inView() && requestKey ===
      (state.airingPreferences && airingWindowKey(state.airingPreferences));
    const retry = () => {
      if (checkAiringScope(inView, requestKey, allowModeRefresh)) {
        void loadCurrentAiring(session, epoch, userId, 0, null, undefined, { allowModeRefresh });
      }
    };
    byId('airing-year').value = String(year);
    byId('airing-season').value = season;
    byId('airing-kind').value = kind;
    byId('airing-sort').value = sort;
    renderAiringFilterChips();
    try {
      const page = await readAiringPage(filters, after, revision, {
        catalogueCurrent: current,
        catalogueForeground: after === 0 || continuation?.foreground === true,
        catalogueOnStart: continuation?.begin,
      });
      if (!checkAiringScope(inView, requestKey, allowModeRefresh)) return;
      if(page.state==='changed') {
        if(continuation)continuation.showChanged(()=>loadCurrentAiring(session,epoch,userId));
        else showAiringRetry(notice, 'The catalogue order changed. Refresh the list to continue.', retry);
        return;
      }
      if (page.state === 'unavailable') {
        if (continuation) continuation.showError();
        else showAiringRetry(notice, 'The ongoing-title catalogue is unavailable right now.', retry);
        return;
      }
      syncCatalogueYears(page.availableYears,'airing-year',year);
      if (continuation) stopBrowsePageObserver('airing');
      airingBrowseAfter = after;
      if (page.airingMode && page.airingMode !== state.airingPreferences?.mode) {
        // The page belongs to the server's current mode. Read its matching
        // preferences before presenting controls or consuming a continuation.
        if (allowModeRefresh) void loadAiring({ refreshPreferences: true, allowModeRefresh: false });
        else notice.textContent = 'Airing preferences changed. Reopen Airing to load that view.';
        return;
      }
      if (after === 0) {
        renderGenres('airing', page.availableTags ?? [], tag);
        notice.textContent = airingOrderNotice(page);
        updateAiringRows(list, page.items ?? [], ongoingCard,
          page.nextAfter == null ? 'No ongoing titles match these filters.' : null);
      } else {
        for (const item of page.items ?? []) list.append(airingRow(item, ongoingCard));
        if (!list.children.length && page.nextAfter == null) {
          updateAiringRows(list, [], ongoingCard, 'No ongoing titles match these filters.');
        }
      }
      if (after === 0 && page.orderState === 'score_loading') {
        setTimeout(() => {
          if (sessionResponses.isCurrent(session) &&
              airingSeasonResponses.isCurrent(epoch) &&
              state.user?.id === userId && state.routePage === 'airing' &&
              airingBrowseAfter === 0) {
            void loadCurrentAiring(session, epoch, userId);
          }
        }, 30_000);
      }
      resumeAiringContinuation(session, epoch, userId, list, page);
      airingWindow = { session, userId, route, key: requestKey,
        pages: after === 0 ? 1 : (airingWindow?.pages ?? 1) + 1,
        first: list.children[0], count: list.children.length };
      restoreRoutePosition();
    } catch {
      if (!checkAiringScope(inView, requestKey, allowModeRefresh)) return;
      if (continuation) continuation.showError();
      else showAiringRetry(notice, 'The ongoing-title list is unavailable. This week’s schedule is separate.', retry);
    }
  }

  async function refreshRetainedAiring(session, epoch, userId, saved, allowModeRefresh) {
    const list = byId('airing-season-list');
    const notice = byId('airing-season-state');
    const filters = airingFilters;
    const inView = () => sessionResponses.isCurrent(session) && airingSeasonResponses.isCurrent(epoch) &&
      state.user?.id === userId && location.hash === saved.route;
    const current = () => inView() && state.airingPreferences && saved.key === airingWindowKey(state.airingPreferences);
    const items = new Map();
    let first, page, revision;
    let after = 0, pages = 0;
    notice.textContent = 'Refreshing saved ongoing titles…';
    try {
      do {
        page = await readAiringPage(filters, after, revision, {
          catalogueCurrent: current, catalogueForeground: after === 0,
        });
        if (!checkAiringScope(inView, saved.key, allowModeRefresh)) return;
        if (page.state === 'changed' || page.state === 'unavailable' ||
            (revision && page.catalogueRevision !== revision) ||
            (page.nextAfter != null && page.nextAfter <= after)) throw new Error('Inconsistent Airing page');
        if (page.airingMode && page.airingMode !== state.airingPreferences.mode) {
          if (!allowModeRefresh) throw new Error('Airing preferences changed');
          void loadAiring({ refreshPreferences: true, allowModeRefresh: false });
          return;
        }
        first ??= page;
        revision = first.catalogueRevision;
        for (const item of page.items ?? []) items.set(item.anidbId, item);
        pages++;
        after = page.nextAfter ?? null;
      } while (after !== null && pages < saved.pages);
      syncCatalogueYears(first.availableYears, 'airing-year', filters.year);
      renderGenres('airing', first.availableTags ?? [], filters.tag);
      notice.textContent = airingOrderNotice(first, false);
      updateAiringRows(list, [...items.values()], ongoingCard,
        page.nextAfter == null ? 'No ongoing titles match these filters.' : null);
      airingWindow = { ...saved, pages, first: list.children[0], count: list.children.length };
      resumeAiringContinuation(session, epoch, userId, list, page);
      restoreRoutePosition();
    } catch {
      if (!checkAiringScope(inView, saved.key, allowModeRefresh)) return;
      showAiringRetry(notice, 'Could not refresh the saved ongoing-title list.', () => {
        if (checkAiringScope(inView, saved.key, allowModeRefresh)) {
          void refreshRetainedAiring(session, epoch, userId, saved, allowModeRefresh);
        }
      });
    }
  }

  const handleAiringSubmit = (event) => {
    event.preventDefault();
    const year = Number(byId('airing-year').value);
    const season = byId('airing-season').value;
    const kind = byId('airing-kind').value;
    const sort = byId('airing-sort').value;
    const tag = [...genreSelections.airing].join(',');
    if (!Number.isSafeInteger(year) || year !== 0 && (year < 1900 || year > 2100) ||
        !['ALL', 'WINTER', 'SPRING', 'SUMMER', 'FALL'].includes(season) ||
        !['all', 'series', 'movies'].includes(kind) ||
        !['newest', 'oldest', 'title_asc', 'title_desc', 'next_episode',
          'score_desc', 'popular_desc'].includes(sort)) return;
    airingFilters = { year, season, kind, tag, sort };
    const epoch = airingSeasonResponses.invalidate();
    void loadCurrentAiring(sessionResponses.current(), epoch, state.user?.id);
  };

  const handleAiringSort = () =>
    byId('airing-form').requestSubmit();

  const filterApplyTimers = {};

  function scheduleFilterApply(prefix, delay = 0) {
    clearTimeout(filterApplyTimers[prefix]);
    filterApplyTimers[prefix] = setTimeout(() => {
      delete filterApplyTimers[prefix];
      // Leaving the page drops a pending change instead of navigating back.
      const form = byId(`${prefix}-form`);
      if (form.closest('.page-view')?.hidden) return;
      form.requestSubmit();
    }, delay);
  }

  const handleFilterRouteChange = () => {
    for (const prefix of Object.keys(filterApplyTimers)) {
      clearTimeout(filterApplyTimers[prefix]);
      delete filterApplyTimers[prefix];
    }
  };

  async function loadAiring({ fromTitle = false, refreshPreferences = false, allowModeRefresh = true } = {}) {
    stopBrowsePageObserver('airing');
    const session = sessionResponses.current();
    const epoch = airingResponses.invalidate();
    const seasonEpoch = airingSeasonResponses.invalidate();
    const userId = state.user?.id;
    const route=location.hash;
    const current=()=>sessionResponses.isCurrent(session)&&airingResponses.isCurrent(epoch)&&
      state.user?.id===userId&&location.hash===route;
    let weekly, weeklyRead = 0;
    const refreshWeekly = (preserve = false) => {
      const latest = ++weeklyRead;
      weekly = loadWeeklySchedule(() => current() && latest === weeklyRead, refreshWeekly, preserve);
      return weekly;
    };
    const preferencesRecovered = async () => {
      const previousWeek = weekly;
      const fallback = await previousWeek;
      if (current() && weekly === previousWeek && fallback) await refreshWeekly();
    };
    const retained = fromTitle && airingWindow?.session === session &&
      airingWindow.userId === userId && airingWindow.route === route && state.airingPreferences &&
      airingWindow.key === airingWindowKey(state.airingPreferences);
    if (retained) restoreRoutePosition();
    refreshWeekly(retained);
    await loadAiringPreferences(session, seasonEpoch, userId, current, preferencesRecovered,
      { fromTitle, refreshPreferences, allowModeRefresh });
    if (!current()) return;
    await weekly;
  }

  async function loadAiringPreferences(session, seasonEpoch, userId, current, onRecovered,
    { fromTitle = false, refreshPreferences = false, retrying = false, allowModeRefresh = true } = {}) {
    let preferences;
    try {
      preferences = await ensureTrackingPreferences({ fresh: refreshPreferences || fromTitle });
    } catch { /* Keep the weekly schedule independent of this read. */ }
    if (!current()) return;
    if (!preferences) {
      if (!airingSeasonResponses.isCurrent(seasonEpoch)) return;
      const retry = element('button', 'Retry Airing preferences', 'quiet');
      retry.type = 'button';
      const notice = byId('airing-season-state');
      retry.addEventListener('click', () => {
        if (!current() || !airingSeasonResponses.isCurrent(seasonEpoch)) return;
        notice.textContent = 'Loading Airing preferences…';
        void loadAiringPreferences(session, airingSeasonResponses.invalidate(), userId, current, onRecovered,
          { fromTitle, refreshPreferences: true, retrying: true });
      });
      notice.replaceChildren(element('span', 'Airing preferences are unavailable. '), retry);
      return;
    }
    state.airingPreferences = preferences;
    byId('airing-view-mode').value = preferences.mode;
    renderTrackedTitles();
    byId('airing-mode-help').textContent = state.airingPreferences.mode === 'library'
      ? 'Shows with verified playable items in Negev’s Library.'
      : state.airingPreferences.mode === 'custom'
      ? 'Your selected shows. Switch to All airing anime to track more.'
      : 'All ongoing shows. Use Track this title to build a custom list.';
    if (airingSeasonResponses.isCurrent(seasonEpoch)) {
      const saved = airingWindow;
      const list = byId('airing-season-list');
      const matchingWindow = fromTitle && saved?.session === session && saved.userId === userId &&
        saved.route === location.hash && saved.key === airingWindowKey(preferences) &&
        saved.first === list.children[0] && saved.count === list.children.length;
      if (matchingWindow && saved.pages > 1) {
        void refreshRetainedAiring(session, seasonEpoch, userId, saved, allowModeRefresh);
      } else {
        void loadCurrentAiring(session, seasonEpoch, userId, 0, null, undefined,
          { allowModeRefresh, preserve: matchingWindow });
      }
    }
    if (retrying) void onRecovered();
  }

  function weeklyCard(item) {
    const button = markAdult(element('button', undefined, 'result'), item);
    button.type = 'button';
    const art = element('span', 'N', 'poster-fallback');
    const poster = posterImage(item);
    poster.addEventListener('load', () => art.classList.add('has-poster'));
    art.append(poster);
    const copy = element('span', undefined, 'result-copy');
    const available = item.libraryPresence?.state === 'in_library' &&
      item.libraryPresence.verifiedEpisodeCount > 0;
    copy.append(titleLabel(item),
      element('small', `Episode ${item.episodeNumber} · scheduled ${item.scheduledDate} · Time not listed`),
      element('span', item.playable?'✓ Episode playable':item.requested?'Episode requested':available ? '✓ Show has playable items' : 'Scheduled episode',
        `presence ${available ? 'available' : 'unknown'}`));
    if (item.adult) copy.append(element('span', '18+', 'badge partial'));
    button.append(art, copy);
    button.addEventListener('click', () => {
      state.searchItems.set(item.anidbId, item);
      location.hash = titleRoute(item.anidbId);
    });
    const wrapper = trackedCard(button, item);
    wrapper.dataset.weeklyNumber = String(item.episodeNumber);
    wrapper.dataset.requested = String(Boolean(item.requested));
    return wrapper;
  }

  async function loadWeeklySchedule(current, refreshWeekly, preserve = false) {
    const list = byId('airing-list');
    const notice = byId('airing-state');
    const hasSavedRows = preserve && [...list.children].some(node => node.negevAiringItem !== undefined);
    const showWeeklyRetry = text => {
      const retry = element('button', 'Retry weekly schedule', 'quiet');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (current() && !retry.disabled) {
          retry.disabled = true;
          void refreshWeekly();
        }
      });
      notice.replaceChildren(element('span', text), retry);
    };
    notice.textContent = hasSavedRows ? 'Refreshing this week’s schedule…' : '';
    if (!hasSavedRows) {
      list.replaceChildren(element('p', 'Loading this week’s schedule…', 'muted'));
    }
    try {
      const schedule = await api('/api/airing');
      if (!current()) return;
      state.airingLoaded = true;
      const scheduleNotice = schedule.state === 'stale'
        ? `AniDB schedule temporarily unavailable. Showing a saved ${schedule.week} snapshot; check dates before relying on it.`
        : `AniDB schedule · ${schedule.week}. Availability is checked separately.`;
      const fallback = schedule.preferencesUnavailable === true;
      if (fallback) showWeeklyRetry(scheduleNotice +
        ' Showing all airing titles scheduled this week that your account can access. Saved Airing preferences are unavailable. ');
      else notice.textContent = scheduleNotice;
      const dates=[...schedule.items].sort((a,b)=>a.scheduledDate.localeCompare(b.scheduledDate));
      updateAiringRows(list, dates, weeklyCard,
        'No regular episodes are listed for this week. This does not mean no series is airing.');
      const nav=document?.getElementById?.('week-days');
      if(nav){
        nav.replaceChildren();
        const rows=[...list.children];
        dates.forEach(({scheduledDate:day},i)=>{
          if(i&&dates[i-1].scheduledDate===day)return;
          // Date-only provider data is a calendar day, never midnight UTC converted to local time.
          const when=new Date(day+'T12:00:00');
          if(!Number.isFinite(+when))return;
          const heading=element('h3',when.toLocaleDateString(undefined,{weekday:'long',month:'short',day:'numeric'}),'day-heading');
          heading.tabIndex=-1;list.insertBefore(heading,rows[i]);
          const isToday = when.toDateString() === new Date(now()).toDateString();
          const jump=element('button',isToday ? 'Today' : when.toLocaleDateString(undefined,{weekday:'short'}),
            isToday ? 'primary' : 'quiet');
          jump.setAttribute?.('aria-label','Jump to ' + (isToday ? 'today, ' : '') + heading.textContent);
          jump.type='button';jump.onclick=()=>{heading.focus({preventScroll:true});heading.scrollIntoView({block:'start'})};
          nav.append(jump);
        });
      }
      restoreRoutePosition();
      return fallback;
    } catch {
      if (!current()) return;
      showWeeklyRetry('This week’s AniDB schedule is unavailable right now. ');
      if (!hasSavedRows) list.replaceChildren(element('p',
        'Your existing requests and watches are unaffected.',
        'empty-state'));
    }
  }

  const handleLibraryRefresh = () => {
    if (parseConsumerRoute(location.hash).query) {
      location.hash = '#/library';
      return;
    }
    void loadLibrary();
  };
  function handleWeeklyJump(){const heading=byId('weekly-title');heading.focus({preventScroll:true});heading.scrollIntoView({block:'start',behavior:'auto'});}

  return { discoverReady: () => discoverWindow?.route === location.hash, refreshVisibleLibrary, handleWeeklyJump, loadLibrary, loadSeasonal, resumeSeasonal, loadAiring, loadCurrentAiring, seasonChoice, leaveLibraryVisit, stopBrowsePageObserver, publicPresenceBadge, scheduleFilterApply, handleSeasonSubmit, handleSeasonSort, handleAiringSubmit, handleAiringSort, handleFilterRouteChange, handleLibraryRefresh, setAiringFilters(value) { airingFilters = value; } };
}
