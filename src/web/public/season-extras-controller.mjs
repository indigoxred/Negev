import { renderSeasonExtrasReceipt, seasonExtraKinds } from './season-extras-receipt.mjs';

const MAX_SELECTED_EXTRAS = 20;

function extraDetails(option) {
  const format = option.kind === 'special' && ['TV Special', 'TV Short'].includes(option.format)
    ? option.format : seasonExtraKinds[option.kind];
  const role = ({ side_story: 'Side story', SideStory: 'Side story',
    parent_story: 'Parent story', ParentStory: 'Parent story' }[option.relation] ?? '');
  const availability = {
    available: 'Playable in Plex',
    upcoming: option.airDate ? `Upcoming · ${option.airDate}` : 'Upcoming',
    unconfirmed: option.kind === 'movie'
      ? 'No verified Plex match for this film entry' : 'No verified Plex match for this extra',
  }[option.availability];
  return [format, role, availability].filter(Boolean).join(' · ');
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
    const chosenFilms = new Set(choices.filter(option => option.kind === 'movie').map(option => option.anidbId));
    for (const { option, input } of rows) {
      input.disabled = blocked || option.availability === 'available' ||
        (!input.checked && atLimit && !(option.kind === 'movie' && chosenFilms.has(option.anidbId)));
    }
    confirm.disabled = blocked || choices.length === 0;
    useAuto.disabled = blocked;
    retry.disabled = blocked || choices.length > 0;
    if (!read || !rows.length) return;
    status.textContent = atLimit ? `You can select up to ${MAX_SELECTED_EXTRAS} extras.` :
      relatedIncomplete ? 'Some related titles could not be checked. You can still choose the extras shown.' : '';
  }

  function addOption(option, list) {
    const row = element('label', undefined, 'season-extra-option');
    row.dataset.episodeId = String(option.episodeId);
    const input = element('input');
    input.type = 'checkbox';
    const description = element('span', undefined, 'season-extra-description');
    const ownSeason = option.kind==='special' && (!option.relation || option.relation==='same_title');
    const labels = ownSeason ? [option.label || option.title] : [option.title, option.label];
    const title = labels.filter((value, index, all) =>
      value && (index === 0 || value !== all[0])).join(' · ');
    description.append(element('strong', title), element('span', extraDetails(option), 'muted'));
    row.append(input, description);
    input.addEventListener('change', () => {
      if (input.checked && option.kind === 'movie') for (const row of rows) {
        if (row.input !== input && row.option.kind === 'movie' && row.option.anidbId === option.anidbId) {
          row.input.checked = false;
        }
      }
      setManualReview(false);
      updateInputs();
      onSelectionChange();
    });
    rows.push({ option, input });
    list.append(row);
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
        const label = option.kind==='special' && (!option.relation || option.relation==='same_title')
          ? 'Season extras' : 'Related OVAs, ONAs, films and specials';
        if (!Object.hasOwn(seasonExtraKinds, option.kind) || hideAdult && option.restricted !== false) continue;
        let group = groups.get(label);
        if (!group) {
          group = element('section', undefined, 'season-extra-group');
          group.append(element('h3', label));
          optionsList.append(group);
          groups.set(label, group);
        }
        addOption(option, group);
      }
      status.textContent = rows.length ? '' : relatedIncomplete
        ? 'Related titles could not be checked. Try again.' : 'There are no requestable extras listed for this season.';
      retry.hidden = !relatedIncomplete;
      updateInputs();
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
    optionsList.textContent = '';
    void load();
  });

  function setScope(anchor, includesSeason, saving) {
    const id = anchor?.anidbId ?? null;
    if (anchorId !== id || includeSeason !== includesSeason) {
      read?.abort();
      read = null;
      rows = [];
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
    setManualReview, wantsFallback: () => useAuto.checked, savedReceipt, clearReceipt };
}
