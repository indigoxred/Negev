import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { navigationPageServer } from './navigation-page.mjs';

const snapshotExpression = resultId => `({
  result: document.getElementById(${JSON.stringify(resultId)})?.textContent ?? null,
  stage: document.documentElement?.dataset.navigationFixtureStage ??
    document.documentElement?.dataset.discoverWindowStage ?? document.readyState,
  hash: location.hash,
  cards: document.querySelectorAll('#season-list a.poster-card').length,
  libraryCards: document.querySelectorAll('#library-list a.poster-card').length,
  searchCards: document.querySelectorAll('#results a.result, #library-search-results a.result').length,
  libraryStatus: document.querySelector('#library-state')?.textContent,
  airingStatus: document.querySelector('#airing-state')?.textContent,
  y: scrollY,
  focus: document.activeElement?.id || document.activeElement?.getAttribute('href') || document.activeElement?.tagName,
})`;

async function debuggerPage(profile, origin, signal) {
  let port;
  while (!port) {
    try {
      const endpoint = await readFile(path.join(profile, 'DevToolsActivePort'), { encoding: 'utf8', signal });
      port = debugPort(endpoint);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!port) await delay(50, undefined, { signal });
  }
  while (true) {
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal });
    if (!response.ok) throw Error('Browser page list returned ' + response.status);
    const page = (await response.json()).find(entry => entry.type === 'page' && entry.url.startsWith(origin + '/'));
    if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    await delay(50, undefined, { signal });
  }
}

// Keep Chromium running until the fixture reports, including its animation frames.
export async function runNavigationBrowser(browser, profile, url, {
  viewport = '1140,480', resultId = 'discover-check', reads = [],
} = {}) {
  const deadline = AbortSignal.timeout(45_000);
  const disconnected = new AbortController();
  const signal = AbortSignal.any([deadline, disconnected.signal]);
  const child = spawn(browser, ['--headless=new', '--no-first-run', '--disable-gpu',
    '--disable-dev-shm-usage', '--no-sandbox', '--window-size=' + viewport,
    '--user-data-dir=' + profile, '--remote-debugging-port=0', url.href],
  { stdio: 'ignore', windowsHide: true });
  child.once('error', error => disconnected.abort(error));
  const closed = new Promise(resolve => child.once('close', (code, exitSignal) => {
    disconnected.abort(Error('Browser exited ' + (exitSignal ?? code)));
    resolve();
  }));
  let socket;
  let stage = 'finding the browser page';
  let snapshot;
  try {
    const endpoint = await debuggerPage(profile, url.origin, signal);
    stage = 'opening the browser debugger';
    socket = new WebSocket(endpoint);
    socket.addEventListener('error', () => disconnected.abort(Error('Browser debugger connection failed')), { once: true });
    socket.addEventListener('close', () => disconnected.abort(Error('Browser debugger disconnected')), { once: true });
    await once(socket, 'open', { signal });
    const messages = on(socket, 'message', { signal });
    stage = 'waiting for the navigation fixture';
    for (let id = 1; ; id++) {
      signal.throwIfAborted();
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate',
        params: { expression: snapshotExpression(resultId), returnByValue: true } }));
      let message;
      do {
        const { value: [event] } = await messages.next();
        message = JSON.parse(event.data);
      } while (message.id !== id);
      if (message.error || message.result.exceptionDetails) {
        throw Error(message.error?.message ?? message.result.exceptionDetails.text);
      }
      snapshot = message.result.result.value;
      if (snapshot?.result) {
        assert.ok(!snapshot.result.startsWith('ERROR'), snapshot.result);
        return JSON.parse(snapshot.result);
      }
      await delay(50, undefined, { signal });
    }
  } catch (error) {
    const reason = deadline.aborted ? 'Navigation browser timed out after 45 seconds' :
      (signal.aborted ? signal.reason : error).message;
    throw Error(reason + ' while ' + stage + '; last page state: ' +
      JSON.stringify(snapshot ?? null) + '; observed reads: ' + JSON.stringify(reads), { cause: error });
  } finally {
    socket?.close();
    child.kill();
    await closed;
  }
}

export async function checkDiscoverWindow(browser, check, {
  hash = '#/discover', viewport = '1140,480', initiallyAvailable = false,
  returnedPresence,
} = {}) {
  const checkScript = `(async () => {
    const mark = stage => { document.documentElement.dataset.discoverWindowStage = stage; };
    const until = async (condition, stage = condition.toString()) => {
      mark(stage);
      for (let i = 0; i < 700; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('Discover window condition timed out at ' + stage);
    };
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const settle = async (stage = document.documentElement.dataset.discoverWindowStage) => {
      mark(stage + ' (waiting for frame 1)');
      await nextFrame();
      mark(stage + ' (waiting for frame 2)');
      await nextFrame();
      mark(stage + ' (frames complete)');
    };
    const cards = () => document.querySelectorAll('#season-list a.poster-card');
    const report = text => {
      const out = document.createElement('pre');
      out.id = 'discover-check';
      out.textContent = text;
      document.body.append(out);
    };
    try {
      await until(() => cards().length >= 18, 'first catalogue page');
      while (cards().length < 54) {
        const count = cards().length;
        const more = document.querySelector('#view-discover .browse-page-marker button');
        if (more?.textContent === 'Load more titles') more.click();
        await until(() => cards().length > count, 'continuation after ' + count + ' cards');
      }
      const origin = cards()[44], href = origin.getAttribute('href');
      origin.focus({ preventScroll: true });
      origin.scrollIntoView({ block: 'center', behavior: 'instant' });
      await settle('opening title 45 after deep scroll');
      const before = { cards: cards().length, y: scrollY, href,
        presence: origin.querySelector('.presence')?.textContent ?? null };
      origin.click();
      await until(() => location.hash === href && document.activeElement.id === 'main-content'
        && document.querySelector('#detail h1'), 'rendering title 45');
      const result = await (${check})();
      report(JSON.stringify({ before, ...result }));
    } catch (error) { report('ERROR ' + error.message); }
  })();`;
  const seasonalItems = Array.from({ length: 90 }, (_, i) => ({
    anidbId: i + 1, title: 'Navigation fixture ' + (i + 1),
    adult: false, type: 'Movie', releaseStatus: 'FINISHED',
    ...(initiallyAvailable && i === 44 ? { libraryPresence: { state: 'in_library', verifiedEpisodeCount: 1 } } : {}),
  }));
  const fixture = await navigationPageServer({ seasonalItems, checkScript,
    readCataloguePresence: returnedPresence && (() => returnedPresence) });
  const profile = await mkdtemp(path.join(tmpdir(), 'negev-navigation-'));
  const url = new URL(fixture.url);
  url.hash = hash;
  const reads = [];
  fixture.server.on('request', req => {
    const request = new URL(req.url, url);
    if (request.pathname === '/api/seasons') reads.push(Number(request.searchParams.get('after') || 0));
  });
  try {
    return { ...await runNavigationBrowser(browser, profile, url, { viewport, reads }), reads };
  } finally {
    await fixture.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

import {debugPort} from './browser-executable.mjs';
