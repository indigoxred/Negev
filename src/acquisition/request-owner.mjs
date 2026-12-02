// Older releases could give a deleted account's ID to a new account. A
// retained closed request that predates the current account is ambiguous.
export function uncertainRequestOwnerSql(db, requestAlias) {
  const columns = db.prepare('PRAGMA table_info(users)').all();
  const attemptsExist = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_attempts'").get();
  return attemptsExist && columns.some(column => column.name === 'created_ms')
    ? `(${requestAlias}.watch_closed=1 AND EXISTS (SELECT 1 FROM users current_owner
      WHERE current_owner.id=${requestAlias}.requester_id
        AND current_owner.created_ms>${requestAlias}.created_ms AND EXISTS (
          SELECT 1 FROM acquisition_attempts old_attempt WHERE old_attempt.request_id=${requestAlias}.id
            AND old_attempt.created_ms<current_owner.created_ms)))`
    : '0';
}

// Historical diagnostic ledgers have no accounts. A real account database
// must have a present, enabled owner before any new external-send intent.
export function activeRequestOwnerSql(db, requestIdExpression) {
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
  return hasUsers ? `EXISTS (SELECT 1 FROM requests owner_request JOIN users owner
    ON owner.id=owner_request.requester_id WHERE owner_request.id=${requestIdExpression}
      AND owner.disabled=0 AND NOT ${uncertainRequestOwnerSql(db, 'owner_request')})` : '1=1';
}

export function requestOwnerActive(db, requestId) {
  const condition = activeRequestOwnerSql(db, '?');
  return condition === '1=1' || Boolean(db.prepare(`SELECT 1 WHERE ${condition}`).get(requestId));
}

// Called in the same transaction that records each new external-send intent.
// The caller supplies classification from its fresh server-side read; absence
// of a flag cannot authorize an adult-blocked owner. Old diagnostic databases
// without accounts retain their existing isolated-ledger behavior.
export function requestAccessHold(db, requestId, restricted) {
  if (!requestOwnerActive(db, requestId)) return 'account_access_changed';
  const columns = db.prepare('PRAGMA table_info(users)').all();
  if (columns.length === 0) return null;
  const owner = columns.some(column => column.name === 'adult_allowed')
    ? db.prepare(`SELECT u.adult_allowed FROM requests r
      JOIN users u ON u.id=r.requester_id WHERE r.id=?`).get(requestId) : null;
  if (owner?.adult_allowed === 1) return null;
  return restricted === false ? null : restricted === true
    ? 'adult_access_disabled' : 'restricted_or_unverified';
}
