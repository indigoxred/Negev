// Release receipts can also describe a sent attempt. This narrower receipt
// is written only by account deletion after proving no send.
export function initializeAccountDeletionReleases(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS acquisition_account_deletion_releases (
    attempt_id INTEGER PRIMARY KEY REFERENCES acquisition_releases(attempt_id) ON DELETE CASCADE
  ) STRICT`);
}
