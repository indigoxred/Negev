import { createBrowseController } from '../../src/web/public/browse-controller.mjs';
import { createResponseEpoch } from '../../src/web/public/response-epoch.mjs';

export function createBrowseFixture(overrides = {}) {
  const nodes = new Map();
  const element = (tag = 'div', text = '',className='') => ({ tag, textContent: text, className,dataset: {}, value: '',
    children: [], classList: { add() {}, remove() {}, toggle() {} },
    append(...children) { this.children.push(...children);for(const child of children)if(typeof child==='object')child.parentNode=this; },
    insertBefore(child, other) { child.remove(); const index = this.children.indexOf(other); child.parentNode = this;
      this.children.splice(index < 0 ? this.children.length : index, 0, child); },
    contains(node) { for (let parent = node; parent; parent = parent.parentNode) if (parent === this) return true; return false; },
    replaceChildren(...children) { for(const child of this.children)if(typeof child==='object')child.parentNode=null;this.children=[];this.append(...children); },
    listeners:new Map(),addEventListener(name,fn) { this.listeners.set(name,fn); }, setAttribute() {},
    remove() {if(this.parentNode){const siblings=this.parentNode.children;const index=siblings.indexOf(this);if(index>=0)siblings.splice(index,1);this.parentNode=null;}},after(node) { this.nextSibling=node; },
    querySelector(selector) {return this.querySelectorAll(selector)[0]??null;},
    querySelectorAll(selector) {const descendants=this.children.filter(x=>typeof x==='object').flatMap(child=>[child,...child.querySelectorAll?.('*')??[]]);return descendants.filter(child=>selector==='*'||selector[0]==='.'&&child.className?.split(' ').includes(selector.slice(1)));} });
  const byId = id => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
  const deps = { byId, element, state: { user: { id: 1 }, libraryLoaded: false,
    libraryAfter: null, searchItems: new Map() }, sessionResponses: createResponseEpoch(),
    airingResponses: createResponseEpoch(), airingSeasonResponses: createResponseEpoch(),
    libraryResponses: createResponseEpoch(), seasonalResponses: createResponseEpoch(),
    genreSelections: { airing: new Set(), season: new Set() },
    api: () => new Promise(() => {}), location: { hash: '#/library' },
    window: { scrollY: 0, innerHeight: 900 }, document: { createDocumentFragment: () => element(),createTextNode:value=>element('#text',value) },
    ...overrides };
  return { controller: createBrowseController(deps), deps, nodes, byId };
}
