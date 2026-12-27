import test from 'node:test';
import assert from 'node:assert/strict';
import { HubConnection, JsonHubProtocol, NullLogger } from '@microsoft/signalr';
import { createShokoFeedSupervisor } from '../src/availability/shoko-feed-supervisor.mjs';
import { startShokoSignalRFeed } from '../src/availability/shoko-signalr-feed.mjs';

const fakeConnection = ({ joined = ['file'] } = {}) => {
  const handlers = new Map();
  const lifecycle = new Map();
  const calls = [];
  return {
    handlers, lifecycle, calls,
    on(name, handler) { handlers.set(name, handler); },
    off(name) { handlers.delete(name); },
    onreconnecting(handler) { lifecycle.set('reconnecting', handler); },
    onreconnected(handler) { lifecycle.set('reconnected', handler); },
    onclose(handler) { lifecycle.set('close', handler); },
    async start() { calls.push(['start']); },
    async invoke(name, ...args) {
      calls.push(['invoke', name, ...args]);
      if (name === 'feed.join_single') {
        assert.deepEqual(args, ['file', null]);
        return true;
      }
      assert.equal(name, 'feed.list_joined');
      assert.deepEqual(args, []);
      return joined;
    },
    async stop() { calls.push(['stop']); },
  };
};

test('subscriber joins Shoko file feed and forwards exact file events', async () => {
  const connection = fakeConnection();
  const events = [];
  const flags = [];
  const feed = await startShokoSignalRFeed({ baseUrl: 'http://shoko:8111/',
    apiKey: 'synthetic-key', consumer: { accept: (...args) => events.push(args),
      flagReconciliation: (reason) => flags.push(reason) },
    createConnection: ({ url, accessTokenFactory }) => {
      assert.equal(url, 'http://shoko:8111/signalr/aggregate');
      assert.equal(accessTokenFactory(), 'synthetic-key');
      return connection;
    } });
  assert.deepEqual(connection.calls.slice(0, 3),
    [['start'], ['invoke', 'feed.join_single', 'file', null],
      ['invoke', 'feed.list_joined']]);
  assert.equal(connection.handlers.get('file:hashed')({ FileID: 42 }), undefined);
  assert.deepEqual(events, [['file:hashed', [{ FileID: 42 }]]]);
  assert.deepEqual(flags, ['feed_started']);
  await feed.close();
  assert.equal(connection.calls.at(-1)[0], 'stop');
  assert.equal(connection.handlers.size, 0);
});

test('failed asynchronous file consumers request reconciliation without replying to Shoko', async () => {
  const connection = fakeConnection();
  const flags = [];
  const feed = await startShokoSignalRFeed({ baseUrl: 'http://shoko:8111/',
    apiKey: 'synthetic-key', consumer: {
      accept: async () => { throw new Error('synthetic consumer failure'); },
      flagReconciliation: (reason) => flags.push(reason),
    }, createConnection: () => connection });
  assert.equal(connection.handlers.get('file:hashed')({ FileID: 42 }), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(flags, ['feed_started', 'event_consumer_failed']);
  await feed.close();
});

test('refused feed fails closed and disconnects', async () => {
  const connection = fakeConnection({ joined: [] });
  await assert.rejects(startShokoSignalRFeed({ baseUrl: 'http://shoko:8111/',
    apiKey: 'synthetic-key', consumer: { accept() {}, flagReconciliation() {} },
    createConnection: () => connection }), /Shoko file feed unavailable/);
  assert.equal(connection.calls.at(-1)[0], 'stop');
});

test('reconnection and terminal close flag missing-event reconciliation', async () => {
  const connection = fakeConnection();
  const flags = [];
  const feed = await startShokoSignalRFeed({ baseUrl: 'http://shoko:8111/',
    apiKey: 'synthetic-key', consumer: { accept() {},
      flagReconciliation: (reason) => flags.push(reason) },
    createConnection: () => connection });
  connection.lifecycle.get('reconnecting')();
  await connection.lifecycle.get('reconnected')();
  connection.lifecycle.get('close')();
  assert.equal(typeof feed.closed?.then, 'function');
  await feed.closed;
  assert.deepEqual(flags, ['feed_started', 'feed_disconnected',
    'feed_reconnected', 'feed_disconnected']);
  assert.equal(connection.calls.filter((call) => call[0] === 'invoke').length, 4);
  await feed.close();
});

test('invalid endpoint or missing consumer prevents a connection', async () => {
  let calls = 0;
  await assert.rejects(startShokoSignalRFeed({ baseUrl: 'http://shoko:8111/path',
    apiKey: 'synthetic-key', consumer: { accept() {}, flagReconciliation() {} },
    createConnection: () => { calls++; } }), TypeError);
  assert.equal(calls, 0);
});

test('obsolete rejected rejoin cannot stop a newer verified feed', async () => {
  const connection = fakeConnection(), originalInvoke = connection.invoke;
  let joins = 0, rejectOld;
  connection.invoke = function(name, ...args) {
    if (name === 'feed.join_single' && ++joins === 2) return new Promise((_, reject) => { rejectOld = reject; });
    return originalInvoke.call(this, name, ...args);
  };
  const feed = await startShokoSignalRFeed({ baseUrl: 'http://shoko/', apiKey: 'x',
    consumer: { accept() {}, flagReconciliation() {} }, createConnection: () => connection });
  try {
    connection.lifecycle.get('reconnecting')();
    const old = connection.lifecycle.get('reconnected')();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(feed.getState().state, 'disconnected');
    connection.lifecycle.get('reconnecting')();
    await connection.lifecycle.get('reconnected')();
    assert.equal(feed.getState().state, 'connected');
    rejectOld(new Error('obsolete transport'));
    await old;
    assert.equal(feed.getState().state, 'connected');
    assert.equal(connection.calls.filter(call => call[0] === 'stop').length, 0);
  } finally { await feed.close(); }
});

for (const mode of ['single', 'second_disconnect', 'current_failure']) {
  test(`installed SignalR reconnect lifecycle: ${mode}`, async () => {
    let joins = 0, starts = 0, stops = 0, feed, nextTimer = 0;
    const timers = new Map(), flags = [];
    const wire = { features: {}, baseUrl: 'http://shoko/', connectionId: 'controlled',
      async start() { starts++; }, async stop(error) { stops++; this.onclose?.(error); },
      async send(data) {
        for (const raw of data.split('\u001e').filter(Boolean)) {
          const message = JSON.parse(raw);
          if (message.protocol) queueMicrotask(() => this.onreceive('{}\u001e'));
          if (message.type !== 1) continue;
          if (message.target === 'feed.join_single' && ++joins === 2 && mode === 'second_disconnect') continue;
          const completion = { type: 3, invocationId: message.invocationId,
            ...(mode === 'current_failure' && joins === 2 ? { error: 'current join refused' }
              : { result: message.target === 'feed.list_joined' ? ['file'] : null }) };
          queueMicrotask(() => this.onreceive(JSON.stringify(completion) + '\u001e'));
        }
      } };
    const hub = HubConnection.create(wire, NullLogger.instance, new JsonHubProtocol(),
      { nextRetryDelayInMilliseconds: () => 0 }, 30000, 15000, 100000);
    const setTimer = (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; };
    const clearTimer = id => timers.delete(id);
    const supervisor = createShokoFeedSupervisor({ setTimer, clearTimer, onGap() {},
      connect: async ({ signal }) => (feed = await startShokoSignalRFeed({ baseUrl: 'http://shoko/', apiKey: 'x',
        consumer: { accept() {}, flagReconciliation: reason => flags.push(reason) },
        createConnection: () => hub, signal, setTimer, clearTimer })) });
    try {
      supervisor.start();
      const initial = [...timers.values()][0]; timers.clear(); await initial.fn();
      assert.equal(feed.getState().state, 'connected');
      wire.onclose(new Error('first disconnect'));
      for (let n = 0; n < 100 && joins < 2; n++) await new Promise(resolve => setTimeout(resolve, 1));
      assert.equal(joins, 2);
      if (mode === 'second_disconnect') wire.onclose(new Error('second disconnect'));
      for (let n = 0; n < 100 && (mode === 'current_failure'
        ? ![...timers.values()].some(timer => timer.ms === 300000)
        : feed.getState().state !== 'connected'); n++) await new Promise(resolve => setTimeout(resolve, 1));
      assert.equal(supervisor.getState().state, mode === 'current_failure' ? 'disconnected' : 'connected');
      assert.equal(hub.state, mode === 'current_failure' ? 'Disconnected' : 'Connected');
      assert.equal(starts, mode === 'second_disconnect' ? 3 : 2);
      assert.equal(stops, mode === 'current_failure' ? 1 : 0);
      assert.deepEqual([...timers.values()].map(timer => timer.ms), mode === 'current_failure' ? [300000] : []);
    } finally { await supervisor.close(); }
  });
}

for (const supported of [true,false]) test('optional release events preserve the file subscription, supported='+supported,async()=>{
 const connection=fakeConnection(),invoke=connection.invoke,files=[],searches=[];
 connection.invoke=async(name,...args)=>{
   if(name==='feed.join_single'&&args[0]==='release'){
     if(!supported)throw Error('optional group unavailable');
     return true;
   }
   return invoke(name,...args);
 };
 const feed=await startShokoSignalRFeed({baseUrl:'http://fixture/',apiKey:'synthetic',
   consumer:{releaseSearch:e=>searches.push(e),accept:t=>files.push(t),flagReconciliation(){}},
   createConnection:()=>connection});
 try{
   if(supported)connection.handlers.get('release:search.completed')({FileID:42});
   connection.handlers.get('file:hashed')({FileID:42});
   assert.deepEqual(files,['file:hashed']);
   assert.equal(searches.length,Number(supported));
 }finally{await feed.close();}
});
