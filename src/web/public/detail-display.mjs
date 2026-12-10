import { detailAliasText, displayTitlePunctuation } from './title-preference.mjs';
import { nextAirDateLabel } from './episode-schedule.mjs';

function synopsisText(text) {
  const tags = /\[\/spoiler\s*\]|\[spoiler(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\]]*))?\s*\]/gi;
  let plain = '', full = '', depth = 0, offset = 0;
  for (const tag of text.matchAll(tags)) {
    const part = text.slice(offset, tag.index);
    full += part;
    if (!depth) plain += part;
    if (tag[0].startsWith('[/')) depth = Math.max(0, depth - 1);
    else depth++;
    offset = tag.index + tag[0].length;
  }
  const tail = text.slice(offset);
  full += tail;
  if (!depth) plain += tail;
  return { plain: plain.trim(), full: full.trim() };
}

export function createDetailDisplay({ onTitleRendered,isCurrentDetail, state, panel, titleLabel, item, setPendingTitleKind, earlyRequest, displaySummary, element, titleBlock }) {
  let displayReleaseStatus = null;
  let previousSynopsis = null;
  let spoilersRevealed = false;
  let nextAirData = null;
  let nextAirElement = null;
  const refreshNextAir = () => {
    if (!nextAirElement) return;
    const label = nextAirDateLabel({ kind: nextAirData.kind,
      releaseState: nextAirData.releaseState, releaseStatus: displayReleaseStatus,
      schedule: nextAirData.regularSchedule });
    nextAirElement.hidden = !label;
    nextAirElement.textContent = label ?? '';
  };
  const renderDisplay = (display, title) => {
    if (!isCurrentDetail() || display?.state !== 'display') return;
    if (display.restricted !== false &&
        (!state.showAdult || state.user?.adultAllowed !== true)) return;
    displayReleaseStatus = display.releaseStatus;
    refreshNextAir();
    panel.querySelector('.detail-title')?.replaceWith(titleLabel({ title,
      englishTitle: display.englishTitle ?? item.englishTitle },
    { tag: 'h1', className: 'detail-title' }));
    setPendingTitleKind(earlyRequest, { title },
      /movie|film/i.test(display.type ?? '') ? 'movie' :
        /series|tv|ova|ona/i.test(display.type ?? '') ? 'series' : null);
    onTitleRendered?.(title,display.englishTitle??item.englishTitle,display.restricted);
    displaySummary.replaceChildren();
    const main = element('div', undefined, 'detail-main');
    titleBlock.querySelectorAll('.detail-facts, .detail-alias').forEach(node => node.remove());
    const facts = [display.type, display.startYear, display.releaseStatus?.replaceAll('_', ' ').toLowerCase()].filter(Boolean).join(' · ');
    if (facts) titleBlock.append(element('p', facts, 'detail-facts'));
    if (display.englishTitle && display.englishTitle !== title) {
      const alias = element('p', detailAliasText(state.preferEnglish,
        title, display.englishTitle), 'detail-alias');
      alias.dataset.originalTitle = title;
      alias.dataset.titleAlias = display.englishTitle;
      titleBlock.append(alias);
    }
    const rawSynopsis = typeof display.description === 'string'
      ? displayTitlePunctuation(display.description.trim()) : '';
    if (rawSynopsis !== previousSynopsis) {
      previousSynopsis = rawSynopsis;
      spoilersRevealed = false;
    }
    const { plain, full } = synopsisText(rawSynopsis);
    const hasSpoilers = full !== plain;
    const description = element('p', spoilersRevealed ? full : plain || (hasSpoilers ? '' :
      'No synopsis is available for this title yet.'), 'detail-description');
    description.id = 'detail-synopsis';
    description.hidden = hasSpoilers && !plain && !spoilersRevealed;
    main.append(description);
    let synopsisToggle;
    const setSynopsisExpanded = expanded => {
      description.classList.toggle('is-collapsed', !expanded);
      if (synopsisToggle) {
        synopsisToggle.setAttribute('aria-expanded', String(expanded));
        synopsisToggle.textContent = expanded ? 'Show less' : 'Read full synopsis';
      }
    };
    let synopsisExpanded = spoilersRevealed;
    if (plain.length > 280) {
      synopsisToggle = element('button', undefined, 'detail-description-toggle');
      synopsisToggle.type = 'button';
      synopsisToggle.setAttribute('aria-controls', description.id);
      setSynopsisExpanded(synopsisExpanded);
      synopsisToggle.addEventListener('click', () => {
        synopsisExpanded = !synopsisExpanded;
        setSynopsisExpanded(synopsisExpanded);
      });
      main.append(synopsisToggle);
    }
    if (hasSpoilers) {
      const spoilerToggle = element('button',
        spoilersRevealed ? 'Hide spoilers' : 'Show spoilers', 'detail-description-toggle');
      spoilerToggle.type = 'button';
      spoilerToggle.setAttribute('aria-controls', description.id);
      spoilerToggle.setAttribute('aria-expanded', String(spoilersRevealed));
      spoilerToggle.addEventListener('click', () => {
        spoilersRevealed = !spoilersRevealed;
        description.textContent = spoilersRevealed ? full : plain;
        description.hidden = !spoilersRevealed && !plain;
        if (synopsisToggle) {
          synopsisExpanded = spoilersRevealed;
          setSynopsisExpanded(synopsisExpanded);
        }
        spoilerToggle.textContent = spoilersRevealed ? 'Hide spoilers' : 'Show spoilers';
        spoilerToggle.setAttribute('aria-expanded', String(spoilersRevealed));
      });
      main.append(spoilerToggle);
    }
    const quickFacts = element('dl', undefined, 'detail-quickfacts');
    for (const [label, value] of [
      ['Season', display.season], ['Studio', display.studio],
      ['Runtime', display.durationMinutes ? `${display.durationMinutes} min` : null],
      ['Start date', display.startDate],
      ['End date', display.endDate],

    ]) {
      if (value === null || value === undefined || value === '') continue;
      const fact = element('div');
      fact.append(element('dt', label), element('dd', String(value)));
      quickFacts.append(fact);
    }
    if (display.tags?.length) {
      const tags = element('div', undefined, 'detail-tags');
      for (const tag of display.tags) tags.append(element('span', tag));
      main.append(tags);
    }
    displaySummary.append(main);
    if (quickFacts.childElementCount) displaySummary.append(quickFacts);
  };

  return { renderDisplay, mountNextAir(data, node) { nextAirData = data; nextAirElement = node; refreshNextAir(); } };
}
