// Session-scoped views. Never keep a device list or an admin response across accounts.
export function mountManagement({api,sessionResponses,byId,clearWorkspace,message}){
  const dialog=byId('manage-account'),status=byId('service-status');
  if(!dialog?.showModal||!status?.querySelector)return;
  const time=t=>t?new Date(t).toLocaleString():'unknown';
  const line=(parent,text)=>{
    const p=document.createElement('p');p.textContent=text;parent.append(p);
    return p;
  };
  let deviceSeq=0,overviewSeq=0;
  const post=(endpoint,body)=>api('/api/account/'+endpoint,{method:'POST',body:JSON.stringify(body)});
  async function devices(key){
    const seq=++deviceSeq,s=sessionResponses.current();
    const valid=()=>seq===deviceSeq&&sessionResponses.isCurrent(s)&&dialog.open;
    const list=byId('active-devices'),feedback=byId('device-feedback');
    feedback.textContent='Checking sessions…';
    list.replaceChildren();
    try{
      if(key)await post('disconnect',{key});
      if(!valid())return;
      const result=await api('/api/account/devices');
      if(!valid())return;
      feedback.textContent=key?'Signed out.':'';
      for(const item of result.devices){
        const row=line(list,(item.current?'This device':'Other session')+' · Signed in '+time(item.created)+' · Last active '+time(item.lastSeen));
        if(!item.current){
          const revoke=document.createElement('button');revoke.type='button';revoke.textContent='Sign out';
          revoke.onclick=()=>void devices(item.key);row.append(' ',revoke);
        }
      }
      byId('disconnect-others').hidden=result.devices.length<2;
    }catch(e){if(valid())feedback.textContent=e.message}
  }
  byId('manage-devices').onclick=()=>{dialog.showModal();void devices()};
  byId('disconnect-others').onclick=()=>void devices('others');
  byId('close-management').onclick=()=>dialog.close();
  dialog.onclose=()=>{deviceSeq++;byId('change-password').reset();byId('active-devices').replaceChildren();byId('device-feedback').textContent=''};
  byId('change-password').onsubmit=async e=>{
    e.preventDefault();
    const s=sessionResponses.current(),form=e.currentTarget,button=form.querySelector('button');
    button.disabled=true;
    try{
      await post('password',Object.fromEntries(new FormData(form)));
      if(!sessionResponses.isCurrent(s))return;
      dialog.close();clearWorkspace();message('Password changed. Sign in again on each device.');
    }catch(e){if(sessionResponses.isCurrent(s))byId('device-feedback').textContent=e.message}
    finally{form.reset();button.disabled=false}
  };
  async function overview(){
    const s=sessionResponses.current(),seq=++overviewSeq;
    const valid=()=>seq===overviewSeq&&sessionResponses.isCurrent(s)&&status.open;
    const panel=byId('status-details'),events=byId('event-log');
    panel.replaceChildren();events.replaceChildren();
    panel.textContent='Loading…';
    try{
      const filter=byId('event-category').value;
      const [d,log]=await Promise.all([api('/api/admin/status'),api('/api/admin/events'+(filter?'?category='+filter:''))]);
      if(!valid())return;
      panel.replaceChildren();
      line(panel,'Negev '+d.version+' · '+(d.revision??'Unknown build')+' · Database '+d.database);
      line(panel,'Latest restore test · '+(d.backup?d.backup.outcome+' '+time(d.backup.at):'No recent receipt'));
      line(panel,'Last worker progress · '+(d.progress?d.progress.outcome+' '+time(d.progress.at):'No recent receipt')+' · '+d.holds+' parked checks');
      for(const p of d.providers)line(panel,p.name+' · '+p.state+(p.at?' · '+time(p.at):''));
      const m=d.worker;
      line(panel,'Shoko recovery since startup · '+m.turns+' turns · '+m.linked+' linked · '+m.bytesHashed.toLocaleString()+' bytes hashed · '+m.probes+' probes · '+m.providerUnits+' provider units · '+m.elapsedMs+' ms');
      const disk=d.storage;
      const gib=n=>Number.isFinite(n)?(n/2**30).toFixed(2)+' GiB':'unknown';
      if(!disk?.paths)line(panel,disk?'Storage unavailable. Check the mounts.':'Storage monitoring inactive');
      else {
        line(panel,'Storage checked '+time(disk.at)+' · Committed '+gib(disk.committed)+(disk.reason?' · Waiting for storage':''));
        disk.paths.forEach((p,i)=>line(panel,['Staging','Holding','Import'][i]+' · Device '+p.device+' · '+gib(p.free)+' free · '+gib(p.headroom)+' reserved'));
      }
      if(d.holds || d.providers.some(p=>['degraded','unavailable'].includes(p.state)) || disk?.reason){
        const review=byId('admin-review');
        if(review && !review.hidden){
          const jump=document.createElement('button');
          jump.type='button';jump.textContent='Review affected requests';
          jump.onclick=()=>{review.scrollIntoView({block:'start'});byId('refresh-review')?.focus({preventScroll:true})};
          panel.append(jump);
        }
        line(panel,'Check provider connectivity and available space before retrying a held request.');
      }
      for(const event of log.events)line(events,time(event.at)+' · '+event.action+' · '+event.outcome+(event.actor?' · Account #'+event.actor:'')+(event.object?' · Object #'+event.object:''));
      if(!log.events.length)line(events,'No matching events');
    }catch(e){if(valid())panel.textContent=e.message}
  }
  status.ontoggle=()=>{if(status.open)void overview()};
  byId('event-category').onchange=overview;
  byId('refresh-status').onclick=overview;
}
