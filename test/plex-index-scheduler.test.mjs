import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlexIndexScheduler } from '../src/availability/plex-index-scheduler.mjs';

test('one page per tick rotates sections and occasionally revisits newest cards', async () => {
  const calls = [];
  const scheduler = createPlexIndexScheduler({
    sections: { episode: [102], movie: [9] }, recentEvery: 3,
    tickPage: async (input) => { calls.push(['page', input]); return { state: 'page_indexed' }; },
    tickRecent: async (input) => { calls.push(['recent', input]); return { state: 'page_indexed' }; },
  });
  for (let i = 0; i < 6; i++) assert.equal((await scheduler.runOnce()).state, 'page_indexed');
  assert.deepEqual(calls, [
    ['page', { kind: 'episode', libraryId: 102 }],
    ['page', { kind: 'movie', libraryId: 9 }],
    ['page', { kind: 'episode', libraryId: 102 }],
    ['page', { kind: 'movie', libraryId: 9 }],
    ['recent', { kind: 'episode', libraryId: 102 }],
    ['recent', { kind: 'movie', libraryId: 9 }],
  ]);
  await scheduler.close();
});

test('overlapping ticks do not create a Plex read backlog', async () => {
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const scheduler = createPlexIndexScheduler({ sections: { episode: [102], movie: [] },
    tickPage: async () => { entered(); return new Promise((resolve) => { release = resolve; }); },
    tickRecent: async () => ({ state: 'page_indexed' }) });
  const first = scheduler.runOnce();
  await started;
  assert.deepEqual(await scheduler.runOnce(), { state: 'held', reason: 'scheduler_busy' });
  const closing = scheduler.close();
  release({ state: 'page_indexed' });
  await first;
  await closing;
  assert.deepEqual(await scheduler.runOnce(), { state: 'held', reason: 'scheduler_closed' });
});

test('a fresh arrival checks successive newest pages and then resumes the normal sweep', async () => {
  let arrival = true;
  const calls = [];
  const scheduler = createPlexIndexScheduler({
    sections: { episode: [102], movie: [] },
    hasRecentArrival: () => arrival,
    tickPage: async (input) => { calls.push(['page', input]); return { state: 'page_indexed' }; },
    tickRecent: async (input) => { calls.push(['recent', input]);
      return { state: 'page_indexed', nextOffset: input.offset + 5 }; },
  });
  await scheduler.runOnce();
  await scheduler.runOnce();
  await scheduler.runOnce();
  arrival = false;
  await scheduler.runOnce();
  assert.deepEqual(calls, [
    ['recent', { kind: 'episode', libraryId: 102, offset: 0 }],
    ['recent', { kind: 'episode', libraryId: 102, offset: 5 }],
    ['recent', { kind: 'episode', libraryId: 102, offset: 10 }],
    ['page', { kind: 'episode', libraryId: 102 }],
  ]);
  await scheduler.close();
});

test('a failed arrival page retries the same bounded offset', async () => {
  const offsets = [];
  let first = true;
  const scheduler = createPlexIndexScheduler({
    sections: { episode: [102], movie: [] }, hasRecentArrival: () => true,
    tickPage: async () => ({ state: 'page_indexed' }),
    tickRecent: async ({ offset }) => { offsets.push(offset);
      if (first) { first = false; return { state: 'held', reason: 'plex_unavailable' }; }
      return { state: 'page_indexed', nextOffset: 5 }; },
  });
  await scheduler.runOnce();
  await scheduler.runOnce();
  assert.deepEqual(offsets, [0, 0]);
  await scheduler.close();
});

test('invalid section list and too-fast interval are rejected', () => {
  const base = { sections: { episode: [102], movie: [] },
    tickPage: async () => ({}), tickRecent: async () => ({}) };
  assert.throws(() => createPlexIndexScheduler({ ...base,
    sections: { episode: [102, 102], movie: [] } }), TypeError);
  assert.throws(() => createPlexIndexScheduler({ ...base,
    intervalMs: 1000 }), TypeError);
  assert.doesNotThrow(() => createPlexIndexScheduler({ ...base,
    intervalMs: 15_000 }));
  assert.throws(() => createPlexIndexScheduler({ ...base,
    intervalMs: 14_999 }), TypeError);
});

test('recent remaps get a bounded changed page without replacing new arrivals or persistent progress',async()=>{
 const calls=[];
 const scheduler=createPlexIndexScheduler({sections:{episode:[102],movie:[]},
   tickPage:async()=>calls.push('full'),tickRecent:async x=>calls.push(x.updated?'updated':'added')});
 for(let i=0;i<10;i++)await scheduler.runOnce();
 await scheduler.close();
 assert.deepEqual(calls,['full','full','full','full','updated','full','full','full','full','added']);
});

test('sustained arrivals preserve every fourth retry and rotate changed pages beyond the first',async()=>{
 const updated=[],added=[];
 let full=0;
 const scheduler=createPlexIndexScheduler({sections:{episode:[102],movie:[]},hasRecentArrival:()=>true,
   tickPage:async()=>{full++;return {state:'page_indexed'};},
   tickRecent:async x=>{
     (x.updated?updated:added).push(x.offset??0);
     return {state:'page_indexed',nextOffset:(x.offset??0)+5};
   }});
 for(let n=0;n<240;n++)await scheduler.runOnce();
 await scheduler.close();
 assert.equal(full,60);
 assert.equal(added.length+updated.length,180);
 assert.deepEqual(updated.slice(0,6),[0,5,10,0,5,10]);
 assert.ok(added.length>=156);
 assert.deepEqual(added.slice(0,9),[0,5,10,0,5,10,0,5,10]);
});
