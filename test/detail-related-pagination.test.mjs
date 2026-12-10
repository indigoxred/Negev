import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createDetailRelated } from '../src/web/public/detail-related.mjs';

function node(tag, text, className) {
  return {
    tag, textContent: text, className, children: [], dataset: {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    querySelector(selector) {
      return this.children.find(child => child.className?.split(' ').includes(selector.slice(1)));
    },
    addEventListener(type, listener) { if (type === 'click') this.click = listener; },
  };
}

class Observer {
  observe() {}
  disconnect() {}
}

const links = (anidbId) => ({ state: 'related_titles', completeness: 'unproven', anidbId,
  items: anidbId === 18 ? [] : [{ anidbId: anidbId + 1, title: 'Film ' + (anidbId + 1), relation: 'Sequel' }] });

function mount(api) {
  const panel = node('section');
  const controller = createDetailRelated({
    item: { anidbId: 1, title: 'Film 1' }, data: { title: 'Film 1', episodes: [] }, api,
    isCurrentDetail: () => true, element: node, posterImage: () => node('img'),
    state: { searchItems: new Map() }, panel,
    IntersectionObserver: Observer, ResizeObserver: Observer,
    getComputedStyle: () => ({ gridTemplateColumns: '180px 180px 180px' }),
  });
  return { controller, button: panel.querySelector('.related-trigger') };
}

test('an expanded related-title chain keeps its continuation until all 18 titles are visited', async () => {
  const { controller, button } = mount(async url => {
    const parts = url.split('/');
    return parts.at(-1) === 'related' ? links(Number(parts.at(-2))) : {};
  });
  await controller.loadRelated({ initial: true });
  button.click();
  await setImmediate();
  assert.ok(controller.family.next());
  assert.equal(button.hidden, false);
  button.click();
  await setImmediate();
  assert.equal(controller.family.items().length, 18);
});

test('a delayed related card result preserves the retry after the traversal fails', async () => {
  let resolveCard;
  const cardRead = new Promise(resolve => { resolveCard = resolve; });
  const { controller, button } = mount(async url => {
    if (url.endsWith('/1/related')) return links(1);
    if (url.endsWith('/2/related')) throw Object.assign(Error('Busy'), { status: 503 });
    return cardRead;
  });
  await controller.loadRelated();
  await controller.loadRelated();
  assert.equal(button.textContent, 'Try related titles again');
  resolveCard({ state: 'detail_pending', anidbId: 2 });
  await setImmediate();
  assert.equal(button.textContent, 'Try related titles again');
  assert.equal(button.hidden, false);
});
