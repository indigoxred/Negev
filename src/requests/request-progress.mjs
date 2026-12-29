import { decodePackComparison } from '../acquisition/pack-comparison.mjs';
import { readManualRecovery } from './manual-recovery.mjs';
import { pendingRecognitionSql, unreconciledAttemptSql } from '../acquisition/recognition-release-sql.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createRequestCompletionReader } from './request-completion-history.mjs';

// Read-only journal summary for a request page. It never infers Plex playback
// from a torrent, a Shoko import intent, or a private handoff record.
export function openRequestProgress(dbPath, { now = Date.now,
  native = false, pureMode = native } = {}) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' ||
      typeof now !== 'function' || typeof pureMode !== 'boolean') {
    throw new TypeError('Durable request database path required');
  }
  const priorTable = pureMode ? 'pure_move_intents' : 'handoff_intents';
  const completionTable = native ? 'native_completion_checks' : pureMode ? 'pure_move_completion_checks' : 'completion_checks';
  const publishTable = pureMode ? 'pure_move_publish_checks' : 'handoff_publish_checks';
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  const legacy = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(priorTable);
  const handoffTable = native ? `(SELECT attempt_id,'download_complete' status,NULL manifest_json
    FROM native_completions ${legacy ? 'UNION ALL SELECT attempt_id,status,manifest_json FROM pure_move_intents' : ''})` : priorTable;
  try {
    for (const table of ['requests', 'request_targets', 'acquisition_attempts',
      'acquisition_starts', 'acquisition_target_claims', 'acquisition_rejections',
      'acquisition_releases', 'acquisition_retirements', native ? 'native_completions' : priorTable]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        throw new TypeError('Request progress ledgers must be initialized first');
      }
    }
  } catch (error) { db.close(); throw error; }
  // Only the live association can supersede a terminal recognition event.
  // This is presentation evidence. Neither a rescan nor a match is playback.
  const hasRecognition = db.prepare(`SELECT count(*) AS n FROM sqlite_master
    WHERE type='table' AND name IN ('shoko_rescan_files','shoko_inventory_files','shoko_inventory_pairs')`);
  let recognition;
  function publishedStages(requestIds, playable = []) {
    const stages = new Map();
    if (!legacy || !requestIds.length || !pureMode || (!recognition && hasRecognition.get().n !== 3)) return stages;
    recognition ??= db.prepare(`SELECT a.request_id req,c.episode_id ep,
        max(CASE WHEN i.state='linked' AND e.episode_id IS NOT NULL THEN 1
          WHEN f.status='unresolved' OR i.state='linked' THEN 3
          WHEN f.status='linked' AND i.file_id IS NULL THEN 1
          ELSE 2 END) stage
      FROM acquisition_attempts a JOIN acquisition_target_claims c
        ON c.attempt_id=a.id AND c.active=1
      JOIN pure_move_intents m ON m.attempt_id=a.id AND m.status='published_observed'
      JOIN json_each(m.manifest_json,'$.files') b
      JOIN shoko_rescan_files f ON f.attempt_id=a.id AND f.file_name=json_extract(b.value,'$.name')
      LEFT JOIN shoko_inventory_files i ON i.file_id=f.file_id
      LEFT JOIN shoko_inventory_pairs e ON e.file_id=f.file_id
        AND e.anidb_id=c.anidb_id AND e.episode_id=c.episode_id
      WHERE a.request_id IN (SELECT value FROM json_each(?))
        AND c.episode_id NOT IN (SELECT value FROM json_each(?))
        AND c.episode_id IN (SELECT value FROM json_each(b.value,'$.episodeIds'))
      GROUP BY a.request_id,c.episode_id`);
    for (const row of recognition.all(JSON.stringify(requestIds), JSON.stringify(playable))) {
      stages.set(row.req+':'+row.ep,row.stage);
    }
    return stages;
  }
  const stageNames = [null,'import_unverified','identifying','identification_review'];
  const request = db.prepare(`SELECT r.id,COUNT(rt.target_id) AS target_count
    FROM requests r LEFT JOIN request_targets rt ON rt.request_id=r.id
    WHERE r.id=? GROUP BY r.id`);
  // Aggregate current ownership in SQL. Retained retries remain in the journal,
  // but neither an old-history prefix nor an arbitrary active-row cap hides work.
  // Only a bound selected bonus can borrow its carrier's transfer. Never
  // match an unrelated request by title, torrent hash or episode alone.
  // Acquisition-disabled installations can read unmigrated journals.
  const hasBindings = db.prepare('PRAGMA table_info(request_group_extras)').all()
    .some(c=>c.name==='pack_attempt_id') &&
    db.prepare('PRAGMA table_info(request_groups)').all().some(c=>c.name==='pack_state') &&
    db.prepare('PRAGMA table_info(acquisition_bonus_files)').all().some(c=>c.name==='excluded_before_start');
  const sharedAttempt = (req, ep) => !hasBindings ? 'NULL' : `(SELECT e.pack_attempt_id FROM request_group_extras e
    JOIN request_groups g ON g.id=e.group_id AND g.pack_state='bound'
    JOIN acquisition_bonus_files b ON b.attempt_id=e.pack_attempt_id
      AND b.anidb_id=e.anidb_id AND b.episode_id=e.episode_id
      AND b.active=1 AND b.excluded_before_start=0
    WHERE e.request_id=${req} AND e.episode_id=${ep} LIMIT 1)`;
  const shared = hasBindings && db.prepare(`SELECT attempt_id FROM (
    SELECT ${sharedAttempt('rt.request_id','target.episode_id')} AS attempt_id
    FROM request_targets rt JOIN targets target ON target.id=rt.target_id
    WHERE rt.request_id=? AND target.episode_id NOT IN (SELECT value FROM json_each(?)))
    WHERE attempt_id IS NOT NULL LIMIT 1`);
  // A member can be waiting on a completed selection owned elsewhere. Share
  // only the wait, and only while every outstanding target is still covered.
  const pendingLibrary = native && db.prepare(`
    SELECT COUNT(*)>0 AND COUNT(*)=COUNT(n.attempt_id) AS waiting
    FROM request_targets rt JOIN targets t ON t.id=rt.target_id
    LEFT JOIN acquisition_target_claims c ON c.anidb_id=t.anidb_id
      AND c.episode_id=t.episode_id AND c.active=1
    LEFT JOIN native_completions n ON n.attempt_id=c.attempt_id
      AND NOT EXISTS(SELECT 1 FROM acquisition_rejections j WHERE j.attempt_id=c.attempt_id)
      AND NOT EXISTS(SELECT 1 FROM acquisition_releases x WHERE x.attempt_id=c.attempt_id)
      AND NOT EXISTS(SELECT 1 FROM acquisition_retirements r WHERE r.attempt_id=c.attempt_id)
    WHERE rt.request_id=? AND t.episode_id NOT IN (SELECT value FROM json_each(?))`);
  const attempts = db.prepare(`WITH active_attempts AS (
    SELECT a.id AS attempt_id,a.status,
      ${hasBindings ? `EXISTS(SELECT 1 FROM request_group_extras e JOIN acquisition_bonus_files b
        ON b.attempt_id=e.pack_attempt_id AND b.anidb_id=e.anidb_id AND b.episode_id=e.episode_id
        WHERE e.pack_attempt_id=a.id AND b.active=1 AND b.excluded_before_start=0)` : '0'} AS shared,
      CASE WHEN a.id=? THEN 1 ELSE (SELECT COUNT(*) FROM acquisition_target_claims c
        WHERE c.attempt_id=a.id AND c.active=1) END AS claimed_count,
      s.status AS start_status,h.status AS handoff_status,
      EXISTS(SELECT 1 FROM acquisition_target_claims c
        WHERE c.attempt_id=a.id AND c.active=1 AND
          c.episode_id NOT IN (SELECT value FROM json_each(?))) AS pending
    FROM acquisition_attempts a
    LEFT JOIN acquisition_starts s ON s.attempt_id=a.id
    LEFT JOIN ${handoffTable} h ON h.attempt_id=a.id
    LEFT JOIN acquisition_rejections j ON j.attempt_id=a.id
    LEFT JOIN acquisition_releases x ON x.attempt_id=a.id
    LEFT JOIN acquisition_retirements t ON t.attempt_id=a.id
    WHERE (a.request_id=? OR a.id=?) AND j.attempt_id IS NULL AND x.attempt_id IS NULL
      AND t.attempt_id IS NULL AND EXISTS(SELECT 1
        FROM acquisition_target_claims c WHERE c.attempt_id=a.id AND c.active=1)
  ) SELECT COUNT(*) AS active_count,MAX(shared AND pending) AS shared_transfer,
    COALESCE(SUM(CASE WHEN handoff_status IS NOT NULL THEN claimed_count ELSE 0 END),0) AS private_targets,
    COALESCE(SUM(CASE WHEN pending AND handoff_status IS NOT NULL THEN claimed_count ELSE 0 END),0) AS pending_private_targets,
    COALESCE(SUM(pending),0) AS pending_count,
    COALESCE(MAX(pending AND handoff_status='download_complete'),0) AS native_pending,
    COALESCE(MAX(pending AND handoff_status<>'prepared'),0) AS pending_published,
    COALESCE(MAX(pending AND start_status IS NOT NULL),0) AS pending_started,
    COALESCE(MAX(pending AND status='torrent_observed'),0) AS pending_observed,
    COALESCE(MAX(pending AND status='dispatch_unknown'),0) AS pending_dispatch,
    MAX(CASE WHEN pending AND start_status IS NOT NULL THEN attempt_id END) AS latest_started
    FROM active_attempts`);
  const unresolvedRejections = db.prepare(`SELECT 1 FROM acquisition_attempts a
    JOIN acquisition_rejections j ON j.attempt_id=a.id
    LEFT JOIN acquisition_retirements t ON t.attempt_id=a.id
    WHERE a.request_id=? AND t.attempt_id IS NULL LIMIT 1`);
  const hasAcquisitionChecks = db.prepare(`SELECT 1 FROM sqlite_master
    WHERE type='table' AND name='acquisition_request_checks'`);
  const hasSuspensions = db.prepare(`SELECT 1 FROM sqlite_master
    WHERE type='table' AND name='acquisition_request_suspensions'`);
  const hasCompletionChecks = db.prepare(`SELECT 1 FROM sqlite_master
    WHERE type='table' AND name='${completionTable}'`);
  const hasPublishChecks = db.prepare(`SELECT 1 FROM sqlite_master
    WHERE type='table' AND name='${publishTable}'`);
  let interruptedRequest;
  let recoveryHoldColumn = false;
  let scheduledRetry;
  let inconclusiveFileCheck;
  let transferCheck;
  let activeCompletionCheck;
  let activeRequestCheck;
  let activePublishHold;
  const authRetryReason = (reason) => ['provider_http_403',
    'authentication_backoff', 'authentication_unavailable'].includes(reason);
  let suspensionCheck;
  const waitingForOwner = (requestId) => {
    // Acquisition can be enabled after this read-only progress connection
    // opens, so discover the optional table on each read until it exists.
    if (!suspensionCheck) {
      if (!hasSuspensions.get()) return false;
      suspensionCheck = db.prepare(`SELECT 1
        FROM acquisition_request_suspensions WHERE request_id=?`);
    }
    return Boolean(suspensionCheck.get(requestId));
  };
  const recentTransfer = (requestId, sharedId, availableIds) => {
    if (!transferCheck) {
      if (!hasCompletionChecks.get() ||
          !db.prepare(`PRAGMA table_info(${completionTable})`).all()
            .some((column) => column.name === 'progress_bp')) return null;
      transferCheck = db.prepare(`SELECT c.progress_bp AS progressBasisPoints,
          c.eta_sec AS etaSeconds,c.speed_bps AS speedBytesPerSecond,
          c.transfer_state AS transferState,
          c.checked_ms AS observedMs
        FROM ${completionTable} c
        JOIN acquisition_attempts a ON a.id=c.attempt_id
        JOIN acquisition_starts s ON s.attempt_id=a.id
        LEFT JOIN ${handoffTable} h ON h.attempt_id=a.id
        LEFT JOIN acquisition_rejections j ON j.attempt_id=a.id
        LEFT JOIN acquisition_retirements t ON t.attempt_id=a.id
        LEFT JOIN acquisition_releases x ON x.attempt_id=a.id
        LEFT JOIN acquisition_stall_retirement_intents si ON si.attempt_id=a.id
        WHERE (a.request_id=? OR a.id=?) AND a.status='torrent_observed'
          AND c.state='held' AND c.reason='incomplete'
          AND c.progress_bp IS NOT NULL
          AND c.checked_ms>? AND c.checked_ms<=?
          AND h.attempt_id IS NULL AND j.attempt_id IS NULL
          AND t.attempt_id IS NULL AND x.attempt_id IS NULL
          AND si.attempt_id IS NULL
          AND EXISTS (SELECT 1 FROM acquisition_target_claims live
            WHERE live.attempt_id=a.id AND live.active=1 AND live.episode_id NOT IN (SELECT value FROM json_each(?)))
        ORDER BY c.checked_ms DESC,a.id DESC LIMIT 1`);
    }
    const checkedMs = now();
    if (!Number.isSafeInteger(checkedMs) || checkedMs < 0) return null;
    const row = transferCheck.get(requestId, sharedId, checkedMs - 15 * 60_000,
      checkedMs, availableIds);
    return row ? { ...row } : null;
  };
  const fileIdentityState = (requestId, sharedId, availableIds) => {
    if (!inconclusiveFileCheck) {
      if (!hasCompletionChecks.get()) return null;
      inconclusiveFileCheck = db.prepare(`SELECT COUNT(*) AS count,COALESCE(MAX(si.attempt_id IS NULL),0) AS retrying
        FROM ${completionTable} c
        JOIN acquisition_attempts a ON a.id=c.attempt_id
        JOIN acquisition_starts s ON s.attempt_id=a.id
        LEFT JOIN ${handoffTable} h ON h.attempt_id=a.id
        LEFT JOIN acquisition_rejections j ON j.attempt_id=a.id
        LEFT JOIN acquisition_retirements t ON t.attempt_id=a.id
        LEFT JOIN acquisition_releases x ON x.attempt_id=a.id
        LEFT JOIN acquisition_stall_retirement_intents si ON si.attempt_id=a.id
        WHERE (a.request_id=? OR a.id=?) AND a.status='torrent_observed'
          AND c.state='held' AND c.reason='file_lookup_inconclusive'
          AND c.next_due_ms IS NOT NULL AND h.attempt_id IS NULL
          AND j.attempt_id IS NULL AND t.attempt_id IS NULL
          AND x.attempt_id IS NULL AND EXISTS (SELECT 1 FROM acquisition_target_claims live
            WHERE live.attempt_id=a.id AND live.active=1 AND live.episode_id NOT IN (SELECT value FROM json_each(?)))`);
    }
    const result = inconclusiveFileCheck.get(requestId,sharedId,availableIds);
    return result.count > 0 ? result.retrying ? 'retrying' : 'retiring' : null;
  };
  const retryScheduled = (requestId) => {
    if (!scheduledRetry) {
      if (!hasAcquisitionChecks.get()) return false;
      scheduledRetry = db.prepare(`SELECT 1 FROM acquisition_request_checks
        WHERE request_id=? AND state='held' AND next_due_ms IS NOT NULL`);
    }
    return Boolean(scheduledRetry.get(requestId));
  };
  const publicationHold = (requestId, availableIdsJson) => {
    if (!activePublishHold) {
      if (!hasPublishChecks.get()) return null;
      activePublishHold = db.prepare(`SELECT CASE
          WHEN c.next_due_ms IS NULL OR (c.reason='manifest_changed' AND c.next_due_ms>=c.checked_ms+86400000) THEN 'import_held'
          WHEN c.reason='extra_identity_unavailable' THEN 'import_identity_waiting'
          ELSE 'import_retrying' END AS progress_state
        FROM acquisition_attempts a
        JOIN ${handoffTable} h ON h.attempt_id=a.id
        JOIN ${publishTable} c ON c.attempt_id=a.id
        LEFT JOIN acquisition_rejections j ON j.attempt_id=a.id
        LEFT JOIN acquisition_retirements t ON t.attempt_id=a.id
        LEFT JOIN acquisition_releases x ON x.attempt_id=a.id
        WHERE a.request_id=? AND c.state='held'
          AND h.status IN ('moving','prepared','publish_unknown')
          AND j.attempt_id IS NULL AND t.attempt_id IS NULL AND x.attempt_id IS NULL
          AND EXISTS (SELECT 1 FROM acquisition_target_claims live
            WHERE live.attempt_id=a.id AND live.active=1
              AND live.episode_id NOT IN (SELECT value FROM json_each(?)))
        ORDER BY c.next_due_ms IS NOT NULL,
          c.reason='extra_identity_unavailable' DESC, a.id DESC LIMIT 1`);
    }
    return activePublishHold.get(requestId, availableIdsJson)?.progress_state ?? null;
  };
  const interrupted = (requestId) => {
    if (!interruptedRequest || !recoveryHoldColumn) {
      if (!hasAcquisitionChecks.get()) return false;
      recoveryHoldColumn = db.prepare('PRAGMA table_info(acquisition_request_checks)').all()
        .some(column => column.name === 'recovery_hold');
      // Disabled acquisition may never open/migrate its queue. Derive the
      // old masked warning read-only from a durable unknown dispatch; do not
      // mistake a live unfinished claim or unsent reservation for recovery.
      const recovery = recoveryHoldColumn ? 'recovery_hold=1' : `state IS NOT NULL AND EXISTS (
        SELECT 1 FROM requests r WHERE r.id=acquisition_request_checks.request_id
          AND r.status='held' AND r.cancelled_ms IS NULL) AND EXISTS (
        SELECT 1 FROM acquisition_attempts a WHERE a.request_id=acquisition_request_checks.request_id
          AND a.status='dispatch_unknown' AND ${pendingRecognitionSql(db, 'a')}
          AND NOT EXISTS (SELECT 1 FROM acquisition_releases x WHERE x.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM acquisition_retirements t WHERE t.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM acquisition_rejections j WHERE j.attempt_id=a.id))`;
      interruptedRequest = db.prepare(`SELECT 1 FROM acquisition_request_checks
        WHERE request_id=? AND ((state='held' AND reason='interrupted_attempt_present') OR (${recovery}))
          AND NOT (EXISTS (SELECT 1 FROM acquisition_attempts a
              WHERE a.request_id=acquisition_request_checks.request_id)
            AND NOT EXISTS (SELECT 1 FROM acquisition_attempts a
              WHERE a.request_id=acquisition_request_checks.request_id
                AND ${unreconciledAttemptSql(db, 'a')}))`);
    }
    return Boolean(interruptedRequest.get(requestId));
  };
  const completedOnce = createRequestCompletionReader(db);
  return {
    // Input comes from the authenticated owner's non-cancelled target list.
    // Read the visible page in one statement. A transfer on one attempt must
    // never lend its state to an unrelated episode in the same request.
    episodeStates(targets) {
      const out = new Map();
      if (!targets.length) return out;
      const search = Boolean(hasAcquisitionChecks.get());
      const publish = Boolean(hasPublishChecks.get());
      const transfer = hasCompletionChecks.get() &&
        db.prepare('PRAGMA table_info('+completionTable+')').all().some(c=>c.name==='progress_bp');
      const checked = now();
      const rows = db.prepare(`WITH selected AS (
        SELECT json_extract(value,'$.requestId') req,json_extract(value,'$.episodeId') ep FROM json_each(?)
      ) SELECT req,ep,r.monitor_future,r.watch_closed,a.id attempt,s.status started,h.status handoff,
        ${search ? 'q.reason searched,q.state search_state,q.request_id checked,' : ''}
        ${transfer ? 'd.reason download,d.checked_ms observed,d.progress_bp progress,d.transfer_state transfer,' : ''}
        ${publish ? 'p.attempt_id publishing,p.state publication,p.reason held,p.next_due_ms due,p.detail_reason detail,' : ''}
        ${publish && pureMode ? `EXISTS(SELECT 1 FROM json_each(h.manifest_json,
          '$.files['||coalesce(p.file_index,0)||'].episodeIds') WHERE value=ep
          AND (p.file_index IS NOT NULL OR json_array_length(h.manifest_json,'$.files')=1))` : '0'} exact_file,
        j.attempt_id rejected
        FROM selected JOIN requests r ON r.id=req AND r.cancelled_ms IS NULL
        LEFT JOIN acquisition_target_claims t ON t.anidb_id=r.anidb_id AND t.episode_id=ep AND t.active=1
        LEFT JOIN acquisition_attempts a ON a.id=COALESCE(
          (SELECT own.id FROM acquisition_attempts own WHERE own.id=t.attempt_id AND own.request_id=r.id),
          ${sharedAttempt('r.id','ep')})
        LEFT JOIN acquisition_starts s ON s.attempt_id=a.id
        LEFT JOIN ${handoffTable} h ON h.attempt_id=a.id
        LEFT JOIN acquisition_rejections j ON j.attempt_id=a.id
        LEFT JOIN acquisition_retirements retired ON retired.attempt_id=a.id
        LEFT JOIN acquisition_releases released ON released.attempt_id=a.id
        ${search ? 'LEFT JOIN acquisition_request_checks q ON q.request_id=r.id' : ''}
        ${publish ? 'LEFT JOIN '+publishTable+' p ON p.attempt_id=a.id' : ''}
        ${transfer ? 'LEFT JOIN '+completionTable+' d ON d.attempt_id=a.id' : ''}
        WHERE retired.attempt_id IS NULL AND released.attempt_id IS NULL`).all(JSON.stringify(targets));
      const published = publishedStages([...new Set(rows.filter(row=>row.handoff==='published_observed').map(row=>row.req))]);
      const completions=new Map();
      for (const row of rows) {
        if (row.searched==='request_fully_available') {
          if (!completions.has(row.req)) completions.set(row.req,completedOnce(row.req));
          if (completions.get(row.req)) continue;
        }
        let state = 'saved';
        if (row.rejected || row.publication==='held' && row.due===null) state='review_needed';
        else if (row.publication==='held' && row.held==='extra_identity_unavailable' &&
            row.detail==='registry_no_matching_digest' && row.exact_file) state='import_identity_waiting';
        else if (row.handoff==='download_complete') state='identifying';
        else if (row.handoff==='published_observed') {
          // Historical publication is not a new claim on a missing episode.
          const stage = published.get(row.req+':'+row.ep);
          if (!stage && (!row.monitor_future || row.watch_closed)) continue;
          state=stageNames[stage] ?? 'import_unverified';
        } else if (native && row.handoff) state='review_needed';
        else if (row.handoff==='publish_unknown') state='publishing';
        else if (row.handoff==='prepared' && publish && !row.publishing) state='verification_queued';
        else if (row.handoff) state='private_verification';
        else if (row.download==='transfer_interrupted') state='transfer_interrupted';
        else if (row.started) state=row.download==='incomplete' && row.progress!==null &&
          row.observed<=checked && row.observed>checked-900000 ?
          ({stalled:'waiting_peers',queued:'download_queued',paused:'download_paused'}[row.transfer] ?? 'downloading') : 'download_unverified';
        else if (row.attempt) state='release_preparing';
        else if (row.checked && row.search_state===null) state='searching';
        else if (['no_safe_release','no_release_candidates'].includes(row.searched)) state='waiting_release';
        out.set(row.ep,{requestId:row.req,state});
      }
      return out;
    },
    timing(requestId, availableEpisodeIds = []){
      if (!db.prepare('SELECT 1 FROM requests WHERE id=? AND cancelled_ms IS NULL').get(requestId)
          || completedOnce(requestId)) return null;
      // Compare holds for different outstanding targets by check time. Later
      // pipeline stages win ties, but never override newer work by position.
      let latest = null;
      for(const [table,stage] of [[publishTable,'Publication'],[completionTable,'Download verification'],['start_checks','Download start'],['acquisition_request_checks','Release search']]){
        const columns=db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
        if(!['checked_ms','next_due_ms','state','reason'].every(c=>columns.includes(c)))continue;
        const row=db.prepare(`SELECT c.checked_ms checked,c.next_due_ms next FROM ${table} c
          ${table==='acquisition_request_checks'?`WHERE c.request_id=? AND EXISTS (
            SELECT 1 FROM request_targets rt JOIN targets t ON rt.target_id=t.id
            WHERE rt.request_id=c.request_id AND t.episode_id NOT IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM acquisition_attempts own
                JOIN acquisition_target_claims tc ON tc.attempt_id=own.id
                WHERE own.request_id=c.request_id AND tc.active=1 AND tc.episode_id=t.episode_id))`:`JOIN acquisition_attempts a ON c.attempt_id=a.id WHERE a.request_id=?
            AND NOT EXISTS (SELECT 1 FROM ${handoffTable} h WHERE h.attempt_id=a.id
              AND (h.status<>'prepared' OR ${table===publishTable?0:1}))
            AND NOT EXISTS (SELECT 1 FROM acquisition_retirements t WHERE t.attempt_id=a.id)
            AND NOT EXISTS (SELECT 1 FROM acquisition_releases x WHERE x.attempt_id=a.id)
            AND NOT EXISTS (SELECT 1 FROM acquisition_rejections j WHERE j.attempt_id=a.id)
            AND EXISTS (SELECT 1 FROM acquisition_target_claims claim WHERE claim.attempt_id=a.id
              AND claim.active=1 AND claim.episode_id NOT IN (SELECT value FROM json_each(?)))`}
          AND c.state='held' AND c.reason<>'private_replaced' AND c.checked_ms IS NOT NULL
          ORDER BY c.checked_ms DESC LIMIT 1`).get(requestId,
            JSON.stringify(availableEpisodeIds));
        if(row && (!latest || row.checked>latest.checked))latest={...row,stage};
      }
      return latest;
    },
    read(requestId, { availableEpisodeIds = [] } = {}) {
      if (!Number.isSafeInteger(requestId) || requestId < 1) {
        throw new TypeError('Invalid request ID');
      }
      if(!Array.isArray(availableEpisodeIds)||availableEpisodeIds.some(id=>!Number.isSafeInteger(id)||id<1))throw new TypeError('Invalid available episode IDs');
      const available=new Set(availableEpisodeIds);
      const item = request.get(requestId);
      if (!item) return null;
      const availableIdsJson = JSON.stringify([...available]);
      const sharedId = shared ? shared.get(requestId,availableIdsJson)?.attempt_id ?? null : null;
      const summary = attempts.get(sharedId,availableIdsJson,requestId,sharedId);
      const privateVerifiedTargets = summary.private_targets;
      const pendingPrivateTargets = summary.pending_private_targets;
      const interruptedCheck = interrupted(requestId);
      const rejectedNeedsReview = Boolean(unresolvedRejections.get(requestId));
      const ownerReviewPending = waitingForOwner(requestId);
      const publishHold = pendingPrivateTargets > 0 ? publicationHold(requestId, availableIdsJson) : null;
      const reviewRequired = ownerReviewPending || interruptedCheck ||
        rejectedNeedsReview || publishHold === 'import_held';
      const identityState = summary.pending_started
        ? fileIdentityState(requestId,sharedId,availableIdsJson) : null;
      let state = 'saved';
      if (rejectedNeedsReview) state = 'review_needed';
      else if (interruptedCheck) state = 'request_interrupted';
      else if (ownerReviewPending) state = 'owner_review_pending';
      else if (summary.native_pending && !summary.pending_started) state='identifying';
      else if (native && pendingPrivateTargets && !summary.pending_published && !summary.pending_started) state='review_needed';
      else if (publishHold) state = publishHold;
      else if (pendingPrivateTargets > 0) {
        const stage = summary.pending_published
          ? Math.max(0,...publishedStages([requestId],availableEpisodeIds).values()) : 0;
        if (summary.native_pending) state='identifying';
        else if (stage) state=stageNames[stage];
        else state = privateVerifiedTargets >= item.target_count &&
          summary.pending_published
          ? 'import_unverified' :
          privateVerifiedTargets >= item.target_count
            ? 'private_copy_recorded' : 'partial_private_copy';
      } else if (summary.pending_started) {
        state = identityState === 'retrying' ? 'release_identity_unverified' :
          identityState === 'retiring' ? 'release_retirement_pending' :
            'download_unverified';
      }
      else if (summary.pending_observed) {
        state = 'torrent_stopped';
      } else if (summary.pending_dispatch) {
        state = retryScheduled(requestId)
          ? 'release_check_retrying' : 'torrent_unverified';
      } else if (summary.pending_count > 0) state = 'release_preparing';
      const transfer = summary.pending_count>0?recentTransfer(requestId,sharedId,availableIdsJson):null;
      let connectionRetrying = false;
      let completionRetrying = false;
      let completionChecking = false;
      const latestStarted = summary.latest_started === null ? null :
        { attempt_id: summary.latest_started };
      if (latestStarted && hasCompletionChecks.get()) {
        activeCompletionCheck ??= db.prepare(`SELECT state,reason
          FROM ${completionTable} WHERE attempt_id=?`);
        const check = activeCompletionCheck.get(latestStarted.attempt_id);
        if (check?.reason === 'transfer_interrupted' && state==='download_unverified') state='transfer_interrupted';
        completionRetrying = check?.reason === 'interrupted_retry';
        completionChecking = check?.state === null;
        connectionRetrying = authRetryReason(check?.reason);
      }
      if (!activeRequestCheck && hasAcquisitionChecks.get()) {
        const offset = db.prepare('PRAGMA table_info(acquisition_request_checks)').all()
          .some(column=>column.name==='candidate_offset') ? 'candidate_offset' : '0';
        activeRequestCheck = db.prepare(`SELECT reason, ${offset} AS position FROM acquisition_request_checks
          WHERE request_id=? AND state='held'`);
      }
      const check = activeRequestCheck?.get(requestId);
      if (!completionRetrying && !completionChecking && !connectionRetrying)
        connectionRetrying = authRetryReason(check?.reason);
      const requestCheck = check?.reason==='no_safe_release' && check.position>0 ? 'search_continues' : check?.reason;
      const searchStage = ['release_search_unavailable','release_search_incomplete'].includes(requestCheck) ? 'interrupted' :
        requestCheck==='release_preflight_unavailable' ? 'retry' :
        ['search_continues','season_pack_search_pending','season_pack_scan_complete','season_pack_uncertain_complete'].includes(requestCheck)
          ? 'searching' : null;
      // A season can have both a private import and different, unclaimed
      // episodes. Offer recovery only for the latter after search exhaustion.
      const recovery = !reviewRequired && available.size < item.target_count &&
        ['no_safe_release','no_release_candidates','stalled_alternatives_exhausted','release_selection_pending','transfer_in_progress','stall_import_unverified','stall_predecessor_changed'].includes(requestCheck)
        ? readManualRecovery(db,requestId,now()) : null;
      const manualEpisodeIds = recovery?.eligible.filter(id=>!available.has(id)) ?? [];
      const exhausted = manualEpisodeIds.length && (recovery?.exhausted || requestCheck==='release_selection_pending') &&
        (!recovery.stalledAttempt || manualEpisodeIds.length===recovery.eligible.length);
      // Report only bounded categories from the last completed search. An
      // older zero-seeder reason covered missing counts as well, so require
      // the recorded count instead of assuming that it meant zero.
      const supply = new Set();
      if (requestCheck==='no_safe_release' &&
          db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_candidate_decisions'").get()) {
        const decisions = db.prepare(`SELECT d.stage,d.outcome,json_extract(d.details_json,'$[0]') count
          FROM acquisition_candidate_decisions d JOIN acquisition_request_checks c ON c.request_id=d.request_id
          WHERE d.request_id=? AND d.stage IN ('policy','title','inspection')
            AND d.id>(SELECT max(id) FROM acquisition_candidate_decisions WHERE request_id=d.request_id AND stage='search')
            AND d.checked_ms BETWEEN c.checked_ms-300000 AND c.checked_ms
          ORDER BY d.id DESC LIMIT 100`).all(requestId);
        for (const {outcome,stage,count} of decisions) {
          if (stage==='policy' && outcome==='no_reported_seeders') supply.add(count===0?'zero':'unknown');
          else if (outcome==='insufficient_seeders') supply.add('low');
          else if (outcome==='seeders_unknown') supply.add('unknown');
          else if (outcome==='outside_quality_profile') supply.add('quality');
          else if (['incompatible_audio','english_dub_only','no_english_subtitles'].includes(outcome)) supply.add('language');
          else if (['release_title_mismatch','related_installment_mismatch'].includes(outcome)) supply.add('installment');
          else if (outcome.startsWith('ambiguous_')) supply.add('ambiguous');
          else if (outcome==='blocked_release_group') supply.add('policy');
          else if (outcome!=='preflight') supply.add('verification');
        }
      }
      const storageWait=['storage_low','storage_unavailable'].includes(requestCheck)||
        state==='torrent_stopped'&&db.prepare("SELECT 1 FROM sqlite_master WHERE name='start_checks'").get()&&
        db.prepare("SELECT 1 FROM start_checks c JOIN acquisition_attempts a ON a.id=c.attempt_id WHERE a.request_id=? AND c.state='held' AND c.reason IN ('storage_low','storage_unavailable') LIMIT 1").get(requestId);
      let comparison;
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_candidate_decisions'").get()) {
        const row=db.prepare(`SELECT details_json FROM acquisition_candidate_decisions
          WHERE request_id=? AND stage='submit' AND outcome='stopped_observed'
            AND json_extract(details_json,'$[1]')=(SELECT max(a.id) FROM acquisition_attempts a
              WHERE a.request_id=acquisition_candidate_decisions.request_id)
          ORDER BY id DESC LIMIT 1`).get(requestId);
        if(row) comparison=decodePackComparison(JSON.parse(row.details_json).slice(5));
      }
      return { state, targetCount: item.target_count,...(comparison?{comparison}:{}),...(storageWait?{storageWait:true}:{}),
        privateVerifiedTargets, activeAttempts: summary.active_count,
        reviewRequired:reviewRequired || state==='identification_review', publicAvailability: 'unverified',
        ...(state==='saved' && requestCheck==='awaiting_availability_evidence' &&
          pendingLibrary && pendingLibrary.get(requestId,availableIdsJson).waiting ? {awaitingLibrary:true} : {}),
        ...(state==='saved' && requestCheck==='transfer_in_progress' &&
          recovery?.owned?.some(id=>!available.has(id)) ? {alreadyAcquiring:true} : {}),
        ...(state==='saved' && searchStage && available.size<item.target_count ? {searchStage} : {}),
        ...(supply.size ? {supply:[...supply]} : {}),
        ...(requestCheck==='stall_import_unverified'?{stallWait:'import'}:
          requestCheck==='stall_predecessor_changed'?{stallWait:'transfer'}:{}),
        ...(exhausted ? {manualRecovery:true,manualEpisodeIds,...(recovery.stalledAttempt?{stalledRecovery:true,...(recovery.early?{earlyRecovery:true}:{})}:{})} : {}),
        ...(state==='saved'&&available.size<item.target_count&&hasAcquisitionChecks.get()&&
          ['no_safe_release','no_release_candidates'].includes(requestCheck)?{waitingForRelease:true}:{}),
        ...(state === 'saved' && requestCheck === 'candidate_hash_in_use' ? { releaseConflict: true } : {}),
        ...(state === 'saved' && requestCheck === 'compatible_transfer_pending' ? { waitingForCompatibleTransfer: true } : {}),
        ...(transfer ? { transfer } : {}),
        ...(summary.shared_transfer ? {sharedTransfer:true} : {}),
        ...(connectionRetrying ? { connectionRetrying } : {}),
        ...(completionRetrying ? { completionRetrying } : {}),
        ...(completionChecking ? { completionChecking } : {}),
        ...(state === 'partial_private_copy' && identityState === 'retrying'
          ? { identityCheckPending: true } : {}),
        ...(state === 'partial_private_copy' && identityState === 'retiring'
          ? { identityRetirementPending: true } : {}),
        ...(completedOnce(requestId) ? { oneTimeAcquisitionComplete: true } : {}) };
    },
    close() { db.close(); },
  };
}
