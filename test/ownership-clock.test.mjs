import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createVerifiedAniMapReader } from '../src/acquisition/verified-animap-reader.mjs';
import { createSonarrOwnershipGuard } from '../src/acquisition/sonarr-ownership-guard.mjs';

const start = Date.UTC(2026, 0, 20);
const day = 86_400_000;
function scenario() {
  let time = start;
  let maps = 0;
  let reads = 0;
  let watched = false;
  const body = JSON.stringify({ version: 2, generated_at: new Date(start - day).toISOString(),
    anime: [{ anidb_id: 5, tvdb_id: 9 }] });
  const digest = createHash('sha256').update(body).digest('hex');
  const options = { now: () => time, fetchImpl: async url => {
    if (String(url).endsWith('/series')) {
      reads++;
      return Response.json(watched ? [{ id: 1, monitored: true, tvdbId: 9 }] : []);
    }
    if (String(url).endsWith('.sha256')) return new Response(digest + '  animap.json');
    maps++;
    return new Response(body);
  } };
  return {
    reader: createVerifiedAniMapReader(options),
    guard: createSonarrOwnershipGuard({ ...options, sonarrBaseUrl: 'http://sonarr:8989',
      sonarrApiKey: 'a'.repeat(32) }),
    setTime: value => { time = value; },
    own: () => { watched = true; },
    calls: () => [maps, reads],
  };
}

test('a backward adjustment requires a new map and a new series observation', async () => {
  const x = scenario();
  assert.equal((await x.guard.refresh()).state, 'ready');
  x.setTime(start - 1);
  assert.equal(x.guard.status(5), 'unavailable');
  x.own();
  assert.equal((await x.guard.refresh({ force: false })).state, 'ready');
  assert.equal(x.guard.status(5), 'owned');
  assert.deepEqual(x.calls(), [2, 2]);
});

test('a map outside the future tolerance cannot be reused', async () => {
  const x = scenario();
  await x.reader.read();
  x.setTime(start - 3 * day);
  await assert.rejects(x.reader.read());
  x.setTime(start);
  assert.equal((await x.reader.read()).version, 2);
});

for (const [name, jump] of [['backward', -1], ['invalid', NaN], ['expired', 14 * day]]) {
  test('clock change during an outstanding verified map read, ' + name, async () => {
    const x = scenario();
    const first = x.reader.read();
    x.setTime(start + jump);
    await assert.rejects(first);
    x.setTime(start);
    await x.reader.read();
    assert.deepEqual(x.calls(), [2, 0]);
  });
  test('clock change during a series refresh, ' + name, async () => {
    const x = scenario();
    await x.guard.refresh();
    const refresh = x.guard.refresh();
    x.setTime(start + jump);
    assert.equal((await refresh).state, 'held');
    assert.equal(x.guard.status(5), 'unavailable');
    x.setTime(start);
    assert.equal(x.guard.status(5), 'unavailable');
  });
}

test('unchanged observation reuses both reads and expires at the exact boundary', async () => {
  const x = scenario();
  await x.guard.refresh();
  x.setTime(start + 29_999);
  assert.equal((await x.guard.refresh({ force: false })).state, 'ready');
  assert.deepEqual(x.calls(), [1, 1]);
  x.setTime(start + 120_000);
  assert.equal(x.guard.status(5), 'unavailable');
});
for (const jump of [-1,NaN,120000,119999])test('ownership observation through completion '+jump,async()=>{
  const x=scenario();
  const task=x.guard.refresh();
  x.setTime(start+jump);
  const valid=jump===119999;
  assert.equal((await task).state,valid?'ready':'held');
  assert.equal(x.guard.status(5),valid?'eligible':'unavailable');
  x.setTime(start+120000);
  assert.equal(x.guard.status(5),'unavailable');
});
test('unexpired map cache does not extend generation validity at the boundary',async()=>{
  const x=scenario();
  x.setTime(start+13*day-1);
  await x.reader.read();
  assert.equal((await x.guard.refresh()).state,'ready');
  x.setTime(start+13*day);
  assert.equal(x.guard.status(5),'unavailable');
  await assert.rejects(x.reader.read());
  assert.equal((await x.guard.refresh({force:false})).state,'held');
});
