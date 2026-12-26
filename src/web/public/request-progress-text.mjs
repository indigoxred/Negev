export function supplyExplanation(progress) {
  const labels = { low:'too few reported seeders for Auto-Pick', zero:'zero seeders reported', unknown:'seed counts unavailable',
    quality:'outside the quality profile', language:'audio or subtitle mismatch',
    installment:'different title or installment', ambiguous:'ambiguous episode selection',
    policy:'excluded release group', verification:'file verification failed' };
  const reasons=progress?.supply?.map(key=>labels[key]).filter(Boolean);
  if (!reasons?.length) return '';
  // Rejections are recorded for a search, before matching the requested
  // episode. Never present them as evidence about a recovery target.
  return 'Some listings were skipped in the last search ('+reasons.join(', ')+').';
}

function scheduleDay(now, zone) {
  try {
    return new Intl.DateTimeFormat('sv-SE', {timeZone: zone ?? 'UTC', year:'numeric',
      month:'2-digit', day:'2-digit'}).format(now);
  } catch { return null; }
}

// The primary member view separates a short stage from its evidence. It never
// infers a live transfer or delivery ETA from an old qBittorrent start intent.
export function requestPresentation(progress, kind,
  { monitorFuture = false, watchClosed = false, compact = false, nowMs = Date.now() } = {}) {
  const unavailable = { stage: 'Status unavailable',
    detail: 'Negev could not check this request right now.',
    note: '', group: 'active' };
  if (!progress || !['series', 'movie'].includes(kind) ||
      !['unverified', 'verified_recently'].includes(progress.publicAvailability) ||
      !Number.isSafeInteger(progress.targetCount) || progress.targetCount < 0) {
    return unavailable;
  }
  if(progress.storageWait)return {stage:'Waiting for storage',detail:'Negev will check disk space again automatically.',note:'',group:'active'};
  const watching = monitorFuture && !watchClosed;
  const attention = ['review_needed', 'request_interrupted',
    'owner_review_pending', 'identification_review', 'import_held'].includes(progress.state);
  const attentionNote = progress.state === 'identification_review'
    ? 'Download preserved. An administrator needs to check identification.' :
    progress.state === 'review_needed'
    ? 'An earlier download needs owner review.' :
    progress.state === 'request_interrupted'
      ? 'A previous check was interrupted.' :
      progress.state === 'owner_review_pending'
        ? 'The owner will review it before acquisition resumes.' :
        progress.state === 'import_held' ? 'An administrator needs to check the remaining import.' : '';
  const publicCount = progress.publicAvailability === 'verified_recently' &&
    Number.isSafeInteger(progress.publicVerifiedTargets) &&
    progress.publicVerifiedTargets > 0 &&
    progress.publicVerifiedTargets <= progress.targetCount
    ? progress.publicVerifiedTargets : 0;
  const complete = progress.targetCount > 0 && publicCount === progress.targetCount;
  const targetName = kind === 'movie' ? 'film parts' : 'episodes';
  const rawTransfer = progress.transfer;
  const transfer = rawTransfer &&
    Number.isSafeInteger(nowMs) && nowMs >= 0 &&
    Number.isSafeInteger(rawTransfer.observedMs) &&
    rawTransfer.observedMs <= nowMs &&
    nowMs - rawTransfer.observedMs <= 15 * 60_000 &&
    Number.isSafeInteger(rawTransfer.progressBasisPoints) &&
    rawTransfer.progressBasisPoints >= 0 && rawTransfer.progressBasisPoints < 10_000 &&
    ['active', 'stalled', 'queued', 'paused'].includes(rawTransfer.transferState)
    ? rawTransfer : null;
  const progressPercent = transfer &&
    ['download_unverified', 'partial_private_copy'].includes(progress.state)
    ? transfer.progressBasisPoints / 100 : null;
  const measuredProgress = progressPercent === null ? {} : { progressPercent };
  const measuredDownload = () => {
    if (!transfer) return null;
    const percent = transfer.progressBasisPoints / 100;
    const age = Math.floor((nowMs - transfer.observedMs) / 60_000);
    const checked = age === 0 ? 'Checked just now.' :
      `Checked ${age} minute${age === 1 ? '' : 's'} ago.`;
    const eta = transfer.transferState === 'active' &&
      Number.isSafeInteger(transfer.etaSeconds) &&
      transfer.etaSeconds > 0 && transfer.etaSeconds <= 7 * 24 * 60 * 60
      ? ` Download estimate: about ${Math.ceil(transfer.etaSeconds / 60)} ` +
        `minute${Math.ceil(transfer.etaSeconds / 60) === 1 ? '' : 's'} remaining.`
      : '';
    return { stage: { active: 'Downloading', stalled: 'Waiting for peers',
      queued: 'Download queued', paused: 'Download paused' }[transfer.transferState],
    ...(compact ? { shortDetail: ((progress.sharedTransfer ? 'Shared download. ' : '')+eta+' '+checked).trim() } : {}),
    detail: `${progress.sharedTransfer ? 'The shared download' : 'One release'} is ${percent}% downloaded.${eta} ${checked}`,
    note: '' };
  };
  const acquisition = (() => {
    switch (progress.state) {
      case 'saved': return progress.alreadyAcquiring ? {
        stage:'Acquisition in progress',detail:'This selection is already being acquired. Negev will check for playback automatically.',note:'',
      } : progress.searchStage==='interrupted' ? {
        stage:'Release search interrupted', detail:'An indexer search did not finish. Negev will retry automatically.', note:'',
      } : progress.searchStage==='retry' ? {
        stage:'Checking releases again', detail:'Negev could not verify a release yet. It will retry automatically.', note:'',
      } : progress.searchStage==='searching' ? {
        stage:'Searching releases', detail:'Negev is checking possible matches. You can leave this page.', note:'',
      } : progress.waitingForRelease && supplyExplanation(progress) ? {
        stage:'Watching for a suitable release', detail:supplyExplanation(progress)+' Auto-Pick will keep checking.', note:'',
      } : progress.waitingForCompatibleTransfer ? {
        stage: 'Download queued',
        detail: 'Another download is using this release. Negev will retry automatically.', note: '',
      } : { stage: watching && progress.targetCount === 0
        ? 'Watching for the first episode' : progress.waitingForRelease?'Watching for a suitable release':'Requested',
      detail: watching && progress.targetCount === 0
        ? 'No episode is included in this request yet.' :
          progress.waitingForRelease?'Negev will acquire it when a suitable release becomes available.':'No download is confirmed in progress.', note: '' };
      case 'owner_review_pending': return {
        stage: 'Awaiting owner review',
        detail: 'This saved request is not starting a new download yet.',
        note: attentionNote,
      };
      case 'release_preparing': return { stage: 'Finding a download',
        detail: 'Negev is checking a release for this request.', note: '' };
      case 'torrent_unverified': return { stage: 'Checking download submission',
        detail: 'Negev is confirming that the download was accepted.', note: '' };
      case 'release_check_retrying': return { stage: 'Will check again',
        detail: 'The release check could not finish yet.', note: '' };
      case 'torrent_stopped': return { stage: 'Download not started',
        detail: 'A release was selected but its transfer has not begun.', note: '' };
      case 'download_unverified': return measuredDownload() ??
        (progress.completionRetrying ? { stage: 'Resuming file check',
          detail: 'Negev is checking the download before adding it to the library.',
          note: '' } :
          progress.connectionRetrying ? { stage: 'Reconnecting to download service',
            detail: 'Your request remains saved. Negev is retrying automatically.',
            note: '' } :
          progress.completionChecking ? { stage: 'Checking the download',
            detail: 'Negev is checking the file before adding it to the library.',
            note: '' } :
        { stage: 'Checking download status',
        detail: 'Negev has requested a download but has not confirmed its current progress.',
        note: '' });
      case 'release_identity_unverified': return { stage: 'Checking the download',
        detail: 'The downloaded file has not been confirmed as the requested title yet.',
        note: 'Negev will check again.' };
      case 'release_retirement_pending': return { stage: 'Looking for another download',
        detail: 'The previous file could not be confirmed as the requested title.',
        note: '' };
      case 'partial_private_copy': return { stage: ({queued:'Queued for verification',
          verifying:'Verifying download',publishing:'Publishing to library'})[progress.publicationStage] ?? 'Adding to the library',
        detail: progress.publicationStage ? 'Part of your request has downloaded. Plex playback is still pending.' :
          `${progress.privateVerifiedTargets ?? 0} of ${progress.targetCount} requested files checked; Plex playback is not confirmed yet.`,
        note: progress.identityCheckPending ?
          'Another downloaded file still needs identity checking.' :
          progress.identityRetirementPending ?
            'Another release is being checked.' :
            measuredDownload()?.detail ?? '' };
      case 'identification_review': return { stage:'Identification needs attention',
        detail:attentionNote, note:'' };
      case 'identifying': return { stage:'Downloaded — awaiting identification',
        detail:'The library is identifying your download.', note:'' };
      case 'private_copy_recorded':
        if (progress.publicationStage === 'queued') return {stage:'Queued for verification',
          detail:'Download complete. Negev will check the files automatically.',note:''};
        if (progress.publicationStage === 'verifying') return {stage:'Verifying download',
          detail:'Negev is checking the files before adding them to the library.',note:''};
        if (progress.publicationStage === 'publishing') return {stage:'Publishing to library',
          detail:'Negev is confirming the handoff to the library.',note:''};
        return {stage:'Adding to the library',
        detail:'Your download is being added.',note:''};
      case 'import_unverified': return { stage: 'Waiting for Plex availability',
        detail: 'The downloaded files were checked; Plex playback is not confirmed yet.',
        note: '' };
      case 'import_held': return { stage: 'Import needs attention',
        detail: 'An administrator needs to check the import.', note: '' };
      case 'import_retrying': return { stage: 'Waiting to retry the import',
        detail: 'Your request remains saved. Negev will check the import again.', note: '' };
      case 'import_identity_waiting': return { stage: 'Waiting to verify file identity',
        detail: 'The file is downloaded. Negev will retry the checks before import.',
        note: '' };
      case 'review_needed':
      case 'request_interrupted': return { stage: 'Needs attention',
        detail: 'The owner needs to check this request.', note: attentionNote };
      default: return { stage: unavailable.stage, detail: unavailable.detail,
        note: '' };
    }
  })();
  if (complete) return {
    stage: watching ? 'Watching for the next episode' : 'Ready to watch',
    detail: kind === 'movie' ? progress.targetCount === 1
      ? 'The requested film entry is playable in Plex.'
      : `All ${progress.targetCount} requested film parts are playable in Plex.` :
      watching ? `All ${progress.targetCount} currently requested episodes are playable in Plex.` :
        `All ${progress.targetCount} requested episodes are playable in Plex.`,
    note: attentionNote, group: attention ? 'attention' :
      watching ? 'watching' : 'completed',
  };
  const scheduledToday = progress.scheduledToday;
  const todayNumbers = scheduledToday?.pendingEpisodeNumbers;
  if (watching && !attention && progress.state === 'saved' &&
      progress.waitingForRelease === true && Number.isSafeInteger(nowMs) && nowMs >= 0 &&
      scheduledToday?.asOf === scheduleDay(nowMs, scheduledToday?.timeZone) &&
      scheduledToday.targetCount === progress.targetCount &&
      scheduledToday.verifiedTargets === publicCount &&
      Array.isArray(todayNumbers) && todayNumbers.length > 0 &&
      todayNumbers.length === progress.targetCount - publicCount &&
      new Set(todayNumbers).size === todayNumbers.length &&
      todayNumbers.every(number => Number.isSafeInteger(number) && number > 0)) {
    const plural = todayNumbers.length > 1;
    return { stage: plural ? "Waiting for today's episodes" : "Waiting for today's episode",
      detail: (publicCount > 0 ? `${publicCount} requested episodes are playable in Plex. ` : '') +
        `Episode${plural ? 's' : ''} ${todayNumbers.join(', ')} ${plural ? 'are' : 'is'} scheduled for today.`,
      note: 'Watching for a suitable release.', group: 'watching' };
  }
  if (publicCount > 0) return { stage: 'Partly available',
    detail: `${publicCount} of ${progress.targetCount} requested ${targetName} playable in Plex.`,
    note: attentionNote || (progress.oneTimeAcquisitionComplete === true
      ? `Completed earlier; the other ${targetName} are not confirmed playable recently.`
      : progress.state === 'saved' ? progress.searchStage || progress.alreadyAcquiring || progress.waitingForRelease || progress.waitingForCompatibleTransfer ? acquisition.stage : '' :
        acquisition.stage === 'Downloading' ? acquisition.detail : acquisition.stage),
    group: attention ? 'attention' : watching ? 'watching' :
      progress.oneTimeAcquisitionComplete === true ? 'completed' : 'active',
    ...(progress.oneTimeAcquisitionComplete === true ? {} : measuredProgress) };
  if (progress.oneTimeAcquisitionComplete === true) return {
    stage: 'Completed earlier',
    detail: 'This request was fulfilled, but playback has not been checked recently.',
    note: attentionNote, group: attention ? 'attention' : 'completed',
  };
  return { ...acquisition, group: attention ? 'attention' :
    watching ? 'watching' : 'active', ...measuredProgress };
}

// A saved choice and a group deadline cannot override completed availability.
export function requestHasPendingAcquisition(item) {
  const p=item?.progress;
  if(item?.monitorFuture && !item.watchClosed && (p?.targetCount ?? item.episodeIds?.length) === 0) return false;
  return item?.status!=='cancelled'&&p?.oneTimeAcquisitionComplete!==true&&
    !(p?.publicAvailability==='verified_recently'&&Number.isSafeInteger(p.targetCount)&&
      p.targetCount>0&&p.publicVerifiedTargets===p.targetCount);
}
export function requestNeedsReleaseChoice(item) {
  const choice = item?.releaseSelection;
  if (choice?.phase==='consumed' && item.progress?.manualRecovery &&
      item.progress.manualEpisodeIds?.length) return requestHasPendingAcquisition(item);
  return requestHasPendingAcquisition(item)&&(choice?.phase==='chosen'&&
    choice.mode==='manual'&&(choice.reselectionRequired===true ||
      (item.progress?.releaseConflict === true || item.progress?.waitingForCompatibleTransfer === true) &&
        !['active','queued'].includes(item.progress?.transfer?.transferState)) ||
    (['selecting','proposal'].includes(choice?.phase) ||
      choice?.mode==='auto'&&choice.phase==='consumed'&&item.progress?.manualRecovery===true ||
      choice?.mode==='manual'&&choice.phase==='consumed'&&
        item.progress?.state==='saved'&&item.progress.targetCount>0)&&
    !['active','queued'].includes(item?.progress?.transfer?.transferState));
}
export function requestCanEditReleasePreference(item) {
  return item?.status==='held'&&item.kind==='series'&&item.monitorFuture===true&&!item.watchClosed;
}

export function requestCanAutoPickFutureEpisodes(item) {
  const choice = item?.releaseSelection;
  return requestCanEditReleasePreference(item) && (choice?.futureOnlyReconfirmation === true || choice?.mode === 'manual' &&
    ['selecting', 'consumed'].includes(choice.phase) &&
    (item.progress?.targetCount === 0 || (item.progress?.publicAvailability === 'verified_recently' &&
      item.progress.targetCount > 0 && item.progress.publicVerifiedTargets === item.progress.targetCount)));
}
