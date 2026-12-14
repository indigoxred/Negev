import { renderSeasonExtrasReceipt, seasonExtraKinds } from './season-extras-receipt.mjs';
import { MAX_INDIVIDUAL_EXTRAS, MAX_STORY_GROUP_EXTRAS, seasonExtraWorkKey } from './season-extra-catalogue.mjs';

function isFeaturedExtra(option) {
  // AniDB stores the Overtake mini-anime in thirteen exact parent Specials.
  // A display rename cannot promote those episodes to the featured list.
  const overtakeMiniAnime = option.anidbId === 17833 &&
    option.episodeId >= 288144 && option.episodeId <= 288156;
  const linkedAnimation = ['ova', 'ona'].includes(option.kind) ||
    ['OVA', 'OAD', 'ONA'].includes(option.work?.format);
  return !overtakeMiniAnime && linkedAnimation &&
    !/\bmini[\s‐‑–-]*(?:anime|series)\b/iu.test(option.work?.title ?? option.title);
}

function extraFormat(option) {
  return option.work?.format ?? (option.kind === 'special' && ['TV Special', 'TV Short'].includes(option.format)
    ? option.format : seasonExtraKinds[option.kind]);
}

function extraDetails(option, grouped) {
  const role = ({ side_story: 'Side story', SideStory: 'Side story',
    parent_story: 'Parent story', ParentStory: 'Parent story' }[option.relation] ?? '');
  const availability = {
    available: 'Playable in Plex',
    upcoming: option.airDate ? `Upcoming · ${option.airDate}` : 'Upcoming',
    unconfirmed: 'No verified Plex match for this extra',
  }[option.availability];
  return (grouped ? [availability] : [extraFormat(option), role, availability]).filter(Boolean).join(' · ');
}

export function createSeasonExtrasControls({ api, element, state, isCurrentDetail,
  sessionResponses }, onSelectionChange) {
  const chooser = element('details', undefined, 'season-extras-chooser');
  chooser.hidden = true;
  const summary = element('summary', 'Include extras (optional)');
  chooser.append(summary);
  const status = element('p', '', 'muted season-extras-status');
  status.setAttribute('role', 'status');
  const retry = element('button', 'Retry finding extras', 'quiet');
  retry.type = 'button';
  retry.hidden = true;
  const optionsList = element('div', undefined, 'season-extra-options');
  const confirm = element('button', 'Save and choose release', 'primary');
  confirm.type = 'button';
  const manualReview = element('div', undefined, 'season-extra-manual-review');
  manualReview.hidden = true;
  const futureMode = element('p', 'Future season episodes use Manual Pick.', 'muted season-extra-future-mode');
  futureMode.hidden = true;
  manualReview.append(futureMode, confirm);
  const receiptSlot = element('div');
  chooser.append(status, retry, optionsList);

  let anchorId = null;
  let includeSeason = true;
  let read = null;
  let rows = [];
  let works = new Map();
  let blocked = false;
  let saved = null;
  let relatedIncomplete = false;

  function selected() {
    return rows.filter(row => row.input.checked).map(({ option }) => option);
  }

  function requestSelection(choices = selected()) {
    const targets = new Set(choices);
    const whole = new Set();
    let wholeCount = 0;
    const selectedSet = new Set(choices);
    for (const { members } of works.values()) {
      if (!members.some(({ option }) => selectedSet.has(option)) ||
          !members.every(({ option }) => option.availability === 'available' || selectedSet.has(option))) continue;
      wholeCount++;
      for (const { option } of members) whole.add(option);
    }
    const individual = choices.filter(option => !whole.has(option)).length;
    if (choices.length > MAX_INDIVIDUAL_EXTRAS) {
      for (const option of whole) targets.add(option);
    }
    return { requestCount: individual + wholeCount, targets: rows.map(({ option }) => option).filter(option => targets.has(option)),
      individual, valid: individual <= MAX_INDIVIDUAL_EXTRAS &&
      targets.size <= MAX_STORY_GROUP_EXTRAS };
  }

  function setManualReview(active) {
    manualReview.hidden = !active;
  }

  function updateInputs() {
    const choices = selected();
    const selection = requestSelection(choices);
    const atLimit = selection.individual >= MAX_INDIVIDUAL_EXTRAS;
    for (const { option, input } of rows) {
      input.disabled = blocked || option.availability === 'available' ||
        (!input.checked && (atLimit || selection.targets.length >= MAX_STORY_GROUP_EXTRAS) &&
          !requestSelection([...choices, option]).valid);
    }
    for (const work of works.values()) {
      const requested = work.members.filter(({ option }) => option.availability !== 'available');
      const selectedCount = requested.filter(({ input }) => input.checked).length;
      const remaining = requested.length - selectedCount;
      const all = requested.filter(({ input }) => !input.checked).map(({ option }) => option);
      work.bulk.checked = requested.length > 0 && remaining === 0;
      work.bulk.indeterminate = selectedCount > 0 && !work.bulk.checked;
      const canSelectAll = requestSelection([...choices, ...all]).valid;
      work.bulk.disabled = blocked || requested.length === 0 || (!work.bulk.checked && !canSelectAll);
      work.bulk.setAttribute('aria-label', work.bulk.checked ? `Clear selection for ${work.title}`
        : `Select all missing episodes of ${work.title}`);
      work.hint.textContent = selectedCount ? `${selectedCount} of ${requested.length} selected`
        : requested.length === 0 ? 'All episodes playable'
          : canSelectAll ? `Select all ${requested.length} missing episode${requested.length === 1 ? '' : 's'}`
            : 'Choose episodes';
    }
    confirm.disabled = blocked || choices.length === 0 || !selection.valid;
    retry.disabled = blocked || choices.length > 0;
    if (!read || !rows.length) return;
    status.textContent = selection.targets.length > MAX_STORY_GROUP_EXTRAS
      ? `Choose up to ${MAX_STORY_GROUP_EXTRAS} extras in one request.`
      : !selection.valid || atLimit
      ? `Choose up to ${MAX_INDIVIDUAL_EXTRAS} individual extras, or select a whole linked title.` :
      relatedIncomplete ? 'Some related titles could not be checked. You can still choose the extras shown.' : '';
  }

  function selectionChanged() {
    setManualReview(false);
    updateInputs();
    onSelectionChange();
  }

  function addOption(option, list, grouped = false) {
    const row = element('label', undefined, 'season-extra-option');
    row.dataset.episodeId = String(option.episodeId);
    const input = element('input');
    input.type = 'checkbox';
    const description = element('span', undefined, 'season-extra-description');
    const ownSeason = option.kind==='special' && (!option.relation || option.relation==='same_title');
    const labels = grouped || ownSeason ? [option.label || option.title] : [option.title, option.label];
    const title = labels.filter((value, index, all) =>
      value && (index === 0 || value !== all[0])).join(' · ');
    description.append(element('strong', title), element('span', extraDetails(option, grouped), 'muted'));
    row.append(input, description);
    input.addEventListener('change', selectionChanged);
    const member = { option, input };
    rows.push(member);
    list.append(row);
    return member;
  }

  function addWork(option, list) {
    const id = seasonExtraWorkKey(option);
    let work = works.get(id);
    if (!work) {
      const title = option.work?.title ?? option.title;
      const row = element('div', undefined, 'season-extra-work');
      row.dataset.anidbId = String(option.anidbId);
      const bulk = element('input', undefined, 'season-extra-work-select');
      bulk.type = 'checkbox';
      const bulkAction = element('label', undefined, 'season-extra-work-bulk');
      bulkAction.append(bulk);
      const disclosure = element('details');
      const summary = element('summary');
      const hint = element('span', 'Choose episodes', 'muted');
      const description = element('span', undefined, 'season-extra-description');
      description.append(element('strong', title), element('small', extraFormat(option), 'muted'));
      summary.append(description, hint);
      disclosure.append(summary);
      row.append(bulkAction, disclosure);
      work = { title, bulk, disclosure, hint, members: [] };
      works.set(id, work);
      bulk.addEventListener('change', () => {
        if (blocked || bulk.disabled) return;
        for (const { option, input } of work.members) {
          if (option.availability !== 'available') input.checked = bulk.checked;
        }
        selectionChanged();
      });
      list.append(row);
    }
    work.members.push(addOption(option, work.disclosure, true));
  }

  function render(response,hideAdult) {
    relatedIncomplete = response.relatedIncomplete === true;
    const featured = element('section', undefined, 'season-extra-group');
    featured.append(element('h3', 'Season-linked OVAs and ONAs'));
    const more = element('details', undefined, 'season-extra-group season-extra-more');
    more.append(element('summary', 'More extras'));
    for (const option of response.options) {
      if (!Object.hasOwn(seasonExtraKinds, option.kind) || option.kind === 'movie' ||
          option.presentation === 'catalogue_only' || hideAdult && option.restricted !== false) continue;
      const linked = seasonExtraWorkKey(option);
      const group = isFeaturedExtra(option) ? featured : more;
      if (linked) addWork(option, group);
      else addOption(option, group);
    }
    more.open = featured.children.length === 1;
    for (const group of [featured, more]) {
      if (group.children.length > 1) optionsList.append(group);
    }
    status.textContent = rows.length ? '' : relatedIncomplete
      ? 'Related titles could not be checked. Try again.' : 'There are no requestable extras listed for this season.';
    retry.hidden = !relatedIncomplete;
    updateInputs();
  }

  const identity = o=>JSON.stringify([o.anidbId,o.episodeId,o.kind,o.relation,
    seasonExtraWorkKey(o),o.number,o.type]);
  async function revalidate(fetchPage,current) {
    if (!anchorId || !rows.length) return false;
    const id=anchorId, original=rows, attempt=read;
    const response=await fetchPage('/api/catalogue/'+id+'/extras');
    if (!current() || original!==rows || read!==attempt || anchorId!==id ||
        response?.state!=='extras' || response.anidbId!=null && response.anidbId!==id ||
        !Array.isArray(response.options)) throw Error('Extras could not be verified');
    const selectedIds=new Set(selected().map(identity));
    const visible=response.options.filter(o=>Object.hasOwn(seasonExtraKinds,o.kind) &&
      o.kind!=='movie' && o.presentation!=='catalogue_only' &&
      (state.showAdult!==false || o.restricted===false));
    if (response.relatedIncomplete && [...selectedIds].some(key=>!visible.some(o=>identity(o)===key)))
      throw Error('Incomplete catalogue');
    if (rows.length===visible.length && rows.every(({option},i)=>
        JSON.stringify(option)===JSON.stringify(visible[i]))) return false;
    const expanded=new Set([...works].filter(([,w])=>w.disclosure.open).map(([key])=>key));
    const more=optionsList.querySelector('.season-extra-more')?.open;
    const active=rows.find(r=>r.input===globalThis.document?.activeElement);
    const focused=active && identity(active.option);
    const before=JSON.stringify(selected().map(o=>[identity(o),o.availability,o.airDate]));
    const wasManual=!manualReview.hidden;
    rows=[];
    works=new Map();
    optionsList.textContent='';
    render(response,state.showAdult===false);
    const group=optionsList.querySelector('.season-extra-more');
    if(group && more!=null)group.open=more;
    for(const [key,w] of works)w.disclosure.open=expanded.has(key);
    for(const {option,input} of rows){
      const key=identity(option);
      if (!input.disabled && selectedIds.has(key) && option.requestEligible!==false &&
          visible.filter(o=>identity(o)===key).length===1) input.checked=true;
    }
    updateInputs();
    const changed=before!==JSON.stringify(selected().map(o=>[identity(o),o.availability,o.airDate]));
    setManualReview(wasManual && !changed);
    if (focused) rows.find(r=>identity(r.option)===focused)?.input.focus({preventScroll:true});
    return changed;
  }

  async function load() {
    if (!anchorId || !chooser.open || read || !isCurrentDetail()) return;
    const id = anchorId;
    const userId = state.user?.id;
    const hideAdult = state.showAdult === false;
    const epoch = sessionResponses.current();
    if (!userId) return;
    const attempt = new AbortController();
    const isCurrent = () => read === attempt && isCurrentDetail() && (state.showAdult === false) === hideAdult &&
      state.user?.id === userId && sessionResponses.isCurrent(epoch);
    read = attempt;
    retry.hidden = true;
    status.textContent = 'Finding linked extras…';
    try {
      const response = await api(`/api/catalogue/${id}/extras`, {
        signal: AbortSignal.any([attempt.signal, AbortSignal.timeout(24_000)]),
      });
      if (!isCurrent()) return;
      if (response.state !== 'extras' || !Array.isArray(response.options)) throw new Error('Extras unavailable');
      render(response,hideAdult);
    } catch {
      if (!isCurrent()) return;
      read = null;
      status.textContent = 'Extras could not be loaded. Try again.';
      retry.hidden = false;
    }
  }

  chooser.addEventListener('toggle', () => { void load(); });
  retry.addEventListener('click', () => {
    if (selected().length) return;
    read = null;
    rows = [];
    works = new Map();
    optionsList.textContent = '';
    void load();
  });

  function setScope(anchor, includesSeason, saving) {
    const id = anchor?.anidbId ?? null;
    if (anchorId !== id || includeSeason !== includesSeason) {
      read?.abort();
      read = null;
      rows = [];
      works = new Map();
      relatedIncomplete = false;
      anchorId = id;
      includeSeason = includesSeason;
      optionsList.textContent = '';
      status.textContent = '';
      retry.hidden = true;
      chooser.open = !!id && !includesSeason;
      setManualReview(false);
    }
    futureMode.hidden = !includesSeason || !(anchor?.detail?.monitorFuture === true ||
      ['airing', 'upcoming'].includes(anchor?.detail?.releaseState));
    blocked = saving;
    chooser.hidden = !id || (saved !== null && !includesSeason);
    summary.textContent = includesSeason ? 'Include extras (optional)' : 'Choose extras';
    updateInputs();
    if (!chooser.hidden) void load();
  }

  function savedReceipt(group) {
    saved = group;
    for (const { input } of rows) input.checked = false;
    setManualReview(false);
    receiptSlot.replaceChildren(renderSeasonExtrasReceipt(element, group, group.outcome==='cancelled'?'Earlier request cancelled. Select again to make a new request.':group.outcome==='partially_cancelled'?'Earlier request partly cancelled. Review the items below.':group.outcome==='available'?'Already available':`Request group #${group.id} saved`));
    updateInputs();
  }

  function clearReceipt() {
    if (saved === null) return;
    saved = null;
    receiptSlot.textContent = '';
  }

  return { keepExtrasOnly(){includeSeason=false;}, revalidate, chooser, manualReview, confirm, receiptSlot, selected, setScope,
    requestSelection, setManualReview, savedReceipt, clearReceipt };
}
