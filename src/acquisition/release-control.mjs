import { readManualRecovery, recoveryCovers } from '../requests/manual-recovery.mjs';
import { hasBoundSharedChoiceForChild, readPackOwnedEpisodeIds } from '../requests/request-group-ledger.mjs';
import { selectMissingFiles } from './select-missing-files.mjs';
import { durableControl, canonicalReleaseGuid, rememberLegacyControl } from './durable-release-candidate.mjs';
import { initializePreferredReleases, validReleasePreference } from './preferred-release.mjs';
import { parsePartialDate } from '../catalogue/infer-release-state.mjs';
import { hasReservationPackBinding, isProvablyUnsentReservation } from './unsent-reservation.mjs';
import { releaseSupersededManualReservations } from './manual-continuation-releases.mjs';

export function hasFutureOnlyConsent(control) {
  // v361 saved an explicit empty exclusion list for caught-up watches.
  return control?.futureOnlyExcludedEpisodeIds !== undefined || control?.futureOnlyOptedInOn !== undefined;
}

export function needsFutureOnlyReconfirmation(control) {
  return control?.mode === 'auto' && control.phase === 'consumed' &&
    hasFutureOnlyConsent(control) && !parsePartialDate(control.futureOnlyOptedInOn, true);
}

export function futureOnlyExcludedTargets(control, detail, episodeIds, today) {
  const cutoff = control.futureOnlyOptedInOn;
  if (!parsePartialDate(cutoff, true) || !parsePartialDate(today, true) ||
      detail?.state !== 'details' || detail.kind !== 'series' || detail.complete !== true) return episodeIds;
  const excluded = new Set(control.futureOnlyExcludedEpisodeIds);
  const dates = new Map(detail.episodes.filter(episode => episode.type === 'Episode')
    .map(episode => [episode.id, parsePartialDate(episode.airDate, true)?.first]));
  return episodeIds.filter(id => {
    const date = dates.get(id);
    return excluded.has(id) || !date || date <= cutoff || date > today;
  });
}

export function futureOnlyDispatchHold(control, episodeIds, evidence) {
  if (!hasFutureOnlyConsent(control)) return null;
  if (!parsePartialDate(control.futureOnlyOptedInOn, true) ||
      !Array.isArray(control.futureOnlyExcludedEpisodeIds) || !episodeIds.length ||
      control.futureOnlyExcludedEpisodeIds?.some(id => episodeIds.includes(id)) ||
      evidence?.revision !== control.revision || !Array.isArray(evidence.episodeIds) ||
      episodeIds.length !== evidence.episodeIds.length ||
      episodeIds.some(id => !evidence.episodeIds.includes(id))) return 'release_selection_pending';
  return null;
}

function normalizeReleaseControl(control) {
  // Old consumption overwrote Manual mode. Before choiceRevision existed,
  // only filtered Manual results enabled UHD; Auto searched without filters.
  // An explicit switch to Auto cleared the selection and its Manual receipt.
  const legacyManual = control?.mode === 'auto' && control.phase === 'consumed' &&
    validSelection(control.selection) && Number.isSafeInteger(control.revision) && control.revision > 0 &&
    (Number.isSafeInteger(control.choiceRevision) && control.choiceRevision > 0 &&
      control.choiceRevision < control.revision || control.choiceRevision === undefined &&
      control.selection.candidate.selectionPolicy?.allowUhd === true);
  return durableControl(legacyManual
    ? { ...control, mode: 'manual', revision: control.revision + 1 } : control);
}
// Private request-local intent, not an alternative download pipeline. Call
// reservationGate inside the acquisition transaction so a stale worker cannot
// race a newly saved manual choice.
export function initializeReleaseControl(db) {
  if (!db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'release_control')) {
    db.exec('ALTER TABLE requests ADD COLUMN release_control TEXT');
  }
  initializePreferredReleases(db);
  // Idempotent in-place upgrade of saved identity, never candidate discovery.
  // CAS preserves a simultaneous selection write on another connection.
  for(const row of db.prepare(`SELECT id,release_control FROM requests WHERE release_control IS NOT NULL`).all()) {
    let parsed;try{parsed=JSON.parse(row.release_control);}catch{continue;}
    rememberLegacyControl(db,parsed);
    const clean=JSON.stringify(normalizeReleaseControl(parsed));
    if(clean!==row.release_control)db.prepare('UPDATE requests SET release_control=? WHERE id=? AND release_control=?').run(clean,row.id,row.release_control);
  }
}
export function sameReleaseFiles(left,right) {
  const normalize=files=>{
    if(!Array.isArray(files)||!files.length||files.some(f=>typeof f?.name!=='string'||
      !Number.isSafeInteger(f.size)||f.size<1||!Array.isArray(f.episodeIds)||!f.episodeIds.length))return null;
    if(new Set(files.map(f=>f.name)).size!==files.length)return null;
    return files.map(f=>({name:f.name,size:f.size,episodeIds:[...f.episodeIds].sort((a,b)=>a-b),
      registeredEd2k:f.registeredEd2k}))
      .sort((a,b)=>a.name.localeCompare(b.name));
  };
  const a=normalize(left),b=normalize(right);
  return a!==null&&b!==null&&JSON.stringify(a)===JSON.stringify(b);
}
function hasStalePackScope(db, id, control) {
  const previews = [control.selection?.preview, control.proposal?.registered?.preview,
    control.proposal?.better?.preview].filter(preview => preview?.packOwnedEpisodeIds !== undefined);
  if (!previews.length) return false;
  const currentScope = JSON.stringify(readPackOwnedEpisodeIds(db, id));
  return previews.some(preview => JSON.stringify(preview.packOwnedEpisodeIds) !== currentScope);
}

export function readReleaseControl(db, id, nowMs) {
  const raw = db.prepare('SELECT release_control FROM requests WHERE id=?').get(id)?.release_control;
  if (!raw) return {mode:'auto',phase:'consumed',revision:0};
  const parsed = JSON.parse(raw);
  rememberLegacyControl(db,parsed);
  const control = normalizeReleaseControl(parsed);
  const clean = JSON.stringify(control);
  if (clean !== raw) {
    db.prepare('UPDATE requests SET release_control=? WHERE id=? AND release_control=?').run(clean,id,raw);
    return readReleaseControl(db,id,nowMs);
  }
  if (hasStalePackScope(db, id, control) && !hasBoundSharedChoiceForChild(db, id) &&
      (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_target_claims'").get() ||
      !db.prepare(`SELECT 1 FROM acquisition_target_claims c JOIN acquisition_attempts a ON a.id=c.attempt_id
        WHERE a.request_id=? AND c.active=1 LIMIT 1`).get(id))) {
    // A change in pack ownership invalidates this unsent choice. Manual
    // mode requires a new choice and Auto resumes its ordinary search.
    const mode = control.resumeAuto ? 'auto' : control.mode;
    const next = { mode, phase: mode === 'manual' ? 'selecting' : 'consumed',
      revision: control.revision + 1, ...(control.preference === undefined ? {} : { preference: control.preference }) };
    db.prepare('UPDATE requests SET release_control=? WHERE id=? AND release_control=?')
      .run(JSON.stringify(next), id, raw);
    return readReleaseControl(db, id, nowMs);
  }
  if (control.mode === 'auto' && control.expiresMs <= nowMs &&
      ['proposal','selecting'].includes(control.phase)) {
    const next = {mode:'auto',phase:control.proposal ? 'chosen' : 'consumed',
      revision:control.revision+1,
      ...(control.preference!==undefined?{preference:control.preference}:{}),
      ...(control.proposal ? {selection:control.proposal.registered} : {})};
    db.prepare('UPDATE requests SET release_control=? WHERE id=? AND release_control=?')
      .run(JSON.stringify(next),id,raw);
    return readReleaseControl(db,id,nowMs);
  }
  return control;
}
export function updateReleaseControl(db,id,revision,next,nowMs) {
  if (!Number.isSafeInteger(id) || id<1 || !Number.isSafeInteger(revision) || revision<0 ||
      !Number.isSafeInteger(nowMs) || nowMs<0 || !['auto','manual'].includes(next?.mode) ||
      !['selecting','chosen','proposal','consumed'].includes(next?.phase) ||
      (next.preference!==undefined&&!validReleasePreference(next.preference)) ||
      (next.futureOnlyOptedInOn !== undefined &&
        (!parsePartialDate(next.futureOnlyOptedInOn, true) || next.futureOnlyExcludedEpisodeIds === undefined)) ||
      (next.futureOnlyExcludedEpisodeIds !== undefined &&
        (next.mode !== 'auto' || next.phase !== 'consumed' ||
          !Array.isArray(next.futureOnlyExcludedEpisodeIds) ||
          next.futureOnlyExcludedEpisodeIds.length > 2_000 ||
          new Set(next.futureOnlyExcludedEpisodeIds).size !== next.futureOnlyExcludedEpisodeIds.length ||
          next.futureOnlyExcludedEpisodeIds.some(id => !Number.isSafeInteger(id) || id < 1))) ||
      (next.phase==='chosen' && !validSelection(next.selection)) ||
      (next.phase==='proposal' && (!validSelection(next.proposal?.registered) ||
        !validSelection(next.proposal?.better))) ||
      (['selecting','proposal'].includes(next.phase) && next.mode==='auto' &&
        (!Number.isSafeInteger(next.expiresMs) || next.expiresMs<=nowMs || next.expiresMs>nowMs+300_000))) {
    return {state:'held',reason:'invalid_release_selection'};
  }
  const current=readReleaseControl(db,id,nowMs);
  if (current.revision === revision && current.mode === 'manual' && hasBoundSharedChoiceForChild(db, id)) {
    return { state: 'held', reason: 'release_already_processing' };
  }
  if (current.revision!==revision || hasStalePackScope(db, id, next))
    return {state:'held',reason:'stale_release_selection'};
  const row=db.prepare('SELECT cancelled_ms,release_control FROM requests WHERE id=?').get(id);
  if (!row || row.cancelled_ms!==null) return {state:'held',reason:'request_missing'};
  // Sent and bound-group choices stay fenced. A new Manual selection releases
  // a proven-unsent reservation only when their episode scopes do not overlap.
  const selectedTargets=next.selection?.preview?.episodeIds??[];
  const recovery = next.resumeAuto ? readManualRecovery(db,id,nowMs) : null;
  if (next.resumeAuto && (current.mode!=='auto' || current.phase!=='consumed' ||
      hasFutureOnlyConsent(current) || next.mode!=='manual' || next.phase!=='chosen' ||
      !recovery?.exhausted || next.stalledAttempt!==recovery.stalledAttempt ||
      next.stalledSince!==recovery.stalledSince || !recoveryCovers(recovery,selectedTargets,next.selection.preview.torrentHash))) {
    return {state:'held',reason:'stale_release_selection'};
  }
  const permission=current.mode==='manual' && current.phase==='selecting' && next.mode==='manual' &&
    next.phase==='chosen' && selectedTargets.length===1 &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='private_recovery_approvals'").get() &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='pure_move_publish_checks'").get() &&
    db.prepare(`SELECT ok.attempt_id,ok.version FROM private_recovery_approvals ok
      JOIN acquisition_attempts a ON a.id=ok.attempt_id JOIN pure_move_publish_checks c
      ON c.attempt_id=a.id AND c.version=ok.version AND c.state='held'
      JOIN pure_move_intents p ON p.attempt_id=a.id AND p.status='prepared'
      WHERE a.request_id=? AND ok.episode_id=? AND ok.control=? AND c.reason IN ('manifest_changed','extra_identity_unavailable')`)
      .get(id,selectedTargets[0],row.release_control);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_target_claims'").get() &&
      db.prepare(`SELECT c.episode_id,a.* FROM acquisition_target_claims c JOIN acquisition_attempts a ON a.id=c.attempt_id
        WHERE a.request_id=? AND c.active=1`).all(id).some(row=>
          row.status === 'torrent_observed' ? selectedTargets.includes(row.episode_id) && permission?.attempt_id!==row.id && recovery?.stalledAttempt!==row.id :
            !isProvablyUnsentReservation(db, row, nowMs) || hasReservationPackBinding(db, row.id))) {
    return {state:'held',reason:'release_already_processing'};
  }
  rememberLegacyControl(db,next);
  const value={...durableControl(next),...(next.preference===undefined&&current.preference!==undefined?{preference:current.preference}:{}),revision:revision+1};
  // The control revision also changes for preferences. Keep the exact
  // Manual save revision so a preference edit cannot wake legacy recovery.
  if (next.mode==='manual' && next.phase==='chosen') {
    value.choiceRevision=revision+1;
    value.chosenAtMs=nowMs;
  }
  const changed=db.prepare('UPDATE requests SET release_control=? WHERE id=? AND release_control IS ?')
    .run(JSON.stringify(value),id,row.release_control).changes;
  if(changed && recovery?.stalledAttempt && recovery.early &&
     db.prepare("UPDATE stall_recovery SET state='manual' WHERE attempt_id=? AND state='watch' AND first_ms=?")
       .run(recovery.stalledAttempt,recovery.stalledSince).changes!==1)throw Error('Stall changed');
  if(changed&&permission)db.prepare('UPDATE private_recovery_approvals SET control=? WHERE attempt_id=? AND version=?')
    .run(JSON.stringify(value),permission.attempt_id,permission.version);
  if (changed) releaseSupersededManualReservations(db, id, value, nowMs);
  return changed ? {state:'updated',control:value} : {state:'held',reason:'stale_release_selection'};
}
export function updateReleasePreference(db,id,revision,preference,nowMs) {
  if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(revision)||revision<0||
      !Number.isSafeInteger(nowMs)||nowMs<0||!validReleasePreference(preference))return {state:'held',reason:'invalid_release_preference'};
  const row=db.prepare('SELECT cancelled_ms,release_control FROM requests WHERE id=?').get(id);
  if(!row||row.cancelled_ms!==null)return {state:'held',reason:'request_missing'};
  const current=readReleaseControl(db,id,nowMs);
  if(current.revision!==revision)return {state:'held',reason:'stale_release_selection'};
  const control={...current,preference,revision:revision+1};
  // A future preference is independent of the already approved release.
  // Advance only exact receipts at the current revision, under this same
  // request transaction. Stale or genuinely changed choices stay invalid.
  if(current.phase==='chosen' && db.prepare("SELECT 1 FROM sqlite_master WHERE name='acquisition_release_choices'").get()) {
    db.prepare(`UPDATE acquisition_release_choices SET revision=?
      WHERE revision=? AND selection_json=? AND attempt_id IN
        (SELECT id FROM acquisition_attempts WHERE request_id=?)`)
      .run(control.revision,current.revision,JSON.stringify(current.selection),id);
  }
  // A preference-only edit cannot change the owner, selection, or publication
  // check. Advance only an approval bound to the exact control we just read.
  if (current.mode==='manual' && ['selecting','chosen'].includes(current.phase) &&
      db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('private_recovery_approvals','pure_move_publish_checks')").get().n===2) {
    db.prepare(`UPDATE private_recovery_approvals AS ok SET control=?
      WHERE ok.control=? AND EXISTS (
        SELECT 1 FROM acquisition_attempts a
        JOIN pure_move_publish_checks c ON c.attempt_id=a.id AND c.version=ok.version AND c.state='held'
        JOIN pure_move_intents p ON p.attempt_id=a.id AND p.status='prepared'
        JOIN acquisition_target_claims t ON t.attempt_id=a.id AND t.active=1 AND t.episode_id=ok.episode_id
        WHERE a.id=ok.attempt_id AND a.request_id=?)`)
      .run(JSON.stringify(control),JSON.stringify(current),id);
  }
  db.prepare('UPDATE requests SET release_control=? WHERE id=?').run(JSON.stringify(control),id);
  if(preference===null)db.prepare('UPDATE preferred_release_waits SET closed_ms=? WHERE request_id=? AND closed_ms IS NULL AND first_seen_ms<=?').run(nowMs,id,nowMs);
  return {state:'updated',control};
}
function validSelection(s) {
  return typeof s?.candidate?.guid==='string' && s.candidate.guid.length>0 &&
    Number.isSafeInteger(s.candidate.indexerId) && s.candidate.indexerId>0 &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(s.preview?.torrentHash) &&
    Array.isArray(s.preview.episodeIds) && s.preview.episodeIds.length>0 &&
    Array.isArray(s.preview.files) && s.preview.files.length>0;
}
export function releaseReservationGate(db,id,candidate,episodeIds,nowMs,preparedHash,plannedFiles,availableEpisodeIds=[],activeEpisodeIds=[],reservedFiles=[],futureOnlyEvidence) {
  // Old diagnostic databases need no migration just to read their attempts.
  if (!db.prepare('PRAGMA table_info(requests)').all().some(c=>c.name==='release_control')) return null;
  const control=readReleaseControl(db,id,nowMs);
  if (['selecting','proposal'].includes(control.phase) ||
      control.mode === 'manual' && control.phase === 'consumed') return 'release_selection_pending';
  const futureOnlyHold = futureOnlyDispatchHold(control, episodeIds, futureOnlyEvidence);
  if (futureOnlyHold) return futureOnlyHold;
  if (control.phase!=='chosen') return null;
  const s=control.selection;
  // reserve has checked active exclusions against title-scoped live claims
  // inside this transaction. Keep them separate from public availability.
  const remaining=selectMissingFiles(s.preview.files,s.preview.episodeIds,[...new Set([...availableEpisodeIds,...activeEpisodeIds])]);
  // A previous unsent reservation already passed this consent gate. Its exact
  // persisted physical subset can resume after an excluded attempt retires;
  // it is neither new public proof nor permission to expand that selection.
  const reservedRemaining=reservedFiles.length ? selectMissingFiles(s.preview.files,s.preview.episodeIds,
    s.preview.episodeIds.filter(id=>!episodeIds.includes(id))) : null;
  const acceptedFiles=sameReleaseFiles(plannedFiles,s.preview.files) ||
    remaining.state==='missing_files' && sameReleaseFiles(plannedFiles,remaining.files) &&
    JSON.stringify([...episodeIds].sort((a,b)=>a-b))===JSON.stringify(remaining.episodeIds) ||
    reservedRemaining?.state==='missing_files' && sameReleaseFiles(plannedFiles,reservedFiles) &&
    sameReleaseFiles(plannedFiles,reservedRemaining.files) &&
    JSON.stringify([...episodeIds].sort((a,b)=>a-b))===JSON.stringify(reservedRemaining.episodeIds);
  if (s.candidate.indexerId!==candidate.indexerId || canonicalReleaseGuid(s.candidate.guid,s.candidate.indexerId)!==canonicalReleaseGuid(candidate.guid,candidate.indexerId) ||
      s.candidate.title!==candidate.title || s.candidate.size!==candidate.size ||
      episodeIds.some(id=>!s.preview.episodeIds.includes(id)) ||
      preparedHash?.toLowerCase()!==s.preview.torrentHash ||
      !acceptedFiles) return 'release_choice_changed';
  return null;
}
