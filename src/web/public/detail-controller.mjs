import { changedRoster, replacementPager, captureTitleView } from './detail-roster.mjs';
import { visibleTurns, visibleCards } from './visible-availability.mjs';
import { catalogueAvailability } from './card-availability.mjs';
import { createInstallmentRequestControls } from './detail-installment-request.mjs';
import { regularEpisodeGapLabel } from './season-request-selection.mjs';
import { createDetailEpisodeControls } from './detail-episodes.mjs';
import { createDetailRelated } from './detail-related.mjs';
import { createDetailDisplay } from './detail-display.mjs';
import { createSeriesRequestController } from './series-request-controller.mjs';
import { createAlternateEditionRequests } from './detail-alternate-editions.mjs';
import { makeReleaseActions } from './release-dialog.mjs';
import { createEpisodePager } from './episode-pages.mjs';
import { requestFailureMessage, savedRequestMessage } from './request-feedback.mjs';
import { createResponseEpoch } from './response-epoch.mjs';

import { recapBreakdown, episodeCoverage, titleAvailabilitySummary, installmentRequestState } from './season-availability-presentation.mjs';

import { detailOriginalTitle } from './title-preference.mjs';
import { requestRoute } from './consumer-route.mjs';

// Owns detail response epochs, polling, and title request actions. Construction does not register event handlers.
export function createDetailController({
  api,
  applyAdultVisibility,
  byId,
  currentAcquisitionNotice,
  displayCache,
  element,
  loadRequests,
  makeTrackButton,
  message,
  openPreviewReleaseRequests,
  openSavedReleaseRequests,
  posterImage,
  preferredDisplayTitle,
  refreshTrackingAfterRequest,
  requestKeys,
  sessionResponses,
  state,
  titleLabel,
  updateTrackControls,
  document = globalThis.document,
  location = globalThis.location,
  setTimeout = globalThis.setTimeout,
  clearTimeout = globalThis.clearTimeout,
  requestAnimationFrame = globalThis.requestAnimationFrame
}) {
  const detailResponses = createResponseEpoch();

  let detailPollTimer = null;
  let requestCapabilities = null;
  let validatedTabTitle=null;
  let activePendingAction = null;
  function refreshTitlePreference(){
    const current=validatedTabTitle;
    const allowed=current?.restricted===false||state.showAdult&&state.user?.adultAllowed===true;
    document.title=current&&current.isCurrent()&&allowed
      ? 'Negev · '+(preferredDisplayTitle?.(current.item)??current.item.title) : 'Negev · Title';
  }

  function pendingTitleAction(item) {
    if (!state.user || item.adult === true &&
        (!state.showAdult || state.user.adultAllowed !== true)) return null;
    const action = element('section', undefined, 'request-action');
    action.dataset.pending = 'true';
    const button = element('button', 'Request if missing', 'primary');
    const status = element('p', '', 'muted request-feedback');
    status.setAttribute('role', 'status');
    const viewRequest = element('a', 'View in My Requests →',
      'text-link request-receipt-link');
    viewRequest.href = '#/requests';
    viewRequest.hidden = true;
    const review = element('div', undefined, 'request-review');
    review.hidden = true;
    review.append(element('strong', 'Review your request'));
    review.append(element('p', `${item.title} · Negev will identify the film or episodes and check the library first`));
    review.append(element('p',
      'You can cancel the saved request until Negev starts processing a release. Cancellation does not remove files.',
      'muted'));
    const cancelReview = element('button', 'Cancel', 'quiet');
    cancelReview.type = 'button';
    cancelReview.addEventListener('click', () => {
      action.dataset.reviewing = 'false';
      review.hidden = true;
      button.textContent = pendingTitleLabel(action.dataset.kind);
      status.textContent = '';
    });
    review.append(cancelReview);
    action.append(review, button, status, viewRequest);
    button.addEventListener('click', async () => {
      if (button.disabled || !state.user) return;
      if (action.dataset.reviewing !== 'true') {
        action.dataset.reviewing = 'true';
        review.hidden = false;
        button.textContent = 'Confirm request';
        status.textContent = 'Negev will check the episode list and Plex before any download.';
        return;
      }
      action.dataset.saving = 'true';
      button.disabled = true;
      button.textContent = 'Saving request…';
      status.textContent = 'Saving your request…';
      const scope = { userId: state.user.id, anidbId: item.anidbId };
      const session = sessionResponses.current();
      const route = location.hash;
      const current = () => sessionResponses.isCurrent(session) &&
        state.user?.id === scope.userId && location.hash === route && activePendingAction === action;
      try {
        const requestKey = requestKeys.pending(scope);
        const saved = await api('/api/requests', { method: 'POST',
          body: JSON.stringify({ anidbId: item.anidbId, scope: 'installment',
            requestKey }) });
        requestKeys.saved(scope, requestKey);
        if (!current()) return;
        refreshTrackingAfterRequest();
        action.dataset.saving = 'false';
        action.dataset.saved = 'true';
        action.dataset.reviewing = 'false';
        review.hidden = true;
        button.disabled = true;
        button.textContent = saved.reason === 'already_monitored'
          ? 'Future episodes already monitored' : 'Requested';
        status.textContent = savedRequestMessage(saved);
        if (Number.isSafeInteger(saved.requestId) && saved.requestId > 0) {
          viewRequest.href = requestRoute(saved.requestId);
        }
        viewRequest.hidden = false;
        message(saved.reason === 'already_monitored'
          ? 'Future episodes are already monitored. View the existing request under My Requests.'
          : 'Request saved. Follow it under My Requests.');
        loadRequests();
      } catch (error) {
        if (!current()) return;
        action.dataset.saving = 'false';
        button.disabled = false;
        button.textContent = 'Confirm request';
        status.textContent = requestFailureMessage(error);
        message(status.textContent, true);
      }
    });
    return action;
  }

  function pendingTitleLabel(kind) {
    return kind === 'movie' ? 'Request film' :
      kind === 'series' ? 'Request series' : 'Request if missing';
  }

  function setPendingTitleKind(action, item, kind) {
    if (!action || !['movie', 'series'].includes(kind)) return;
    action.dataset.kind = kind;
    const summary = action.querySelector('.request-review p');
    if (summary) summary.textContent = kind === 'movie'
      ? `${item.title} · Negev will identify the film entry and check the library first`
      : `${item.title} · Negev will identify the episodes and check the library first`;
    if (action.dataset.reviewing !== 'true' && action.dataset.saving !== 'true' &&
        action.dataset.saved !== 'true') {
      action.querySelector('.primary').textContent = pendingTitleLabel(kind);
    }
  }

  function titleCheckSummary(anidbId, isCurrent) {
    const url = `/api/catalogue/${anidbId}/title-check`;
    const checkTitle = element('button', 'Check whole title in Plex');
    checkTitle.type = 'button';
    const progress = element('p', '', 'muted');
    progress.setAttribute('aria-live', 'polite');
    let pollTimer;
    let progressEpoch = 0, failures = 0;
    const showProgress = async () => {
      if (!isCurrent()) return;
      const epoch = ++progressEpoch;
      if (pollTimer) clearTimeout(pollTimer);
      try {
        const status = await api(url);
        if (!isCurrent() || epoch !== progressEpoch) return;
        failures = 0;
        if (status.state === 'not_started') {
          progress.textContent = 'No whole-title scan has been run. Episode availability is shown separately.';
        } else if (status.state === 'held') {
          progress.textContent = 'The check needs another try. No episodes were marked missing.';
        } else if (status.state !== 'loading' && status.unscopedEntries > 0) {
          progress.textContent = 'Earlier check · rerun to count episodes and Specials';
        } else {
          const olderCount = Math.max(0,
            (status.lastVerifiedAvailableCount ?? status.recentAvailableCount) -
              status.recentAvailableCount);
          const olderText = olderCount
            ? ` · ${olderCount} earlier result${olderCount===1?'':'s'} expired; check again. Other episode checks may be newer.` : '';
          progress.textContent = status.totalCount === null
            ? `Loading the episode list…${olderText}`
            : `${status.state === 'done' ? 'Last whole-title check: ' : 'Whole-title check: '}` +
              `${status.checkedCount} of ${status.totalCount} checked · ` +
              (status.runAvailableCount === undefined
                ? `${status.recentAvailableCount} verified by this check${olderText}`
                : `${status.runAvailableCount} playable during this check · ${status.reusedCount ?? 0} reused from the library`);
        }
        if (status.retryAtMs > Date.now()) progress.textContent += ' · Queued until ' + new Date(status.retryAtMs).toLocaleTimeString();
        if (['loading', 'checking'].includes(status.state)) {
          pollTimer = setTimeout(() => { void showProgress(); }, 15_000);
        }
      } catch (error) {
        if (!isCurrent() || epoch!==progressEpoch) return;
        progress.textContent = 'Check progress is temporarily unavailable.';
        if (![401,403,404].includes(error?.status)) {
          const delay=Math.max(15000 * 2 ** Math.min(failures++,3), (Number(error?.retryAfter)||0)*1000);
          pollTimer=setTimeout(()=>{if(epoch===progressEpoch)void showProgress()},delay);
        }
      }
    };
    checkTitle.addEventListener('click', async () => {
      checkTitle.disabled = true;
      try {
        await api(url, { method: 'POST', body: JSON.stringify({}) });
        await showProgress();
      } catch (error) { message(error.message, true); }
      finally { checkTitle.disabled = false; }
    });
    const summary = element('div', undefined, 'title-check-summary');
    summary.append(checkTitle, progress);
    void showProgress();
    return summary;
  }

  let visibleDetail;
  async function showDetail(item, franchise = null, refreshAttempt = 0, replacement = null) {
    visibleDetail = null;
    validatedTabTitle=null;document.title='Negev · Title';
    const previousAction = !replacement && state.selected === item.anidbId ? activePendingAction : null;
    if (detailPollTimer !== null) clearTimeout(detailPollTimer);
    detailPollTimer = null;
    requestCapabilities = null;
    const detailRequest = detailResponses.invalidate();
    const isCurrentDetail = () => detailResponses.isCurrent(detailRequest) &&
      state.selected === item.anidbId;
    state.selected = item.anidbId;
    const panel = byId('detail');
    const loadingArt = element('div', 'N', 'detail-art poster-fallback');
    loadingArt.setAttribute('aria-hidden', 'true');
    const loadingPoster = posterImage(item);
    loadingPoster.addEventListener('load', () => loadingArt.classList.add('has-poster'));
    loadingArt.append(loadingPoster);
    const displaySummary = element('div', undefined, 'detail-display');
    const titleBlock = element('div', undefined, 'detail-title-block');
    const trackDetail = makeTrackButton(item);
    trackDetail.classList.add('detail-track-action');
    const trackingHelp=element('p','Tracking only changes your custom Airing list. Watching future episodes requests new downloads.','detail-tracking-help');trackingHelp.hidden=true;
    trackDetail.title='Adds to or removes from your custom Airing list; does not start or stop downloads.';
    const detailActionRow = (...controls) => {
      // Preferences may finish loading before this asynchronously built row is
      // attached. Refresh its controls after mounting, without another API read.
      requestAnimationFrame(updateTrackControls);
      const row = element('div', undefined, 'detail-action-row');
      if (controls.length === 1 && controls[0].classList.contains('request-action')) {
        const action = controls[0];
        const button = action.querySelector('.primary');
        const existing = button.closest('.detail-action-row');
        if (existing && action.contains(existing)) {
          existing.querySelector('.track-toggle')?.remove();
          existing.append(trackDetail,trackingHelp);
          return action;
        }
        button.replaceWith(row);
        row.append(button, trackDetail,trackingHelp);
        return action;
      }
      row.append(...controls, trackDetail,trackingHelp);
      return row;
    };
    titleBlock.append(titleLabel(item, { tag: 'h1', className: 'detail-title' }));
    panel.replaceChildren(loadingArt, titleBlock,
      element('p', 'Loading episode details…', 'muted'), displaySummary);
    // An uncached catalogue read must not make the request path wait for Shoko.
    const earlyRequest = previousAction ?? pendingTitleAction(item);
    activePendingAction = earlyRequest;
    const fallbackTimer = earlyRequest ? setTimeout(() => {
      if (!isCurrentDetail() || !panel.contains(loadingArt) ||
          !state.showAdult && state.searchItems.get(item.anidbId)?.adult !== false) return;
      panel.append(detailActionRow(earlyRequest));
    }, 4_000) : null;
    const readDisplay = () => {
      const cached = displayCache.get(item.anidbId);
      if (cached) return cached;
      const pending = api(`/api/catalogue/${item.anidbId}/display`)
        .catch(error => error.status === 404 ? { state: 'identity_unseen' } : null)
        .then((display) => {
          if (display?.state !== 'display' &&
            displayCache.get(item.anidbId) === pending) {
            displayCache.delete(item.anidbId);
          }
          return display;
        });
      displayCache.set(item.anidbId, pending);
      if (displayCache.size > 100) displayCache.delete(displayCache.keys().next().value);
      return pending;
    };
    const displayRead = readDisplay();
    const recordTabTitle=(title,englishTitle,restricted)=>{
      if(!isCurrentDetail())return;
      validatedTabTitle={item:{title,englishTitle},restricted,isCurrent:isCurrentDetail};
      refreshTitlePreference();
      trackDetail.dataset.trackOriginal = title;
      trackDetail.dataset.trackEnglish = englishTitle?.trim() || '';
      trackDetail.dataset.trackTitle = preferredDisplayTitle?.({title,englishTitle}) || title;
      updateTrackControls();
    };
    const display = createDetailDisplay({ onTitleRendered:recordTabTitle,isCurrentDetail, state, panel, titleLabel, item, setPendingTitleKind, earlyRequest, displaySummary, element, titleBlock });
    const { renderDisplay } = display;
    void displayRead.then((display) => {
      if (isCurrentDetail() && typeof display?.restricted === 'boolean') {
        state.searchItems.set(item.anidbId,
          { ...item, adult: display.restricted });
        applyAdultVisibility();
      }
      renderDisplay(display, item.title);
    });
    let requestAccess = null;
    try {
      const data = await (replacement ? Promise.resolve(replacement.aggregate) : api(`/api/catalogue/${item.anidbId}`))
        .finally(() => { if (fallbackTimer !== null) clearTimeout(fallbackTimer); });
      if (!isCurrentDetail()) return;
      requestAccess = data.requestsOpen !== false;
      if (typeof data.restricted === 'boolean') {
        state.searchItems.set(item.anidbId, { ...item, adult: data.restricted });
        applyAdultVisibility();
      }
      if (data.restricted === true && !state.showAdult) {
        panel.replaceChildren(element('p',
          '18+ titles are hidden. Turn on 18+ in the top right to view this title.', 'muted'));
        return;
      }
      const detailArt = element('div', 'N', 'detail-art poster-fallback');
      detailArt.setAttribute('aria-hidden', 'true');
      const detailPoster = posterImage(item);
      detailPoster.addEventListener('load', () => detailArt.classList.add('has-poster'));
      detailArt.append(detailPoster);
      const originalTitle = detailOriginalTitle(item, data);
      recordTabTitle(originalTitle,item.englishTitle,data.restricted);
      titleBlock.replaceChildren(titleLabel({ title: originalTitle,
        englishTitle: item.englishTitle }, { tag: 'h1', className: 'detail-title' }));
      panel.replaceChildren(detailArt, titleBlock);
      state.searchItems.set(item.anidbId, {
        ...item, ...state.searchItems.get(item.anidbId),
        title: originalTitle,
        ...(typeof data.restricted === 'boolean' ? { adult: data.restricted } : {}) });
      updateTrackControls();
      setPendingTitleKind(earlyRequest, { title: data.title || item.title }, data.kind);
      panel.append(displaySummary);
      if (state.titleChecks && state.user?.role === 'admin') panel.append(titleCheckSummary(item.anidbId, isCurrentDetail));
      void displayRead.then(async display => {
        const observed = display?.state === 'identity_unseen' && data.state === 'details' && isCurrentDetail()
          ? await readDisplay() : display;
        renderDisplay(observed, originalTitle);
      });
      if (data.state === 'detail_pending') {
        if (data.futureEpisodesMonitored || data.futureEpisodesPaused) {
          const monitored = element('button', data.futureEpisodesPaused ? 'Future episode watch paused' : 'Future episodes already monitored', 'primary');
          monitored.type = 'button';
          monitored.disabled = true;
          panel.append(detailActionRow(monitored));
          if(data.futureEpisodesPaused)panel.append(element('p',requestFailureMessage({reason:data.manualPause?'watch_manually_paused':'watch_paused_elsewhere'}),'muted'));
          if (data.activeWatchRequestId) {
            const existingRequest = element('a', 'View in My Requests →',
              'text-link request-receipt-link');
            existingRequest.href = requestRoute(data.activeWatchRequestId);
            panel.append(existingRequest);
          }
        } else {
          panel.append(element('p', requestAccess
            ? 'Episode details are not cached yet. You can request this title now; Negev will verify the exact entries before any download.'
            : 'Episode details are not cached yet. Anime requests for this title are temporarily unavailable in Negev. Please try again later.', 'muted'));
          const pendingAction = requestAccess ? earlyRequest : null;
          panel.append(detailActionRow(...(pendingAction ? [pendingAction] : [])));
        }
        if (state.detailLoad) {
          const preparationStatus = element('p', '', 'muted');
          const begin = async () => {
            state.detailHydrationQueued.add(item.anidbId);
            preparationStatus.textContent = 'Checking for an updated episode list in the background.';
            try {
              const hydration = await api(`/api/catalogue/${item.anidbId}/load-detail`,
                { method: 'POST', body: '{}' });
              state.detailHydrationQueued.delete(item.anidbId);
              if (isCurrentDetail()) {
                if (hydration.state === 'detail_ready') void showDetail(item, franchise, 1);
                else if (hydration.state === 'pending' &&
                    hydration.reason === 'refresh_queued') {
                  preparationStatus.textContent = requestAccess
                    ? 'Episode details are updating. The request button is ready.'
                    : 'Episode details are updating.';
                  detailPollTimer = setTimeout(() => {
                    void showDetail(item, franchise, 1);
                  }, 4_000);
                } else {
                  preparationStatus.textContent = requestAccess
                    ? 'Episode details are not ready yet. The request button is ready.'
                    : 'Episode details are not ready yet.';
                }
              }
            } catch (error) {
              state.detailHydrationQueued.delete(item.anidbId);
              if (isCurrentDetail()) {
                preparationStatus.textContent = requestAccess
                  ? 'Episode details are busy. The request button is ready.'
                  : 'Episode details are busy.';
              }
            }
          };
          panel.append(preparationStatus);
          if (refreshAttempt === 0 && !state.detailHydrationQueued.has(item.anidbId)) {
            void begin();
          } else {
            preparationStatus.textContent = requestAccess
              ? 'Episode details are not ready yet. The request button is ready.'
              : 'Episode details are not ready yet.';
          }
        }
      } else {
        state.detailHydrationQueued.delete(item.anidbId);
      }
      const pager = data.state === 'detail_pending' ? null : replacement?.pager ?? createEpisodePager(data);
      let explicitRead = false;
      let availabilityRevision = 0;
      let refreshEpisodeRows = () => {};
      const isEvidenceCurrent = revision => isCurrentDetail() && availabilityRevision === revision;
      const matchingEvidencePage = (updated, page) => updated?.state === 'details' &&
        updated.anidbId === data.anidbId && updated.kind === data.kind &&
        updated.total === data.total && updated.restricted === data.restricted &&
        updated.page === page && Array.isArray(updated.episodes);
      const applyEpisodeEvidence = (aggregate, current = aggregate) => {
        const updates = new Map([...aggregate.episodes, ...current.episodes].map(entry => [entry.id, entry]));
        for (const target of pager.episodes) {
          const entry = updates.get(target.id);
          if (entry?.type !== target.type || entry.number !== target.number) continue;
          target.availability = entry.availability;
          target.availabilityNote = entry.availabilityNote;
          target.directLink = entry.directLink;
          target.airDate = entry.airDate;
          target.requestReleaseDate = entry.requestReleaseDate;
          target.requestEligible = entry.requestEligible;
          target.existingRequest = entry.existingRequest;
          delete target.availabilityRefreshFailed;
        }
        data.regularSeason = aggregate.regularSeason;
        data.regularSchedule = aggregate.regularSchedule;
        data.regularEpisodeGaps = aggregate.regularEpisodeGaps;
        data.savedRegularSeason = aggregate.savedRegularSeason;
        data.savedRegularSchedule = aggregate.savedRegularSchedule;
        data.libraryPresence = aggregate.libraryPresence;
      };
      trackingHelp.hidden=data.releaseState!=='airing';
      const notReleased = data.releaseState === 'upcoming';
      if (pager) {
        const sourceDetails = element('details', undefined, 'detail-meta detail-source');
        sourceDetails.append(element('summary', 'Catalogue details'), element('p', `${data.kind === 'movie' ? 'Film' : 'Series'} · ${data.total} listed AniDB entr${data.total === 1 ? 'y' : 'ies'} · AniDB ${item.anidbId}`));
        panel.append(sourceDetails);
      }
      let airNote;
      if (data.kind === 'series' && data.releaseState === 'airing') {
        const nextAirElement = element('p', undefined,
          `detail-next-air${data.regularSchedule?.nextAirDate ? '' : ' unknown'}`);
        display.mountNextAir(data, nextAirElement);
        airNote=nextAirElement;
      }
      let refreshAvailabilitySummary = () => {};
      if (notReleased) panel.append(element('p',
        'Not yet released. You can request this title now; Negev will watch for its release.',
        'detail-release-note'));
      if (pager && !notReleased) {
        const summary = element('p');
        const evidence = element('details', undefined, 'availability-evidence');
        const evidenceText = element('p');
        evidence.append(element('summary', 'Availability details'), evidenceText);
        // A page-local trace for transient count reports. No account,
        // provider payload, title or episode identifier leaves the page.
        const transitions = [];
        refreshAvailabilitySummary = () => {
          const season = data.regularSeason ?? data.savedRegularSeason;
          const diagnostic = [data.regularSeason ? 'current' : season ? 'saved' : 'none',
            season?.verified,season?.total,pager.episodes.filter(e=>e.type==='Episode'&&e.availability==='available').length,
            pager.episodes.length,pager.episodes.some(e=>e.availabilityRefreshFailed)];
          const signature=JSON.stringify(diagnostic);
          if (transitions.at(-1)?.signature !== signature) {
            transitions.push({at:Date.now(),signature});
            if (transitions.length>6) transitions.shift();
            evidence.setAttribute('data-availability-history',JSON.stringify(transitions));
          }
          if (pager.episodes.some(episode => episode.availabilityRefreshFailed)) {
            summary.textContent = 'Plex availability could not be refreshed';
            summary.className = 'presence unknown';
            evidenceText.textContent = 'Check the affected entry again to update its saved availability.';
            return;
          }
          const savedCount = data.libraryPresence?.state === 'in_library' &&
            Number.isSafeInteger(data.libraryPresence.verifiedEpisodeCount)
            ? data.libraryPresence.verifiedEpisodeCount : 0;
          const headline = titleAvailabilitySummary({ kind: data.kind,
            episodes: pager.episodes, nextPage: pager.nextPage,
            episodeCount: data.episodeCount,
            regularSeason: data.regularSeason ?? data.savedRegularSeason,
            regularSchedule: data.regularSchedule ?? data.savedRegularSchedule,
            monitorFuture: data.monitorFuture,
            verifiedTitleItems: savedCount });
          evidenceText.textContent = headline.text;
          const coverage = data.kind === 'series' && episodeCoverage(
            data.regularSeason ?? data.savedRegularSeason, data.regularSchedule ?? data.savedRegularSchedule);
          summary.textContent = coverage?.verified > 0
            ? coverage.verified + ' of ' + coverage.total + (coverage.aired ? ' aired episodes available' : ' episodes available')
            : headline.text.startsWith('Already available') ? 'Already available'
            : headline.text.startsWith('Episode list incomplete · ')
              ? headline.text.slice('Episode list incomplete · '.length)
              : headline.text.split(' · ')[0];
          const counts = coverage && !coverage.aired && pager.nextPage===null &&
            recapBreakdown(pager.episodes,coverage.total);
          if (counts && counts.storyVerified+counts.recapVerified===coverage.verified) {
            summary.textContent = `${counts.storyVerified}/${counts.story} story episodes available`;
            summary.append(element('span', `${counts.recapVerified}/${counts.recap} recaps available · Episodes ${counts.numbers.join(', ')}`, 'availability-note'));
          }
          if (coverage?.verified > 0 && coverage.verified < coverage.total) {
            const count = coverage.total - coverage.verified;
            const gaps = data.kind === 'series' ? regularEpisodeGapLabel(data, count, Boolean(coverage.aired)) : null;
            const firstGap = data.regularEpisodeGaps?.[coverage.aired ? 'aired' : 'all']?.[0];
            const title = count === 1 && pager.episodes.find(ep =>
              ep.type === 'Episode' && ep.number === firstGap)?.title;
            const note = title && gaps ? `${gaps} has no verified Plex match · ${title}` : gaps ? `${gaps} ${count === 1 ? 'has' : 'have'} no verified Plex match`
              : `${count} episode${count === 1 ? '' : 's'} with no verified Plex match`;
            summary.append(element('span', note, 'availability-note'));
            if (gaps) {
              const numbers = data.regularEpisodeGaps[coverage.aired ? 'aired' : 'all'];
              const jump = element('button', 'Show ' + (numbers.length === 1 ? 'episode ' + numbers[0] : 'first missing episode'), 'text-link');
              jump.type = 'button';
              jump.addEventListener('click', async () => {
                jump.disabled = true;
                if (locateEpisode) {
                  try { await locateEpisode(numbers[0]); } finally { jump.disabled=false; }
                  return;
                }
                const find = () => pager.episodes.find(ep => ep.type === 'Episode' && Number(ep.number) === numbers[0]);
                try {
                  for (let pages = 0; !find() && pages < 8 && pager.nextPage !== null; pages++) {
                    if (!isCurrentDetail() || !await loadNextEpisodePage?.()) break;
                  }
                  if (!isCurrentDetail()) return;
                  const episode = find();
                  const row = episode && panel.querySelector(`[data-episode-id="${episode.id}"]`);
                  if (!row) { message('Show more episodes to continue looking for episode ' + numbers[0] + '.'); return; }
                  row.tabIndex = -1;
                  row.focus();
                  row.scrollIntoView({block:'center'});
                } finally { jump.disabled = false; }
              });
              summary.append(jump);
            }
          }
          summary.className = `presence ${headline.state}`;
        };
        refreshAvailabilitySummary();
        panel.append(summary, evidence);
        if(airNote)panel.append(airNote);
        if (data.kind === 'series' && pager.nextPage !== null &&
            !data.regularSeason) {
          const revision = availabilityRevision;
          const refreshFullSeason = async (attempt) => {
            if (!isEvidenceCurrent(revision) || pager.nextPage === null) return;
            try {
              const updated = await api(`/api/catalogue/${item.anidbId}`);
              if (!isEvidenceCurrent(revision)) return;
              if (matchingEvidencePage(updated, 1) &&
                  Number.isSafeInteger(updated.regularSeason?.total) &&
                  Number.isSafeInteger(updated.regularSeason?.verified) &&
                  updated.regularSeason.total > 0 &&
                  updated.regularSeason.verified >= 0 &&
                  updated.regularSeason.verified <= updated.regularSeason.total) {
                applyEpisodeEvidence(updated);
                refreshEpisodeRows();
                refreshAvailabilitySummary();
                refreshRequestAction();
                return;
              }
            } catch { /* Keep the page proof while the catalogue is busy. */ }
            if (attempt < 2 && isEvidenceCurrent(revision)) {
              setTimeout(() => { void refreshFullSeason(attempt + 1); },
                attempt === 0 ? 2_000 : 3_000);
            }
          };
          setTimeout(() => { void refreshFullSeason(0); }, 1_000);
        }
      }
      if (pager?.episodes.length === 0 && !notReleased) panel.append(element('p',
        data.kind === 'movie'
          ? 'AniDB has no exact film entry listed yet. You can save a request; Negev will wait for an exact film entry before any download.'
          : 'AniDB has no episodes listed yet. An airing-series request can watch for future episodes.',
        'muted'));
      const related = createDetailRelated({ preferredDisplayTitle, franchise, item, data, api, isCurrentDetail, element, posterImage, state, panel });
      const { family, relatedDetails, loadRelated, relatedHeading } = related;
      if (!pager) return;
      let filmChoiceSelect = null;
      let refreshRequestAction = () => {};
      let refreshSelectedRequestAction = () => {};
      const likelyCompleteSeries = data.kind === 'series' &&
        data.monitorFuture !== true &&
        installmentRequestState({ kind: data.kind,
          episodes: pager.episodes, nextPage: pager.nextPage,
          regularSeason: data.regularSeason, episodeCount: data.episodeCount }) !== 'already_available' &&
        data.endDate && data.endDate < new Date().toISOString().slice(0, 10) &&
        Number.isSafeInteger(data.episodeCount) && data.episodeCount > 0 &&
        data.libraryPresence?.state === 'in_library' &&
        data.libraryPresence.verifiedEpisodeCount >= data.episodeCount &&
        pager.nextPage !== null;
      let checkingCompleteSeries = Boolean(likelyCompleteSeries);
      let locateEpisode;
      let loadNextEpisodePage = null;
      const refreshEpisodeEvidence = async (episode, revision) => {
        const page = pager.pageFor(episode.id);
        try {
          const path=`/api/catalogue/${item.anidbId}`;
          const first=api(path);
          const [current,aggregate] = await Promise.all([page===1?first:api(`${path}?page=${page}`),first]);
          if (!isEvidenceCurrent(revision) || !matchingEvidencePage(current, page) ||
              !current.episodes.some(entry => entry.id === episode.id &&
                entry.type === episode.type && entry.number === episode.number) ||
              !matchingEvidencePage(aggregate, 1)) return false;
          applyEpisodeEvidence(aggregate, current);
          refreshEpisodeRows();
          return true;
        } catch { return false; }
      };
      createDetailEpisodeControls({
        set locateEpisode(value) {locateEpisode=value;},
        api, currentAcquisitionNotice, data, element, isCurrentDetail, item, loadRequests, message, notReleased, pager, panel, relatedHeading, refreshAvailabilitySummary, refreshEpisodeEvidence, requestKeys, state,
        beginExplicitEvidence: () => { explicitRead = true; return ++availabilityRevision; },
        endExplicitEvidence: revision => { if (revision === availabilityRevision) { lastSignal = undefined; explicitRead = false; availabilityRevision++; } }, isEvidenceCurrent,
        set refreshEpisodeRows(value) { refreshEpisodeRows = value; },
        get filmChoiceSelect() { return filmChoiceSelect; }, set filmChoiceSelect(value) { filmChoiceSelect = value; },
        get refreshRequestAction() { return refreshRequestAction; }, set refreshRequestAction(value) { refreshRequestAction = value; },
        get refreshSelectedRequestAction() { return refreshSelectedRequestAction; }, set refreshSelectedRequestAction(value) { refreshSelectedRequestAction = value; },
        get loadNextEpisodePage() { return loadNextEpisodePage; }, set loadNextEpisodePage(value) { loadNextEpisodePage = value; }
      });
      let draft, deferred=false;
      let lastSignal = replacement?.signal;
      let lastRosterRead = Date.now();
      const nextRelated=visibleTurns(), nextEpisodes=visibleTurns();
      const pageSignals = new Map();
      visibleDetail = async (read, alive) => {
        if (!isCurrentDetail() || explicitRead || !pager) return;
        const revision = availabilityRevision;
        const current = () => alive() && isEvidenceCurrent(revision) && !explicitRead;
        const id = item.anidbId;
        const relatedNodes = visibleCards(panel.querySelectorAll('.related-card[data-anidb-id]'),window.innerHeight,Infinity);
        const selected=draft?.open() ? draft.selectedTitles().filter(n=>n!==id) : [];
        const priority=selected.slice(0,20);
        const remaining=[...new Set(relatedNodes.map(n=>Number(n.dataset.anidbId)))]
          .filter(n=>n!==id&&!priority.includes(n));
        const ids=[id,...priority,...nextRelated(remaining,23-priority.length)];
        const snapshot = await read('/api/catalogue/visible?view=title&ids='+ids.join(','));
        if (!current()) return;
        const status = snapshot.items.find(x=>x.anidbId===id)?.presence;
        if (!status) return;
        for (const node of relatedNodes) {
          const related = snapshot.items.find(x=>x.anidbId===Number(node.dataset.anidbId));
          const label = node.querySelector('.related-presence');
          if (!related || !label || label.textContent === 'Not yet released') continue;
          const badge = catalogueAvailability(related.presence);
          const text = badge?.text ?? 'No verified Plex match';
          if (text !== label.textContent) {
            label.textContent = text;
            label.className = 'related-presence '+(badge?.state ?? 'unconfirmed');
          }
        }
        // Compare exact episode membership too. One loss and one arrival
        // can cancel out in the aggregate count.
        const revisions=new Map(snapshot.items.map(entry=>[entry.anidbId,entry.presence?.revision]));
        const signal = JSON.stringify([status,...priority.map(n=>[n,revisions.get(n)])]);
        const visible = visibleCards(panel.querySelectorAll('.episode-entry[data-episode-id]'),window.innerHeight,Infinity);
        const pages = new Set(visible.map(row=>pager.pageFor(Number(row.dataset.episodeId))));
        const later=[...pages].filter(n=>n>1);
        const page = nextEpisodes(later.filter(n=>{
          const last=pageSignals.get(n);
          return last?.signal!==signal || Date.now()-last.at>=300000;
        }),1)[0] ?? 1;
        if ((!deferred || draft?.open() && draft.verified()) && signal === lastSignal && page === 1 && Date.now()-lastRosterRead < 300000) return;
        const path = '/api/catalogue/'+id;
        const before = pager.episodes.length;
        const aggregate = await read(path);
        const valid = (p,n)=>current() && before===pager.episodes.length && p?.state==='details' &&
          p.anidbId===data.anidbId && p.restricted===data.restricted &&
          p.page===n && Array.isArray(p.episodes);
        if (!valid(aggregate,1)) return;
        const firstChanged = changedRoster(data,pager,aggregate);
        const extra = page===1 || firstChanged ? aggregate : await read(path+'?page='+page);
        if (!valid(extra,extra===aggregate?1:page) || extra.total!==aggregate.total) return;
        const structural=firstChanged || changedRoster(data,pager,extra);
        if (panel.querySelector('[data-saving="true"]')) return;
        if (draft?.open()) {
          deferred=true;
          const detail=aggregate;
          // The open controller owns the draft. Rebuild the underlying page
          // after dismissal, even if no further availability signal arrives.
          const accepted=await draft.reconcileOpen(detail,read,current,revisions);
          if (current() && accepted && draft.open() && draft.verified()) {
            pageSignals.set(page,{signal,at:Date.now()});
            lastSignal=signal;
            lastRosterRead=Date.now();
          }
          return;
        }
        deferred=false;
        if (structural) {
          const fresh = await replacementPager(aggregate,pager,
            n=>n===extra.page?extra:read(path+'?page='+n),current);
          if (!fresh || draft?.open() || !valid(aggregate,1) || panel.querySelector('[data-saving="true"]')) return;
          const restore = captureTitleView(panel,pager,fresh);
          const next = showDetail(item,franchise,0,{aggregate,pager:fresh,signal});
          const epoch = detailResponses.current();
          await next;
          if (alive() && detailResponses.isCurrent(epoch) && state.selected===id) restore();
          return;
        }
        lastRosterRead = Date.now();
        const updates = new Map([...aggregate.episodes,...extra.episodes].map(e=>[e.id,e]));
        const unchanged = ['regularSeason','regularSchedule','regularEpisodeGaps','savedRegularSeason',
          'savedRegularSchedule','libraryPresence'].every(key=>JSON.stringify(data[key])===JSON.stringify(aggregate[key])) &&
          pager.episodes.every(e=>{
            const next=updates.get(e.id);
            return !next || !e.availabilityRefreshFailed &&
              e.existingRequest?.requestId===next.existingRequest?.requestId &&
              e.existingRequest?.state===next.existingRequest?.state &&
              ['availability','availabilityNote','directLink','airDate','requestReleaseDate','requestEligible']
                .every(key=>e[key]===next[key]);
          });
        lastSignal = signal;
        pageSignals.set(page,{signal,at:Date.now()});
        if (unchanged) return;
        availabilityRevision++;
        applyEpisodeEvidence(aggregate,extra);
        refreshEpisodeRows();
        refreshAvailabilitySummary();
        refreshRequestAction();
        refreshSelectedRequestAction();
      };
      if (typeof data.restricted !== 'boolean') {
        panel.insertBefore(element('p',
          'This title is not requestable until its catalogue status is verified.', 'muted'), relatedHeading);
        return;
      }
      if (data.restricted) panel.insertBefore(element('p', '18+ title', 'badge partial'), relatedHeading);
      const mainFilmEntries = data.kind === 'movie'
        ? pager.episodes.filter(episode => episode.type === 'Episode') : [];
      const futureMainFilm = pager.nextPage === null && mainFilmEntries.length > 0 &&
        mainFilmEntries.every(episode => /^\d{4}-\d{2}-\d{2}$/.test(episode.airDate ?? '') &&
          episode.airDate > data.scheduleAsOf);
      if (data.kind === 'movie' && (notReleased || pager.episodes.length === 0 || futureMainFilm)) {
        const pendingFilmAction = requestAccess ? earlyRequest ?? pendingTitleAction({ ...item,
          adult: data.restricted }) : null;
        activePendingAction = pendingFilmAction;
        setPendingTitleKind(pendingFilmAction,
          { title: data.title || item.title }, 'movie');
        panel.insertBefore(detailActionRow(...(pendingFilmAction ? [pendingFilmAction] : [])),
          relatedHeading);
        return;
      }
      // Keep the original control mounted while its save is in flight so the
      // asynchronous result and request number remain visible after hydration.
      if (earlyRequest?.dataset.saving === 'true' ||
          earlyRequest?.dataset.saved === 'true') {
        panel.insertBefore(detailActionRow(earlyRequest), relatedHeading);
        return;
      }
      if (data.kind === 'series') {
        const seriesRequests = createSeriesRequestController({
          locateMissing: async number => {
            if(locateEpisode)return locateEpisode(number);
            const ep=pager.episodes.find(e=>e.type==='Episode' && e.number===number);
            const row=ep && panel.querySelector('[data-episode-id="'+ep.id+'"]');
            if(!row)return;
            row.tabIndex=-1;row.focus();row.scrollIntoView({block:'center'});
          },
          data, pager, item, notReleased, panel, detailActionRow, relatedHeading, loadRelated, family, relatedDetails, isCurrentDetail, element, document, state, makeReleaseActions, titleLabel, preferredDisplayTitle, requestKeys, sessionResponses, api, refreshTrackingAfterRequest, loadRequests, openPreviewReleaseRequests, openSavedReleaseRequests,
          get openSeasonDialog() { return related.openSeasonDialog; }, set openSeasonDialog(value) { related.openSeasonDialog = value; },
          get syncSeasonLookup() { return related.syncSeasonLookup; }, set syncSeasonLookup(value) { related.syncSeasonLookup = value; },
          get syncSeasonRows() { return related.syncSeasonRows; }, set syncSeasonRows(value) { related.syncSeasonRows = value; },
          get refreshRequestAction() { return refreshRequestAction; }, set refreshRequestAction(value) { refreshRequestAction = value; },
          get checkingCompleteSeries() { return checkingCompleteSeries; }, set checkingCompleteSeries(value) { checkingCompleteSeries = value; },
          get loadNextEpisodePage() { return loadNextEpisodePage; }, set loadNextEpisodePage(value) { loadNextEpisodePage = value; },
          get relatedLoading() { return related.relatedLoading; }, set relatedLoading(value) { related.relatedLoading = value; },
          get lastRelatedFailure() { return related.lastRelatedFailure; }, set lastRelatedFailure(value) { related.lastRelatedFailure = value; },
          get expandForOpenPopup() { return related.expandForOpenPopup; }, set expandForOpenPopup(value) { related.expandForOpenPopup = value; }
        });
        draft=seriesRequests;
        const editions=createAlternateEditionRequests({data,state,element,isCurrentDetail,requestKeys,api,
          openPreviewReleaseRequests,loadRequests});
        if (editions) panel.insertBefore(editions.element,relatedHeading);
        requestCapabilities={refreshCapabilities(){
          seriesRequests.refreshCapabilities();
          editions?.refresh();
        }};
        return;
      }
      requestCapabilities = createInstallmentRequestControls({
        api, currentAcquisitionNotice, data, detailActionRow, earlyRequest, element, isCurrentDetail, item, loadRequests, message, openPreviewReleaseRequests, openSavedReleaseRequests, pager, panel, refreshTrackingAfterRequest, related, relatedHeading, requestKeys, state,
        get filmChoiceSelect() { return filmChoiceSelect; }, set filmChoiceSelect(value) { filmChoiceSelect = value; },
        get refreshRequestAction() { return refreshRequestAction; }, set refreshRequestAction(value) { refreshRequestAction = value; }
      });
    } catch (error) {
      if (!isCurrentDetail()) return;
      const retry = element('button', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', () => { void showDetail(item, franchise); });
      const unavailable = element('p', error.status === 429
        ? 'Episode details are temporarily unavailable because the server is busy. The title information above is still available; try again shortly.'
        : 'Episode details are temporarily unavailable. Try again to load request options.',
      'muted');
      titleBlock.replaceChildren(titleLabel(item, { tag: 'h1', className: 'detail-title' }));
      panel.replaceChildren(loadingArt, titleBlock, displaySummary, unavailable, retry);
      const pendingAction = requestAccess === false ? null : earlyRequest;
      panel.append(detailActionRow(...(pendingAction ? [pendingAction] : [])));
      void displayRead.then((display) => renderDisplay(display, item.title));
    }
  }
  return { refreshVisibleDetail: (...args) => visibleDetail?.(...args), showDetail,refreshTitlePreference, refreshCapabilities(){requestCapabilities?.refreshCapabilities?.();}, invalidate() { visibleDetail=null; validatedTabTitle=null;requestCapabilities=null;activePendingAction=null; detailResponses.invalidate(); if (detailPollTimer !== null) clearTimeout(detailPollTimer); detailPollTimer = null; } };
}
