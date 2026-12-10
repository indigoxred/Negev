import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const BATCH_SIZE = 12;
const RETENTION_MS = 2 * 60 * 60_000;
const STAT_CONCURRENCY = 8;
const continuing = () => ({ state: 'continuing' });

// A checkpoint is only incomplete work or a set of previously sampled
// witnesses. It is never stored as permission to Add or Start.
export function openPlexReplacementChecks(dbPath) {
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  db.exec(`CREATE TABLE IF NOT EXISTS plex_replacement_checks (
    scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, touched_ms INTEGER NOT NULL,
    witnesses TEXT NOT NULL) STRICT`);
  const read = db.prepare('SELECT * FROM plex_replacement_checks WHERE scope=?');
  const save = db.prepare(`INSERT INTO plex_replacement_checks VALUES(?,?,?,?)
    ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,
      touched_ms=excluded.touched_ms,witnesses=excluded.witnesses`);
  const remove = db.prepare('DELETE FROM plex_replacement_checks WHERE scope=?');
  const expire = db.prepare('DELETE FROM plex_replacement_checks WHERE touched_ms<?');
  return {
    load(scope, fingerprint, nowMs) {
      const row = read.get(scope);
      if (row?.fingerprint !== fingerprint || row.touched_ms > nowMs ||
          nowMs - row.touched_ms > RETENTION_MS) return [];
      const witnesses = JSON.parse(row.witnesses);
      return Array.isArray(witnesses) ? witnesses : [];
    },
    save(scope, fingerprint, nowMs, witnesses) {
      expire.run(nowMs - RETENTION_MS);
      save.run(scope, fingerprint, nowMs, JSON.stringify(witnesses));
    },
    clear(scope) { remove.run(scope); },
    close() { db.close(); },
  };
}

export async function advancePlexReplacementCheck({ key, fingerprint, parts,
  checks, verify, validate, validateBindings, validateSnapshot = () => true, signal, now = Date.now }) {
  if (signal?.aborted) return continuing();
  const saved = checks.load(key, fingerprint, now());
  const witnesses = saved.length > parts.length ? [] : saved;
  const previous = witnesses.length;
  const end = Math.min(parts.length, previous + BATCH_SIZE);
  while (witnesses.length < end && !signal?.aborted) {
    const evidence = await verify(parts[witnesses.length]);
    if (evidence.state === 'available') {
      checks.clear(key);
      return evidence;
    }
    if (evidence.state !== 'disjoint') {
      if (witnesses.length > previous) checks.save(key, fingerprint, now(), witnesses);
      return signal?.aborted ? continuing() : evidence;
    }
    witnesses.push(evidence);
  }
  if (witnesses.length > previous) checks.save(key, fingerprint, now(), witnesses);
  if (witnesses.length !== parts.length || signal?.aborted) return continuing();

  if (validateBindings) {
    const refreshed = await validateBindings(witnesses);
    if (['changed', 'available'].includes(refreshed.state)) checks.clear(key);
    if (refreshed.state === 'changed') return continuing();
    if (refreshed.state !== 'current') return refreshed;
  }
  // A fresh inventory signature identifies the cohort. Read the actual files
  // and check their local Shoko mutation revisions again before using it.
  for (let start = 0; start < parts.length; start += STAT_CONCURRENCY) {
    if (signal?.aborted) return continuing();
    const current = await Promise.all(parts.slice(start, start + STAT_CONCURRENCY)
      .map((part, index) => validate(part, witnesses[start + index])));
    if (current.some(valid => !valid)) {
      checks.clear(key);
      return continuing();
    }
  }
  if (signal?.aborted) return continuing();
  if (!validateSnapshot(witnesses)) {
    checks.clear(key);
    return continuing();
  }
  return { state: 'absent', fingerprint: createHash('sha256')
    .update(JSON.stringify([fingerprint, witnesses])).digest('hex') };
}
