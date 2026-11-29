import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { stoppedPack } from './helpers/stopped-pack.mjs';
import { createPlexAvailabilityService } from '../src/availability/plex-availability-service.mjs';
import { collectTargetScopedUncertain } from '../src/acquisition/collect-target-scoped-uncertain.mjs';
import { openStartQueue, createStartWorker } from '../src/acquisition/start-queue.mjs';

for (const failure of ['sources', 'transport', 'malformed', 'page', 'identity', 'mismatch']) {
  test(`stopped season survives two ${failure} failures and restart without another add`, async t => {
    let cleanup;
    const x = await stoppedPack({ after: fn => { cleanup = fn; } }, {
      count: 6, selected: [1, 2, 3, 4, 5, 6], priorityFailure: 'none',
      evidencePolicy: 'first_time_permissive',
    });
    await x.submit();
    let healthy = false;
    const source = { libraryId: 102, type: 'show', agent: 'tv.plex.agents.custom.shoko',
      scanner: 'Plex TV Series', roots: ['/native'] };
    const service = createPlexAvailabilityService({ dbPath: x.dbPath,
      shokoBaseUrl: 'http://shoko/', shokoApiKey: 'synthetic',
      plexBaseUrl: 'http://plex/', plexToken: 'synthetic',
      publicSections: { episode: [102], movie: [] }, sourcePolicy: [source],
      enforceScope: true, shokoMount: { appRoot: '/shoko', localRoot: x.root },
      plexMount: { appRoot: '/native', localRoot: x.root }, now: () => x.state.clock,
      fetchImpl: async url => {
        if (url.pathname === '/identity') return !healthy && failure === 'identity'
          ? new Response(null, { status: 503 })
          : Response.json({ MediaContainer: { machineIdentifier: 'verified-server' } });
        if (url.pathname === '/library/sections') {
          if (!healthy && failure === 'transport') throw Error('Temporary transport failure');
          if (!healthy && failure === 'sources') return new Response(null, { status: 503 });
          if (!healthy && failure === 'malformed') return Response.json({ MediaContainer: null });
          return Response.json({ MediaContainer: { size: 1, Directory: [{ key: '102',
            type: 'show', agent: source.agent, scanner: source.scanner,
            Location: [{ path: !healthy && failure === 'mismatch' ? '/wrong-root' : '/native' }] }] } });
        }
        if (url.pathname === '/library/sections/102') return !healthy && failure === 'page'
          ? new Response(null, { status: 503 }) : Response.json({ MediaContainer: {
            librarySectionID: 102, Directory: [{ type: '4', key: '/library/sections/102/all?type=4' }] } });
        if (url.pathname === '/library/sections/102/all') return Response.json({ MediaContainer: {
          librarySectionID: 102, offset: 0, totalSize: 0, size: 0, Metadata: [] } });
        throw Error(`Unexpected read ${url.pathname}`);
      } });
    let queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
    t.after(async () => { queue.close(); service.close(); await cleanup(); });
    const readEvidence = async input => {
      // Match the production service boundary before its scoped collector.
      if ((await service.ensureScope()).state !== 'ready') return { state: 'held', reason: 'availability_unavailable' };
      return collectTargetScopedUncertain({ ...input, kind: 'series',
        publicLibraryIds: [102], now: () => x.state.clock,
        readEpisode: async target => ({ ...target, state: 'not_imported' }),
        probePublic: input => service.probeFirstTimeSections(input) });
    };
    const run = () => createStartWorker({ queue, now: () => x.state.clock,
      processAttempt: () => x.start({ readEvidence, readPublicCoverage: async () => ({
        targetCount: 6, verifiedTargets: 0, availableEpisodeIds: [], uncertainEpisodeIds: [] }) }) }).runOnce();
    for (let turn = 0; turn < 2; turn++) {
      await run();
      assert.equal(x.state.starts, 0, 'a failed observation must not authorize a start');
      const due = queue.getResult(x.attemptId).nextDueMs;
      if (failure !== 'mismatch') assert.ok(Number.isSafeInteger(due), 'temporary failure must remain scheduled');
      if (due !== null) x.state.clock = due;
    }
    queue.close(); x.reopen(); queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
    healthy = true; x.state.clock += 24 * 60 * 60_000;
    await run();
    if (failure === 'mismatch') {
      assert.equal(x.state.starts, 0, 'a current-policy decisive mismatch stays in review across restart');
      assert.equal(queue.getResult(x.attemptId).nextDueMs, null);
    } else assert.equal(x.state.starts, 1, 'restored current evidence starts the existing stopped torrent');
    assert.equal(x.state.adds, 1);
    assert.deepEqual(x.requests.getRequest(x.requestId).episodeIds, x.ids);
    await run(); assert.equal(x.state.starts, failure === 'mismatch' ? 0 : 1);
  });
}

test('legacy conflated source hold gets one guarded recheck, but a fresh mismatch is not revived again', async t => {
  const x = await stoppedPack(t, { count: 2, selected: [1, 2], priorityFailure: 'none' });
  await x.submit();
  let queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
  const claim = queue.claimNext({ nowMs: x.state.clock });
  queue.recordResult({ ...claim, state: 'held', reason: 'public_probe_unverified', checkedMs: x.state.clock });
  queue.close();
  const db = new DatabaseSync(x.dbPath);
  db.prepare(`UPDATE start_checks SET version=2,next_due_ms=NULL,first_time_policy_revision=1 WHERE attempt_id=?`).run(x.attemptId);
  db.close();
  queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
  assert.ok(Number.isSafeInteger(queue.getResult(x.attemptId).nextDueMs), 'old v338 source outage is not stranded forever');
  const recheck = queue.claimNext({ nowMs: x.state.clock + 60_000 });
  assert.ok(recheck);
  queue.recordResult({ ...recheck, state: 'held', reason: 'public_probe_unverified', checkedMs: x.state.clock + 60_000 });
  assert.equal(queue.getResult(x.attemptId).nextDueMs, null);
  queue.close(); queue = openStartQueue(x.dbPath, { acquisitions: x.ledger });
  try { assert.equal(queue.getResult(x.attemptId).nextDueMs, null, 'fresh decisive mismatch remains reviewable'); }
  finally { queue.close(); }
});
