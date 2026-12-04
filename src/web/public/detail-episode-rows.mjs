export function createEpisodeRows({ element, entryLabel, scheduleLabel,
  availabilityLabel, checkAvailability, saveEpisode, isCurrentDetail, canSave, canCheck }) {
  const regular = element('section', undefined, 'episode-regular');
  const extras = element('section', undefined, 'episode-story-extras');
  const regularList = element('ul', undefined, 'episode-entries');
  const extrasList = element('ul', undefined, 'episode-entries');
  regular.append(element('h3', 'Episodes'), regularList);
  extras.append(element('h3', 'Season extras'), extrasList);

  const rows = [];
  let checking = false;
  let requesting = false;
  const canRequest = episode => episode.availability !== 'available' &&
    (episode.type === 'Special' || !scheduleLabel(episode).startsWith('Upcoming'));

  function refresh() {
    regular.hidden = regularList.children.length === 0;
    extras.hidden = extrasList.children.length === 0;
    for (const { episode, note, verify, request } of rows) {
      const schedule = scheduleLabel(episode);
      const availability = availabilityLabel(episode) ||
        (schedule.startsWith('Upcoming') ? '' : 'No verified Plex match');
      note.textContent = [schedule, availability].filter(Boolean).join(' · ');
      verify.disabled = checking;
      if (request) {
        request.disabled = requesting || !canRequest(episode);
        if (episode.type === 'Special') request.textContent = scheduleLabel(episode).startsWith('Upcoming')
          ? 'Save Special request' : 'Request Special';
      }
    }
  }

  function append(episode) {
    const row = element('li', undefined, 'episode-entry');
    row.dataset.episodeId = String(episode.id);
    const title = entryLabel(episode);
    const note = element('span', '', 'muted');
    const description = element('div', undefined, 'episode-entry-description');
    description.append(element('strong', title), note);
    const verify = element('button', 'Check in Plex', 'quiet');
    verify.type = 'button';
    verify.setAttribute('aria-label', `Check in Plex · ${title}`);
    const result = element('p', '', 'muted episode-check-result');
    result.setAttribute('role', 'status');
    const actions = element('div', undefined, 'episode-check-actions');
    if (canCheck) actions.append(verify);
    verify.addEventListener('click', async () => {
      if (checking || !isCurrentDetail()) return;
      checking = true;
      refresh();
      try { await checkAvailability(episode, result, refresh); }
      finally { checking = false; refresh(); }
    });

    const special = episode.type === 'Special';
    let request;
    if (canSave) {
      request = element('button', special ? 'Request Special' : 'Request episode', 'quiet');
      request.type = 'button';
      request.setAttribute('aria-label', `Request ${title}`);
      request.addEventListener('click', async () => {
        if (requesting || !canRequest(episode) || !isCurrentDetail()) return;
        requesting = true;
        refresh();
        try {
          await saveEpisode(episode, `episode-${episode.id}`, `${episode.type.toLowerCase()} ${episode.number}`);
        } finally { requesting = false; refresh(); }
      });
      actions.append(request);
    }
    row.append(description, actions, result);
    const list=special ? extrasList : regularList;
    const after=rows.find(entry=>entry.row.parentNode===list &&
      (entry.episode.number > episode.number ||
        entry.episode.number === episode.number && entry.episode.id > episode.id));
    list.insertBefore(row,after?.row ?? null);
    const entry={ episode, note, verify, request, row };
    if (after) rows.splice(rows.indexOf(after),0,entry);
    else rows.push(entry);
  }

  return { sections: [regular, extras], append, refresh };
}
