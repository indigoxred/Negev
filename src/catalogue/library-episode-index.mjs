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
  const index = {
    get(id) {
      const row = find.get(id);
      if (!row || row.observed_ms > now() || now() - row.observed_ms >= 7 * day) return null;
      const index = JSON.parse(row.episodes_json);
      // Without a declared count the compact roster can still identify
      // exact positive episodes while the background refresh fills the gap.
      return index.kind === 'series' && !Number.isSafeInteger(index.episodeCount)
        ? { ...index, legacyRoster: true } : index;
    },
    refreshStatus(id) {
      const row = find.get(id);
      const nowMs = now();
      const retryAt = getRetry.get(id)?.retry_after_ms;
      if (retryAt > nowMs && retryAt <= nowMs + rosterRetryMs) return null;
      if (!row || row.observed_ms > nowMs) return 'due';
      const record = JSON.parse(row.episodes_json);
      if (record?.kind === 'series' && !('episodeCount' in record)) return 'legacy';
      return nowMs - row.observed_ms >= day ? 'due' : null;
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
    reuseCompleteDetail(detail) {
      if (detail?.state !== 'details' || detail.kind !== 'series' || !validId(detail.anidbId) ||
          detail.page !== 1 || detail.nextPage !== null || detail.complete !== true ||
          !validId(detail.episodeCount) || !Array.isArray(detail.episodes) ||
          detail.total !== detail.episodes.length ||
          detail.episodes.filter(episode => episode?.type === 'Episode').length !== detail.episodeCount) return false;
      const row = find.get(detail.anidbId);
      if (!row || row.observed_ms > now()) return false;
      const saved = JSON.parse(row.episodes_json);
      if (saved?.kind !== 'series' || Number.isSafeInteger(saved.episodeCount)) return false;
      return index.put(detail.anidbId, detail);
    },
    close() { db.close(); },
  };
  return index;
}

export function createLibraryEpisodeIndexRefresh({ index, list, read, limit = 4 }) {
  let afterAnidbId = 0;
  return async () => {
    const { items, nextAfterAnidbId } = list({ afterAnidbId, limit:24 });
    const work = items.map(({ anidbId }) => ({ anidbId, status: index.refreshStatus(anidbId) }));
    const attempted = new Set();
    const refresh = async anidbId => {
      attempted.add(anidbId);
      const record = await read(anidbId);
      if (record?.state === 'roster_rejected' || record && !index.put(anidbId, record)) index.deferRefresh(anidbId);
    };
    // Reserve a share of the current bounded page for upgraded rows. Keep
    // the normal cursor on the first unfinished target in catalogue order.
    const legacy = work.filter(item => item.status === 'legacy').slice(0, Math.floor(limit / 2));
    for (const { anidbId } of legacy) await refresh(anidbId);
    for (const { anidbId, status } of work) {
      if (status && !attempted.has(anidbId)) {
        if (attempted.size >= limit) return attempted.size;
        await refresh(anidbId);
      }
      afterAnidbId = anidbId;
    }
    afterAnidbId = nextAfterAnidbId ?? 0;
    return attempted.size;
  };
}
