import { renderSeasonExtrasReceipt, seasonExtraKinds } from './season-extras-receipt.mjs';

const MAX_SELECTED_EXTRAS = 20;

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
  const fallback = element('label', undefined, 'season-extra-fallback');
  const useAuto = element('input');
  useAuto.type = 'checkbox';
  fallback.append(useAuto, element('span', 'Auto-pick separate releases for extras my manual choice leaves uncovered'));
  const confirm = element('button', 'Save and choose release', 'primary');
  confirm.type = 'button';
  const manualReview = element('div', undefined, 'season-extra-manual-review');
  manualReview.hidden = true;
  const futureMode = element('p', 'Future season episodes use Manual Pick.', 'muted season-extra-future-mode');
  futureMode.hidden = true;
  manualReview.append(futureMode, fallback, confirm);
  const receiptSlot = element('div');
  chooser.append(status, retry, optionsList);

  let anchorId = null;
  let includeSeason = true;
  let read = null;
  let rows = [];
  let works = new Map();
  let pendingWork = null;
  let blocked = false;
  let saved = null;
  let relatedIncomplete = false;

  function selected() {
    return rows.filter(row => row.input.checked).map(({ option }) => option);
  }

  function setManualReview(active) {
    if (!active) useAuto.checked = false;
    manualReview.hidden = !active;
    fallback.hidden = !includeSeason;
  }

  function updateInputs() {
    const choices = selected();
    const atLimit = choices.length >= MAX_SELECTED_EXTRAS;
    for (const { option, input } of rows) {
      input.disabled = blocked || option.availability === 'available' ||
        (!input.checked && atLimit);
    }
    for (const work of works.values()) {
      const requested = work.members.filter(({ option }) => option.availability !== 'available');
      const selectedCount = requested.filter(({ input }) => input.checked).length;
      const remaining = requested.length - selectedCount;
      const canSelectAll = remaining <= MAX_SELECTED_EXTRAS - choices.length;
      work.bulk.checked = requested.length > 0 && remaining === 0;
      work.bulk.indeterminate = selectedCount > 0 && remaining > 0;
      work.bulk.disabled = blocked || requested.length === 0 || !canSelectAll;
      work.hint.textContent = selectedCount
        ? `${selectedCount} selected`
        : requested.length > MAX_SELECTED_EXTRAS ? `Choose up to ${MAX_SELECTED_EXTRAS} episodes` : 'Choose episodes';
    }
    confirm.disabled = blocked || choices.length === 0;
    useAuto.disabled = blocked;
    retry.disabled = blocked || choices.length > 0;
    if (!read || !rows.length) return;
    status.textContent = atLimit ? `You can select up to ${MAX_SELECTED_EXTRAS} extras.` :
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
    const id = option.work?.id ?? String(option.anidbId);
    let work = works.get(id);
    if (!work) {
      const title = option.work?.title ?? option.title;
      const row = element('div', undefined, 'season-extra-work');
      row.dataset.anidbId = String(option.anidbId);
      row.dataset.workId = id;
      const bulk = element('input', undefined, 'season-extra-work-select');
      bulk.type = 'checkbox';
      bulk.setAttribute('aria-label', `Select missing episodes of ${title}`);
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
      work = { bulk, disclosure, summary, hint, members: [] };
      works.set(id, work);
      bulk.addEventListener('change', () => {
        if (blocked || bulk.disabled) return;
        for (const member of work.members) {
          if (member.option.availability !== 'available') member.input.checked = bulk.checked;
        }
        selectionChanged();
      });
      list.append(row);
    }
    work.members.push(addOption(option, work.disclosure, true));
  }

  function revealWork() {
    const work = works.get(pendingWork);
    if (!work) return;
    work.disclosure.open = true;
    work.summary.focus();
    pendingWork = null;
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
      relatedIncomplete = response.relatedIncomplete === true;
      const groups = new Map();
      for (const option of response.options) {
        if (!Object.hasOwn(seasonExtraKinds, option.kind) || option.kind === 'movie' ||
            option.presentation === 'catalogue_only' || hideAdult && option.restricted !== false) continue;
        const linked = option.work || option.relation && option.relation !== 'same_title';
        const other = !linked && option.presentation === 'other_special';
        const label = linked ? 'Season-linked titles' : other ? 'Other season specials' : 'Season extras';
        let group = groups.get(label);
        if (!group) {
          group = element(other ? 'details' : 'section', undefined, 'season-extra-group');
          group.append(element(other ? 'summary' : 'h3', label));
          groups.set(label, group);
        }
        if (linked) addWork(option, group);
        else addOption(option, group);
      }
      for (const label of ['Season extras', 'Season-linked titles', 'Other season specials']) {
        const group = groups.get(label);
        if (group) optionsList.append(group);
      }
      status.textContent = rows.length ? '' : relatedIncomplete
        ? 'Related titles could not be checked. Try again.' : 'There are no requestable extras listed for this season.';
      retry.hidden = !relatedIncomplete;
      updateInputs();
      revealWork();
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
      pendingWork = null;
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
    receiptSlot.replaceChildren(renderSeasonExtrasReceipt(element, group, `Request group #${group.id} saved`));
    updateInputs();
  }

  function clearReceipt() {
    if (saved === null) return;
    saved = null;
    receiptSlot.textContent = '';
  }

  return { chooser, manualReview, confirm, receiptSlot, selected, setScope,
    openWork(id) { pendingWork = id; revealWork(); },
    setManualReview, wantsFallback: () => useAuto.checked, savedReceipt, clearReceipt };
}
