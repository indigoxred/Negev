import test from 'node:test';
import assert from 'node:assert/strict';
import { startShokoSignalRFeed } from '../src/availability/shoko-signalr-feed.mjs';
import { createShokoFeedSupervisor } from '../src/availability/shoko-feed-supervisor.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function clock() {
  const timers = new Map(); let id = 0;
  return { timers, setTimer(fn) { timers.set(++id, fn); return id; }, clearTimer(key) { timers.delete(key); },
    fire() { assert.ok(timers.size, 'pending transport operation must have a deadline');
      const [key, fn] = timers.entries().next().value; timers.delete(key); fn(); } };
}
function transport(stall) {
  const handlers = new Map(), lifecycle = new Map(), calls = [];
  let enter, release, joins = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const wait = async phase => { if (phase === stall) { enter(); await gate; } };
  return { handlers, lifecycle, calls, entered, release,
    on(name, handler) { handlers.set(name, handler); }, off(name) { handlers.delete(name); },
    onreconnecting(fn) { lifecycle.set('reconnecting', fn); }, onreconnected(fn) { lifecycle.set('reconnected', fn); },
    onclose(fn) { lifecycle.set('close', fn); },
    async start() { calls.push('start'); await wait('start'); },
    async invoke(name) {
      calls.push(name);
      if (name === 'feed.join_single') { await wait(++joins === 1 ? 'join' : 'rejoin'); return true; }
      await wait('list'); return ['file'];
    },
    async stop() { calls.push('stop'); await wait('stop'); lifecycle.get('close')?.(); },
  };
}
const options = (connection, timers, flags = [], signal) => ({ baseUrl: 'http://shoko:8111/', apiKey: 'synthetic',
  consumer: { accept() {}, flagReconciliation: reason => flags.push(reason) }, signal,
  createConnection: () => connection, setTimer: timers.setTimer, clearTimer: timers.clearTimer, timeoutMs: 1000 });

for (const phase of ['start', 'join', 'list']) test(`feed handshake bounds a stalled ${phase} and ignores late completion`, async () => {
  const connection = transport(phase), timers = clock(), flags = [];
  const starting = startShokoSignalRFeed(options(connection, timers, flags));
  try {
    await connection.entered;
    timers.fire();
    await assert.rejects(starting, /timed out/);
    assert.equal(connection.calls.filter(call => call === 'stop').length, 1);
    assert.equal(connection.handlers.size, 0);
    connection.release(); await flush();
    assert.deepEqual(flags, [], 'late handshake cannot announce a connected feed');
    assert.equal(timers.timers.size, 0);
  } finally { connection.release(); const late = await starting.catch(() => null); await late?.close(); }
});

test('supervisor shutdown stops an initial join before waiting for it', async () => {
  const connection = transport('join'), timers = clock(), flags = [], scheduled = [];
  const supervisor = createShokoFeedSupervisor({ connect: ({ signal } = {}) => startShokoSignalRFeed(options(connection, timers, flags, signal)),
    onGap: () => flags.push('gap'), setTimer: fn => { scheduled.push(fn); return scheduled.length; }, clearTimer() {} });
  supervisor.start(); const running = scheduled.shift()(); await connection.entered;
  const closing = supervisor.close();
  try {
    await flush();
    assert.equal(connection.calls.filter(call => call === 'stop').length, 1);
    await closing;
    assert.equal(connection.handlers.size, 0);
    connection.release(); await running; await flush();
    assert.deepEqual(flags, []);
    assert.equal(scheduled.length, 0);
  } finally { connection.release(); await running; await closing; }
});

test('terminal transport close cancels an unfinished join immediately', async () => {
  const connection = transport('join'), timers = clock(), flags = [];
  const starting = startShokoSignalRFeed(options(connection, timers, flags));
  const settled = starting.then(() => 'started', () => 'rejected');
  try {
    await connection.entered;
    connection.lifecycle.get('close')();
    await flush();
    assert.equal(connection.calls.filter(call => call === 'stop').length, 1);
    assert.equal(await settled, 'rejected');
    assert.equal(connection.handlers.size, 0);
    assert.deepEqual(flags, ['feed_disconnected']);
  } finally { connection.release(); const late = await starting.catch(() => null); await late?.close(); }
});

test('closing a reconnect join suppresses late rejoins and reconciliation callbacks', async () => {
  const connection = transport('rejoin'), timers = clock(), flags = [];
  const feed = await startShokoSignalRFeed(options(connection, timers, flags));
  const rejoining = connection.lifecycle.get('reconnected')(); await connection.entered;
  try {
    await feed.close();
    connection.release(); await rejoining; await flush();
    assert.deepEqual(flags, ['feed_started']);
    assert.equal(connection.calls.filter(call => call === 'feed.list_joined').length, 1);
    assert.equal(connection.calls.filter(call => call === 'stop').length, 1);
  } finally { connection.release(); await rejoining; await feed.close(); }
});

test('a stalled transport stop has a deadline and closes handlers once', async () => {
  const connection = transport('stop'), timers = clock();
  const feed = await startShokoSignalRFeed(options(connection, timers));
  const closing = feed.close();
  try {
    await connection.entered;
    timers.fire();
    await assert.rejects(closing, /timed out/);
    await feed.closed;
    assert.equal(connection.handlers.size, 0);
    assert.equal(connection.calls.filter(call => call === 'stop').length, 1);
  } finally { connection.release(); await closing.catch(() => {}); }
});

test('supervisor cancels its wait even when a custom connector ignores the shutdown signal', async () => {
  const scheduled = []; let release, entered, closeCalls = 0, closed = false;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const supervisor = createShokoFeedSupervisor({ connect: async () => { entered(); await gate;
    return { closed: new Promise(() => {}), close: async () => { closeCalls++; } }; }, onGap() {},
    setTimer: fn => { scheduled.push(fn); return scheduled.length; }, clearTimer() {} });
  supervisor.start(); const running = scheduled.shift()(); await started;
  const closing = supervisor.close().then(() => { closed = true; });
  try { await flush(); assert.equal(closed, true); }
  finally { release(); await running; await closing; await flush(); }
  assert.equal(closeCalls, 1, 'a late connection is disposed, never installed');
  assert.equal(scheduled.length, 0);
});


for(const secondDisconnect of [false,true])test('supervisor is unready until the current subscription rejoin completes: '+secondDisconnect,async()=>{
  const connection=transport('rejoin'),timers=clock(),flags=[],scheduled=[];
  const supervisor=createShokoFeedSupervisor({connect:input=>startShokoSignalRFeed(options(connection,timers,flags,input.signal)),
    onGap:reason=>flags.push(reason),setTimer:fn=>{scheduled.push(fn);return scheduled.length;},clearTimer(){}});
  supervisor.start();await scheduled.shift()();
  try{
    assert.equal(supervisor.getState().state,'connected');
    connection.lifecycle.get('reconnecting')();assert.equal(supervisor.getState().state,'disconnected');
    const pending=connection.lifecycle.get('reconnected')();await connection.entered;
    assert.equal(supervisor.getState().state,'disconnected');
    if(secondDisconnect)connection.lifecycle.get('reconnecting')();
    connection.release();await pending;
    assert.equal(supervisor.getState().state,secondDisconnect?'disconnected':'connected');
    if(secondDisconnect){
      assert.equal(flags.filter(x=>x==='feed_reconnected').length,0,'an obsolete join cannot publish readiness');
      await connection.lifecycle.get('reconnected')();assert.equal(supervisor.getState().state,'connected');
    }
    assert.equal(flags.filter(x=>x==='feed_reconnected').length,1);
  }finally{connection.release();await supervisor.close();}
});
