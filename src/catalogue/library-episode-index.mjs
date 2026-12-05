import { DatabaseSync } from 'node:sqlite';

const day = 24 * 60 * 60_000;
const rosterRetryMs = 5 * 60_000;
const validId = id => Number.isSafeInteger(id) && id > 0;

export function openLibraryEpisodeIndex(dbPath, { now = Date.now } = {}) {
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS library_episode_indexes (
      anidb_id INTEGER PRIMARY KEY CHECK(anidb_id>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      episodes_json TEXT NOT NULL CHECK(json_valid(episodes_json))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS library_episode_index_retries (
      anidb_id INTEGER PRIMARY KEY CHECK(anidb_id>0),
      retry_after_ms INTEGER NOT NULL CHECK(retry_after_ms>=0)
    ) STRICT;`);
  } catch (error) { db.close(); throw error; }
  const find = db.prepare('SELECT observed_ms,episodes_json FROM library_episode_indexes WHERE anidb_id=?');
  const save = db.prepare(`INSERT INTO library_episode_indexes VALUES (?,?,?)
    ON CONFLICT(anidb_id) DO UPDATE SET observed_ms=excluded.observed_ms,
      episodes_json=excluded.episodes_json WHERE excluded.observed_ms>=library_episode_indexes.observed_ms`);
  const getRetry = db.prepare('SELECT retry_after_ms FROM library_episode_index_retries WHERE anidb_id=?');
  const saveRetry = db.prepare(`INSERT INTO library_episode_index_retries VALUES (?,?)
    ON CONFLICT(anidb_id) DO UPDATE SET retry_after_ms=excluded.retry_after_ms`);
  const clearRetry = db.prepare('DELETE FROM library_episode_index_retries WHERE anidb_id=?');
  return {
    get(id) {
      const row = find.get(id);
      if (!row || row.observed_ms > now() || now() - row.observed_ms >= 7 * day) return null;
      const index = JSON.parse(row.episodes_json);
      // Older compact rows did not retain the declared count. Keep their
      // positive evidence visible while the usual paced refresh replaces them.
      return index.kind === 'series' && !('episodeCount' in index)
        ? { ...index, legacyRoster: true } : index;
    },
    needsRefresh(id) {
      const row = find.get(id);
      const nowMs = now();
      const retryAt = getRetry.get(id)?.retry_after_ms;
      if (retryAt > nowMs && retryAt <= nowMs + rosterRetryMs) return false;
      return !row || row.observed_ms > nowMs || nowMs - row.observed_ms >= day;
    },
    deferRefresh(id) {
      saveRetry.run(id, now() + rosterRetryMs);
    },
    put(id, record, observedMs = now()) {
      if (!validId(id) || !['series','movie'].includes(record?.kind) ||
          !Array.isArray(record.episodes) || !record.episodes.length ||
          record.episodes.length > 2_000) return false;
      const regularEpisodes = [], specialEpisodes = [], supplementalIds = [], ids = new Set();
      for (const episode of record.episodes) {
        const { id, type, number, title, airDate } = episode ?? {};
        if (!validId(id) || ids.has(id) || !validId(number) ||
            (airDate != null && (typeof airDate !== 'string' ||
              !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(airDate)))) return false;
        ids.add(id);
        const compact = {id, type, number, airDate: airDate ?? null,
          ...(record.kind === 'movie' && typeof title === 'string' ? {title:title.slice(0,500)} : {})};
        if (type === 'Episode') regularEpisodes.push(compact);
        if (type === 'Special') specialEpisodes.push(compact);
        if (type === 'Credit' || type === 'Trailer') supplementalIds.push(id);
      }
      const index = { kind: record.kind,
        episodeCount: Number.isSafeInteger(record.episodeCount) ? record.episodeCount : null,
        totalEntries: record.episodes.length, regularEpisodes, specialEpisodes,
        regularIds: regularEpisodes.map(episode => episode.id), supplementalIds };
      if (save.run(id, observedMs, JSON.stringify(index)).changes === 1) clearRetry.run(id);
      return true;
    },
    close() { db.close(); },
  };
}

export function createLibraryEpisodeIndexRefresh({ index, list, read, limit = 4 }) {
  let afterAnidbId = 0;
  return async () => {
    const { items, nextAfterAnidbId } = list({ afterAnidbId, limit:24 });
    let attempted = 0;
    for (const { anidbId } of items) {
      if (attempted >= limit) return attempted;
      afterAnidbId = anidbId;
      if (!index.needsRefresh(anidbId)) continue;
      attempted++;
      const record = await read(anidbId);
      if (record && !index.put(anidbId, record)) index.deferRefresh(anidbId);
    }
    afterAnidbId = nextAfterAnidbId ?? 0;
    return attempted;
  };
}
