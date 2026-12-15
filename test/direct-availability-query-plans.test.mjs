import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDirectAvailabilityQueue } from '../src/availability/direct-availability-queue.mjs';
import { directAvailabilityQueries } from '../src/availability/direct-availability-queries.mjs';

test('mixed populated availability queues use ordered claim indexes without table scans or sorting', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'negev-availability-query-plans-')), dbPath = path.join(root, 'state.sqlite');
  const queue = openDirectAvailabilityQueue(dbPath), db = new DatabaseSync(dbPath), now = 1_000_000;
  t.after(async () => { db.close(); queue.close(); await rm(root, { recursive: true, force: true }); });
  const seed = db.prepare(`INSERT INTO direct_availability_targets
    (anidb_id,episode_id,observed_ms,due_ms,version,priority,state,interactive_until_ms)
    VALUES (?,?,?,?,1,?,?,?)`);
  db.exec('BEGIN');
  try {
    for (let id = 1; id <= 50_000; id++) seed.run(id, 1000 + id, id,
      id % 5 === 0 ? 500 : 2_000_000, id % 2, ['pending', 'checking', 'unknown'][id % 3],
      id % 7 === 0 ? 1_100_000 : 0);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  db.exec('ANALYZE');
  const results = [];
  for (const [name, sql] of Object.entries(directAvailabilityQueries)) {
    const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => now);
    const plans = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail);
    const query = db.prepare(sql), started = performance.now();
    for (let read = 0; read < 200; read++) query.get(...args);
    results.push({ name, plans, reads: 200, elapsedMs: Number((performance.now() - started).toFixed(3)) });
  }
  t.diagnostic(JSON.stringify({ rows: 50_000, sqlite: db.prepare('SELECT sqlite_version() AS version').get().version, results }));
  for (const { name, plans } of results) {
    if (name === 'pendingDue') assert.ok(plans.some(plan => plan.includes('direct_availability_pending_due')));
    if (name === 'unprovedDue') assert.ok(plans.some(plan => plan.includes('direct_availability_unproved_due')));
    assert.ok(plans.every(plan => !/SCAN direct_availability_targets$/.test(plan)), `${name}: ${plans.join('; ')}`);
    assert.ok(plans.every(plan => !/TEMP B-TREE/.test(plan)), `${name}: ${plans.join('; ')}`);
  }
});
