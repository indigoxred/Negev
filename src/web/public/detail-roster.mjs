import { createEpisodePager } from './episode-pages.mjs';

export function sameEntry(old, fresh) {
  return !!old && !!fresh && old.id === fresh.id && old.type === fresh.type &&
    old.number === fresh.number;
}

export function changedRoster(data, pager, page) {
  if (page.total !== data.total || page.releaseState !== data.releaseState ||
      page.episodeCount !== data.episodeCount || page.kind !== data.kind) return true;
  const old = pager.episodes.filter(e=>pager.pageFor(e.id)===page.page);
  return old.length !== page.episodes.length ||
    old.some((entry,i)=>!sameEntry(entry,page.episodes[i]));
}

// Revalidate the loaded prefix before rebuilding. Never copy evidence from
// the old pager. Long rosters can still use Show more after a structural edit.
export async function replacementPager(first, previous, readPage, current) {
  const pager = createEpisodePager(first);
  for (let i=0; i<2 && pager.nextPage && previous.episodes.some(e=>
      previous.pageFor(e.id)===pager.nextPage); i++) {
    const page = await readPage(pager.nextPage);
    if (!current() || pager.append(page).state!=='appended') return;
  }
  return pager;
}

export function captureTitleView(panel, previous, fresh) {
  const current = new Map(fresh.episodes.map(e=>[e.id,e]));
  const kept = new Set(previous.episodes.filter(e=>sameEntry(e,current.get(e.id))).map(e=>String(e.id)));
  const expanded = new Set([...panel.querySelectorAll('details[open]')].map(n=>n.className));
  const active = document.activeElement;
  const focus = panel.contains(active);
  const row = active?.closest('.episode-entry')?.dataset.episodeId;
  const selected = [...panel.querySelectorAll('select[data-entry-picker]')]
    .map(n=>({key:n.dataset.entryPicker,value:n.value,focused:active===n}));
  const y = window.scrollY;
  const reviewing = !!panel.querySelector('dialog[open], [data-reviewing="true"], .request-review:not([hidden])');
  const anchor = [...panel.querySelectorAll('.episode-entry')].find(n=>
    kept.has(n.dataset.episodeId) && n.getBoundingClientRect().bottom>0 &&
    n.getBoundingClientRect().top<window.innerHeight);
  const top = anchor?.getBoundingClientRect().top;
  return () => {
    for (const d of panel.querySelectorAll('details')) if (expanded.has(d.className)) d.open=true;
    let invalid = !!row && !kept.has(row);
    let target;
    for (const choice of selected) {
      const node = panel.querySelector('select[data-entry-picker="'+choice.key+'"]');
      if (!choice.value) continue;
      const valid = kept.has(choice.value) && node && [...node.options].some(o=>o.value===choice.value);
      if (!valid) invalid=true;
      if (node) {
        node.value=valid ? choice.value : '';
        node.dispatchEvent(new Event('change'));
        if (choice.focused) target=node;
      }
    }
    if (invalid || reviewing) {
      const note=document.createElement('p');
      note.setAttribute('role','status');
      note.textContent=invalid ? 'The selected episode changed or was removed. Please choose again.'
        : 'The episode list changed. Review your request again before submitting.';
      panel.prepend(note);
    }
    if (row && kept.has(row)) {
      const next=panel.querySelector('.episode-entry[data-episode-id="'+row+'"]');
      target=[...next?.querySelectorAll('button, a')??[]].find(n=>n.textContent===active.textContent);
    }
    if (focus) {
      const heading=panel.querySelector('h1');
      if (heading) heading.tabIndex=-1;
      (target ?? heading)?.focus({preventScroll:true});
    }
    const next=anchor && panel.querySelector('.episode-entry[data-episode-id="'+anchor.dataset.episodeId+'"]');
    if (next) window.scrollBy(0,next.getBoundingClientRect().top-top);
    else window.scrollTo(0,y);
  };
}
