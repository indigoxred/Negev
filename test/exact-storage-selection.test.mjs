import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { observeKnownCardAvailability } from '../src/availability/known-card-availability.mjs';

for (const scenario of ['old_only', 'both_old_first', 'both_owned_first', 'wrong_storage', 'conflicting_claim']) {
  test(`exact physical target does not depend on version/path ordering: ${scenario}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'negev-exact-version-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const name of ['old.mkv', 'owned.mkv']) await writeFile(path.join(root, name), 'media');
    const owned = await stat(path.join(root, 'owned.mkv'), { bigint: true });
    const old = await stat(path.join(root, 'old.mkv'), { bigint: true });
    assert.notEqual(owned.ino, old.ino);
    const key = `${owned.dev}:${owned.ino}:5`;
    const file = { fileId: 77, anidbFileId: 800, anidbId: 42, episodeIds: [1001], size: 5,
      coverage: [{ episodeId: 1001, start: 0, end: 100 }],
      sourcePaths: scenario === 'both_owned_first' ? ['/shoko/owned.mkv', '/shoko/old.mkv'] : ['/shoko/old.mkv', '/shoko/owned.mkv'] };
    const part = (name, id) => ({ libraryId: 102, size: 5, plexPath: '/plex/' + name,
      itemGuid: 'tv.plex.agents.custom.shoko://episode/e555', showGuid: 'tv.plex.agents.custom.shoko://show/99',
      ratingKey: 500, partId: id, cardType: 'episode', mediaId: id, partIndex: 0, partCount: 1 });
    const result = await observeKnownCardAvailability({
      target: { anidbId: 42, episodeId: 1001, kind: 'series', fileId: 77,
        storageKey: scenario === 'wrong_storage' ? '999:888:5' : key },
      shoko: { state: 'ok', complete: true, shokoEpisodeId: 555, shokoSeriesId: 99,
        files: [file, ...(scenario === 'conflicting_claim' ? [{ ...file, fileId: 78, sourcePaths: ['/shoko/owned.mkv'] }] : [])] },
      plex: { state: 'ok', complete: true, parts: [part('old.mkv', 900),
        ...(scenario === 'old_only' ? [] : [part('owned.mkv', 901)])] },
      publicLibraryIds: [102], shokoMount: { appRoot: '/shoko', localRoot: root },
      plexMount: { appRoot: '/plex', localRoot: root },
    });
    if (scenario === 'conflicting_claim') assert.deepEqual(result, { state: 'held', reason: 'conflicting_storage_identity' });
    else if (scenario === 'old_only' || scenario === 'wrong_storage') assert.notEqual(result.state, 'available');
    else {
      assert.equal(result.state, 'available');
      assert.equal(result.proof.storageKey, key);
      assert.equal(result.proof.partId, 901);
    }
  });
}
