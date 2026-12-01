import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { navigationPageServer } from './navigation-page.mjs';

export async function checkDiscoverWindow(browser, check, {
  hash = '#/discover', viewport = '1140,480',
} = {}) {
  const checkScript = `(async () => {
    const until = async condition => {
      for (let i = 0; i < 700; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('Discover window condition timed out');
    };
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const settle = async () => { await nextFrame(); await nextFrame(); };
    const cards = () => document.querySelectorAll('#season-list a.poster-card');
    const report = text => {
      const out = document.createElement('pre');
      out.id = 'discover-check';
      out.textContent = text;
      document.body.append(out);
    };
    try {
      await until(() => cards().length >= 18);
      while (cards().length < 54) {
        const count = cards().length;
        const more = document.querySelector('#view-discover .browse-page-marker button');
        if (more?.textContent === 'Load more titles') more.click();
        await until(() => cards().length > count);
      }
      const origin = cards()[44], href = origin.getAttribute('href');
      origin.focus({ preventScroll: true });
      origin.scrollIntoView({ block: 'center', behavior: 'instant' });
      await settle();
      const before = { cards: cards().length, y: scrollY, href };
      origin.click();
      await until(() => location.hash === href && document.activeElement.id === 'main-content'
        && document.querySelector('#detail h1'));
      const result = await (${check})();
      report(JSON.stringify({ before, ...result }));
    } catch (error) { report('ERROR ' + error.message); }
  })();`;
  const seasonalItems = Array.from({ length: 90 }, (_, i) => ({
    anidbId: i + 1, title: 'Navigation fixture ' + (i + 1),
    adult: false, type: 'Movie', releaseStatus: 'FINISHED',
  }));
  const fixture = await navigationPageServer({ seasonalItems, checkScript });
  const profile = await mkdtemp(path.join(tmpdir(), 'negev-navigation-'));
  const url = new URL(fixture.url);
  url.hash = hash;
  const reads = [];
  fixture.server.on('request', req => {
    const request = new URL(req.url, url);
    if (request.pathname === '/api/seasons') reads.push(Number(request.searchParams.get('after') || 0));
  });
  try {
    const html = await new Promise((resolve, reject) => {
      const child = spawn(browser, ['--headless=new', '--no-first-run', '--disable-gpu',
        '--disable-dev-shm-usage', '--no-sandbox', '--window-size=' + viewport,
        '--user-data-dir=' + profile, '--virtual-time-budget=30000', '--dump-dom', url.href],
      { stdio: ['ignore', 'pipe', 'ignore'] });
      let output = '';
      const timer = setTimeout(() => { child.kill(); reject(Error('Navigation browser timed out')); }, 45000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { output += chunk; });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve(output);
        else reject(Error('Browser exited ' + code));
      });
    });
    const match = /<pre id="discover-check"[^>]*>([^<]+)<\/pre>/.exec(html);
    assert.ok(match, 'real browser completed navigation sequence');
    assert.ok(!match[1].startsWith('ERROR'), match[1]);
    return { ...JSON.parse(match[1].replaceAll('&quot;', '"')), reads };
  } finally {
    await fixture.close();
    await rm(profile, { recursive: true, force: true });
  }
}
