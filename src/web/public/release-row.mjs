import { releaseFacts } from './release-choice-fields.mjs';

const evidenceLabel = state => state === 'previously_verified' ? 'Previously verified file' :
  state === 'likely' ? 'Likely AniDB-listed file · CRC32 and size' :
    state === 'filename_prediction' ? 'Filename prediction only · registration unknown' : 'File registration unknown';

export function selectedExtraCoverageText(preview) {
  const { covered, total } = preview?.selectedExtraCoverage ?? {};
  if (!Number.isSafeInteger(covered) || !Number.isSafeInteger(total) ||
      covered < 0 || total < 1 || covered > total) return '';
  const remaining = total - covered;
  return `${covered} of ${total} selected extras covered by this release.` +
    (remaining ? ` ${remaining} will need a separate release.` : '');
}

// Share pacing across picker replacements; leave explicit selection traffic alone.
let nextInspectionMs = 0;
const waitForInspectionTurn = async valid => {
  while (valid()) {
    const delay = nextInspectionMs - Date.now();
    if (delay <= 0) { nextInspectionMs = Date.now() + 1100; return true; }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  return false;
};
// Inspect only results the user can still see; never sweep returned torrents.
export function createVisibleReleaseInspectionQueue({ root, Observer = globalThis.IntersectionObserver,
  waitForTurn = waitForInspectionTurn } = {}) {
  const jobs = new Map(); let pending = [], running = false, slot = Promise.resolve();
  const drain = async () => {
    if (running) return; running = true;
    try {
      while (pending.length) {
        const job = pending.shift();
        const valid = () => jobs.get(job.entry) === job && job.visible;
        if (!valid() || !await waitForTurn(valid)) { job.queued = false; continue; }
        if (!valid()) { job.queued = false; continue; }
        let previous;
        do { previous = slot; await previous; } while (previous !== slot);
        if (!valid()) { job.queued = false; continue; }
        observer.unobserve(job.entry); jobs.delete(job.entry);
        try { slot = Promise.resolve(job.inspect()).catch(() => {}); }
        catch { continue; }
        await slot;
      }
    } finally { running = false; }
  };
  const observer = typeof Observer === 'function' ? new Observer(entries => {
    for (const entry of entries) {
      const job = jobs.get(entry.target);
      if (!job) continue;
      job.visible = entry.isIntersecting;
      if (!job.visible || job.queued) continue;
      job.queued = true; pending.push(job);
    }
    void drain();
  }, { root }) : null;
  return {
    explicit(inspect) {
      const read = slot.then(inspect);
      slot = read.catch(() => {});
      return read;
    },
    observe(entry, inspect) { if (observer) { jobs.set(entry, { entry, inspect, visible: false }); observer.observe(entry); } },
    clear() { observer?.disconnect(); jobs.clear(); pending = []; },
  };
}

export function compactReleaseRow({ candidate: c, element, inspect, choose,
  isCurrent, isBusy, setBusy, onError, onSelected, onInspected = () => {}, observeEvidence = () => {} }) {
  const facts = releaseFacts(c.title);
  const sizedFile = (file, kind, className) => {
    const valid=Number.isSafeInteger(file.size)&&file.size>=0;
    const unit=file.size>=1024**3?['GiB',1024**3]:file.size>=1024**2?['MiB',1024**2]:file.size>=1024?['KiB',1024]:null;
    const readable=!valid?'Size unavailable':unit?`${(file.size/unit[1]).toFixed(2)} ${unit[0]}`:`${file.size.toLocaleString()} bytes`;
    const node=element('p',className==='release-inspected-file'
      ?`${file.name} · ${readable} · ${kind}`:`${file.name} · ${kind} · ${readable}`,className);
    if(valid){node.title=`${file.size.toLocaleString()} bytes`;node.dataset.bytes=String(file.size);}
    return node;
  };
  const entry = element('article', undefined, 'release-entry release-compact-row');
  const main = element('div', undefined, 'release-row-main');
  const name = element('div', undefined, 'release-name');
  const title = element('strong', c.title); title.title = c.title;
  const badge = element('span', 'File registration unknown', 'registration-unknown release-registration');
  badge.title = 'File registration unknown'; badge.setAttribute('aria-label', badge.title);
  const listedGroup = c.groupRegistration?.state === 'listed' && c.groupRegistration.scope === 'global' &&
    Number.isSafeInteger(c.groupRegistration.groupId) && c.groupRegistration.groupId > 0;
  name.append(title);
  if (listedGroup) {
    const groupBadge = element('span', 'Group listed on AniDB (global)', 'registration-group release-registration');
    groupBadge.title = 'Group listed globally on AniDB via AniMap. This does not verify its association with this show or the exact release files.';
    groupBadge.setAttribute('aria-label', groupBadge.title); name.append(groupBadge);
    entry.classList.add('release-anidb-match');
  }
  name.append(badge);
  const reason = {
    seeders_unknown:'Seed count unavailable', no_reported_seeders:'Zero seeders reported',
    outside_quality_profile:'Outside the quality profile', blocked_release_group:'Excluded release group',
    english_dub_only:'English dub only', incompatible_audio:'Audio does not match',
    no_english_subtitles:'No English subtitles advertised',
  }[c.reason];
  if(c.eligible && c.seeders<3) name.append(element('span','Low availability · Manual Pick only. Download may stall.','muted'));
  if (!c.eligible && reason) name.append(element('span',reason,'muted'));
  const group = element('span', facts.group ?? '—', 'release-group'); group.title = c.group;
  const quality = element('span', c.qualityLabel ?? ([facts.source, facts.resolution ? `${facts.resolution}p` : ''].filter(Boolean).join(' ') || '—'), 'release-quality');
  const size = element('span', c.size >= 1_073_741_824 ? `${(c.size / 1_073_741_824).toFixed(2)} GiB` : `${Math.round(c.size / 1_048_576)} MiB`, 'release-size');
  const seeds = element('span', String(c.seeders ?? '?'), 'release-seeds');
  const audio = element('span', c.audioLabel ?? facts.audioLabel, 'release-audio'); audio.title = c.languageHints;
  const pick = element('button', 'Pick', 'primary release-pick'); pick.disabled = !c.eligible;
  main.append(name, group, quality, size, seeds, audio, pick);
  const details = element('details', undefined, 'release-file-evidence');
  const summary = element('summary', c.coverageKind==='advertised_pack'?'Details · Pack advertised':c.coverageKind==='unknown'?'Details · Coverage unknown':'Details');
  const body = element('div', undefined, 'release-evidence-body');
  const metadata = () => element('p', `${c.indexer} · ${c.coverage} · ${c.languageHints}${listedGroup ? ' · Group listed globally on AniDB: ' + c.groupRegistration.name : ''}`, 'muted');
  body.append(metadata(), element('p', 'Expand to inspect file coverage and registration.', 'muted'));
  details.append(summary, body); entry.append(main, details);
  let preview = null, task = null, choosing = false, awaitingConfirmation = false;
  const canPick = () => c.eligible && preview?.state !== 'inspection' && !['already_available', 'owned_unverified', 'outside_scope'].includes(preview?.selectionStatus);
  const load = async (background = false) => {
    if (task) return task;
    task = (async () => {
      badge.textContent = 'Checking file evidence…'; if (!background) pick.disabled = true;
      try {
        preview = await inspect({ background });
        if (!isCurrent()) return false;
        if(preview.state==='inspection'){const error=new Error(preview.reason);error.reason=preview.reason;error.inspectedFiles=preview.files;throw error;}
        let confirmed = preview.files.length > 0, likely = preview.files.length > 0;
        body.replaceChildren(metadata());
        if(preview.metadataHidden)body.append(element('p','Unverified file names are hidden by your account permissions.','muted'));
        const extraCoverage = selectedExtraCoverageText(preview);
        if (extraCoverage) body.append(element('p', extraCoverage, 'release-extra-coverage'));
        for (const file of preview.files) {
          const proof = preview.correspondence?.files?.find(p => p.name === file.name && p.size === file.size);
          confirmed &&= proof?.state === 'previously_verified';
          likely &&= ['previously_verified', 'likely'].includes(proof?.state);
          body.append(element('p', `${file.name} · AniDB episode ${file.episodeIds.join(', ')} · ${evidenceLabel(proof?.state)}`));
        }
        // Redaction can remove the weakest members. The server computes the
        // pack tier before filtering filenames; visible members cannot upgrade it.
        if(preview.metadataHidden){
          confirmed=preview.registration==='confirmed';
          likely=['confirmed','likely'].includes(preview.registration);
        }
        if (!confirmed && !['already_available', 'owned_unverified', 'outside_scope'].includes(preview.selectionStatus)) {
          body.append(element('p',
            'Negev verifies downloaded files before adding them to Plex. This release may stay pending if file identity cannot be verified.', 'muted'));
        }
        for(const file of preview.subtitles??[])body.append(sizedFile(file,'subtitle'));
        if(preview.bonusFiles?.length){
          body.append(element('p', extraCoverage ? 'Identified extra files' : 'Optional bonuses · separate from season coverage', 'muted'));
          for(const file of preview.bonusFiles) body.append(element('p',file.name+' · '+file.kind+' · AniDB '+file.anidbId+' · filename prediction'));
        }
        for (const file of preview.filesToExclude ?? []) body.append(element('p', `${file.name} · excluded`, 'muted'));
        summary.textContent = preview.coverage ? `Details · File coverage checked: ${preview.coverage.coveredEpisodeCount}/${preview.coverage.requestedEpisodeCount} requested episodes` : `Details · ${preview.episodeIds.length} episode${preview.episodeIds.length === 1 ? '' : 's'}`;
        badge.className = `${confirmed ? 'registration-confirmed' : likely ? 'registration-likely' : 'registration-unknown'} release-registration`;
        entry.classList.toggle('release-anidb-match', listedGroup || confirmed || likely);
        badge.textContent = confirmed ? 'Previously verified file'+(preview.files.length===1?'':'s') : likely ? 'Likely AniDB-listed file'+(preview.files.length===1?'':'s') : 'File registration unknown';
        badge.title = confirmed ? 'Previously verified files' : likely ? 'Likely CRC32-and-size correspondence; not exact verification' : 'File registration unknown';
        badge.setAttribute('aria-label', badge.title);
        if (preview.selectionStatus === 'already_available') pick.textContent = 'Available';
        if (preview.selectionStatus === 'owned_unverified') pick.textContent = 'Owned';
        if (preview.selectionStatus === 'outside_scope') pick.textContent = 'Unavailable';
        onInspected();
        return canPick();
      } catch (error) {
        if (!isCurrent()) return false;
        preview = Array.isArray(error.inspectedFiles)?{state:'inspection',files:error.inspectedFiles}:null; badge.textContent = 'File registration unknown';badge.className = 'registration-unknown release-registration';entry.classList.toggle('release-anidb-match', listedGroup);
        const retry = element('button', 'Retry inspection', 'quiet');retry.type = 'button';
        retry.addEventListener('click', async () => {
          if (isBusy()) return;setBusy(true);retry.disabled = true;
          try { await load(); } finally { setBusy(false);retry.disabled = false; }
        });
        body.replaceChildren(metadata(), element('p', onError(error, { background: background && !choosing }), 'muted'));
        if(preview?.state==='inspection'){
          summary.textContent='Details · '+preview.files.length+' files · selection not approved';
          for(const file of preview.files)body.append(sizedFile(file,file.type??'other','release-inspected-file'));
        }
        if (!['release_search_expired','release_preview_expired'].includes(error.reason)) body.append(retry);
        task = null;return false;
      } finally { pick.disabled = choosing || !canPick(); }
    })();
    return task;
  };
  details.addEventListener('toggle', () => { if (details.open && !preview) void load(); });
  pick.addEventListener('click', async () => {
    if (isBusy()) return;
    choosing = true; setBusy(true); pick.disabled = true; pick.textContent = 'Checking…';
    try {
      if (!await load() || !isCurrent()) return;
      if (selectedExtraCoverageText(preview) && (!awaitingConfirmation || !details.open)) {
        awaitingConfirmation = true;
        details.open = true;
        return;
      }
      const selected = await choose();
      if (isCurrent()) onSelected(selected);
    } catch (error) { onError(error); }
    finally {
      choosing = false;
      setBusy(false);
      pick.disabled = !canPick();
      if (canPick()) pick.textContent = awaitingConfirmation ? 'Confirm release' : 'Pick';
    }
  });
  observeEvidence(entry, () => isCurrent() ? load(true) : Promise.resolve(false));
  return entry;
}
