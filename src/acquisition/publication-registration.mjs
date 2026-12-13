import { createHash } from 'node:crypto';
import { validRegisteredEd2k } from './registered-single-release.mjs';

// Only published intents are eligible for recovery. The manifest hash binds
// each registration to the exact file revision, torrent and episode mapping.
export function installRegistrations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pure_move_registrations (
    attempt_id INTEGER PRIMARY KEY REFERENCES pure_move_intents(attempt_id) ON DELETE CASCADE,
    manifest_digest TEXT NOT NULL, registrations_json TEXT NOT NULL
  ) STRICT`);
}

export function restoreRegistrations(manifest, json, saved) {
  if (!saved || createHash('sha256').update(json).digest('hex') !== saved.manifest_digest) return;
  const files = new Map(manifest.files.map(file => [file.name,file]));
  for (const {name,ed2k} of JSON.parse(saved.registrations_json)) {
    const file = files.get(name);
    if (file && file.scope !== 'bonus' && !file.registeredEd2k && validRegisteredEd2k(ed2k))
      file.registeredEd2k = ed2k;
  }
}
