import assert from 'node:assert/strict';
import test from 'node:test';
import { requestPresentation } from '../src/web/public/request-progress-text.mjs';

test('a held migration request is plainly waiting for owner review', () => {
  assert.deepEqual(requestPresentation({ ...base,
    state: 'owner_review_pending' }, 'series'), {
    stage: 'Awaiting owner review',
    detail: 'This saved request is not starting a new download yet.',
    note: 'The owner will review it before acquisition resumes.',
    group: 'attention',
  });
});

const base = { state: 'saved', targetCount: 12,
  publicAvailability: 'unverified', publicVerifiedTargets: 0 };

test('a saved request and an unobserved download do not claim a transfer or ETA', () => {
  assert.deepEqual(requestPresentation(base, 'series'), {
    stage: 'Requested', detail: 'No download is confirmed in progress.',
    note: '', group: 'active',
  });
  assert.deepEqual(requestPresentation({ ...base, state: 'download_unverified' }, 'series'), {
    stage: 'Checking download status',
    detail: 'Negev has requested a download but has not confirmed its current progress.',
    note: '', group: 'active',
  });
});

test('a recovering download gives an accurate automatic retry message', () => {
  assert.deepEqual(requestPresentation({ ...base, state: 'download_unverified',
    connectionRetrying: true }, 'movie'), {
    stage: 'Reconnecting to download service',
    detail: 'Your request remains saved. Negev is retrying automatically.',
    note: '', group: 'active',
  });
  assert.deepEqual(requestPresentation({ ...base, state: 'download_unverified',
    completionRetrying: true }, 'movie'), {
    stage: 'Resuming file check',
    detail: 'Negev is checking the download before adding it to the library.',
    note: '', group: 'active',
  });
  assert.equal(requestPresentation({ ...base, state: 'download_unverified',
    completionChecking: true }, 'movie').stage, 'Checking the download');
});

test('recent measured transfer reports its state and a qualified download ETA only', () => {
  const transfer = { progressBasisPoints: 3750, etaSeconds: 120,
    speedBytesPerSecond: 512, transferState: 'active', observedMs: 1_000 };
  assert.deepEqual(requestPresentation({ ...base, state: 'download_unverified',
    transfer }, 'series', { nowMs: 1_000 }), {
    stage: 'Downloading',
    detail: 'One release is 37.5% downloaded. Download estimate: about 2 minutes remaining. Checked just now.',
    note: '', group: 'active', progressPercent: 37.5,
  });
  assert.equal(requestPresentation({ ...base, state: 'download_unverified',
    transfer: { ...transfer, transferState: 'stalled', etaSeconds: null } },
  'series', { nowMs: 1_000 }).stage, 'Waiting for peers');
  assert.equal(requestPresentation({ ...base, state: 'download_unverified',
    transfer: { ...transfer, transferState: 'stalled', etaSeconds: null } },
  'series', { nowMs: 1_000 }).progressPercent, 37.5);
  assert.equal(requestPresentation({ ...base, state: 'download_unverified',
    transfer }, 'series', { nowMs: 1_000 + 16 * 60_000 }).stage,
  'Checking download status');
  assert.equal(requestPresentation({ ...base, state: 'download_unverified',
    transfer }, 'series', { nowMs: 1_000 + 16 * 60_000 }).progressPercent,
  undefined);
  assert.equal(requestPresentation({ ...base, state: 'partial_private_copy',
    privateVerifiedTargets: 3, transfer }, 'series',
  { nowMs: 1_000 }).note.includes('37.5% downloaded'), true);
  assert.equal(requestPresentation({ ...base, state: 'partial_private_copy',
    privateVerifiedTargets: 3, transfer }, 'series',
  { nowMs: 1_000 }).progressPercent, 37.5);
  assert.equal(requestPresentation({ ...base, state: 'download_unverified',
    publicAvailability: 'verified_recently', publicVerifiedTargets: 3,
    transfer }, 'series', { nowMs: 1_000 }).progressPercent, 37.5);
});

test('exact public proof gives clear partial and complete coverage', () => {
  assert.deepEqual(requestPresentation({ ...base, state: 'download_unverified',
    publicAvailability: 'verified_recently', publicVerifiedTargets: 6 }, 'series'), {
    stage: 'Partly available', detail: '6 of 12 requested episodes playable in Plex.',
    note: 'Checking download status', group: 'active',
  });
  assert.deepEqual(requestPresentation({ ...base, state: 'saved', targetCount: 1,
    publicAvailability: 'verified_recently', publicVerifiedTargets: 1 }, 'movie'), {
    stage: 'Ready to watch', detail: 'The requested film entry is playable in Plex.',
    note: '', group: 'completed',
  });
});

test('a whole split-film request stays partial until both parts can play', () => {
  const progress = { ...base, state: 'saved', targetCount: 2,
    publicAvailability: 'verified_recently', publicVerifiedTargets: 1 };
  assert.equal(requestPresentation(progress, 'movie').stage, 'Partly available');
  const complete = requestPresentation({ ...progress, publicVerifiedTargets: 2 }, 'movie');
  assert.equal(complete.stage, 'Ready to watch');
  assert.equal(complete.detail, 'All 2 requested film parts are playable in Plex.');
});

test('an Airing watch remains watching after all currently requested episodes arrive', () => {
  assert.deepEqual(requestPresentation({ ...base, state: 'saved', targetCount: 6,
    publicAvailability: 'verified_recently', publicVerifiedTargets: 6 },
  'series', { monitorFuture: true, watchClosed: false }), {
    stage: 'Watching for the next episode',
    detail: 'All 6 currently requested episodes are playable in Plex.',
    note: '', group: 'watching',
  });
  assert.deepEqual(requestPresentation({ ...base, targetCount: 0 },
  'series', { monitorFuture: true, watchClosed: false }), {
    stage: 'Watching for the first episode',
    detail: 'No episode is included in this request yet.',
    note: '', group: 'watching',
  });
});

test('an Airing request awaiting an upload does not describe an old playable handoff as an import',()=>{
  const view=requestPresentation({...base,state:'saved',targetCount:7,waitingForRelease:true,
    publicAvailability:'verified_recently',publicVerifiedTargets:6},'series',{monitorFuture:true});
  assert.equal(view.stage,'Partly available');assert.equal(view.note,'Watching for a suitable release');
  assert.equal(view.detail,'6 of 7 requested episodes playable in Plex.');
  const downloading=requestPresentation({...base,state:'download_unverified',targetCount:7,
    publicAvailability:'verified_recently',publicVerifiedTargets:6},'series',{monitorFuture:true});
  assert.equal(downloading.note,'Checking download status');
});

test('a previously fulfilled request keeps its history when recent Plex proof expires', () => {
  assert.deepEqual(requestPresentation({ ...base, oneTimeAcquisitionComplete: true }, 'series'), {
    stage: 'Completed earlier',
    detail: 'This request was fulfilled, but playback has not been checked recently.',
    note: '', group: 'completed',
  });
  assert.deepEqual(requestPresentation({ ...base, oneTimeAcquisitionComplete: true,
    publicAvailability: 'verified_recently', publicVerifiedTargets: 6 }, 'series'), {
    stage: 'Partly available', detail: '6 of 12 requested episodes playable in Plex.',
    note: 'Completed earlier; the other episodes are not confirmed playable recently.',
    group: 'completed',
  });
});

test('a playable title still exposes an earlier attempt needing owner attention', () => {
  assert.deepEqual(requestPresentation({ ...base, state: 'review_needed', targetCount: 1,
    publicAvailability: 'verified_recently', publicVerifiedTargets: 1 }, 'movie'), {
    stage: 'Ready to watch', detail: 'The requested film entry is playable in Plex.',
    note: 'An earlier download needs owner review.', group: 'attention',
  });
  assert.deepEqual(requestPresentation({ ...base, state: 'request_interrupted' }, 'series'), {
    stage: 'Needs attention', detail: 'The owner needs to check this request.',
    note: 'A previous check was interrupted.', group: 'attention',
  });
});

test('private file and AniDB checks stay distinct from public playback', () => {
  assert.deepEqual(requestPresentation({ ...base, state: 'partial_private_copy',
    targetCount: 2, privateVerifiedTargets: 1,
    identityCheckPending: true }, 'series'), {
    stage: 'Adding to the library',
    detail: '1 of 2 requested files checked; Plex playback is not confirmed yet.',
    note: 'Another downloaded file still needs identity checking.', group: 'active',
  });
  assert.deepEqual(requestPresentation({ ...base, state: 'release_identity_unverified',
    targetCount: 1 }, 'movie'), {
    stage: 'Checking the download',
    detail: 'The downloaded file has not been confirmed as the requested title yet.',
    note: 'Negev will check again.', group: 'active',
  });
});

test('a search-wide rejection cannot be attributed to the one missing episode', () => {
  const progress = { ...base, waitingForRelease:true, manualRecovery:true,
    manualEpisodeIds:[12], supply:['zero'] };
  const result = requestPresentation(progress,'series');
  assert.equal(result.stage,'Watching for a suitable release');
  assert.match(result.detail,/Some listings were skipped in the last search/);
  assert.match(result.detail,/Auto-Pick will keep checking/);
  const general = requestPresentation({...base,waitingForRelease:true,supply:['zero']},'series');
  assert.match(general.detail,/Some listings.*zero seeders reported/);
});
