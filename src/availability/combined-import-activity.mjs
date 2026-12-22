import { createHash } from 'node:crypto';

const fingerprint = (value) => typeof value === 'string' &&
  /^[0-9a-f]{64}$/.test(value);

// Numeric reasons are retained in the private decision ledger only. A busy
// limiter did not read either provider. Never infer import activity from it.
export async function observeImportPair(limiter, manualRead, automatedRead, withFingerprint) {
  let entered = false;
  const result = await limiter.run(async () => {
    entered = true;
    const manual = await manualRead();
    if (!automatedRead) return manual;
    if (withFingerprint && manual?.state !== 'quiet_observed') {
      return {state: manual?.state ?? 'unavailable', safetyCause: sourceCause(manual, 10)};
    }
    const automated = await automatedRead();
    const combined = combineImportActivity(manual, automated, withFingerprint);
    if (withFingerprint && combined.state !== 'quiet_observed') {
      return {...combined, safetyCause: automated?.state === 'quiet_observed' ? 4 : sourceCause(automated, 20)};
    }
    return combined;
  });
  return entered || !withFingerprint ? result : {...result, safetyCause: 1};
}

function sourceCause(read, base) {
  if (read?.state === 'unavailable') return base + 1;
  if (read?.state !== 'busy') return base + 2;
  if (read.reason === 'unrecognized_shoko_file') return base + 3;
  if (read.reason === 'active_or_unknown_sidecar') return base + 4;
  if (read.reason === 'shoko_location_mismatch') return base + 5;
  const extra=['pending_handoff_tree_changed','target_pending_import','queue_active','inventory_changed',
    'pending_handoff_unverified','pending_shoko_identity_unverified','pending_batch_budget_exceeded',
    'import_inventory_unverified','unrecognized_import_video','unrecognized_import_file'];
  const index=extra.indexOf(read.reason);
  return index<0?base:index<4?base+6+index:30+index;
}

// A quiet manual Import folder does not make a separate automated Source
// folder quiet. Both observations must pass before the first-time fence.
export function combineImportActivity(manual, automated, withFingerprint = false) {
  if (manual?.state === 'unavailable' || automated?.state === 'unavailable' ||
      !manual?.state || !automated?.state) return { state: 'unavailable' };
  if (manual.state === 'busy' || automated.state === 'busy') {
    return { state: 'busy' };
  }
  if (manual.state !== 'quiet_observed') return { state: manual.state };
  if (automated.state !== 'quiet_observed') return { state: automated.state };
  if (!withFingerprint) return { state: 'quiet_observed' };
  if (!fingerprint(manual.fingerprint) ||
      !fingerprint(automated.fingerprint) ||
      (automated.unrelatedPendingKeys !== undefined &&
       (!Array.isArray(automated.unrelatedPendingKeys) ||
        automated.unrelatedPendingKeys.length > 128))) {
    return { state: 'unavailable' };
  }
  return { state: 'quiet_observed',
    fingerprint: createHash('sha256').update(`${manual.fingerprint}:${automated.fingerprint}`)
      .digest('hex'),
    unrelatedPendingKeys: automated.unrelatedPendingKeys ?? [] };
}
