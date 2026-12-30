const messages = {
  request_receipt_unconfirmed: 'Negev could not confirm the save. Try again to check the same request.',
  watch_manually_paused: 'The owner paused future downloads. Only the owner can resume this watch in Requests. Released episodes can still be requested individually.',
  watch_paused_elsewhere: 'Watching is paused. Ask an administrator to re-enable the existing watch owner, then try again.',
  release_state_unknown: 'Negev could not confirm this title’s release timing from catalogue dates. Please try again shortly.',
  invalid_episode_selection: 'The episode selection changed. Refresh this title and choose again.',
  invalid_season_selection: 'This title is no longer listed as a series. Open its title page to request it.',
  season_details_unavailable: 'Season details could not be verified. Refresh and try again.',
  episode_not_aired: 'That episode has not aired yet. Request the series to watch for future episodes.',
  selected_extra_release_unknown: 'The catalogue could not confirm this extra’s release date yet.',
  selected_extra_not_released: 'This extra is waiting for its release date.',
  future_resolution_unsupported: 'Auto-Pick cannot use 4K. In Release-group preference, explicitly choose 1080p for this group or clear the preference.',
  current_episodes_pending: 'Finish the current episodes before enabling Auto-Pick for future episodes.',
  future_airing_mode_unavailable: 'This request is no longer eligible to change future episodes to Auto-Pick.',
  stale_release_selection: 'The saved release choice changed. Refresh My Requests and try again.',
  already_available: 'This installment is already available in Negev’s Library.',
  already_monitored_elsewhere: 'Future episodes are already monitored. No second request is needed.',
  watch_already_completed: 'This watch has already finished. View the existing request in My Requests.',
  detail_pending: 'Episode details are still being prepared. Please try again shortly.',
  detail_unavailable: 'Episode details are unavailable right now. Please try again.',
  request_cancelled: 'This request was cancelled. You can try requesting it again.',
  title_not_in_cutover: 'Anime requests for this title are temporarily unavailable in Negev. Please try again later.',
  extra_selection_changed: 'Some extras have changed. Reopen the request and choose from the updated list.',
  extras_unavailable: 'Negev could not verify the selected extras. Try again shortly.',
  ambiguous_movie_scope: 'Choose one entry per film before saving.',
};

export function requestFailureMessage(error) {
  return messages[error?.reason] ?? messages[error?.message] ??
    'The request could not be saved. Please try again.';
}

export function isSavedRequestReceipt(saved) {
  const id = saved?.state === 'pending' ? saved.intentId : saved?.requestId;
  return ['held', 'saved', 'pending'].includes(saved?.state) &&
    Number.isSafeInteger(id) && id > 0;
}

export function savedRequestMessage(saved) {
  const hasId = Number.isSafeInteger(saved?.requestId) && saved.requestId > 0;
  if (saved?.reason === 'watch_already_completed') return requestFailureMessage(saved);
  if (saved?.reason === 'already_monitored') {
    return `Future episodes are already monitored by your request${hasId ? ` #${saved.requestId}` : ''}. View it under My Requests.`;
  }
  const receipt = hasId
    ? `Request #${saved.requestId} saved.` : 'Request saved.';
  if (saved?.state === 'pending' && saved.waitingFor === 'release_schedule') {
    return `${receipt} Negev is checking catalogue dates and episodes. No download has started. Follow it under My Requests.`;
  }
  if (saved?.state === 'pending') {
    return `${receipt} Negev will check the episode list and library before any download. Follow it under My Requests.`;
  }
  return `${receipt} ${hasId ? 'View its progress' : 'Follow it'} under My Requests.`;
}

export function preparationPresentation(item) {
  if(item.reason==='watch_paused_elsewhere')return {heading:'Watching is paused',body:requestFailureMessage(item)};
  if(item.state==='complete'){
    if(item.reason==='already_available')return {heading:'Already available',body:'Already available in Negev’s Library.'};
    if(item.reason==='already_monitored_elsewhere')return {heading:'Already monitored',body:requestFailureMessage(item)};
    if(item.reason==='ambiguous_movie_scope')return {heading:'Choose a film part',body:'Choose a film part on the title page to request it.'};
    return {heading:'Preparation finished',body:'This title could not be requested automatically.'};
  }
  if(item.state==='resolving')return {heading:'Finishing the request',body:'Finishing the request. Cancellation is unavailable during this step.'};
  if(item.reason==='release_state_unknown')return {heading:'Checking catalogue release dates',body:'Negev cannot confirm this title’s release timing yet. No download has started.'};
  return {heading:'Preparing episode details',body:'Waiting for a verified episode list before any download.'};
}
