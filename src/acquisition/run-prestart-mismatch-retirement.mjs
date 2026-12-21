import { deletePrestartMismatchTorrent } from './delete-prestart-mismatch-torrent.mjs';
import { retirePrestartMismatchAbsent } from './retire-prestart-mismatch-absent.mjs';

import { heldReporter } from '../runtime/held-diagnostics.mjs';
const held = (reason) => ({ state: 'held', reason });
const heldAfter = heldReporter('acquisition/run-prestart-mismatch-retirement');

// An operator release or freshly satisfied bound pack can authorize this
// operation. An uncertain delete is reconciled without sending it again.
export async function runPrestartMismatchRetirement({ ledger, attemptId, hash,
  baseUrl, stagingRoot, saveRoot, verifyStagingRoot, sessionGate,
  authorizeAction, fetchImpl, satisfiedPack, preserveRegistration=false,
  now = Date.now, deleteImpl = deletePrestartMismatchTorrent,
  reconcileImpl = retirePrestartMismatchAbsent } = {}) {
  if (!Number.isSafeInteger(attemptId) || attemptId < 1 ||
      typeof hash !== 'string' ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(hash) ||
      typeof ledger?.getAttempt !== 'function' ||
      typeof ledger?.requestPrestartMismatchRetirement !== 'function' ||
      typeof ledger?.getStalledRetirementIntent !== 'function' ||
      typeof ledger?.cancelStalledRetirement !== 'function' ||
      typeof sessionGate?.get !== 'function' ||
      typeof verifyStagingRoot !== 'function' || typeof now !== 'function' ||
      (authorizeAction !== undefined && typeof authorizeAction !== 'function') ||
      typeof deleteImpl !== 'function' || typeof reconcileImpl !== 'function') {
    throw new TypeError('Invalid prestart mismatch retirement operation');
  }
  if (authorizeAction) {
    try { if (authorizeAction() !== true) return held('account_access_changed'); }
    catch { return held('account_access_changed'); }
  }
  const normalizedHash = hash.toLowerCase();
  const attempt = ledger.getAttempt(attemptId);
  if (attempt?.id !== attemptId || attempt.status !== 'torrent_observed' ||
      attempt.expectedHash !== normalizedHash ||
      attempt.torrentHash !== normalizedHash) return held('attempt_mismatch');
  let session, root;
  try {
    session = await sessionGate.get();
    root = await verifyStagingRoot();
  } catch (error) { return heldAfter(error, 'retirement_preflight_unavailable'); }
  if (session?.state !== 'authenticated') return held('provider_unavailable');
  if (root?.state !== 'verified_staging_root') {
    return held('staging_root_unverified');
  }
  let nowMs;
  try { nowMs = now(); }
  catch (error) { return heldAfter(error, 'retirement_clock_unavailable'); }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return held('retirement_clock_unavailable');
  }
  let requested;
  try { requested = ledger.requestPrestartMismatchRetirement({
    attemptId, hash: normalizedHash, nowMs, satisfiedPack }); }
  catch (error) { return heldAfter(error, 'retirement_ledger_unavailable'); }
  if (!['retirement_requested', 'delete_unknown'].includes(requested?.state)) {
    return requested?.state === 'held' ? requested : held('retirement_ledger_unavailable');
  }
  const args = { ledger, attemptId, baseUrl, ...(preserveRegistration?{preserveRegistration:true,now}:{}),
    sessionId: session.sessionId, stagingRoot, saveRoot,
    verifyStagingRoot, nowMs, fetchImpl, authorizeDelete: satisfiedPack
      ? () => now() - satisfiedPack.checkedMs <= 30_000 && (!authorizeAction || authorizeAction())
      : authorizeAction,
    authorizeRetirement: authorizeAction };
  let deletion;
  try { deletion = await deleteImpl(args); }
  catch {
    try {
      if (ledger.getStalledRetirementIntent(attemptId)?.status === 'requested') {
        ledger.cancelStalledRetirement({ attemptId, hash: normalizedHash });
      }
    } catch { /* Keep the claim held if the journal cannot be read. */ }
    return held('delete_observation_unavailable');
  }
  if(preserveRegistration && deletion?.state==='retired_prestart_mismatch')return deletion;
  if (deletion?.state !== 'delete_unknown') {
    if (requested.state === 'retirement_requested' && deletion?.state === 'held') {
      try { ledger.cancelStalledRetirement({ attemptId, hash: normalizedHash }); }
      catch (error) { return heldAfter(error, 'retirement_ledger_unavailable'); }
    }
    return deletion?.state === 'held' ? deletion : held('delete_observation_unavailable');
  }
  try { return await reconcileImpl(args); }
  catch (error) { return heldAfter(error, 'retirement_reconciliation_unavailable'); }
}
