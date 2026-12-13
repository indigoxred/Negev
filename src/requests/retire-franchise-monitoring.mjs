import { DatabaseSync } from 'node:sqlite';

// Sonarr's old show-wide rules must never create new Negev installments.
// Keep existing season requests, their monitoring and their provenance intact.
export function retireFranchiseMonitoring(dbPath) {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='parent_watches'").get()) return 0;
    return db.prepare('UPDATE parent_watches SET enabled=0, updated_ms=updated_ms+1 WHERE enabled=1').run().changes;
  } finally { db.close(); }
}
