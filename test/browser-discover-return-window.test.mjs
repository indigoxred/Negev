import test from 'node:test';
import assert from 'node:assert/strict';
import { findTestBrowser, browserSkipReason } from './helpers/browser-executable.mjs';
import { checkDiscoverWindow } from './helpers/discover-window.mjs';

const browser = findTestBrowser();
const hash = '#/discover?year=0&season=ALL&sort=score_desc&status=released';
for (const back of ['history', 'title-link']) {
  test('Discover '+back+' Back retains three loaded pages, deep scroll, focus and continuation',
    { skip: browser ? false : browserSkipReason }, async () => {
      const result = await checkDiscoverWindow(browser, `async () => {
        if (${JSON.stringify(back)} === 'history') history.back();
        else {
          const backLink = document.querySelector('#back-to-discover');
          backLink.focus({ preventScroll: true });
          backLink.click();
        }
        await until(() => location.hash === ${JSON.stringify(hash)} && document.activeElement.getAttribute('href') === href);
        await settle();
        return {
          cards: cards().length,
          y: scrollY,
          focused: document.activeElement.getAttribute('href'),
          retained: document.activeElement === origin,
          continuation: Boolean(document.querySelector('#view-discover .browse-page-marker')),
        };
      }`, { hash });
      assert.equal(result.before.cards, 54);
      assert.equal(result.before.href, '#/title/45');
      assert.ok(result.before.y > 0);
      assert.equal(result.cards, result.before.cards);
      assert.equal(result.y, result.before.y);
      assert.equal(result.focused, result.before.href);
      assert.equal(result.retained, true);
      assert.equal(result.continuation, true);
      assert.deepEqual(result.reads, [0, 18, 36], 'Back makes no catalogue refetch');
    });
}

for (const initiallyAvailable of [false, true]) {
  test('Discover Back rechecks a changed card badge: ' + (initiallyAvailable ? 'withdrawal' : 'arrival'),
    { skip: browser ? false : browserSkipReason }, async () => {
      const result = await checkDiscoverWindow(browser, `async () => {
        history.back();
        await until(() => location.hash === ${JSON.stringify(hash)} && document.activeElement === origin);
        await until(() => (origin.querySelector('.presence')?.textContent ?? null) !== before.presence,
          'refreshing the origin card availability');
        return { cards: cards().length, y: scrollY, presence: origin.querySelector('.presence')?.textContent ?? null };
      }`, { hash, initiallyAvailable, returnedPresence: initiallyAvailable
        ? { state: 'unknown', verifiedEpisodeCount: 0 }
        : { state: 'in_library', verifiedEpisodeCount: 1 } });
      assert.equal(result.cards, result.before.cards);
      assert.equal(result.y, result.before.y);
      assert.equal(result.presence, initiallyAvailable ? null : '1 item verified in Plex');
      assert.deepEqual(result.reads, [0, 18, 36]);
    });
}
