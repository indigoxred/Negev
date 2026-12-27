import * as signalR from '@microsoft/signalr';

const targets = ['file:detected', 'file:hashed', 'file:relocated',
  'file:deleted', 'file:updated'];

function defaultConnection({ url, accessTokenFactory }) {
  return new signalR.HubConnectionBuilder()
    .withUrl(url, { accessTokenFactory })
    .withAutomaticReconnect()
    .configureLogging(signalR.LogLevel.Error)
    .build();
}

// Opt-in transport. Installed-server joining is proved; genuine file-event
// delivery still needs a controlled proof. Importing the module starts nothing.
export async function startShokoSignalRFeed({ baseUrl, apiKey, consumer,
  createConnection = defaultConnection, signal, timeoutMs = 15_000,
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Invalid Shoko URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || base.pathname !== '/' ||
      typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey) ||
      typeof consumer?.accept !== 'function' ||
      typeof consumer?.flagReconciliation !== 'function' ||
      typeof createConnection !== 'function' || typeof setTimer !== 'function' || typeof clearTimer !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      (signal !== undefined && !(signal instanceof AbortSignal))) {
    throw new TypeError('Invalid Shoko feed configuration');
  }
  if (signal?.aborted) throw new DOMException('Shoko feed stopped', 'AbortError');
  const url = new URL('/signalr/aggregate', base).href;
  const connection = createConnection({ url, accessTokenFactory: () => apiKey });
  if (typeof connection?.on !== 'function' || typeof connection?.off !== 'function' ||
      typeof connection?.onreconnecting !== 'function' ||
      typeof connection?.onreconnected !== 'function' ||
      typeof connection?.onclose !== 'function' ||
      typeof connection?.start !== 'function' ||
      typeof connection?.invoke !== 'function' ||
      typeof connection?.stop !== 'function') {
    throw new TypeError('Invalid Shoko SignalR connection');
  }
  let stopping = false;
  let ready = false, readinessGeneration = 0;
  let closing;
  const shutdown = new AbortController();
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const flagConsumerFailure = () => {
    try { consumer.flagReconciliation('event_consumer_failed'); }
    catch { /* Keep a failed event handler from rejecting the transport. */ }
  };
  // Shoko sends these as fire-and-forget invocations. Returning a consumer
  // result makes SignalR reply to a call for which Shoko expects no result.
  const handlers = new Map(targets.map((target) => [target, (event) => {
    if (stopping) return;
    try {
      void Promise.resolve(consumer.accept(target, [event]))
        .catch(flagConsumerFailure);
    } catch { flagConsumerFailure(); }
  }]));
  if (typeof consumer.releaseSearch==='function') handlers.set('release:search.completed',event=>{
    if (!stopping && ready) {
      try { consumer.releaseSearch(event); } catch { /* advisory only */ }
    }
  });
  for (const [target, handler] of handlers) connection.on(target, handler);
  const bounded = (operation, cancellable = true) => {
    let timer, abort;
    const cancelled = new Promise((_, reject) => {
      if (!cancellable) return;
      abort = () => reject(new DOMException('Shoko feed stopped', 'AbortError'));
      shutdown.signal.addEventListener('abort', abort, { once: true });
      if (shutdown.signal.aborted) abort();
    });
    const deadline = new Promise((_, reject) => {
      timer = setTimer(() => reject(new Error('Shoko feed operation timed out')), timeoutMs);
    });
    const task = Promise.resolve().then(() => {
      if (cancellable && shutdown.signal.aborted) throw new DOMException('Shoko feed stopped', 'AbortError');
      return operation();
    });
    return Promise.race([task, deadline, cancelled]).finally(() => {
      clearTimer(timer);
      if (abort) shutdown.signal.removeEventListener('abort', abort);
    });
  };
  const stop = () => {
    if (closing) return closing;
    stopping = true;
    ready=false;readinessGeneration++;
    shutdown.abort();
    signal?.removeEventListener('abort', abortFeed);
    for (const [target, handler] of handlers) connection.off(target, handler);
    // Stopping must itself be bounded, independently of the cancelled join.
    closing = bounded(() => connection.stop(), false).finally(resolveClosed);
    return closing;
  };
  const abortFeed = () => { void stop().catch(() => {}); };
  signal?.addEventListener('abort', abortFeed, { once: true });
  const join = async () => {
    // Shoko 6's hub method has two SignalR arguments even though its
    // nullable lastConnectedAt parameter has a C# default value.
    await bounded(() => connection.invoke('feed.join_single', 'file', null));
    const joined = await bounded(() => connection.invoke('feed.list_joined'));
    if (!Array.isArray(joined) || !joined.includes('file')) {
      throw new Error('Shoko file feed unavailable');
    }
    if (typeof consumer.releaseSearch==='function') {
      // Optional: never delay readiness or disconnect the ordinary file feed.
      void Promise.resolve().then(()=>connection.invoke('feed.join_single','release',null)).catch(()=>{});
    }
  };
  connection.onreconnecting(() => {
    ready=false;readinessGeneration++;
    if (!stopping) consumer.flagReconciliation('feed_disconnected');
  });
  connection.onreconnected(async () => {
    if (stopping) return;
    ready=false;
    const generation=++readinessGeneration;
    try {
      await join();
      if (stopping||generation!==readinessGeneration) return;
      ready=true;
      consumer.flagReconciliation('feed_reconnected');
    } catch {
      if (stopping||generation!==readinessGeneration) return;
      try { consumer.flagReconciliation('feed_disconnected'); } catch { flagConsumerFailure(); }
      await stop().catch(() => {});
    }
  });
  connection.onclose(() => {
    ready=false;readinessGeneration++;
    if (!stopping) {
      try { consumer.flagReconciliation('feed_disconnected'); } catch { flagConsumerFailure(); }
      void stop().catch(() => {});
    }
    resolveClosed();
  });
  try {
    const generation=readinessGeneration;
    await bounded(() => connection.start());
    await join();
    if (stopping||generation!==readinessGeneration) throw new DOMException('Shoko feed stopped', 'AbortError');
    ready=true;
    consumer.flagReconciliation('feed_started');
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  return {
    closed,
    close: stop,
    getState:()=>({state:ready&&!stopping?'connected':'disconnected'}),
  };
}
