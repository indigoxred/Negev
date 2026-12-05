import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBytePacer } from '../src/identity/read-pacer.mjs';

test('shares one cumulative byte-rate budget across calls', async () => {
  let time = 0;
  const waits = [];
  const pacer = makeBytePacer({ bytesPerSecond: 1024 * 1024,
    now: () => time, wait: async (delay) => { waits.push(delay); time += delay; } });
  await pacer.afterBytes(1024 * 1024);
  await pacer.afterBytes(512 * 1024);
  assert.deepEqual(waits, [1000, 500]);
});

test('rejects invalid rate and byte counts', async () => {
  assert.throws(() => makeBytePacer({ bytesPerSecond: 0 }), TypeError);
  const pacer = makeBytePacer({ bytesPerSecond: 1024 * 1024 });
  await assert.rejects(() => pacer.afterBytes(0), TypeError);
});

test('a shared read pacer serializes concurrent byte budgets without banking idle time', async () => {
  let now = 0;
  const waits = [];
  const readPacer = makeBytePacer({ bytesPerSecond: 1024 * 1024, maxIdleCreditMs: 0,
    now: () => now, wait: async ms => { waits.push(ms); now += ms; } });
  now = 10_000;
  await Promise.all([readPacer.afterBytes(1024 ** 2), readPacer.afterBytes(1024 ** 2)]);
  now += 50_000;
  await readPacer.afterBytes(1024 ** 2);
  assert.deepEqual(waits, [1000, 1000, 1000]);
});
