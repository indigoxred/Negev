import assert from 'node:assert/strict';
import test from 'node:test';
import { processRecordedStart } from '../src/acquisition/process-recorded-start.mjs';
import { fixture, release } from './helpers/season-workflow.mjs';

for (const count of [50, 51]) test(`legacy copy accepts only batches it can verify (${count} videos)`, async t => {
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  const worker = await fixture(t, { completed: true, episodes: count, requested: numbers,
    registered: true, items: [release('batch', '[G] Example Complete Batch 1080p', numbers)] });
  const result = await worker.run();
  if (count === 51) {
    assert.equal(result.state, 'held');
    let next = result;
    for (let pass = 2; pass <= 4 && next.reason !== 'legacy_batch_limit_exceeded'; pass++) {
      next = await worker.run({ pass, candidateOffset: next.nextCandidateOffset,
        candidateFingerprint: next.nextCandidateFingerprint });
    }
    assert.equal(next.reason, 'legacy_batch_limit_exceeded');
    assert.deepEqual(worker.added, []);
    assert.deepEqual(worker.started, []);
    return;
  }
  assert.equal(result.state, 'stopped_observed', JSON.stringify(result));
  assert.equal((await worker.runStart(result.attemptId)).state, 'start_unknown');
  assert.equal(worker.startPriorities[0].filter(file => file.priority === 1).length, count);
});

test('a previously stopped oversized reservation is held before legacy qBittorrent start', async t => {
  const numbers = Array.from({ length: 51 }, (_, i) => i + 1);
  const worker = await fixture(t, { completed: true, episodes: numbers.length, requested: numbers,
    pureMode: true, registered: true, items: [release('batch', '[G] Example Complete Batch 1080p', numbers)] });
  const added = await worker.run();
  assert.equal(added.state, 'stopped_observed');
  worker.reopen();
  const result = await processRecordedStart({
    attemptId: added.attemptId, requests: worker.requests, acquisitions: worker.acquisitions,
    legacyCopy: true, stagingHostPath: '/srv/negev/staging', qbitStagingRoot: '/Downloads/negev',
    qbittorrent: { baseUrl: 'http://qb:8080/', sessionId: 'syntheticSID' },
    verifyStagingRoot: async () => ({ state: 'verified_staging_root' }), publicLibraryIds: [102],
    readEvidence: async () => assert.fail('an oversized stopped batch cannot progress to absence reads'),
    fetchImpl: async () => assert.fail('an oversized stopped batch cannot start'),
    start: async () => assert.fail('an oversized stopped batch cannot run the start stage'),
  });
  assert.deepEqual(result, { state: 'held', reason: 'legacy_batch_limit_exceeded' });
  assert.deepEqual(worker.started, []);
});
