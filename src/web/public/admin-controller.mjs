import { createMissingMedia } from './missing-media.mjs';
import { reviewReasonText } from './review-reason.mjs';
import { titleRoute, requestRoute } from './consumer-route.mjs';

export function checkSummary(item) {
  if (item.state === 'loading') return 'Loading entry list';
  if (item.state === 'held') return 'Catalogue unavailable · waiting to retry';
  if (item.unscopedEntries || item.regularTotal + item.specialTotal !== item.totalCount)
    return 'Earlier check · separate episode and Special counts unavailable';
  const sections = [];
  for (const [label, total, checked, misses] of [
    ['Episodes', item.regularTotal, item.regularChecked, item.regularMisses],
    ['Specials', item.specialTotal, item.specialChecked, item.specialMisses],
  ]) {
    if (total) sections.push(label + ' ' + checked + '/' + total + ' checked' +
      (misses ? ' (' + misses + ' without a match)' : ''));
  }
  return sections.join(' · ') || 'No eligible entries';
}

// Owns account tools, invitation links and operational review pagination. Construction does not register event handlers.
export function createAdminController({ api, applyAdultVisibility, byId, element, message, titleLabel, readAdultPreference, reviewResponses, sessionResponses, state, window = globalThis.window, location = globalThis.location, navigator = globalThis.navigator }) {
  let nextReviewAttemptId = null;
  let reviewLoaded = false;
  let invitesRead = 0;
  let usersRead = 0;
  const availabilityPanel = byId('admin-availability');
  let availabilityReady = false;

  function currentAdminSession() {
    const session = sessionResponses.current();
    const userId = state.user?.id;
    return () => sessionResponses.isCurrent(session) &&
      state.user?.id === userId && state.user?.role === 'admin';
  }

  function reviewActionsFor(stage, reason) {
    if (stage === 'removal_hold') return [
      ['retry','Check removal','Check whether the recorded removal finished? This only reads the downloader and staging folder; it does not delete anything.'],
    ];
    if (stage === 'start_hold') return [
      ...(reason === 'request_owner_unavailable' ? [] :
        [['retry', 'Retry now', 'Check this download again now? Every normal safety check runs again.']]),
      ['release', 'Release download', 'Release this download? Negev removes the stopped torrent from qBittorrent (no files are deleted) and frees its episodes so another release can be chosen.'],
    ];
    if (stage === 'import_hold') return [
      ['retry', 'Retry now', 'Check this import again now? Negev may read the files again.'],
    ];
    return [];
  }

  let prepareCheck;
  const missing=createMissingMedia({api,byId,element,currentAdminSession,state,
    prepareCheck:(...args)=>prepareCheck?.(...args)});
  function mountAvailability() {
    missing.mount();
    if (!availabilityPanel || !state.titleChecks) return;
    availabilityPanel.hidden = false;
    if (availabilityReady) return;
    availabilityReady = true;
    const tools = byId('admin-availability-tools');
    const form = element('form',undefined,'availability-check');
    const idField = (label, required) => {
      const field=element('label',label), input=element('input');
      input.type='number';input.min='1';input.step='1';input.required=required;
      field.append(input);form.append(field);return input;
    };
    const title=idField('AniDB title ID',true), episode=idField('AniDB episode ID (optional)',false);
    const type=element('select'), kindLabel=element('label','Title type');
    for (const [value,label] of [['series','Series'],['movie','Film']]) {
      const option=element('option',label);option.value=value;type.append(option);
    }
    kindLabel.append(type);form.append(kindLabel);
    const force=element('input'), forceLabel=element('label');
    force.type='checkbox';forceLabel.append(force,element('span','Recheck entries already verified'));
    const run=element('button','Check available files');run.type='submit';
    const refresh=element('button','Refresh check status','quiet');refresh.type='button';
    const status=element('p','','muted'), list=element('div');
    status.setAttribute('role','status');
    const load = async () => {
      const current = currentAdminSession();
      try {
        const {items} = await api('/api/admin/availability');
        if (!current()) return;
        list.replaceChildren();
        if (!items.length) list.append(element('p','No title checks recorded.','muted'));
        for (const item of items) {
          const row=element('p'), link=element('a',item.title ?? `AniDB ${item.anidbId}`,'text-link');
          link.href=titleRoute(item.anidbId);
          const started = item.requestedMs ? new Date(item.requestedMs).toLocaleString() : 'unknown';
          row.append(link, element('span',' · '+checkSummary(item)),
            element('small','Check started '+started+' · Results from this check only'+
              (item.retrying ? ' · '+item.retrying+' waiting on a provider' : '')));
          list.append(row);
        }
      } catch { if (current()) list.replaceChildren(element('p','Check status is unavailable.','muted')); }
    };
    refresh.addEventListener('click',()=>{ void load(); });
    availabilityPanel.ontoggle=()=>{ if (availabilityPanel.open && state.user?.role==='admin') void load(); };
    form.addEventListener('submit',async event => {
      event.preventDefault();
      const current=currentAdminSession(), anidbId=Number(title.value), episodeId=Number(episode.value);
      if (!current() || !Number.isSafeInteger(anidbId) || anidbId<1 ||
          episode.value && (!Number.isSafeInteger(episodeId) || episodeId<1)) return;
      run.disabled=true;
      try {
        const base=`/api/catalogue/${anidbId}`;
        const result=episodeId ? await api(`${base}/episodes/${episodeId}/availability?kind=${type.value}`) :
          await api(`${base}/title-check`,{method:'POST',body:JSON.stringify({force:force.checked})});
        if (!current()) return;
        status.textContent=episodeId ? result.state==='available' ? 'Playable in Plex.' : 'No current Plex match.' :
          'Title check queued. Refresh status to see progress.';
        void load();
      } catch (error) { if (current()) status.textContent=error.message; }
      finally { run.disabled=false; }
    });
    form.append(forceLabel,run);
    prepareCheck=(a,id,kind)=>{
      if(state.user?.role!=='admin'||run.disabled)return;
      title.value=String(a);episode.value=String(id);type.value=kind;force.checked=false;
      status.textContent='Review the selected episode, then choose Check available files.';
      availabilityPanel.open=true;run.focus();
    };
    tools.append(form,status,refresh,list);
  }

  async function loadOperationalReview(append = false) {
    if (state.user?.role !== 'admin') return;
    mountAvailability();
    const session = sessionResponses.current();
    const read = reviewResponses.invalidate();
    const userId = state.user.id;
    const list = byId('review-list');
    const pageError = byId('review-page-error');
    pageError.hidden = true;
    if (!reviewLoaded) list.replaceChildren(element('p', 'Checking held work…', 'muted'));
    const suffix = append && nextReviewAttemptId !== null
      ? `?afterAttemptId=${nextReviewAttemptId}` : '';
    try {
      const page = await api(`/api/admin/review${suffix}`);
      if (!sessionResponses.isCurrent(session) ||
          !reviewResponses.isCurrent(read) || state.user?.id !== userId) return;
      if (!append) list.replaceChildren();
      if (!append && page.items.length === 0) {
        list.append(element('p', 'Nothing needs review.', 'muted'));
      }
      for (const item of page.items) {
        const row = element('div', undefined, 'request-row');
        row.classList.add('operational-review-row');
        const label = item.reason === 'registry_no_matching_digest' && item.diagnostics?.nextDueMs
          ? 'Waiting for AniDB registration · automatic retry scheduled'
          : item.stage === 'release_rejected'
          ? 'Downloaded file rejected' : item.stage === 'removal_hold' ? 'Download removal needs confirmation' : item.stage === 'start_hold'
            ? 'Download start needs review' :
            item.stage === 'completion_interrupted'
              ? 'File check interrupted' : item.stage === 'shoko_rescan_hold'
                ? 'Shoko import needs review' : 'Import held';
        const link=element('a',undefined,'text-link');link.href=requestRoute(item.requestId);
        link.append(titleLabel(item),element('span',`Request #${item.requestId}`,'request-number'));
        const copy=element('div');
        const reason = element('small', reviewReasonText(item.reason)+(item.metadataHidden?'':` · AniDB ${item.anidbId}`));
        reason.title = `Reason code: ${item.reason}`;
        copy.append(link, element('strong', label), reason);
        const actions = element('div', undefined, 'request-actions');
        if(!item.metadataHidden){const openTitle=element('a','View title →','text-link');openTitle.href=titleRoute(item.anidbId);actions.append(openTitle);}
        const options=reviewActionsFor(item.stage,item.reason);
        if(item.diagnostics && !item.metadataHidden){
          const {episodeId,episodeIds,fileNumber,checkedMs,stage,guidance,run,nextDueMs,canSearch}=item.diagnostics;
          const target=episodeIds?.length ? 'AniDB episode '+episodeIds.join(', ') : episodeId ? 'AniDB episode '+episodeId : 'Attempt-level hold';
          copy.append(element('small',`Attempt #${item.attemptId} · ${fileNumber?'File '+fileNumber+' · ':''}${target} · ${run} consecutive holds · ${nextDueMs ? 'Next check '+new Date(nextDueMs).toLocaleString() : 'No automatic retry'}`));
          if(guidance)copy.append(element('small',`${stage==='prepared'?'Prepared privately':stage==='moving'?'Moving to private storage':'Publication pending'} · Last check ${new Date(checkedMs).toLocaleString()}. ${guidance}`));
          const d=item.diagnostics;
          if(d.bytes)copy.append(element('small',d.bytes.toLocaleString()+' bytes · '+(d.pinned?'Registered digest recorded':'No pinned registration')+' · '+d.claims+' active claims'));
          if(d.confirmation)options.push(['replace','Review replacement',d.manual?'Reopen Manual Pick for episode '+episodeId+'? The member must choose a different verified release. The original stays private.':
            'Request #'+item.requestId+', attempt #'+item.attemptId+', episode '+episodeId+'. Authorize one different verified Auto release? Negev will recheck availability, imports, the downloader and ownership. Only a verified alternative can take this claim. The old file remains private and will not be deleted.']);
          if(canSearch) options.push(['alternative','Find replacement','Run Auto-Pick now? The original stays private. Its claim transfers only when a different release passes verification.']);
        }
        for (const [action, label, prompt] of options) {
          const control = element('button', label, action === 'retry' ? 'primary' : 'quiet');
          control.type = 'button';
          control.addEventListener('click', async () => {
            const preview=action==='replace' && !item.diagnostics.manual;
            if (!preview && !window.confirm(prompt)) return;
            const isCurrent = currentAdminSession();
            for (const button of actions.querySelectorAll('button')) button.disabled = true;
            try {
              let confirmation=item.diagnostics?.confirmation;
              if(preview){
                control.textContent='Checking releases…';
                const p=await api(`/api/admin/review/${item.attemptId}`,{
                  method:'POST',body:JSON.stringify({stage:item.stage,action:'preview',confirmation})});
                if(!isCurrent())return;
                if(p?.state!=='preview'||!p.confirmation)throw Error('Release preview unavailable.');
                control.textContent=label;
                if(!window.confirm(`Request #${item.requestId} · attempt #${item.attemptId} · episode ${item.diagnostics.episodeId}\nIndexer ${p.indexerId} · ${p.seeders} reported seeders · ${p.bytes.toLocaleString()} bytes\nTorrent ${p.hash}\n\nAuthorize Auto-Pick for only this release? After fresh checks, the episode claim will transfer and the original file will stay private.`)){
                  for(const button of actions.querySelectorAll('button'))button.disabled=false;
                  return;
                }
                confirmation=p.confirmation;
              }
              const result = await api(`/api/admin/review/${item.attemptId}`, {
                method: 'POST', body: JSON.stringify({ stage: item.stage, action,...(action==='replace'?{confirmation}:{}) }) });
              if (!isCurrent()) return;
              message(result.state==='search_scheduled'&&item.diagnostics?.manual?'Manual Pick reopened. The original stays private.':result.state === 'search_scheduled' ? 'Replacement search scheduled. The existing file stays private.' : result.state === 'removal_confirmed' ? 'Removal confirmed. Its episodes can be picked up again.' : result.state === 'released'
                ? 'Download released. Its episodes can be picked up again. No media files were removed.'
                : 'Retry scheduled. Negev will check this item again shortly.');
              void loadOperationalReview();
            } catch (error) {
              if (!isCurrent()) return;
              control.textContent=label;
              message(error.message, true);
              for (const button of actions.querySelectorAll('button')) button.disabled = false;
            }
          });
          actions.append(control);
        }
        row.append(copy, actions);
        list.append(row);
      }
      nextReviewAttemptId = page.nextAfterAttemptId;
      reviewLoaded = true;
      byId('more-review').hidden = nextReviewAttemptId === null;
    } catch (error) {
      if (sessionResponses.isCurrent(session) &&
          reviewResponses.isCurrent(read) && state.user?.id === userId) {
        if (!reviewLoaded) list.replaceChildren();
        pageError.textContent = append
          ? 'Could not load more review items. Select Show more to try again.'
          : 'Could not load review items. Select Refresh to try again.';
        pageError.hidden = false;
      }
    }
  }

  function showShareLink(title, url, note, session) {
    if (!sessionResponses.isCurrent(session) || !state.user) return false;
    const box = byId('invite-code');
    const field = element('input');
    field.type = 'text';
    field.readOnly = true;
    field.value = url;
    field.setAttribute('aria-label', title);
    field.addEventListener('focus', () => field.select());
    const copy = element('button', 'Copy link', 'primary');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = 'Copied';
        message('Link copied. Share it privately.');
      } catch {
        field.focus();
        message('Select the link and copy it.');
      }
    });
    const close = element('button', 'Done', 'quiet');
    close.type = 'button';
    close.addEventListener('click', () => { box.hidden = true; box.replaceChildren(); });
    const row = element('div', undefined, 'share-link-row');
    row.append(field, copy, close);
    box.replaceChildren(element('strong', title), row, element('small', note));
    box.hidden = false;
    field.focus();
    return true;
  }

  const linkFor = (kind, code) => {
    if (typeof code!=='string' || !/^[a-f0-9]{64}$/.test(code))
      throw new Error('Link unavailable. Refresh the account or invitation list before trying again.');
    return `${location.origin}/#${kind}=${code}`;
  };

  let invitePending = null;
  async function createInviteLink() {
    const session = sessionResponses.current();
    if (invitePending?.session === session) return;
    const job = { session };
    invitePending = job;
    const buttons = [byId('invite'), byId('admin-create-invite')].filter(Boolean);
    for (const button of buttons) button.disabled = true;
    try {
      const result = await api('/api/invitations', { method: 'POST', body: '{}' });
      if (!showShareLink('Invitation link', linkFor('invite', result.code),
        'Works once and expires in 7 days. Anyone with the link can create an account.',
        session)) return;
      message('Invitation link ready.');
      if (state.usersLoaded) void loadInvites();
    } catch (error) { if (sessionResponses.isCurrent(session)) message(error.message, true); }
    finally {
      if (invitePending === job) {
        invitePending = null;
        for (const button of buttons) button.disabled = false;
      }
    }
  }

  const inviteDateFormat=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'short'});
  const inviteStatusText = { active: 'Active', used: 'Used', expired: 'Expired', revoked: 'Revoked' };

  async function loadInvites(append=false,beforeId=null) {
    if (state.user?.role !== 'admin') return;
    const sessionCurrent = currentAdminSession();
    const read = ++invitesRead;
    const isCurrent = () => sessionCurrent() && read === invitesRead;
    const list = byId('admin-invites');
    if(!append)list.replaceChildren(element('p', 'Loading invitations…', 'muted'));
    try {
      const page = await api('/api/admin/invitations'+(append?'?beforeId='+beforeId:''));
      if (!isCurrent()) return;
      if (!page.items.length) {
        list.querySelector('.older-invitations')?.remove();
        if(!append)list.replaceChildren(element('p', 'No invitations yet.', 'muted'));
        return;
      }
      list.querySelector('.older-invitations')?.remove();
      if(!append)list.replaceChildren();
      list.append(...page.items.map((invite) => {
        const row = element('div', undefined, 'user-setting');
        const when = (ms) => Number.isSafeInteger(ms) && ms >= 0 && Number.isFinite(new Date(ms).getTime())
          ? inviteDateFormat.format(new Date(ms)) : null;
        const used = when(invite.usedMs), expires = when(invite.expiresMs), revoked = when(invite.revokedMs);
        const detail = invite.status === 'used'
          ? `used by ${invite.usedBy ?? 'a removed account'}${used ? ` on ${used}` : ''}`
          : invite.status === 'active' ? expires ? `expires ${expires}` : 'expiry unavailable'
            : invite.status === 'revoked' ? `revoked${revoked ? ` ${revoked}` : ''}`
              : `expired${expires ? ` ${expires}` : ''}`;
        const createdDate = when(invite.createdMs);
        const created = createdDate || invite.createdBy
          ? ` · created${createdDate ? ` ${createdDate}` : ''}${invite.createdBy ? ` by ${invite.createdBy}` : ''}` : '';
        row.append(element('span', `${inviteStatusText[invite.status]} · ${detail}${created}`));
        if (invite.status === 'active') {
          const revoke = element('button', 'Revoke', 'quiet');
          revoke.type = 'button';
          revoke.setAttribute('aria-label', `Revoke the invitation that ${detail}`);
          revoke.addEventListener('click', async () => {
            const mutationCurrent = currentAdminSession();
            revoke.disabled = true;
            try {
              await api(`/api/admin/invitations/${invite.id}/revoke`, { method: 'POST', body: '{}' });
              if (!mutationCurrent()) return;
              message('Invitation revoked. Its link no longer works.');
              void loadInvites();
            } catch (error) { if (mutationCurrent()) { message(error.message, true); revoke.disabled = false; } }
          });
          row.append(revoke);
        }
        return row;
      }));
      if(Number.isSafeInteger(page.nextBeforeId)){
        const more=element('button','Show older invitations','quiet older-invitations');more.type='button';
        more.addEventListener('click',async()=>{if(!sessionCurrent()||!more.isConnected)return;more.disabled=true;await loadInvites(true,page.nextBeforeId);if(more.isConnected)more.disabled=false;});
        list.append(more);
      }
    } catch {
      if (!isCurrent()) return;
      if(!append)list.replaceChildren(element('p', 'Invitations are unavailable right now.', 'muted'));
      else list.append(element('p','Older invitations are unavailable. Try again.','muted'));
    }
  }

  async function loadUsers() {
    if (state.user?.role !== 'admin') return;
    const sessionCurrent = currentAdminSession();
    const read = ++usersRead;
    const isCurrent = () => sessionCurrent() && read === usersRead;
    const list = byId('admin-users');
    list.replaceChildren(element('p', 'Loading accounts…', 'muted'));
    try {
      const page = await api('/api/admin/users');
      if (!isCurrent()) return;
      state.usersLoaded = true;
      list.replaceChildren();
      for (const user of page.items) {
        const row = element('div', undefined, 'user-setting account-row');
        const label = element('span',undefined,'account-name');
        const showLabel = () => {
          label.textContent = `${user.username} · ${user.role}${user.disabled ? ' · disabled' : ''}`;
        };
        showLabel();
        row.append(label);
        const button = element('button', user.adultAllowed ? '18+ allowed' : '18+ blocked',
          'quiet');
        button.type = 'button';
        button.setAttribute('aria-label', `18+ access for ${user.username}`);
        button.setAttribute('aria-pressed', String(user.adultAllowed));
        button.disabled = user.disabled;
        button.addEventListener('click', async () => {
          const mutationCurrent = currentAdminSession();
          button.disabled = true;
          try {
            const result = await api(`/api/admin/users/${user.id}/adult`, {
              method: 'PATCH', body: JSON.stringify({ allowed: !user.adultAllowed }) });
            if (!mutationCurrent()) return;
            if (read !== usersRead) void loadUsers();
            user.adultAllowed = result.adultAllowed;
            button.textContent = user.adultAllowed ? '18+ allowed' : '18+ blocked';
            button.setAttribute('aria-pressed', String(user.adultAllowed));
            if (user.id === state.user.id) {
              state.user.adultAllowed = user.adultAllowed;
              state.showAdult = user.adultAllowed && readAdultPreference(user.id);
              applyAdultVisibility();
            }
          } catch (error) { if (mutationCurrent()) message(error.message, true); }
          finally { if (mutationCurrent()) button.disabled = user.disabled; }
        });
        row.append(button);
        const reset = element('button', 'Reset password', 'quiet');
        reset.type = 'button';
        reset.setAttribute('aria-label', `Create a password reset link for ${user.username}`);
        reset.addEventListener('click', async () => {
          const mutationCurrent = currentAdminSession();
          reset.disabled = true;
          try {
            const session = sessionResponses.current();
            const result = await api(`/api/admin/users/${user.id}/password-reset`,
              { method: 'POST', body: '{}' });
            if(result?.username!==user.username) throw new Error('Could not confirm the reset recipient.');
            showShareLink(`Password reset link for ${result.username}`, linkFor('reset', result.code),
              'Works once and expires in 24 hours. Using it signs that account out everywhere.' +
              (user.disabled ? ' The account stays disabled until you enable it.' : ''), session);
          } catch (error) { if (mutationCurrent()) message(error.message, true); }
          finally { if (mutationCurrent()) reset.disabled = false; }
        });
        row.append(reset);
        const actions=element('div',undefined,'account-access-actions');actions.hidden=user.id===state.user.id;row.append(actions);
        if (user.id !== state.user.id) {
          const access = element('button', user.disabled ? 'Enable account' : 'Disable account',
            'quiet');
          access.type = 'button';
          access.setAttribute('aria-label',
            `${user.disabled ? 'Enable' : 'Disable'} the account ${user.username}`);
          access.addEventListener('click', async () => {
            if (!user.disabled && !confirm(`Disable ${user.username}? They are signed out ` +
                'everywhere and cannot sign in, and their requests pause, until you enable ' +
                'the account again.')) return;
            const mutationCurrent = currentAdminSession();
            access.disabled = true;
            try {
              const result = await api(`/api/admin/users/${user.id}/disabled`, {
                method: 'PATCH', body: JSON.stringify({ disabled: !user.disabled }) });
              if (!mutationCurrent()) return;
              if (read !== usersRead) void loadUsers();
              user.disabled = result.disabled;
              access.textContent = user.disabled ? 'Enable account' : 'Disable account';
              access.setAttribute('aria-label',
                `${user.disabled ? 'Enable' : 'Disable'} the account ${user.username}`);
              button.disabled = user.disabled;
              showLabel();
              remove.hidden = !user.disabled;
            } catch (error) { if (mutationCurrent()) message(error.message, true); }
            finally { if (mutationCurrent()) access.disabled = false; }
          });
          // Deleting is only offered once the account is disabled.
          const remove = element('button', 'Delete account', 'quiet danger');
          remove.type = 'button';
          remove.hidden = !user.disabled;
          remove.setAttribute('aria-label', `Permanently delete the account ${user.username}`);
          remove.addEventListener('click', async () => {
            if (!confirm(`Permanently delete ${user.username}? Their account and undispatched requests are ` +
                'removed. Downloads that started or may have started stay as closed history. ' +
                'Unsettled downloads must be reconciled first. This cannot be undone.')) return;
            const mutationCurrent = currentAdminSession();
            remove.disabled = true;
            try {
              const result = await api(`/api/admin/users/${user.id}/delete`,
                { method: 'POST', body: '{}' });
              if (!mutationCurrent()) return;
              message(`Deleted ${result.username}: ${result.deletedRequests} request` +
                `${result.deletedRequests === 1 ? '' : 's'} removed` +
                (result.keptStartedRequests ? `, ${result.keptStartedRequests} download ` +
                  `record${result.keptStartedRequests === 1 ? '' : 's'} kept as history.` : '.'));
              void loadUsers();
            } catch (error) { if (mutationCurrent()) { message(error.message, true); remove.disabled = false; } }
          });
          actions.append(access, remove);
        }
        list.append(row);
      }
    } catch {
      if (!isCurrent()) return;
      list.replaceChildren(element('p', 'Account settings are unavailable right now.', 'muted'));
    }
  }
  return { reviewActionsFor, loadOperationalReview, showShareLink, createInviteLink, loadInvites, loadUsers, resetReview() {
    missing.reset();
    nextReviewAttemptId = null;
    reviewLoaded = false;
    byId('review-page-error').hidden = true;
    byId('more-review').hidden = true;
    if (availabilityPanel) {
      availabilityPanel.ontoggle=null;
      availabilityPanel.open=false;
      availabilityPanel.hidden=true;
      byId('admin-availability-tools').replaceChildren();
      availabilityReady=false;
    }
  } };
}
