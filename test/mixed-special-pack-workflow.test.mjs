import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, release } from './helpers/season-workflow.mjs';

for (const [label, requested, requestedSpecials, selectedFiles] of [
  ['regular season', [1, 2], [], ['Example S01E01.mkv', 'Example S01E02.mkv']],
  ['Special only', [], [21], ['Example S00E21.mkv']],
  ['regular episode and Special', [1], [21], ['Example S01E01.mkv', 'Example S00E21.mkv']],
]) {
  test(`mixed pack starts once with the exact ${label} selection after reopen`, async t => {
    const names = ['Example S01E01.mkv', 'Example S01E02.mkv',
      'Example S00E21.mkv', 'Example S00E22.mkv', 'Example - NCOP1.mkv',
      'Example - NCOP1.en.ass'];
    const worker = await fixture(t, { completed: true, registered: true, specials: [21, 22],
      requested, requestedSpecials, items: [{
        ...release('batch', '[G] Example Complete Batch 1080p'), names,
      }] });
    const stopped = await worker.run();
    assert.equal(stopped.state, 'stopped_observed', JSON.stringify({ stopped, previews: worker.previews }));
    assert.deepEqual(worker.added, ['batch']);
    const plan = worker.acquisitions.getFilePlan(stopped.attemptId);
    assert.deepEqual(plan.map(file => file.name).sort(), [...selectedFiles].sort());
    worker.reopen();
    const started = await worker.runStart(stopped.attemptId);
    assert.equal(started.state, 'start_unknown', JSON.stringify(started));
    assert.deepEqual(worker.started, ['batch']);
    assert.deepEqual(worker.startPriorities[0].filter(file => file.priority > 0)
      .map(file => file.name).sort(), [...selectedFiles].sort());
  });
}

test('tagged S21 with an actual sequel passes discovery, fresh submission and guarded start', async t => {
  const worker = await fixture(t, { completed: true, sequel: true, specials: [21],
    requested: [], requestedSpecials: [21],
    prediction: filename => ({
      status: 200, release: { ProviderName: 'Offline Importer', IsCorrupted: false,
        OriginalFilename: filename, ID: 'offline://42-2021',
        CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: 2021,
          PercentageStart: 0, PercentageEnd: 100 }] },
    }),
    items: [{
      ...release('special', '[G] Example - S21 1080p'), names: ['Example - S21.mkv'],
    }] });
  const stopped = await worker.run();
  assert.equal(stopped.state, 'stopped_observed', JSON.stringify({ stopped, previews: worker.previews }));
  worker.reopen();
  const started = await worker.runStart(stopped.attemptId);
  assert.equal(started.state, 'start_unknown', JSON.stringify(started));
  assert.deepEqual(worker.added, ['special']);
  assert.deepEqual(worker.started, ['special']);
});

test('a mixed pack cannot start when the downloader ignores the recorded exclusions', async t => {
  const worker = await fixture(t, { completed: true, specials: [21, 22],
    requested: [], requestedSpecials: [21], ignorePriorities: true,
    items: [{ ...release('batch', '[G] Example Complete Batch 1080p'),
      names: ['Example S01E01.mkv', 'Example S00E21.mkv', 'Example S00E22.mkv'] }] });
  const result = await worker.run();
  assert.equal(result.state, 'held');
  assert.deepEqual(worker.added, ['batch'], 'fixture reached the real stopped-add boundary');
  assert.deepEqual(worker.started, []);
  const attempt = worker.acquisitions.getAttempt(1);
  assert.equal(attempt.status, 'dispatch_unknown');
  assert.equal(worker.acquisitions.getStart(1), null);
});

for (const [label, surplusName, previewState] of [
  ['confirmed', 'Example - S22v2 [1080p].mkv', 'exact'],
  ['identity mismatch', 'Example - S22v2 [1080p].mkv', 'wrong'],
  ['identity unknown', 'Example - S22v2 [1080p].mkv', 'unknown'],
  ['identity changed since preflight', 'Example - S22v2 [1080p].mkv', 'changed'],
  ['foreign title', 'Different Title - S22.mkv', 'exact'],
  ['conflicting season marker', 'Example Season 21 - S22.mkv', 'exact'],
]) {
  test(`a short-S surplus with a known sequel respects final exclusion and exact identity: ${label}`, async t => {
    const wantedName = 'Example - S21.mkv';
    let surplusInspections = 0;
    const worker = await fixture(t, { completed: true, sequel: true, specials: [21, 22],
      requested: [], requestedSpecials: [21], prediction: filename => {
        const surplus = filename === surplusName;
        if (surplus && previewState === 'unknown') return { status: 204 };
        if (surplus) surplusInspections++;
        const wrongIdentity = previewState === 'wrong' ||
          previewState === 'changed' && surplusInspections > 1;
        const id = surplus ? wrongIdentity ? 2033 : 2022 : 2021;
        return { status: 200, release: { ProviderName: 'Offline Importer',
          OriginalFilename: filename, IsCorrupted: false, ID: 'offline://42-' + id,
          CrossReferences: [{ AnidbAnimeID: 42, AnidbEpisodeID: id,
            PercentageStart: 0, PercentageEnd: 100 }] } };
      },
      items: [{ ...release('short-special-pack', '[G] Example - S21 1080p'),
        names: [wantedName, surplusName, surplusName.replace(/\.mkv$/, '.en.ass')] }] });
    const result = await worker.run();
    if (label !== 'confirmed') {
      assert.equal(result.state, 'held');
      if (previewState === 'changed') {
        assert.equal(worker.previews[0]?.state, 'preflight');
        assert.equal(surplusInspections, 2, 'submission must repeat the exclusion proof');
      } else {
        assert.equal(worker.previews[0]?.reason, 'related_installment_mismatch');
      }
      assert.equal(worker.acquisitions.inspectRequestAttempts(worker.requestId).state, 'no_attempt');
      assert.deepEqual(worker.added, []);
      return;
    }
    assert.equal(result.state, 'stopped_observed', JSON.stringify({ result, previews: worker.previews }));
    assert.deepEqual(worker.acquisitions.getFilePlan(result.attemptId).map(file => file.name), [wantedName]);
    worker.reopen();
    assert.equal((await worker.runStart(result.attemptId)).state, 'start_unknown');
    assert.deepEqual(worker.added, ['short-special-pack']);
    assert.deepEqual(worker.started, ['short-special-pack']);
    assert.deepEqual(worker.startPriorities[0].filter(file => file.priority > 0)
      .map(file => file.name), [wantedName]);
  });
}
