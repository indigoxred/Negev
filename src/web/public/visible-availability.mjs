import { catalogueAvailability } from './card-availability.mjs';

// Only read mounted cards in the viewport. A saved, off-screen result is
// reconciled when it scrolls back into view, without replaying its ancestors.
export function visibleCards(nodes, height = window.innerHeight, limit = 24) {
  const visible = [];
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < height && rect.height > 0) visible.push(node);
    if (visible.length === limit || rect.top >= height && visible.length) break;
  }
  return visible;
}

// Keep a cursor per mounted view. A stationary viewport can span more
// entries than one server call, particularly at reduced zoom.
export function visibleTurns() {
  let offset=0;
  return (entries,size) => {
    if (entries.length<=size || offset>=entries.length) offset=0;
    const slice=entries.slice(offset,offset+size);
    offset+=slice.length;
    return slice;
  };
}

export function patchBadge(node, presence, item) {
  const copy = node.querySelector('.poster-copy, .result-copy');
  if (!copy) return;
  const weekly = node.dataset.weeklyNumber;
  const playable = weekly && presence.playableNumbers?.includes(Number(weekly));
  const available = presence.state === 'in_library';
  const badge = weekly ? {
    text: playable ? '✓ Episode playable' : node.dataset.requested === 'true'
      ? 'Episode requested' : available ? '✓ Show has playable items' : 'Scheduled episode',
    state: available ? 'available' : 'unknown'
  } : catalogueAvailability(presence, item?.releaseStatus);
  let label = copy.querySelector('.presence, .live-coverage');
  if (!badge) { label?.remove(); return; }
  if (!label) {
    label = document.createElement('span');
    copy.insertBefore(label, copy.querySelector('.rating-line, .adult-label'));
  }
  const cls = node.closest('#library-list, #airing-season-list')
    ? 'badge live-coverage ' + (badge.state === 'available' ? 'ready' : badge.state)
    : 'presence ' + badge.state;
  if (label.className !== cls) label.className = cls;
  if (label.textContent !== badge.text) label.textContent = badge.text;
}

// A cursor page owns the complete loaded tail when that tail fits in one
// response. Further up the list preserve the suffix beyond the new boundary.
export function librarySpan(ids, items, next, sort) {
  if (next === null || ids.length <= 20) return ids.length;
  if (sort === 'id') {
    const beyond = ids.findIndex(id => id > next);
    return beyond < 0 ? ids.length : beyond;
  }
  const exact = ids.indexOf(next);
  if (exact >= 0) return exact + 1;
  const fresh = new Set(items.map(item => item.anidbId));
  const last = ids.findLastIndex(id => fresh.has(id));
  return Math.max(20, last+1);
}

export function reconcileSlice({list, old, items, make, patch, before, all}) {
  const id = n => Number(n.dataset.anidbId);
  const existing = new Map(all.map(n => [id(n), n]));
  const fresh = new Set(items.map(x => x.anidbId));
  const focus = document.activeElement;
  const anchor = visibleCards(old).find(n => fresh.has(id(n)));
  const top = anchor?.getBoundingClientRect().top;
  const removed = old.filter(n => !fresh.has(id(n)));
  const lostFocus = removed.some(n => n.contains(focus));
  for (const n of removed) n.remove();
  let cursor = before ?? null;
  for (const item of [...items].reverse()) {
    let node = existing.get(item.anidbId);
    if (node) patch(node,item);
    else node = make(item);
    if (node !== cursor && (!existing.has(item.anidbId) || node.parentNode !== list || node.nextElementSibling !== cursor))
      list.insertBefore(node, cursor);
    cursor = node;
  }
  if (lostFocus) (anchor ?? cursor ?? before ?? list.querySelector('.tracked-title'))
    ?.querySelector('a, button')?.focus({preventScroll:true});
  else if (focus?.isConnected && document.activeElement !== focus && list.contains(focus))
    focus.focus({preventScroll:true});
  if (anchor?.isConnected) {
    const dy = anchor.getBoundingClientRect().top - top;
    if (dy) window.scrollBy(0, dy);
  }
}

export function createVisibleRefresh({state, api, browse, search, detail, epochs,
  document, window, location, now = Date.now}) {
  const nextCards=visibleTurns();
  let active, serial = 0, last = now(), timer, previous;
  const stamp = () => JSON.stringify([location.hash, state.routePage, state.searchToken,
    state.user?.id, state.user?.adultAllowed, state.showAdult, state.showChinese,
    ...epochs.map(epoch => epoch.current())]);
  function cancel() {
    serial++;
    active?.abort();
    active = null;
    clearTimeout(timer);
  }
  async function refresh(force = false) {
    const view = state.routePage;
    if (active || document.hidden || !state.user ||
        !['title','discover','library','airing'].includes(view) ||
        !force && now() - last < 10000) return;
    const key = stamp(), generation = ++serial;
    const controller = new AbortController();
    active = controller;
    const current = () => !controller.signal.aborted && !document.hidden && serial === generation && stamp() === key;
    const deadline = setTimeout(() => controller.abort(), 15000);
    const read = url => api(url, {catalogueBackground:true,signal:controller.signal, catalogueCurrent:current});
    last = now();
    try {
      if (view === 'library') {
        if (document.getElementById('library-search-section').hidden)
          await browse.refreshVisibleLibrary(read, current);
        else await search.refreshVisibleLibrarySearch(read, current);
        return;
      }
      if (view === 'title') {
        await detail.refreshVisibleDetail(read, current);
        return;
      }
      // The previous Discover grid remains mounted until its replacement arrives.
      if (view === 'discover' && document.getElementById('search-results-section').hidden &&
          !browse.discoverReady()) return;
      const nodes = visibleCards(document.querySelectorAll(view === 'airing'
        ? '#airing-season-list .tracked-title, #airing-list .tracked-title'
        : '#season-list .tracked-title, #results .tracked-title'), window.innerHeight, Infinity);
      const turn=view==='airing'?nextCards(nodes,24):nodes;
      const titles=[...new Set(turn.map(n=>Number(n.dataset.anidbId)).filter(Boolean))];
      const ids=view==='airing'?titles:nextCards(titles,24);
      if (!ids.length) return;
      const weekly = view==='airing' ? [...new Set(turn.filter(n=>ids.includes(Number(n.dataset.anidbId)) &&
        /^[1-9]\d{0,8}$/.test(n.dataset.weeklyNumber)).map(n=>n.dataset.anidbId+'.'+n.dataset.weeklyNumber))] : [];
      const page = await read('/api/catalogue/visible?view='+view+'&ids='+ids.join(',')+
        (weekly.length?'&weekly='+weekly.join(','):''));

      if (!current()) return;
      for (const node of turn) {
        const id = Number(node.dataset.anidbId);
        const entry = page.items.find(x => x.anidbId === id);
        if (!node.isConnected || !entry || !node.querySelector('a, button')) continue;
        const item = state.searchItems.get(id);
        patchBadge(node, entry.presence, item);
        if (item) state.searchItems.set(id,{...item,libraryPresence:entry.presence});
      }
    } finally {
      clearTimeout(deadline);
      if (serial === generation) active = null;
    }
  }
  // Background failures leave the last verified presentation intact and
  // retry on the ordinary cadence. No recursive retry or catch-up burst.
  const tick = force => { void refresh(force).catch(() => {}); };
  function visibility() {
    cancel();
    if (!document.hidden) {
      if (now()-last >= 3000) tick(true);
      else timer = setTimeout(() => tick(true), 3000);
    }
  }
  function scroll() {
    if (document.hidden || !['title','discover','library','airing'].includes(state.routePage)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (previous !== window.scrollY) { previous = window.scrollY; tick(false); }
    }, Math.max(600, last + 10000 - now()));
    timer.unref?.();
  }
  return { refresh, cancel, visibility, scroll, tick };
}
