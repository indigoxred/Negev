import { compactReleaseRow, createVisibleReleaseInspectionQueue, selectedExtraCoverageText } from './release-row.mjs';
import { releaseFacts, DEFAULT_RELEASE_FILTERS } from './release-choice-fields.mjs';
export function makeReleaseActions(element, { onAuto, onManual }) {
  const container = element(
    'div',
    undefined,
    'release-mode-actions release-request-actions',
  );
  const auto = element('button', 'Auto-Pick', 'primary');
  const manual = element('button', 'Manual Pick');
  auto.type = manual.type = 'button';
  auto.addEventListener('click', onAuto);
  manual.addEventListener('click', onManual);
  container.append(auto, manual);
  return { element: container, auto, manual };
}
export function createReleaseDialog({ api, element, onSaved = () => {} }) {
  let active = null;
  const cleanups=new WeakMap();
  const closeDialog=dialog=>{
    dialog.close();
    cleanups.get(dialog)?.();
  };
  const closeActive = () => { if(active)closeDialog(active); };
  const errorText = (e) =>
    ({
      metadata_reader_busy: 'Another release is being checked. Wait a moment, then retry inspection.',
      provider_unavailable: 'Release evidence is temporarily unavailable. Retry inspection shortly.',
      torrent_preflight_unavailable:
        'File details could not be checked. Retry inspection.',
      future_resolution_unsupported: 'Auto-Pick excludes 4K. Choose 1080p for future episodes or leave the future group unchecked to keep this pick only.',
      release_search_unavailable: 'Indexers could not be reached. Retry search.',
      release_search_incomplete: 'Some indexers could not be reached. Retry search.',
      release_already_processing:
        'This request already has files being processed. Its existing download is preserved.',
      request_exists_open_saved:
        'This item already has a request. Open it in My Requests to review its release.',
      stale_release_selection:
        'This request changed. Reopen release selection to see the current choice.',
      release_search_expired: 'These results expired. Search again before selecting.',
      release_preview_expired:
        'This selection window expired without submitting a request. Reopen Request to search again.',
      ambiguous_or_unrequested_video:
        'The release files could not be mapped safely to this installment. Inspect another release.',
      shoko_preview_wrong_identity:
        'Shoko predicts different episodes for this release. This choice has not been submitted; inspect another release.',
      unsafe_or_unselected_file:
        'This pack contains files outside the supported selection rules. Its file list is shown below.',
      release_title_mismatch:
        'This release does not safely match the requested installment.',
      related_installment_mismatch: 'This listing appears to belong to another installment.',
      ambiguous_pack_numbering: 'The episode numbering is ambiguous. Inspect another release.',
      ambiguous_movie_scope: 'The film edition or part is ambiguous. Inspect another release.',
      related_title_unavailable:
        'Related installments could not be checked. Retry inspection.',
      release_not_eligible: 'This release does not meet the current release preferences.',
      target_already_available:
        'These episodes are already available. No new download is needed.',
      target_already_owned:
        'These files are already owned and are being verified. No duplicate download will start.',
    })[e.reason] ??
    e.message ??
    'Could not complete release selection. Retry.';
  const open = async ({
    requestId = null,
    previewId = null,
    title,
    mode = 'manual',
    next = null,
    reopenPreview = null,
    existing = false,
    preferenceOnly = false,
    reviewOnly = false,
    recoveryEpisodeIds,
  }) => {
    closeActive();
    const dialog = element('dialog', undefined, 'release-search-dialog');
    active = dialog;
    dialog.setAttribute(
      'aria-label',
      `${preferenceOnly ? 'Release-group preference' : 'Release selection'} · ${title}`,
    );
    const header = element('div', undefined, 'season-request-popup-heading');
    const close = element('button', 'Close', 'quiet');
    close.addEventListener('click', () => closeDialog(dialog));
    header.append(element('h2', title), close);
    const status = element(
      'p',
      preferenceOnly ? 'Loading release-group preference…' : 'Loading saved selection…',
      'muted',
    );
    status.setAttribute('role', 'status');
    const reopen = reopenPreview && element('button', 'Reopen Manual Pick', 'quiet');
    if (reopen) {
      reopen.type = 'button';
      reopen.hidden = true;
      reopen.addEventListener('click', () => {
        if (!current() || busy || requestId) return;
        closeDialog(dialog);
        reopenPreview();
      });
    }
    const showError = (error) => {
      if (reopen && !requestId && error.reason === 'release_preview_expired') reopen.hidden = false;
      status.textContent = errorText(error);
    };
    const actions = element('div', undefined, 'release-search-actions');
    const auto = element('button', 'Auto-Pick', mode === 'auto' ? 'primary' : 'quiet'),
      manual = element('button', 'Manual Pick', mode === 'manual' ? 'primary' : 'quiet');
    const modes = element('div', undefined, 'release-mode-actions');
    modes.append(auto, manual);
    const makeFilter = (label, options) => {
      const wrapper = element('label', label);
      const select = element('select');
      select.setAttribute('aria-label', label);
      for (const [value, text] of options) {
        const option = element('option', text);
        option.value = value;
        select.append(option);
      }
      wrapper.append(select);
      actions.append(wrapper);
      return select;
    };
    const quality = makeFilter('Quality', [
      ['bd1080', 'Blu-ray or 1080p+'],
      ['1080', '1080p+'],
      ['720', '720p+'],
      ['bd', 'BD only'],
      ['all', 'All qualities'],
    ]);
    const audio = makeFilter('Audio', [
      ['japanese', 'Japanese only'],
      ['japanese_dual', 'Japanese + dual'],
      ['dual', 'Dual audio'],
      ['english', 'English dub'],
    ]);
    quality.value = DEFAULT_RELEASE_FILTERS.quality;
    audio.value = DEFAULT_RELEASE_FILTERS.audio;
    const packsLabel = element('label', undefined, 'release-packs-only');
    packsLabel.hidden = true;
    const packsOnly = element('input');
    packsOnly.type = 'checkbox';
    packsOnly.checked = true;
    packsOnly.setAttribute('aria-label', 'Season packs only');
    packsLabel.append(packsOnly, element('span', 'Season packs only'));
    packsLabel.title =
      'Hide releases advertising a single episode. Unspecified coverage stays visible until files are inspected.';
    actions.append(packsLabel);
    const searchButton = element('button', 'Search');
    const preferLabel = element('label', undefined, 'release-prefer-future');
    preferLabel.hidden = true;
    const preferFuture = element('input');
    preferFuture.type = 'checkbox';
    preferFuture.setAttribute(
      'aria-label',
      'Prefer this release group for future episodes',
    );
    preferLabel.append(
      preferFuture,
      element('span', 'Prefer this release group for future episodes'),
    );
    preferLabel.title =
      'Only use this group for new episodes. If it stops releasing, change or clear the group here.';
    const futureHd = element('input');
    futureHd.type = 'checkbox';
    futureHd.addEventListener('change', () => {
      if (futureHd.checked) preferFuture.checked = true;
    });
    preferFuture.addEventListener('change', () => {
      if (!preferFuture.checked) futureHd.checked = false;
    });
    const hdLabel = element('label', undefined, 'release-future-resolution');
    hdLabel.hidden = true;
    hdLabel.append(futureHd, element('span','Keep my 4K pick and require the same group at 1080p for future episodes.'));
    const preferenceEditor = element('details', undefined, 'release-preference-editor');
    preferenceEditor.hidden = true;
    const preferenceSummary = element('summary', 'Edit future release preference');
    const groupInput = element('input');
    groupInput.maxLength = 80;
    groupInput.placeholder = 'Preferred release group';
    groupInput.setAttribute('aria-label', 'Preferred release group');
    const saveGroup = element('button', 'Save group', 'quiet'),
      clearGroup = element('button', 'Clear preference', 'quiet');
    const repair = element('button', 'Use this group at 1080p for future episodes', 'quiet');
    repair.hidden = true;
    preferenceEditor.append(preferenceSummary, groupInput, saveGroup, clearGroup, repair);
    const query = element('input');
    query.type = 'search';
    query.placeholder = 'Refine release search…';
    query.maxLength = 120;
    query.setAttribute('aria-label', 'Release search phrase');
    actions.append(query, searchButton);
    actions.hidden = mode === 'auto';
    const results = element('div', undefined, 'release-results');
    dialog.append(header, modes, actions, preferLabel, hdLabel, preferenceEditor, status);
    if (reopen) dialog.append(reopen);
    dialog.append(results);
    if (next) {
      const nextButton = element('button', 'Next selected installment', 'quiet');
      nextButton.addEventListener('click', () => {
        closeDialog(dialog);
        next();
      });
      dialog.append(nextButton);
    }
    if (preferenceOnly) {
      modes.hidden = actions.hidden = preferLabel.hidden = true;
      saveGroup.disabled = clearGroup.disabled = groupInput.disabled = true;
    }
    document.body.append(dialog);
    dialog.showModal();
    let cleaned=false;
    const cleanup=()=>{
      if(cleaned)return;
      cleaned=true;cleanups.delete(dialog);
      evidenceQueue.clear();clearTimeout(expiryTimer);
      if(active===dialog)active=null;
      dialog.remove();
      if(previewId&&!requestId)void api('/api/release-previews/'+previewId+'/close',{method:'POST',body:'{}'}).catch(()=>{});
    };
    cleanups.set(dialog,cleanup);
    dialog.addEventListener('close',cleanup,{once:true});
    let control,
      busy = false,
      version = 0,
      rowVersion = 0,
      expiryTimer = null,
      nextButton = null,
      lastQuery = '',
      searchStatus = '',
      statusOwner = null;
    const evidenceQueue = createVisibleReleaseInspectionQueue({ root: dialog });
    const shown = new Set();
    let confirmedAiring = false,
      completedSeries = false,
      preferredWait = null,
      preferenceInitialized = false,
      metadataRestricted = false,
      preferredGroupHidden = false,
      reselectionRequired = false;
    const current = () => dialog.isConnected && active === dialog;
    const canReselect = () => Boolean(requestId) && reselectionRequired &&
      control?.mode === 'manual' && control.phase === 'chosen';
    const manualContinuation = () => control?.mode === 'manual' && control.phase === 'consumed';
    const basePath = () =>
      requestId ? `/api/requests/${requestId}` : `/api/release-previews/${previewId}`;
    const accept = (data) => {
      if (data.created === false && data.state === 'updated') existing = true;
      if (
        data.state === 'updated' &&
        Number.isSafeInteger(data.requestId) &&
        data.requestId > 0
      )
        requestId = data.requestId;
      return data;
    };
    const saved = (data) => {
      if (Number.isSafeInteger(requestId) && requestId > 0)
        onSaved({ ...data, requestId, previewId });
    };
    const command = async (body) => {
      if (preferenceOnly && body.action !== 'preference')
        throw Error('This dialog only edits the future release preference.');
      return accept(
        await api(`${basePath()}/release-choice`, {
          method: 'POST',
          body: JSON.stringify({ ...body, revision: control.revision }),
        }),
      );
    };
    const setMode = (value) => {
      auto.className = value === 'auto' ? 'primary' : 'quiet';
      manual.className = value === 'manual' ? 'primary' : 'quiet';
      auto.setAttribute('aria-pressed', String(value === 'auto'));
      manual.setAttribute('aria-pressed', String(value === 'manual'));
    };
    const updateContext = (ctx) => {
      reselectionRequired = ctx?.reselectionRequired === true;
      if (!ctx) return;
      metadataRestricted=ctx.metadataRestricted===true;
      preferredGroupHidden=ctx.preferredGroupHidden===true;
      preferredWait = ctx.preferredWait ?? null;
      completedSeries = ctx.completedSeries === true;
      packsLabel.hidden = !completedSeries;
      confirmedAiring = ctx.confirmedAiring === true;
      repair.hidden = metadataRestricted || preferredGroupHidden || !confirmedAiring ||
        !(control?.preference?.strict && control.preference.resolution >= 2160 && control.preference.group);
      preferenceEditor.hidden = !confirmedAiring;
      if (!preferenceInitialized) {
        preferFuture.checked = !metadataRestricted && Boolean(ctx.preferredGroup) &&
          !(requestId && control?.mode==='auto' && control.phase==='consumed');
        preferenceInitialized = true;
      }
      if (document.activeElement !== groupInput)
        groupInput.value = ctx.preferredGroup ?? ctx.suggested?.group ?? '';
      groupInput.placeholder=preferredGroupHidden?'Saved group hidden; enter a replacement':'Preferred release group';
      preferenceSummary.textContent = preferredGroupHidden ? 'Saved group hidden by account permissions' : ctx.preferredGroup
        ? 'Preferred group: ' + ctx.preferredGroup
        : ctx.suggested ? 'Suggested after delivery: '+ctx.suggested.group+' · '+ctx.suggested.resolution+'p · '+ctx.suggested.audio+' (save to subscribe)' : 'Edit future release preference';
    };
    const refresh = async (cachedContext = false) => {
      const data = await api(
        `${basePath()}/release-choice${cachedContext ? '?context=cached' : ''}`,
      );
      control = data.control;
      updateContext(data.context);
      return control;
    };
    const buttons = (value) => {
      busy = value;
      for (const input of [
        auto,
        manual,
        searchButton,
        quality,
        audio,
        packsOnly,
        query,
        preferFuture,
        futureHd,
        repair,
        saveGroup,
        clearGroup,
        groupInput,
      ])
        input.disabled = value;
      preferFuture.disabled=value||metadataRestricted;
      if (preferenceOnly && !value) {
        groupInput.disabled = saveGroup.disabled = !confirmedAiring;
        clearGroup.disabled = !(control?.preference?.group||control?.preference?.groupHidden);
      }
    };
    const selectionSummary = (selection) => {
      const box = element('div', undefined, 'release-entry');
      box.append(element('strong', selection.candidate.title));
      box.append(
        element(
          'p',
          `${selection.candidate.source} · ${selection.candidate.resolution ?? '?'}p · ${selection.candidate.seeders ?? '?'} seeds · ${selection.preview.episodeIds.length} requested episode(s)`,
          'muted',
        ),
      );
      const extraCoverage = selectedExtraCoverageText(selection.preview);
      if (extraCoverage) box.append(element('p', extraCoverage, 'release-extra-coverage'));
      box.append(
        element(
          'p',
          selection.registration === 'confirmed'
            ? 'Previously verified files'
            : selection.registration === 'likely'
              ? 'Likely AniDB-listed files · CRC32 and size'
              : 'File registration unknown',
          selection.registration === 'confirmed'
            ? 'registration-confirmed'
            : selection.registration === 'likely'
              ? 'registration-likely'
              : 'registration-unknown',
        ),
      );
      return box;
    };
    const receiptPreferences = () => {
      if (!confirmedAiring) return;
      const preferences = element(
        'details',
        undefined,
        'receipt-details receipt-preferences',
      );
      preferences.append(element('summary', 'Future release preference'));
      preferLabel.hidden = metadataRestricted || control.phase !== 'chosen';
      preferenceEditor.hidden = false;
      preferences.append(preferLabel, preferenceEditor);
      results.append(preferences);
    };
    let failures=0, pollDeadline=0;
    const showControl = () => {
      clearTimeout(expiryTimer);
      rowVersion++;
      evidenceQueue.clear();
      hdLabel.hidden = true;
      futureHd.checked = false;
      statusOwner = null;
      if (preferenceOnly) {
        dialog.classList.add('is-submitted');
        modes.hidden = actions.hidden = preferLabel.hidden = true;
        preferenceEditor.hidden = !confirmedAiring && !control.preference?.group && !control.preference?.groupHidden;
        preferenceEditor.open = true;
        status.textContent = !repair.hidden
          ? 'Auto-Pick cannot use the saved 4K requirement. Choose 1080p for the same group or clear the preference.'
          : confirmedAiring
          ? 'Wait for this exact group. Change or clear it to allow another release.'
          : 'Only currently airing titles can set a preferred group. An existing preference can still be cleared.';
        results.replaceChildren();
        buttons(false);
        return;
      }
      const queuedAuto =
        Boolean(requestId) && control?.mode === 'auto' && control.phase === 'selecting';
      const submitted =
        queuedAuto ||
        existing ||
        (control.phase === 'chosen' && !canReselect()) ||
        (control.phase === 'consumed' && !manualContinuation());
      auto.textContent = manualContinuation() ? 'Auto-Pick remaining episodes' : 'Auto-Pick';
      manual.textContent = manualContinuation() ? 'Choose another release' : 'Manual Pick';
      dialog.classList.toggle('is-submitted', submitted);
      modes.hidden = submitted || canReselect();
      actions.hidden = submitted;
      if (submitted) {
        preferLabel.hidden = preferenceEditor.hidden = true;
      } else {
        dialog.insertBefore(preferLabel, status);
        dialog.insertBefore(preferenceEditor, status);
      }
      if (queuedAuto && !existing) {
        status.textContent = 'Request #' + requestId + ' submitted';
        status.className = 'release-confirmation';
        results.replaceChildren(
          element(
            'p',
            'Auto-Pick is comparing eligible releases. Your request is saved; you can close this window.',
          ),
        );
        const view = element('a', 'View request', 'button primary');
        view.href = '#/requests?requestId=' + requestId;
        view.addEventListener('click', () => closeDialog(dialog));
        results.append(view);
        pollDeadline ||= control.expiresMs || Date.now()+300000;
        const comparing=results.children[0];
        const poll=async()=>{
          if(!current())return;
          if(Date.now()>=pollDeadline){
            comparing.textContent='Comparison expired. Check My Requests for the latest status.';
            return;
          }
          try {
            await refresh();
            failures=0;
            if(current())showControl();
          } catch(error) {
            if(!current())return;
            if([400,401,403,404,409,410].includes(error.status)){
              comparing.textContent='Comparison unavailable. Check My Requests.';
              return;
            }
            const wait=Math.max(2000*2**Math.min(++failures,5),(Number(error.retryAfter)||0)*1000);
            comparing.textContent='Comparison delayed. Your saved request is safe.';
            expiryTimer=setTimeout(poll,Math.min(wait,Math.max(0,pollDeadline-Date.now())));
          }
        };
        expiryTimer=setTimeout(poll,2000);
        return;
      }
      if (existing) {
        modes.hidden =
          actions.hidden =
          preferLabel.hidden =
          preferenceEditor.hidden =
            true;
        results.replaceChildren();
        status.textContent = 'Request #' + requestId + ' already submitted';
        status.className = 'release-confirmation';
        results.append(
          element(
            'p',
            'Your existing request and release choice are preserved. No duplicate download was started.',
          ),
        );
        const view = element('a', 'View request', 'button primary');
        view.href = '#/requests?requestId=' + requestId;
        view.addEventListener('click', () => closeDialog(dialog));
        results.append(view);
        if (control?.selection) {
          const details = element('details', undefined, 'receipt-details');
          details.append(
            element('summary', 'Release details'),
            selectionSummary(control.selection),
          );
          results.append(details);
        }
        receiptPreferences();
        return;
      }
      setMode(control.mode);
      status.className = 'muted';
      results.replaceChildren();
      preferLabel.hidden = !(confirmedAiring && control.phase === 'chosen');
      if (submitted) preferLabel.hidden = preferenceEditor.hidden = true;
      if (control.phase === 'proposal') {
        expiryTimer = setTimeout(
          async () => {
            if (!current()) return;
            try {
              await refresh();
              if (current()) showControl();
            } catch {}
          },
          Math.max(1000, Math.min(300_000, control.expiresMs - Date.now() + 250)),
        );
        const evidence = control.proposal.registered.registration;
        const alternative =
          evidence === 'confirmed'
            ? {
                heading: 'Previously verified alternative:',
                action: 'Use verified release',
                fallback: 'the previously verified release',
              }
            : evidence === 'likely'
              ? {
                  heading: 'Likely AniDB match:',
                  action: 'Use likely match',
                  fallback: 'the likely match',
                }
              : {
                  heading: 'Alternative release:',
                  action: 'Use alternative release',
                  fallback: 'the alternative release',
                };
        status.textContent =
          'There’s a better release available, but its AniDB correspondence is unknown. Negev keeps it private until registration is verified. Checks retry automatically and may take days. Choose it anyway?';
        results.append(element('p', control.proposal.benefit));
        results.append(
          selectionSummary(control.proposal.better),
          element('p', alternative.heading),
          selectionSummary(control.proposal.registered),
        );
        results.append(
          element(
            'p',
            'If unanswered, Negev uses ' + alternative.fallback + ' after five minutes.',
            'muted',
          ),
        );
        for (const [action, label] of [
          ['better', 'Grab better release'],
          ['registered', alternative.action],
        ]) {
          const button = element('button', label, action === 'better' ? 'primary' : '');
          button.addEventListener('click', async () => {
            if (busy) return;
            buttons(true);
            button.disabled = true;
            try {
              const data = await command({ action });
              control = data.control;
              updateContext(data.context);
              showControl();
              saved(data);
            } catch (e) {
              status.textContent = errorText(e);
            } finally {
              buttons(false);
              button.disabled = false;
            }
          });
          results.append(button);
        }
      } else if (
        (control.phase === 'chosen' && !canReselect()) ||
        (control.phase === 'consumed' && control.selection && !manualContinuation())
      ) {
        status.textContent = `Request #${requestId} submitted`;
        status.className = 'release-confirmation';
        results.append(
          element(
            'p',
            control.selection.preview.episodeIds.length +
              (control.selection.preview.episodeIds.length === 1 ? ' episode' : ' episodes') +
              (control.mode === 'auto' ? ' requested · Auto-Pick' : ' in this release · Your exact release choice'),
          ),
        );
        if (control.mode === 'manual') results.append(element('p',
          control.resumeAuto ? 'This pick applies only to the selected episodes. Auto-Pick stays on for the rest.' :
            'Episodes outside this release stay in Manual Pick. You can enable Auto-Pick from My Requests.'));
        const view = element('a', 'View request', 'button primary');
        view.href = `#/requests?requestId=${requestId}`;
        view.addEventListener('click', () => closeDialog(dialog));
        results.append(view);
        const details = element('details', undefined, 'receipt-details');
        details.append(
          element('summary', 'Release details'),
          selectionSummary(control.selection),
        );
        results.append(details);
      } else
        status.textContent =
          canReselect()
            ? 'Choose only the remaining episodes. Your earlier choice and existing downloads stay protected until you pick.'
            : manualContinuation()
              ? 'Choose a release for the remaining episodes or let Negev pick automatically.'
              : control.mode === 'manual' && control.phase === 'selecting'
            ? requestId
              ? 'Choose a release below. This request will not start an automatic grab while you select.'
              : 'Choose a release below. Browsing and closing this window do not submit a request.'
            : requestId
              ? 'Request submitted. Automatic acquisition is enabled; view your request to follow its status.'
              : 'Browse releases below. Nothing is requested until you pick a release or choose Auto-Pick.';
      if (
        control.mode === 'auto' &&
        control.phase === 'consumed' &&
        !control.selection &&
        confirmedAiring &&
        (control.preference?.group || control.preference?.groupHidden)
      ) {
        results.append(element('p', control.preference.groupHidden ? 'Saved group hidden by account permissions' : 'Preferred group: ' + control.preference.group));
        results.append(
          element(
            'p',
            control.preference.strict ? 'Only this group' + (control.preference.resolution ? ' at ' + control.preference.resolution + 'p' : '') + ' will be used. Change or clear it to allow other releases.' : preferredWait?.deadlineMs > Date.now()
              ? 'Until ' + new Date(preferredWait.deadlineMs).toLocaleString()
              : 'For new episodes, wait up to two hours after a suitable alternative appears.',
            'muted',
          ),
        );
      }
      if (requestId && control.phase === 'consumed' && !control.selection) {
        status.className = 'release-confirmation';
        const view = element('a', 'View request', 'button primary');
        view.href = `#/requests?requestId=${requestId}`;
        view.addEventListener('click', () => closeDialog(dialog));
        results.append(view);
      }
      if (submitted) receiptPreferences();
    };
    const search = async (append = false, offset = 0) => {
      if (busy || existing || preferenceOnly) return;
      if (control?.phase === 'chosen' && !canReselect()) return;
      const recovering = canReselect(), recoveryRevision = control?.revision;
      const autoRecovery = requestId && control?.mode==='auto' && control.phase==='consumed';
      dialog.classList.remove('is-submitted');
      if (recoveryEpisodeIds && !autoRecovery) {
        showError({reason:'stale_release_selection'});
        return;
      }
      if (autoRecovery) {
        // The saved receipt owns these controls until the results replace
        // it. Keep explicit future preferences available while picking.
        dialog.insertBefore(preferLabel,status);
        dialog.insertBefore(preferenceEditor,status);
      }
      if (recoveryEpisodeIds && !lastQuery) packsOnly.checked=false;
      modes.hidden = canReselect() || Boolean(recoveryEpisodeIds);
      const phrase = query.value.trim();
      const filterKey = JSON.stringify([
        phrase,
        quality.value,
        audio.value,
        completedSeries && packsOnly.checked,
      ]);
      if (filterKey !== lastQuery) {
        append = false;
        offset = 0;
      }
      lastQuery = filterKey;
      actions.hidden = false;
      setMode('manual');
      status.className = 'muted';
      buttons(true);
      if (nextButton) nextButton.disabled = true;
      const epoch = ++version;
      statusOwner = null;
      status.textContent = 'Searching indexers…';
      if (!append) {
        rowVersion++;
        evidenceQueue.clear();
        results.replaceChildren();
        shown.clear();
        hdLabel.hidden = true;
        futureHd.checked = false;
        nextButton = null;
      }
      const rowEpoch = rowVersion;
      if (!append) {
        const headings = element('div', undefined, 'release-results-heading');
        for (const label of ['Title', 'Group', 'Quality', 'Size', 'Seeds', 'Audio', ''])
          headings.append(element('span', label));
        results.append(headings);
      }
      try {
        const params = new URLSearchParams({
          quality: quality.value,
          audio: audio.value,
        });
        if (completedSeries) params.set('packsOnly', String(packsOnly.checked));
        if (phrase) params.set('query', phrase);
        if (offset) params.set('offset', String(offset));
        const data = await api(
          `${basePath()}/releases${params.size ? `?${params}` : ''}`,
        );
        if (!current() || epoch !== version) return;
        searchButton.textContent = 'Search again';
        nextButton?.remove();
        nextButton = null;
        updateContext(data);
        preferLabel.hidden = metadataRestricted || !confirmedAiring;
        if (!confirmedAiring) preferFuture.checked = false;
        if (!metadataRestricted && confirmedAiring && !recoveryEpisodeIds && data.items.some(c=>c.resolution>=2160))
          hdLabel.hidden = false;
        const previousCount = shown.size;
        for (const c of data.items) {
          const key = `${c.indexerId}:${c.guid}`;
          if (shown.has(key)) continue;
          shown.add(key);
          results.append(
            compactReleaseRow({
              candidate: c,
              element,
              inspect: async ({ background = false } = {}) => {
                const preview=await (background
                  ? api(
                      `${basePath()}/release-inspection?token=${encodeURIComponent(c.token)}`,
                    )
                  : evidenceQueue.explicit(async () => {
                      if (!current()) throw new Error('Release picker closed.');
                      return command({ action: 'inspect', token: c.token });
                    }));
                if (recoveryEpisodeIds && preview?.state==='preflight' &&
                    (preview.selectionStatus==='unchecked' ||
                      preview.episodeIds.some(id=>!recoveryEpisodeIds.includes(id)))) {
                  return {...preview,selectionStatus:'outside_scope'};
                }
                return preview;
              },
              choose: async () => {
                const revision = control.revision;
                await refresh();
                if (!current()) throw new Error('The release picker was closed.');
                if (control.revision !== revision || (control.phase === 'chosen' && !canReselect()))
                  throw new Error('The saved release changed. Reopen the request before choosing a release.');
                if (!current() || rowEpoch !== rowVersion ||
                    recovering && (!canReselect() || control.revision !== recoveryRevision)) {
                  throw Object.assign(Error('This request changed.'), {reason:'stale_release_selection'});
                }
                if (!recovering && !autoRecovery && (control.phase !== 'selecting' || control.mode !== 'manual')) {
                  const begun = await command({ action: 'begin', mode: 'manual' });
                  control = begun.control;
                }
                return command({
                  action: 'choose',
                  token: c.token, recoveryEpisodeIds,
                  preferFutureGroup: !metadataRestricted && confirmedAiring && preferFuture.checked,
                  ...(!metadataRestricted && confirmedAiring && preferFuture.checked && c.resolution>=2160 &&
                    !hdLabel.hidden && futureHd.checked ? {futureResolution:1080} : {}),
                });
              },
              isCurrent: () => current() && rowEpoch === rowVersion,
              isBusy: () => busy,
              setBusy: buttons,
              observeEvidence: (entry, inspect) => evidenceQueue.observe(entry, inspect),
              onInspected: () => {
                if (statusOwner === c.token) {
                  status.textContent = searchStatus;
                  statusOwner = null;
                }
              },
              onError: (error, { background = false } = {}) => {
                const text = errorText(error);
                if (!background && current() && rowEpoch === rowVersion) {
                  statusOwner = c.token;
                  showError(error);
                }
                return text;
              },
              onSelected: (data) => {
                control = data.control;
                updateContext(data.context);
                showControl();
                saved(data);
              },
            }),
          );
        }
        const added = shown.size - previousCount;
        const excluded = data.filteredOut ? ` · ${data.filteredOut} excluded by filters` : '';
        const more = append ? ` · ${added} added` : '';
        searchStatus = data.waitingFor === 'first_episode'
          ? 'No released episodes to search yet. This request watches for the first release.'
          : shown.size
            ? `${shown.size} ${shown.size === 1 ? 'listing' : 'listings'}${more}${excluded} · audio and quality are advertised hints.`
            : data.filteredOut
              ? `No matches in these results. ${data.filteredOut} excluded by filters.`
              : 'No matches returned. Refine the title or retry search.';
        if (data.recoveryNumbers?.length)
          searchStatus += ' Recovery search for episodes ' + data.recoveryNumbers.join(', ') + '. Inspect files to confirm coverage.';
        if (data.searchIncomplete) searchStatus += ' Partial results. Refine the search or retry.';
        status.textContent = searchStatus;
        if (data.nextOffset !== null && data.nextOffset !== undefined) {
          nextButton = element('button', 'Show more releases', 'quiet');
          nextButton.addEventListener('click', () => {
            void search(true, data.nextOffset);
          });
          results.append(nextButton);
        }
      } catch (e) {
        if (current()) {
          statusOwner = null;
          showError(e);
        }
      } finally {
        buttons(false);
        if (nextButton) nextButton.disabled = false;
      }
    };
    const runAuto = async () => {
      if (!control || busy || existing || preferenceOnly || canReselect()) return;
      const revision = control.revision;
      buttons(true);
      version++;
      rowVersion++;
      evidenceQueue.clear();
      statusOwner = null;
      actions.hidden = true;
      preferLabel.hidden = true;
      setMode('auto');
      status.className = 'muted';
      try {
        await refresh(true);
        if (!current()) return;
        if (control.revision !== revision || control.phase === 'chosen') {
          if (current()) showControl();
          return;
        }
        if (control.phase === 'proposal') {
          showControl();
          return;
        }
        if (control.phase !== 'selecting' || control.mode !== 'auto') {
          const begun = await command({ action: 'begin', mode: 'auto' });
          control = begun.control;
        }
        status.textContent = 'Comparing eligible releases…';
        results.replaceChildren();
        const data = await command({ action: 'auto' });
        control = data.control;
        updateContext(data.context);
        if (current()) showControl();
        saved(data);
      } catch (e) {
        if (current()) status.textContent = errorText(e);
      } finally {
        buttons(false);
      }
    };
    const savePreference = async (group, repairRevision) => {
      if (busy || existing) return;
      buttons(true);
      try {
        await refresh();
        if (repairRevision !== undefined && (repairRevision !== control.revision || repair.hidden ||
          group !== control.preference?.group)) throw Object.assign(Error('Preference changed'),{reason:'stale_release_selection'});
        const data = await command({
          action: 'preference',
          group,
          ...(repairRevision===undefined?{}:{futureResolution:1080}),
          audio: preferenceOnly
            ? (control.preference?.audio ?? 'japanese')
            : audio.value === 'english'
              ? 'english'
              : audio.value === 'dual'
                ? 'dual'
                : 'japanese',
        });
        control = data.control;
        updateContext(data.context);
        preferFuture.checked = !metadataRestricted && !recoveryEpisodeIds && Boolean(control.preference?.group);
        status.textContent = group
          ? 'Future release preference saved.'
          : 'Future release preference cleared.';
        saved(data);
      } catch (error) {
        status.textContent = errorText(error);
      } finally {
        buttons(false);
      }
    };
    repair.addEventListener('click', () => {
      if (!repair.hidden && control?.preference?.group)
        void savePreference(control.preference.group, control.revision);
    });
    saveGroup.addEventListener('click', () => {
      if(preferredGroupHidden&&!groupInput.value.trim()){
        status.textContent='Enter a replacement group, or use Clear preference to remove the saved group.';return;
      }
      void savePreference(groupInput.value.trim() || null);
    });
    clearGroup.addEventListener('click', () => {
      void savePreference(null);
    });
    preferFuture.addEventListener('change', () => {
      if(metadataRestricted||control.selection?.candidate?.metadataHidden){preferFuture.checked=false;return;}
      if (control.phase !== 'chosen' || !control.selection) return;
      const group = releaseFacts(control.selection.candidate.title).group;
      if (preferFuture.checked && !group) {
        preferFuture.checked = false;
        status.textContent =
          'This release does not advertise a group. You can set one under future release preference.';
        return;
      }
      void savePreference(preferFuture.checked ? group : null);
    });
    auto.addEventListener('click', runAuto);
    manual.addEventListener('click', () => {
      void search();
    });
    searchButton.addEventListener('click', () => {
      void search();
    });
    packsOnly.addEventListener('change', () => {
      void search();
    });
    quality.addEventListener('change', () => {
      void search();
    });
    audio.addEventListener('change', () => {
      void search();
    });
    query.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void search();
      }
    });
    if (existing) {
      showControl();
      try {
        await refresh();
        if (current()) showControl();
      } catch {
        /* The durable save already succeeded; optional details may be retried later. */
      }
      return;
    }
    try {
      await refresh(mode === 'auto' && !preferenceOnly && !existing);
      if (!current()) return;
      showControl();
      if (
        reviewOnly ||
        preferenceOnly ||
        existing ||
        control.phase === 'proposal' ||
        (control.phase === 'chosen' && !canReselect()) ||
        (requestId && control.mode === 'auto' && control.phase === 'selecting')
      )
        return;
      if (mode === 'auto' && !canReselect()) await runAuto();
      else await search();
    } catch (e) {
      if (current()) showError(e);
    }
  };
  return { open, close: closeActive };
}
