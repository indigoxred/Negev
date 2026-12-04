import { DatabaseSync } from 'node:sqlite';

const day = 24 * 60 * 60_000;
const validId = id => Number.isSafeInteger(id) && id > 0;

export function openLibraryEpisodeIndex(dbPath, { now = Date.now } = {}) {
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS library_episode_indexes (
      anidb_id INTEGER PRIMARY KEY CHECK(anidb_id>0),
      observed_ms INTEGER NOT NULL CHECK(observed_ms>=0),
      episodes_json TEXT NOT NULL CHECK(json_valid(episodes_json))
    ) STRICT`);
  } catch (error) { db.close(); throw error; }
  const find = db.prepare('SELECT observed_ms,episodes_json FROM library_episode_indexes WHERE anidb_id=?');
  const save = db.prepare(`INSERT INTO library_episode_indexes VALUES (?,?,?)
    ON CONFLICT(anidb_id) DO UPDATE SET observed_ms=excluded.observed_ms,
      episodes_json=excluded.episodes_json WHERE excluded.observed_ms>=library_episode_indexes.observed_ms`);
  return {
    get(id) {
      const row = find.get(id);
      return row && row.observed_ms <= now() && now() - row.observed_ms < 7 * day
        ? JSON.parse(row.episodes_json) : null;
    },
    needsRefresh(id) {
      const row = find.get(id);
      return !row || row.observed_ms > now() || now() - row.observed_ms >= day;
    },
    put(id, record, observedMs = now()) {
      if (!validId(id) || !['series','movie'].includes(record?.kind) ||
          !Array.isArray(record.episodes) || !record.episodes.length ||
          record.episodes.length > 2_000) return false;
      const regularEpisodes = [], specialEpisodes = [], ids = new Set();
      for (const { id, type, number, title, airDate } of record.episodes) {
        if (!validId(id) || ids.has(id) || !validId(number) ||
            (airDate != null && (typeof airDate !== 'string' ||
              !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(airDate)))) return false;
        ids.add(id);
        const compact = {id, type, number, airDate: airDate ?? null,
          ...(record.kind === 'movie' && typeof title === 'string' ? {title:title.slice(0,500)} : {})};
        if (type === 'Episode') regularEpisodes.push(compact);
        if (type === 'Special') specialEpisodes.push(compact);
      }
      const index = {kind:record.kind, totalEntries:record.episodes.length, regularEpisodes, specialEpisodes,
        regularIds:regularEpisodes.map(episode => episode.id)};
      save.run(id, observedMs, JSON.stringify(index));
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
      if (record) index.put(anidbId, record);
    }
    afterAnidbId = nextAfterAnidbId ?? 0;
    return attempted;
  };
}
