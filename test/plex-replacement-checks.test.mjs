import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openPlexReplacementChecks, advancePlexReplacementCheck } from '../src/availability/plex-replacement-checks.mjs';

function fixture(t, count) {
  const dir = mkdtempSync(path.join(tmpdir(), 'negev-replacement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'negev.db');
  const parts = Array.from({ length: count }, (_, index) => ({ partId: index + 1 }));
  let time = 1_000;
  return { dbPath, parts, now: () => time++, key: 'fixture' };
}

for (const count of [60, 61, 146, 166]) {
  test(`long-show verification resumes after restart and covers ${count} parts exactly once`, async t => {
    const f = fixture(t, count);
    const seen = [];
    const run = checks => advancePlexReplacementCheck({ ...f, checks, fingerprint: 'same',
      verify: async part => { seen.push(part.partId); return { state: 'disjoint', fileId: part.partId }; },
      validate: async (part, witness) => part.partId === witness.fileId });
    let ledger = openPlexReplacementChecks(f.dbPath);
    assert.deepEqual(await run(ledger), { state: 'continuing' });
    assert.ok(seen.length >= 1 && seen.length < count);
    const alreadyRead = seen.length;
    ledger.close();
    ledger = openPlexReplacementChecks(f.dbPath);
    try {
      let result = await run(ledger);
      assert.equal(seen[alreadyRead], alreadyRead + 1);
      for (let turn = 0; turn < count && result.state === 'continuing'; turn++) result = await run(ledger);
      assert.equal(result.state, 'absent');
      assert.deepEqual(seen, f.parts.map(part => part.partId));
      assert.equal((await run(ledger)).state, 'absent');
      assert.equal(seen.length, count);
    } finally { ledger.close(); }
  });
}

test('a changed roster restarts old progress and a surviving alternate card blocks absence', async t => {
  const f = fixture(t, 166);
  const checks = openPlexReplacementChecks(f.dbPath);
  let read = 0;
  const run = fingerprint => advancePlexReplacementCheck({ ...f, checks, fingerprint,
    verify: async part => { read++; return fingerprint === 'changed' && part.partId === 1 ?
      { state: 'available' } : { state: 'disjoint', fileId: part.partId }; },
    validate: async () => true });
  try {
    assert.equal((await run('original')).state, 'continuing');
    const first = read;
    assert.equal((await run('changed')).state, 'available');
    assert.equal(read, first + 1);
  } finally { checks.close(); }
});

test('a failed freshness check discards saved negatives before they can authorize absence', async t => {
  const f = fixture(t, 2);
  const checks = openPlexReplacementChecks(f.dbPath);
  let valid = true;
  let read = 0;
  const run = () => advancePlexReplacementCheck({ ...f, checks, fingerprint: 'same',
    verify: async part => { read++; return { state: 'disjoint', fileId: part.partId }; },
    validate: async (part, witness) => valid && part.partId === witness.fileId });
  try {
    assert.equal((await run()).state, 'absent');
    valid = false;
    assert.equal((await run()).state, 'continuing');
    assert.equal(read, 2);
    valid = true;
    assert.equal((await run()).state, 'absent');
    assert.equal(read, 4);
  } finally { checks.close(); }
});

const observerIdentity = { anidbId: 42, episodeId: 1001, shokoEpisodeId: 81,
  shokoSeriesId: 21, tmdbEpisodeIds: [], tvdbEpisodeIds: [] };

async function observerFixture(t, count, options = {}) {
  const { dbPath, now } = fixture(t, count);
  const { longReplacementScope } = await import('./helpers/long-replacement-scope.mjs');
  return longReplacementScope({ dbPath, now, root: path.dirname(dbPath),
    targetEpisodeId: observerIdentity.episodeId, count, ...options });
}

test('a changed remote Shoko binding rebuilds both completed sweeps after disagreement', async t => {
  const scope = await observerFixture(t, 1);
  try {
    const first = await scope.read(observerIdentity, { sweep: 1 });
    assert.equal(first.state, 'absent');
    // Plex topology, file stat and local mutation revision all stay unchanged.
    scope.changeBinding(50);
    assert.equal((await scope.read(observerIdentity, { sweep: 2, expectedCohort: first.cohort })).state,
      'continuing');
    assert.deepEqual(scope.reads, [1, 1]);
    const recovered = await scope.read(observerIdentity, { sweep: 1 });
    assert.equal(recovered.state, 'absent');
    const checked = await scope.read(observerIdentity, { sweep: 2, expectedCohort: recovered.cohort });
    assert.equal(checked.fingerprint, recovered.fingerprint);
    assert.notEqual(checked.fingerprint, first.fingerprint);
    assert.deepEqual(scope.reads, [1, 1, 1, 1]);
  } finally { scope.close(); }
});

test('unrelated Plex churn preserves relevant cohort progress across a provider outage', async t => {
  const scope = await observerFixture(t, 24);
  const run = () => scope.read(observerIdentity, { sweep: 1 });
  try {
    assert.equal((await run()).state, 'continuing');
    scope.addUnrelatedCard();
    scope.setOutages({ shoko: true });
    assert.equal((await run()).state, 'unavailable');
    scope.setOutages({ plex: true });
    assert.equal((await run()).state, 'unavailable');
    scope.setOutages({});
    const result = await run();
    assert.equal(result.state, 'absent');
    assert.deepEqual(scope.reads, Array.from({ length: 24 }, (_, index) => index + 1));
    scope.setOutages({ plex: true });
    assert.equal((await run()).state, 'unavailable');
  } finally { scope.close(); }
});

test('completed cohorts recheck every current provider binding before a later authorization', async t => {
  const scope = await observerFixture(t, 25);
  const run = async () => {
    const first = await scope.read(observerIdentity, { sweep: 1 });
    return first.state === 'absent' ? scope.read(observerIdentity, {
      sweep: 2, expectedCohort: first.cohort,
    }) : first;
  };
  try {
    let warmed = await run();
    for (let turn = 0; turn < 6 && warmed.state === 'continuing'; turn++) warmed = await run();
    assert.equal(warmed.state, 'absent');
    scope.reopen();
    scope.setOutages({ shoko: true });
    assert.equal((await run()).state, 'unavailable');
    scope.setOutages({ plexExact: true });
    assert.equal((await run()).state, 'unavailable');
    scope.setOutages({});
    assert.equal((await run()).state, 'absent');
    scope.changeBinding(observerIdentity.episodeId - 3025, 25);
    // No local event, file stat, Plex roster, or target endpoint changes.
    assert.equal((await run()).state, 'available');
  } finally { scope.close(); }
});

test('Plex replacement freshness checks the file revision after the provider refresh', async t => {
  const scope = await observerFixture(t, 2);
  try {
    const run = () => scope.read(observerIdentity, { sweep: 1 });
    assert.equal((await run()).state, 'absent');
    scope.changePhysicalFileDuringRefresh(1);
    assert.equal((await run()).state, 'continuing');
    assert.equal((await run()).state, 'absent');
  } finally { scope.close(); }
});

test('nine sibling Shoko paths refresh through one narrow common directory', async t => {
  const scope = await observerFixture(t, 9, { splitDirectories: true });
  try {
    const result = await scope.read(observerIdentity, { sweep: 1 });
    assert.equal(result.state, 'absent');
    assert.deepEqual(scope.searches, ['/shoko/long-show/']);
  } finally { scope.close(); }
});

test('trailing-slash Shoko mount roots keep sibling directory searches bounded', async t => {
  const { spawnSync } = await import('node:child_process');
  const { dbPath } = fixture(t, 9);
  const helper = new URL('./helpers/long-replacement-scope.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { longReplacementScope } from ${JSON.stringify(helper)};
    const scope = await longReplacementScope({
      dbPath: ${JSON.stringify(dbPath)}, root: ${JSON.stringify(path.dirname(dbPath))},
      targetEpisodeId: ${observerIdentity.episodeId}, count: 9, splitDirectories: true,
      trailingMountSlash: true, now: Date.now,
    });
    try {
      const proof = await scope.read(${JSON.stringify(observerIdentity)}, { sweep: 1 });
      assert.equal(proof.state, 'absent');
      assert.deepEqual(scope.searches, ['/shoko/long-show/']);
    } finally { scope.close(); }
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
});

test('a file at the trailing-slash mount root uses exact Shoko reads only', async t => {
  const scope = await observerFixture(t, 1, { trailingMountSlash: true, atMountRoot: true });
  try {
    assert.equal((await scope.read(observerIdentity, { sweep: 1 })).state, 'absent');
    assert.deepEqual(scope.searches, []);
    assert.deepEqual(scope.reads, [1, 1]);
  } finally { scope.close(); }
});
