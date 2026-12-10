// One bounded row per observed source identity. Accepted source mutations call
// these methods inside their existing transaction, including event-only file
// invalidations that do not append a full inventory change record.
export function createWitnessRevisions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS availability_witness_clock (
    id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL) STRICT;
    INSERT OR IGNORE INTO availability_witness_clock VALUES(1,0);
    CREATE TABLE IF NOT EXISTS availability_witness_revisions (
      kind TEXT NOT NULL CHECK(kind IN ('file','card')),
      source_id INTEGER NOT NULL,card_id INTEGER NOT NULL,version INTEGER NOT NULL,
      PRIMARY KEY(kind,source_id,card_id)) STRICT;
    CREATE TABLE IF NOT EXISTS availability_file_observation_revisions (
      file_id INTEGER PRIMARY KEY,version INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS availability_file_coverage_revisions (
      file_id INTEGER NOT NULL,anidb_id INTEGER NOT NULL,episode_id INTEGER NOT NULL,version INTEGER NOT NULL,
      PRIMARY KEY(file_id,anidb_id,episode_id)) STRICT;
    CREATE TABLE IF NOT EXISTS availability_file_publication_revisions (
      file_id INTEGER PRIMARY KEY,version INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS availability_plex_part_revisions (
      library_id INTEGER NOT NULL,rating_key INTEGER NOT NULL,part_id INTEGER NOT NULL,
      published INTEGER NOT NULL DEFAULT 0,changed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(library_id,rating_key,part_id)) STRICT;
    CREATE TABLE IF NOT EXISTS availability_multipart_revisions (
      anidb_id INTEGER NOT NULL,episode_id INTEGER NOT NULL,
      library_id INTEGER NOT NULL,rating_key INTEGER NOT NULL,media_id INTEGER NOT NULL,
      published INTEGER NOT NULL DEFAULT 0,withdrawn INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(anidb_id,episode_id,library_id,rating_key,media_id)) STRICT`);
  const current=db.prepare('SELECT version FROM availability_witness_clock WHERE id=1');
  const advance = db.prepare('UPDATE availability_witness_clock SET version=version+1 WHERE id=1 RETURNING version');
  const change=(kind,id,cardId)=>{
    db.prepare(`INSERT INTO availability_witness_revisions VALUES(?,?,?,?)
      ON CONFLICT(kind,source_id,card_id) DO UPDATE SET version=excluded.version`).run(kind,id,cardId,advance.get().version);
  };
  const fileRevision=db.prepare("SELECT version FROM availability_witness_revisions WHERE kind='file' AND source_id=? AND card_id=0");
  const fileObservation = db.prepare('SELECT version FROM availability_file_observation_revisions WHERE file_id=?');
  const observeFile = db.prepare(`INSERT INTO availability_file_observation_revisions VALUES(?,?)
    ON CONFLICT(file_id) DO UPDATE SET version=excluded.version`);
  const filePublication = db.prepare('SELECT version FROM availability_file_publication_revisions WHERE file_id=?');
  const publishFile = db.prepare(`INSERT INTO availability_file_publication_revisions VALUES(?,?)
    ON CONFLICT(file_id) DO UPDATE SET version=excluded.version`);
  const changed=db.prepare(`SELECT 1 FROM availability_witness_revisions WHERE version>?
    AND ((kind='file' AND source_id=?) OR (kind='card' AND source_id=? AND card_id=?)) LIMIT 1`);
  const coverageChanged = db.prepare(`SELECT 1 FROM availability_file_coverage_revisions
    WHERE file_id=? AND anidb_id=? AND episode_id=? AND version>?`);
  const changeCoverage = db.prepare(`INSERT INTO availability_file_coverage_revisions VALUES(?,?,?,?)
    ON CONFLICT(file_id,anidb_id,episode_id) DO UPDATE SET version=excluded.version`);
  const mediaKey = (target, part) =>
    [target.anidbId, target.episodeId, part.libraryId, part.ratingKey, part.mediaId];
  const multipartVersion = db.prepare(`SELECT published,withdrawn FROM availability_multipart_revisions
    WHERE anidb_id=? AND episode_id=? AND library_id=? AND rating_key=? AND media_id=?`);
  const setMultipartVersion = column => db.prepare(`INSERT INTO availability_multipart_revisions
    (anidb_id,episode_id,library_id,rating_key,media_id,${column}) VALUES (?,?,?,?,?,?)
    ON CONFLICT(anidb_id,episode_id,library_id,rating_key,media_id)
    DO UPDATE SET ${column}=excluded.${column}`);
  const publishMultipart = setMultipartVersion('published');
  const withdrawMultipart = setMultipartVersion('withdrawn');
  let candidateCardsChanged;
  const splitCandidatesChanged = (parts, version) => {
    if (!parts[0]?.splitEpisode || !Number.isSafeInteger(version)) return false;
    if (!candidateCardsChanged) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plex_part_candidates'").get();
      if (!exists) return false;
      candidateCardsChanged = db.prepare(`SELECT 1 FROM plex_part_candidates p
        JOIN plex_card_observations c ON c.library_id=p.library_id AND c.rating_key=p.rating_key
        JOIN availability_witness_revisions w ON w.kind='card'
          AND w.source_id=p.library_id AND w.card_id=p.rating_key
        WHERE p.library_id=? AND p.file_size=? AND c.kind='episode' AND w.version>?
        AND p.rating_key NOT IN (SELECT value FROM json_each(?)) LIMIT 1`);
    }
    const ratings=JSON.stringify(parts.map(part=>part.ratingKey));
    return parts.some(part=>candidateCardsChanged.get(part.libraryId,
      Number(part.storageKey.split(':').at(-1)),version,ratings));
  };
  const partKey = part => [part.libraryId ?? null, part.ratingKey ?? null, part.partId ?? null];
  const partVersion = db.prepare(`SELECT published,changed FROM availability_plex_part_revisions
    WHERE library_id=? AND rating_key=? AND part_id=?`);
  const setPartVersion = column => db.prepare(`INSERT INTO availability_plex_part_revisions
    (library_id,rating_key,part_id,${column}) VALUES (?,?,?,?)
    ON CONFLICT(library_id,rating_key,part_id) DO UPDATE SET ${column}=excluded.${column}`);
  const publishPart = setPartVersion('published');
  const changePart = setPartVersion('changed');
  return {version:()=>current.get().version,
    splitCandidatesChanged,
    fileVersion:id=>fileRevision.get(id)?.version??0,
    // Identical refreshes fence stale replies without invalidating the
    // existing positive witness or its semantic mutation revision.
    observeFile:id=>observeFile.run(id,advance.get().version),
    fileObservedAfter: (id, version) =>
      (fileObservation.get(id)?.version ?? 0) > version ||
      (fileRevision.get(id)?.version ?? 0) > version,
    observationChanged:(part,version)=>
      (fileObservation.get(part.fileId)?.version??0)>version ||
      (partVersion.get(...partKey(part))?.changed ?? 0) > version ||
      !!changed.get(version,part.fileId,part.libraryId,part.ratingKey),
    // Publication and withdrawal share the source clock, but only fence the
    // same episode and Media. A new publication cannot erase a withdrawal
    // which an older positive still needs to see.
    multipartChanged(target, part, version) {
      const row = multipartVersion.get(...mediaKey(target, part));
      return (row?.published ?? 0) > version || (row?.withdrawn ?? 0) > version;
    },
    multipartWithdrawn: (target, part, version) =>
      (multipartVersion.get(...mediaKey(target, part))?.withdrawn ?? 0) > version,
    filePublishedAfter: (fileId, version) => (filePublication.get(fileId)?.version ?? 0) > version,
    partPublishedAfter: (part, version) => (partVersion.get(...partKey(part))?.published ?? 0) > version,
    partChangedAfter: (part, version) => (partVersion.get(...partKey(part))?.changed ?? 0) > version,
    cardChangedAfter: (libraryId, ratingKey, version) => !!changed.get(version, null, libraryId, ratingKey),
    // Record each dependent file, even when this is a scalar proof or a
    // different episode's view of a shared multipart file.
    publishProof(target, parts) {
      const version = advance.get().version;
      for (const part of parts) {
        publishFile.run(part.fileId, version);
        if (part.partId != null) publishPart.run(...partKey(part), version);
      }
      if (parts[0]?.splitEpisode) {
        for (const part of parts) publishMultipart.run(...mediaKey(target, part),version);
      } else if (parts.length > 1) publishMultipart.run(...mediaKey(target, parts[0]), version);
    },
    withdrawMultipart: (target, part) => withdrawMultipart.run(...mediaKey(target, part), advance.get().version),
    changeFile:id=>change('file',id,0),
    changeCard:(libraryId,ratingKey)=>change('card',libraryId,ratingKey),
    changeParts(libraryId, ratingKey, partIds) {
      const version = advance.get().version;
      for (const partId of partIds) changePart.run(libraryId, ratingKey, partId, version);
    },
    changeCoverage: (target, fileId) =>
      changeCoverage.run(fileId, target.anidbId, target.episodeId, advance.get().version),
    changed: (part, version, target) => !!changed.get(version, part.fileId, part.libraryId, part.ratingKey) ||
      (partVersion.get(...partKey(part))?.changed ?? 0) > version ||
      (!!target && !!coverageChanged.get(part.fileId, target.anidbId, target.episodeId, version))};
}
